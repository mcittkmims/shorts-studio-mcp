import fs from "node:fs";
import {
  getEnv,
  loadHistory,
  loadTokens,
  requireEnv,
  resolveFilePath,
  saveTokens,
  upsertHistory,
  type StudioToolDef,
  type TikTokToken,
} from "./config.js";
import { probeMedia } from "./editor.js";
import { createPkce, openBrowser, startLoopbackCallback } from "./oauth.js";

const DEFAULT_TIKTOK_SCOPES = ["user.info.basic", "user.info.stats", "video.upload", "video.publish", "video.list"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function ttClientCreds() {
  const clientKey = requireEnv(
    "TIKTOK_CLIENT_KEY",
    "Set TIKTOK_CLIENT_KEY in .env (create an app at https://developers.tiktok.com with Login Kit, Content Posting API, and Display API).",
  );
  const clientSecret = requireEnv("TIKTOK_CLIENT_SECRET", "Set TIKTOK_CLIENT_SECRET in .env.");
  const redirectUri = getEnv("TIKTOK_REDIRECT_URI") ?? "http://127.0.0.1:47892/tiktok/callback";
  return { clientKey, clientSecret, redirectUri };
}

async function exchangeTikTokToken(params: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || data.error) {
    throw new Error(`TikTok OAuth token exchange failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function getValidTikTokAccessToken(): Promise<TikTokToken> {
  const store = loadTokens();
  const tok = store.tiktok;
  if (!tok?.access_token) {
    throw new Error("TikTok is not authenticated yet. Run tiktok_auth first to connect your account.");
  }
  if (Date.now() < tok.expires_at - 60_000) return tok;
  if (!tok.refresh_token) {
    throw new Error("TikTok access token expired and no refresh_token is stored. Re-run tiktok_auth.");
  }
  const { clientKey, clientSecret } = ttClientCreds();
  const refreshed = await exchangeTikTokToken({
    client_key: clientKey,
    client_secret: clientSecret,
    grant_type: "refresh_token",
    refresh_token: tok.refresh_token,
  });
  const updated: TikTokToken = {
    ...tok,
    access_token: String(refreshed.access_token),
    refresh_token: refreshed.refresh_token ? String(refreshed.refresh_token) : tok.refresh_token,
    expires_at: Date.now() + Number(refreshed.expires_in ?? 86400) * 1000,
    refresh_expires_at: refreshed.refresh_expires_in
      ? Date.now() + Number(refreshed.refresh_expires_in) * 1000
      : tok.refresh_expires_at,
    scope: refreshed.scope ? String(refreshed.scope) : tok.scope,
    open_id: refreshed.open_id ? String(refreshed.open_id) : tok.open_id,
  };
  saveTokens({ ...store, tiktok: updated });
  return updated;
}

async function ttApiFetch(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const tok = await getValidTikTokAccessToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const errObj = data.error as { code?: string; message?: string } | undefined;
  if (!res.ok || (errObj && errObj.code && errObj.code !== "ok")) {
    throw new Error(`TikTok API ${res.status} on ${url}: ${JSON.stringify(data).slice(0, 600)}`);
  }
  return data;
}

export type TikTokChunkPlan = {
  video_size: number;
  chunk_size: number;
  total_chunk_count: number;
  ranges: Array<{ start: number; end: number; length: number }>;
};

export function computeTikTokChunkPlan(fileSizeBytes: number): TikTokChunkPlan {
  if (!(fileSizeBytes > 0)) throw new Error("Video file is empty");
  const SINGLE_MAX = 64 * 1024 * 1024;
  if (fileSizeBytes <= SINGLE_MAX) {
    return {
      video_size: fileSizeBytes,
      chunk_size: fileSizeBytes,
      total_chunk_count: 1,
      ranges: [{ start: 0, end: fileSizeBytes - 1, length: fileSizeBytes }],
    };
  }
  const CHUNK = 10 * 1024 * 1024;
  const totalChunks = Math.floor(fileSizeBytes / CHUNK);
  const ranges: Array<{ start: number; end: number; length: number }> = [];
  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK;
    const end = i === totalChunks - 1 ? fileSizeBytes - 1 : start + CHUNK - 1;
    ranges.push({ start, end, length: end - start + 1 });
  }
  return {
    video_size: fileSizeBytes,
    chunk_size: CHUNK,
    total_chunk_count: totalChunks,
    ranges,
  };
}

export async function tiktokAuth(args: Record<string, unknown>) {
  const { clientKey, clientSecret, redirectUri: defaultRedirect } = ttClientCreds();
  const redirectHint = (args.redirect_uri as string | undefined) ?? defaultRedirect;
  const scopes = Array.isArray(args.scopes) && args.scopes.length > 0 ? args.scopes.map(String) : DEFAULT_TIKTOK_SCOPES;
  const timeoutSec = Number(args.timeout_seconds ?? 180);
  const shouldOpen = args.open_browser !== false;

  // TikTok Desktop Login Kit requires lowercase HEX SHA-256 code_challenge (not base64url)
  const pkce = createPkce("hex");
  const cb = await startLoopbackCallback(redirectHint, "/tiktok/callback", "TikTok");

  const authUrl = new URL("https://www.tiktok.com/v2/auth/authorize/");
  authUrl.searchParams.set("client_key", clientKey);
  authUrl.searchParams.set("scope", scopes.join(","));
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("redirect_uri", cb.redirectUri);
  authUrl.searchParams.set("state", pkce.state);
  authUrl.searchParams.set("code_challenge", pkce.challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  process.stderr.write(`AUTH_URL=${authUrl.toString()}\n`);
  if (shouldOpen) await openBrowser(authUrl.toString());

  let callbackRes;
  try {
    callbackRes = await cb.waitForCode(pkce.state, timeoutSec * 1000);
  } catch (e) {
    cb.close();
    throw new Error(`${e instanceof Error ? e.message : String(e)}\nAuth URL was: ${authUrl.toString()}`);
  }

  const tokenData = await exchangeTikTokToken({
    client_key: clientKey,
    client_secret: clientSecret,
    code: callbackRes.code,
    grant_type: "authorization_code",
    redirect_uri: cb.redirectUri,
    code_verifier: pkce.verifier,
  });

  const store = loadTokens();
  const token: TikTokToken = {
    access_token: String(tokenData.access_token),
    refresh_token: tokenData.refresh_token ? String(tokenData.refresh_token) : store.tiktok?.refresh_token,
    expires_at: Date.now() + Number(tokenData.expires_in ?? 86400) * 1000,
    refresh_expires_at: tokenData.refresh_expires_in
      ? Date.now() + Number(tokenData.refresh_expires_in) * 1000
      : undefined,
    open_id: tokenData.open_id ? String(tokenData.open_id) : undefined,
    scope: tokenData.scope ? String(tokenData.scope) : scopes.join(","),
  };
  saveTokens({ ...store, tiktok: token });

  try {
    const u = await ttApiFetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,username");
    const user = ((u.data as Record<string, unknown>)?.user as Record<string, unknown>) ?? {};
    token.display_name = user.display_name ? String(user.display_name) : undefined;
    token.username = user.username ? String(user.username) : undefined;
    saveTokens({ ...loadTokens(), tiktok: token });
  } catch { /* user.info.basic might not be enabled */ }

  return {
    authenticated: true,
    open_id: token.open_id ?? null,
    display_name: token.display_name ?? null,
    username: token.username ?? null,
    scopes: (token.scope ?? "").split(",").filter(Boolean),
    has_refresh_token: Boolean(token.refresh_token),
  };
}

export async function tiktokCreatorInfo() {
  const res = await ttApiFetch("https://open.tiktokapis.com/v2/post/publish/creator_info/query/", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: "{}",
  });
  return res.data ?? res;
}

export async function tiktokUpload(args: Record<string, unknown>) {
  const filePath = resolveFilePath(String(args.file ?? ""));
  const probe = await probeMedia(filePath);
  const fileBytes = fs.statSync(filePath).size;
  const plan = computeTikTokChunkPlan(fileBytes);

  const mode = String(args.mode ?? "inbox");
  if (mode !== "inbox" && mode !== "direct") {
    throw new Error("mode must be 'inbox' (draft in TikTok app) or 'direct' (direct publish)");
  }

  const endpoint =
    mode === "direct"
      ? "https://open.tiktokapis.com/v2/post/publish/video/init/"
      : "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/";

  const caption = String(args.caption ?? args.title ?? "").trim();
  const privacy = String(args.privacy_level ?? "SELF_ONLY");
  const body: Record<string, unknown> = {
    source_info: {
      source: "FILE_UPLOAD",
      video_size: plan.video_size,
      chunk_size: plan.chunk_size,
      total_chunk_count: plan.total_chunk_count,
    },
  };

  if (mode === "direct") {
    const postInfo: Record<string, unknown> = {
      title: caption.slice(0, 2200),
      privacy_level: privacy,
      disable_comment: Boolean(args.disable_comment ?? false),
      disable_duet: Boolean(args.disable_duet ?? false),
      disable_stitch: Boolean(args.disable_stitch ?? false),
      is_aigc: Boolean(args.is_aigc ?? false),
    };
    if (args.brand_content_toggle !== undefined) {
      postInfo.brand_content_toggle = Boolean(args.brand_content_toggle);
    }
    if (args.brand_organic_toggle !== undefined) {
      postInfo.brand_organic_toggle = Boolean(args.brand_organic_toggle);
    }
    if (args.video_cover_timestamp_ms !== undefined) {
      postInfo.video_cover_timestamp_ms = Math.max(0, Math.round(Number(args.video_cover_timestamp_ms)));
    }
    body.post_info = postInfo;
  }

  const initRes = await ttApiFetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify(body),
  });
  const initData = (initRes.data as Record<string, unknown>) ?? {};
  const publishId = String(initData.publish_id ?? "");
  const uploadUrl = String(initData.upload_url ?? "");
  if (!publishId || !uploadUrl) {
    throw new Error(`TikTok upload init missing publish_id or upload_url: ${JSON.stringify(initRes)}`);
  }

  const fd = fs.openSync(filePath, "r");
  try {
    for (const r of plan.ranges) {
      const buf = Buffer.allocUnsafe(r.length);
      fs.readSync(fd, buf, 0, r.length, r.start);
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(r.length),
          "Content-Range": `bytes ${r.start}-${r.end}/${fileBytes}`,
        },
        body: buf,
      });
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => "");
        throw new Error(`TikTok chunk upload failed (${putRes.status}): ${errText.slice(0, 500)}`);
      }
    }
  } finally {
    fs.closeSync(fd);
  }

  const pollTimeoutMs = Number(args.poll_timeout_seconds ?? 60) * 1000;
  const deadline = Date.now() + pollTimeoutMs;
  let finalStatus: Record<string, unknown> = { status: "PROCESSING_UPLOAD" };

  while (Date.now() < deadline) {
    await sleep(2500);
    const st = await ttApiFetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ publish_id: publishId }),
    });
    finalStatus = (st.data as Record<string, unknown>) ?? st;
    const state = String(finalStatus.status ?? "");
    if (["PUBLISH_COMPLETE", "SEND_TO_USER_INBOX", "FAILED"].includes(state)) break;
  }

  const publicIds = finalStatus.publicaly_available_post_id as Array<string | number> | undefined;
  const tiktokVideoId = publicIds?.[0] ? String(publicIds[0]) : undefined;

  upsertHistory(
    { file: filePath, tiktok_publish_id: publishId },
    {
      title: caption || probe.file,
      file: filePath,
      duration_sec: probe.duration_sec,
      tiktok_publish_id: publishId,
      tiktok_video_id: tiktokVideoId,
      tiktok_mode: mode,
    },
  );

  return {
    uploaded: String(finalStatus.status ?? "") !== "FAILED",
    mode,
    publish_id: publishId,
    tiktok_video_id: tiktokVideoId ?? null,
    status: finalStatus.status ?? null,
    fail_reason: finalStatus.fail_reason ?? null,
    chunks_uploaded: plan.total_chunk_count,
    file_size_mb: probe.size_mb,
    duration_sec: probe.duration_sec,
  };
}

export async function tiktokAnalytics(args: Record<string, unknown>) {
  const fields =
    "id,title,video_description,create_time,duration,view_count,like_count,comment_count,share_count,share_url,cover_image_url";
  const videoIds = Array.isArray(args.video_ids) ? args.video_ids.map(String) : [];
  let res: Record<string, unknown>;

  if (videoIds.length > 0) {
    res = await ttApiFetch(`https://open.tiktokapis.com/v2/video/query/?fields=${fields}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({ filters: { video_ids: videoIds } }),
    });
  } else {
    res = await ttApiFetch(`https://open.tiktokapis.com/v2/video/list/?fields=${fields}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        max_count: Math.max(1, Math.min(20, Number(args.limit ?? 20))),
        ...(args.cursor !== undefined ? { cursor: Number(args.cursor) } : {}),
      }),
    });
  }

  const data = (res.data as Record<string, unknown>) ?? {};
  const rawVideos = (data.videos as Array<Record<string, unknown>>) ?? [];
  const history = loadHistory();

  const videos = rawVideos.map((v) => {
    const id = String(v.id ?? "");
    const views = Number(v.view_count ?? 0);
    const likes = Number(v.like_count ?? 0);
    const comments = Number(v.comment_count ?? 0);
    const shares = Number(v.share_count ?? 0);

    const histEntry = history.find((h) => h.tiktok_video_id === id);
    const latestRetention = histEntry?.snapshots
      .filter((s) => s.platform === "tiktok" && (s.avg_view_duration_sec !== undefined || s.avg_view_percentage !== undefined))
      .slice(-1)[0];

    upsertHistory(
      { tiktok_video_id: id },
      {
        title: String(v.title || v.video_description || id).slice(0, 100),
        tiktok_video_id: id,
        duration_sec: Number(v.duration ?? 0),
      },
      { recorded_at: new Date().toISOString(), platform: "tiktok", views, likes, comments, shares },
    );

    return {
      video_id: id,
      title: String(v.title || v.video_description || ""),
      created_at: v.create_time ? new Date(Number(v.create_time) * 1000).toISOString() : null,
      duration_sec: Number(v.duration ?? 0),
      views,
      likes,
      comments,
      shares,
      like_rate_pct: views > 0 ? Number(((likes / views) * 100).toFixed(2)) : 0,
      comment_rate_pct: views > 0 ? Number(((comments / views) * 100).toFixed(2)) : 0,
      share_rate_pct: views > 0 ? Number(((shares / views) * 100).toFixed(2)) : 0,
      share_url: v.share_url ?? null,
      logged_studio_retention: latestRetention
        ? {
            avg_view_duration_sec: latestRetention.avg_view_duration_sec ?? null,
            avg_view_percentage: latestRetention.avg_view_percentage ?? null,
            hook_3s_hold_pct: latestRetention.hook_3s_hold_pct ?? null,
          }
        : null,
    };
  });

  videos.sort((a, b) => b.views - a.views);

  return {
    count: videos.length,
    has_more: Boolean(data.has_more),
    cursor: data.cursor ?? null,
    videos,
  };
}

export async function tiktokLogRetention(args: Record<string, unknown>) {
  const videoId = String(args.video_id ?? "").trim();
  if (!videoId) throw new Error("video_id is required");

  const views = Number(args.views ?? 0);
  const avgDur = args.avg_view_duration_sec !== undefined ? Number(args.avg_view_duration_sec) : undefined;
  const fullPct = args.full_video_watched_pct !== undefined ? Number(args.full_video_watched_pct) : undefined;
  const hook3s = args.hook_3s_hold_pct !== undefined ? Number(args.hook_3s_hold_pct) : undefined;

  let verdict = "NEEDS_MORE_DATA";
  if (views >= 200) {
    if (hook3s !== undefined && hook3s < 60) verdict = "HOOK_FAILURE";
    else if (fullPct !== undefined && fullPct >= 35) verdict = "VIRAL_CANDIDATE";
    else if (fullPct !== undefined && fullPct >= 20) verdict = "STRONG";
    else verdict = "MID_DROP_OFF";
  }

  const entry = upsertHistory(
    { tiktok_video_id: videoId },
    {
      title: typeof args.title === "string" && args.title ? args.title : videoId,
      tiktok_video_id: videoId,
      duration_sec: args.duration_sec !== undefined ? Number(args.duration_sec) : undefined,
    },
    {
      recorded_at: new Date().toISOString(),
      platform: "tiktok",
      views,
      avg_view_duration_sec: avgDur,
      avg_view_percentage: fullPct,
      hook_3s_hold_pct: hook3s,
      likes: args.likes !== undefined ? Number(args.likes) : undefined,
      comments: args.comments !== undefined ? Number(args.comments) : undefined,
      shares: args.shares !== undefined ? Number(args.shares) : undefined,
      verdict,
    },
  );

  return { logged: true, verdict, entry };
}

export const tiktokTools: StudioToolDef[] = [
  {
    name: "tiktok_auth",
    description: "Authenticate with TikTok OAuth v2 + PKCE for uploading videos (draft inbox or direct post) and reading TikTok statistics.",
    inputSchema: {
      type: "object",
      properties: {
        redirect_uri: { type: "string" },
        scopes: { type: "array", items: { type: "string" } },
        open_browser: { type: "boolean" },
        timeout_seconds: { type: "number" },
      },
    },
    handler: tiktokAuth,
  },
  {
    name: "tiktok_creator_info",
    description: "Query your TikTok account's posting permissions, allowed privacy levels, and maximum allowed video duration.",
    inputSchema: { type: "object", properties: {} },
    handler: tiktokCreatorInfo,
  },
  {
    name: "tiktok_upload",
    description: "Upload a finished vertical MP4 to TikTok via Content Posting API (mode='inbox' draft default, or mode='direct').",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        mode: { type: "string", enum: ["inbox", "direct"] },
        caption: { type: "string" },
        privacy_level: { type: "string", enum: ["SELF_ONLY", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "PUBLIC_TO_EVERYONE"] },
        video_cover_timestamp_ms: { type: "integer", description: "Thumbnail cover frame timestamp in milliseconds (mode='direct' only)." },
        brand_organic_toggle: { type: "boolean", description: "Commercial disclosure: promoting your own brand/business." },
        brand_content_toggle: { type: "boolean", description: "Commercial disclosure: paid partnership / branded content." },
        is_aigc: { type: "boolean" },
        disable_comment: { type: "boolean" },
        disable_duet: { type: "boolean" },
        disable_stitch: { type: "boolean" },
        poll_timeout_seconds: { type: "number" },
      },
      required: ["file"],
    },
    handler: tiktokUpload,
  },
  {
    name: "tiktok_analytics",
    description: "Fetch your TikTok videos and performance stats (views, likes, comments, shares, engagement rates) via TikTok Display API v2.",
    inputSchema: {
      type: "object",
      properties: {
        video_ids: { type: "array", items: { type: "string" } },
        limit: { type: "integer" },
        cursor: { type: "integer" },
      },
    },
    handler: tiktokAnalytics,
  },
  {
    name: "tiktok_log_retention",
    description: "Record TikTok Studio watch-time and full-watch % into studio history for cross-platform studio_review.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        title: { type: "string" },
        views: { type: "integer" },
        duration_sec: { type: "number" },
        avg_view_duration_sec: { type: "number" },
        full_video_watched_pct: { type: "number" },
        hook_3s_hold_pct: { type: "number" },
        likes: { type: "integer" },
        comments: { type: "integer" },
        shares: { type: "integer" },
      },
      required: ["video_id", "views"],
    },
    handler: tiktokLogRetention,
  },
];
