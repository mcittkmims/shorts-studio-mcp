import fs from "node:fs";
import {
  getEnv,
  loadTokens,
  requireEnv,
  resolveFilePath,
  saveTokens,
  upsertHistory,
  type StudioToolDef,
  type YouTubeToken,
} from "./config.js";
import { probeMedia } from "./editor.js";
import { createPkce, openBrowser, startLoopbackCallback } from "./oauth.js";

const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
  "https://www.googleapis.com/auth/youtube.force-ssl",
  "https://www.googleapis.com/auth/yt-analytics.readonly",
];

function ytClientCreds() {
  const clientId = requireEnv(
    "YOUTUBE_CLIENT_ID",
    "Set YOUTUBE_CLIENT_ID in .env (Desktop OAuth 2.0 Client in Google Cloud Console with YouTube Data API v3 + YouTube Analytics API enabled).",
  );
  const clientSecret = requireEnv("YOUTUBE_CLIENT_SECRET", "Set YOUTUBE_CLIENT_SECRET in .env.");
  return { clientId, clientSecret };
}

async function exchangeGoogleToken(params: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(`Google OAuth token exchange failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

export async function getValidYouTubeAccessToken(): Promise<YouTubeToken> {
  const store = loadTokens();
  const tok = store.youtube;
  if (!tok?.access_token) {
    throw new Error("YouTube is not authenticated yet. Run youtube_auth first to sign in via Google OAuth.");
  }
  if (Date.now() < tok.expires_at - 60_000) return tok;
  if (!tok.refresh_token) {
    throw new Error("YouTube access token expired and no refresh_token is stored. Re-run youtube_auth.");
  }
  const { clientId, clientSecret } = ytClientCreds();
  const refreshed = await exchangeGoogleToken({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tok.refresh_token,
    grant_type: "refresh_token",
  });
  const updated: YouTubeToken = {
    ...tok,
    access_token: String(refreshed.access_token),
    expires_at: Date.now() + Number(refreshed.expires_in ?? 3600) * 1000,
    scope: refreshed.scope ? String(refreshed.scope) : tok.scope,
  };
  saveTokens({ ...store, youtube: updated });
  return updated;
}

async function ytApiFetch(url: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  const tok = await getValidYouTubeAccessToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`YouTube API ${res.status} on ${url}: ${JSON.stringify(json).slice(0, 600)}`);
  }
  return json;
}

export async function youtubeAuth(args: Record<string, unknown>) {
  const { clientId, clientSecret } = ytClientCreds();
  const redirectHint = (args.redirect_uri as string | undefined) ?? getEnv("YOUTUBE_REDIRECT_URI");
  const timeoutSec = Number(args.timeout_seconds ?? 180);
  const shouldOpen = args.open_browser !== false;

  const pkce = createPkce();
  const cb = await startLoopbackCallback(redirectHint, "/oauth2callback", "YouTube");

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", cb.redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", YOUTUBE_SCOPES.join(" "));
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");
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

  const tokenData = await exchangeGoogleToken({
    client_id: clientId,
    client_secret: clientSecret,
    code: callbackRes.code,
    code_verifier: pkce.verifier,
    redirect_uri: cb.redirectUri,
    grant_type: "authorization_code",
  });

  const store = loadTokens();
  const token: YouTubeToken = {
    access_token: String(tokenData.access_token),
    refresh_token: tokenData.refresh_token ? String(tokenData.refresh_token) : store.youtube?.refresh_token,
    expires_at: Date.now() + Number(tokenData.expires_in ?? 3600) * 1000,
    scope: tokenData.scope ? String(tokenData.scope) : YOUTUBE_SCOPES.join(" "),
    token_type: String(tokenData.token_type ?? "Bearer"),
  };
  saveTokens({ ...store, youtube: token });

  const ch = await ytApiFetch("https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true");
  const item = (ch.items as Array<Record<string, unknown>> | undefined)?.[0];
  const snippet = (item?.snippet as Record<string, unknown> | undefined) ?? {};
  const stats = (item?.statistics as Record<string, unknown> | undefined) ?? {};

  token.channel_id = item?.id ? String(item.id) : undefined;
  token.channel_title = snippet.title ? String(snippet.title) : undefined;
  saveTokens({ ...loadTokens(), youtube: token });

  return {
    authenticated: true,
    channel_id: token.channel_id ?? null,
    channel_title: token.channel_title ?? null,
    subscribers: stats.subscriberCount ? Number(stats.subscriberCount) : null,
    video_count: stats.videoCount ? Number(stats.videoCount) : null,
    has_refresh_token: Boolean(token.refresh_token),
    scopes: (token.scope ?? "").split(" ").filter(Boolean),
  };
}

export async function youtubeUploadShort(args: Record<string, unknown>) {
  const filePath = resolveFilePath(String(args.file ?? ""));
  const probe = await probeMedia(filePath);
  const warnings: string[] = [];
  if (probe.height <= probe.width) {
    warnings.push(`Video is ${probe.width}x${probe.height} (not vertical 9:16). YouTube may classify it as a standard video instead of a Short.`);
  }
  if (probe.duration_sec > 180) {
    warnings.push(`Video is ${probe.duration_sec}s (> 180s). YouTube Shorts must be 3 minutes or shorter (ideally 30-45s).`);
  }

  const rawTitle = String(args.title ?? "").trim();
  if (!rawTitle) throw new Error("title is required (max 100 characters)");
  const title = rawTitle.slice(0, 100);

  let description = String(args.description ?? "").trim();
  const appendShortsTag = args.append_shorts_tag !== false;
  if (appendShortsTag && !/#shorts\b/i.test(`${title} ${description}`)) {
    description = description ? `${description}\n\n#Shorts` : "#Shorts";
  }

  const tags = Array.isArray(args.tags) ? args.tags.map(String) : ["shorts", "gaming"];
  const privacy = String(args.privacy_status ?? "private");
  if (!["private", "unlisted", "public"].includes(privacy)) {
    throw new Error("privacy_status must be 'private', 'unlisted', or 'public'");
  }

  const statusObj: Record<string, unknown> = {
    privacyStatus: privacy,
    selfDeclaredMadeForKids: Boolean(args.made_for_kids ?? false),
  };
  if (typeof args.publish_at === "string" && args.publish_at) {
    statusObj.privacyStatus = "private";
    statusObj.publishAt = args.publish_at;
  }

  const metadata = {
    snippet: {
      title,
      description,
      tags,
      categoryId: String(args.category_id ?? "20"),
      defaultLanguage: typeof args.language === "string" ? args.language : "en",
    },
    status: statusObj,
  };

  const tok = await getValidYouTubeAccessToken();
  const fileBytes = fs.statSync(filePath).size;

  const initRes = await fetch(
    "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tok.access_token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(fileBytes),
        "X-Upload-Content-Type": "video/mp4",
      },
      body: JSON.stringify(metadata),
    },
  );
  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => "");
    throw new Error(`YouTube resumable upload init failed (${initRes.status}): ${errText.slice(0, 600)}`);
  }
  const uploadUrl = initRes.headers.get("location");
  if (!uploadUrl) throw new Error("YouTube did not return a resumable upload Location header");

  const CHUNK_SIZE = 8 * 1024 * 1024;
  const fd = fs.openSync(filePath, "r");
  let uploadedRes: Response | null = null;
  try {
    let offset = 0;
    while (offset < fileBytes) {
      const len = Math.min(CHUNK_SIZE, fileBytes - offset);
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      const end = offset + len - 1;
      const putRes = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Length": String(len),
          "Content-Type": "video/mp4",
          "Content-Range": `bytes ${offset}-${end}/${fileBytes}`,
        },
        body: buf,
      });
      if (putRes.status === 308) {
        offset += len;
        continue;
      }
      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => "");
        throw new Error(`YouTube chunk upload failed at byte ${offset} (${putRes.status}): ${errText.slice(0, 500)}`);
      }
      uploadedRes = putRes;
      break;
    }
  } finally {
    fs.closeSync(fd);
  }

  if (!uploadedRes) throw new Error("YouTube upload loop ended without a completion response");
  const video = (await uploadedRes.json()) as { id?: string };
  const videoId = String(video.id ?? "");
  const shortsUrl = `https://www.youtube.com/shorts/${videoId}`;

  upsertHistory(
    { file: filePath, youtube_video_id: videoId },
    {
      title,
      file: filePath,
      duration_sec: probe.duration_sec,
      youtube_video_id: videoId,
      youtube_url: shortsUrl,
    },
  );

  return {
    uploaded: true,
    video_id: videoId,
    shorts_url: shortsUrl,
    studio_url: `https://studio.youtube.com/video/${videoId}/analytics/tab-overview`,
    privacy_status: statusObj.privacyStatus,
    publish_at: statusObj.publishAt ?? null,
    file_size_mb: probe.size_mb,
    duration_sec: probe.duration_sec,
    warnings,
  };
}

function parseIsoDuration(iso: string): number {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

export function extractYouTubeVideoId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  if (/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtu.be") {
      const id = u.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) return id;
    }
    if (host.endsWith("youtube.com")) {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = /^\/(?:shorts|embed|live)\/([A-Za-z0-9_-]{11})(?:\/|$)/.exec(u.pathname);
      if (m) return m[1];
    }
  } catch {
    // Not a URL; fall through and return trimmed value as-is for API validation.
  }
  return trimmed;
}

export async function youtubePostComment(args: Record<string, unknown>) {
  const text = String(args.text ?? "").trim();
  if (!text) throw new Error("text is required (cannot be empty)");
  if (text.length > 10_000) throw new Error("text exceeds YouTube's 10,000-character comment limit");

  const parentId = typeof args.parent_id === "string" ? args.parent_id.trim() : "";
  const rawVideoId = typeof args.video_id === "string" ? args.video_id.trim() : "";
  const videoId = rawVideoId ? extractYouTubeVideoId(rawVideoId) : "";

  if (!parentId && !videoId) {
    throw new Error("Either video_id (for a top-level comment) or parent_id (for a reply) is required");
  }

  const tok = await getValidYouTubeAccessToken();
  const grantedScopes = (tok.scope ?? "").split(/\s+/).filter(Boolean);
  const hasCommentScope =
    grantedScopes.length === 0 ||
    grantedScopes.includes("https://www.googleapis.com/auth/youtube.force-ssl") ||
    grantedScopes.includes("https://www.googleapis.com/auth/youtube");
  if (!hasCommentScope) {
    throw new Error(
      "YouTube OAuth token is missing the 'https://www.googleapis.com/auth/youtube.force-ssl' scope required to post comments. Re-run youtube_auth to grant comment permissions.",
    );
  }

  if (parentId) {
    const res = await ytApiFetch("https://www.googleapis.com/youtube/v3/comments?part=snippet", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        snippet: {
          parentId,
          textOriginal: text,
        },
      }),
    });
    const snippet = (res.snippet as Record<string, unknown> | undefined) ?? {};
    const commentId = String(res.id ?? "");
    return {
      posted: true,
      kind: "reply" as const,
      comment_id: commentId,
      thread_id: parentId,
      video_id: videoId || null,
      parent_id: parentId,
      author: snippet.authorDisplayName ? String(snippet.authorDisplayName) : null,
      text: snippet.textOriginal ? String(snippet.textOriginal) : text,
      published_at: snippet.publishedAt ? String(snippet.publishedAt) : null,
      comment_url: videoId && commentId ? `https://www.youtube.com/watch?v=${videoId}&lc=${commentId}` : null,
      pin_note: "YouTube Data API v3 does not provide a pin endpoint; pin comments in the YouTube UI once Advanced Features are unlocked.",
    };
  }

  const res = await ytApiFetch("https://www.googleapis.com/youtube/v3/commentThreads?part=snippet", {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({
      snippet: {
        videoId,
        topLevelComment: {
          snippet: {
            textOriginal: text,
          },
        },
      },
    }),
  });

  const threadSnippet = (res.snippet as Record<string, unknown> | undefined) ?? {};
  const topLevel = (threadSnippet.topLevelComment as Record<string, unknown> | undefined) ?? {};
  const commentSnippet = (topLevel.snippet as Record<string, unknown> | undefined) ?? {};
  const threadId = String(res.id ?? "");
  const commentId = String(topLevel.id ?? threadId);
  const commentUrl = commentId
    ? `https://www.youtube.com/watch?v=${videoId}&lc=${commentId}`
    : `https://www.youtube.com/shorts/${videoId}`;
  const pinRequested = Boolean(args.pin ?? false);

  upsertHistory(
    { youtube_video_id: videoId },
    {
      youtube_video_id: videoId,
      youtube_url: `https://www.youtube.com/shorts/${videoId}`,
      youtube_comment_id: commentId || undefined,
      youtube_comment_url: commentUrl,
      youtube_comment_pinned: false,
    },
  );

  return {
    posted: true,
    kind: "top_level" as const,
    comment_id: commentId,
    thread_id: threadId,
    video_id: videoId,
    parent_id: null,
    author: commentSnippet.authorDisplayName ? String(commentSnippet.authorDisplayName) : null,
    text: commentSnippet.textOriginal ? String(commentSnippet.textOriginal) : text,
    published_at: commentSnippet.publishedAt ? String(commentSnippet.publishedAt) : null,
    comment_url: commentUrl,
    pin_requested: pinRequested,
    pin_status: pinRequested ? "browser_action_required" : "not_requested",
    pin_action: pinRequested
      ? {
          url: commentUrl,
          steps: "Open url in a signed-in YouTube browser session, click ⋮ on the highlighted comment -> Pin -> Pin (requires YouTube Advanced Features).",
        }
      : null,
    pin_note: "YouTube Data API v3 does not expose a comment-pinning endpoint; when pin=true, follow pin_action in the browser once Advanced Features are unlocked.",
  };
}

export async function youtubeListVideos(args: Record<string, unknown>) {
  const limit = Math.max(1, Math.min(50, Number(args.limit ?? 15)));
  const ch = await ytApiFetch("https://www.googleapis.com/youtube/v3/channels?part=contentDetails,snippet&mine=true");
  const item = (ch.items as Array<Record<string, unknown>> | undefined)?.[0];
  const uploadsId = ((item?.contentDetails as Record<string, unknown>)?.relatedPlaylists as Record<string, unknown>)
    ?.uploads as string | undefined;
  if (!uploadsId) return { channel: (item?.snippet as Record<string, unknown>)?.title ?? null, videos: [] };

  const pl = await ytApiFetch(
    `https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&playlistId=${encodeURIComponent(uploadsId)}&maxResults=${limit}`,
  );
  const ids = ((pl.items as Array<Record<string, unknown>> | undefined) ?? [])
    .map((x) => (x.contentDetails as Record<string, unknown>)?.videoId)
    .filter(Boolean)
    .map(String);
  if (ids.length === 0) return { videos: [] };

  const vids = await ytApiFetch(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics,status&id=${encodeURIComponent(ids.join(","))}`,
  );
  const rows = ((vids.items as Array<Record<string, unknown>> | undefined) ?? []).map((v) => {
    const sn = (v.snippet as Record<string, unknown>) ?? {};
    const st = (v.statistics as Record<string, unknown>) ?? {};
    const cd = (v.contentDetails as Record<string, unknown>) ?? {};
    const status = (v.status as Record<string, unknown>) ?? {};
    return {
      video_id: String(v.id ?? ""),
      title: String(sn.title ?? ""),
      published_at: String(sn.publishedAt ?? ""),
      privacy: String(status.privacyStatus ?? ""),
      duration_sec: parseIsoDuration(String(cd.duration ?? "")),
      views: Number(st.viewCount ?? 0),
      likes: Number(st.likeCount ?? 0),
      comments: Number(st.commentCount ?? 0),
      shorts_url: `https://www.youtube.com/shorts/${v.id}`,
    };
  });
  return { count: rows.length, videos: rows };
}

export type RetentionPoint = {
  ratio: number;
  second: number;
  watch_pct: number;
  relative_pct: number | null;
};

export type RetentionDiagnosis = {
  hook_3s_hold_pct: number | null;
  mid_retention_pct: number | null;
  completion_pct: number | null;
  engaged_view_ratio_pct: number | null;
  biggest_drop: { from_sec: number; to_sec: number; drop_pct: number } | null;
  rewatch_spikes: Array<{ at_sec: number; jump_pct: number }>;
  verdict: "VIRAL_CANDIDATE" | "STRONG" | "HOOK_FAILURE" | "MID_DROP_OFF" | "NEEDS_MORE_DATA";
  recommendations: string[];
  curve_sampled: RetentionPoint[];
};

export function analyzeYouTubeRetention(params: {
  durationSec: number;
  views: number;
  engagedViews?: number;
  avgViewPercentage?: number;
  rows: Array<[number, number, number?]>;
}): RetentionDiagnosis {
  const { durationSec, views, engagedViews, avgViewPercentage, rows } = params;
  const sorted = [...rows].sort((a, b) => a[0] - b[0]);
  const points: RetentionPoint[] = sorted.map(([ratio, watchRatio, rel]) => ({
    ratio: Number(ratio.toFixed(3)),
    second: Number((ratio * durationSec).toFixed(1)),
    watch_pct: Number((watchRatio * 100).toFixed(1)),
    relative_pct: rel !== undefined && rel !== null ? Number((rel * 100).toFixed(1)) : null,
  }));

  const atSecond = (sec: number): number | null => {
    if (points.length === 0 || durationSec <= 0) return null;
    const targetRatio = Math.min(1, Math.max(0, sec / durationSec));
    let best = points[0];
    let bestDist = Math.abs(points[0].ratio - targetRatio);
    for (const p of points) {
      const d = Math.abs(p.ratio - targetRatio);
      if (d < bestDist) {
        best = p;
        bestDist = d;
      }
    }
    return best.watch_pct;
  };

  const hook3s = atSecond(Math.min(3, durationSec * 0.15));
  const midPct = atSecond(durationSec * 0.5);
  const endPct = points.length > 0 ? points[points.length - 1].watch_pct : null;
  const engagedRatio =
    engagedViews !== undefined && views > 0 ? Number(((engagedViews / views) * 100).toFixed(1)) : null;

  let biggestDrop: { from_sec: number; to_sec: number; drop_pct: number } | null = null;
  const spikes: Array<{ at_sec: number; jump_pct: number }> = [];
  for (let i = 1; i < points.length; i++) {
    const delta = points[i].watch_pct - points[i - 1].watch_pct;
    if (delta < 0) {
      const drop = Number((-delta).toFixed(1));
      if (!biggestDrop || drop > biggestDrop.drop_pct) {
        biggestDrop = { from_sec: points[i - 1].second, to_sec: points[i].second, drop_pct: drop };
      }
    } else if (delta >= 2.0) {
      spikes.push({ at_sec: points[i].second, jump_pct: Number(delta.toFixed(1)) });
    }
  }

  const recs: string[] = [];
  let verdict: RetentionDiagnosis["verdict"] = "NEEDS_MORE_DATA";
  const completion = avgViewPercentage ?? endPct ?? 0;

  if (views < 100 && points.length === 0) {
    verdict = "NEEDS_MORE_DATA";
    recs.push("Too few views or YouTube Analytics hasn't processed retention yet (Analytics typically lags 24-48h).");
  } else if ((hook3s !== null && hook3s < 65) || (engagedRatio !== null && engagedRatio < 45)) {
    verdict = "HOOK_FAILURE";
    recs.push(
      `Viewers swiped in the first 3 seconds (3s hold: ${hook3s ?? "?"}%, engaged/view: ${engagedRatio ?? "?"}%). Start mid-action with a tighter micro zoom and punchier 5-word hook headline.`,
    );
  } else if (completion >= 80 && (hook3s === null || hook3s >= 78)) {
    verdict = "VIRAL_CANDIDATE";
    recs.push("Elite hook and completion rate. Double down on this format or create a standalone sequel referencing this winner.");
  } else if (midPct !== null && hook3s !== null && hook3s - midPct > 30) {
    verdict = "MID_DROP_OFF";
    recs.push(
      `Strong hook (${hook3s}%) but heavy mid-video drop to ${midPct}%` +
        (biggestDrop ? ` (steepest cliff at ${biggestDrop.from_sec}s-${biggestDrop.to_sec}s: -${biggestDrop.drop_pct}%). Tighten pacing or inject the twist earlier.` : "."),
    );
  } else if (completion >= 60) {
    verdict = "STRONG";
    recs.push("Healthy retention above the 60% Shorts target. Trim any dead air at the end to push average view percentage past 90%+ via rewatches.");
  } else {
    verdict = "MID_DROP_OFF";
    recs.push(`Completion (${completion.toFixed(1)}%) is below the 60% Shorts target. Shorten runtime toward 35-40s and alternate zoom scales every 2-3s.`);
  }

  if (spikes.length > 0) {
    recs.push(`Rewatch spike detected near ${spikes[0].at_sec}s (+${spikes[0].jump_pct}%) — study what happened on screen there and reuse that beat.`);
  }

  const step = Math.max(1, Math.floor(points.length / 20));
  const sampled = points.filter((_, idx) => idx % step === 0 || idx === points.length - 1);

  return {
    hook_3s_hold_pct: hook3s,
    mid_retention_pct: midPct,
    completion_pct: endPct,
    engaged_view_ratio_pct: engagedRatio,
    biggest_drop: biggestDrop,
    rewatch_spikes: spikes.slice(0, 5),
    verdict,
    recommendations: recs,
    curve_sampled: sampled,
  };
}

export async function youtubeAnalytics(args: Record<string, unknown>) {
  const videoId = typeof args.video_id === "string" ? args.video_id.trim() : "";
  const endDate = typeof args.end_date === "string" && args.end_date ? args.end_date : new Date().toISOString().slice(0, 10);
  const defaultStart = new Date(Date.now() - 28 * 86400 * 1000).toISOString().slice(0, 10);
  const startDate = typeof args.start_date === "string" && args.start_date ? args.start_date : defaultStart;

  const queryAnalytics = async (params: Record<string, string>) => {
    const u = new URL("https://youtubeanalytics.googleapis.com/v2/reports");
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return ytApiFetch(u.toString());
  };

  if (!videoId) {
    const baseMetrics = "views,engagedViews,averageViewDuration,averageViewPercentage,estimatedMinutesWatched,likes,comments,shares,subscribersGained";
    let report: Record<string, unknown>;
    try {
      report = await queryAnalytics({
        ids: "channel==MINE",
        startDate,
        endDate,
        dimensions: "video",
        metrics: baseMetrics,
        sort: "-views",
        maxResults: String(Number(args.limit ?? 20)),
      });
    } catch {
      report = await queryAnalytics({
        ids: "channel==MINE",
        startDate,
        endDate,
        dimensions: "video",
        metrics: "views,averageViewDuration,averageViewPercentage,estimatedMinutesWatched,likes,comments,shares,subscribersGained",
        sort: "-views",
        maxResults: String(Number(args.limit ?? 20)),
      });
    }
    const headers = ((report.columnHeaders as Array<{ name: string }>) ?? []).map((h) => h.name);
    const rows = ((report.rows as Array<Array<unknown>>) ?? []).map((r) => {
      const obj: Record<string, unknown> = {};
      headers.forEach((h, i) => {
        obj[h] = r[i];
      });
      return obj;
    });
    return { scope: "channel_videos", start_date: startDate, end_date: endDate, count: rows.length, videos: rows };
  }

  const metaRes = await ytApiFetch(
    `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails,statistics&id=${encodeURIComponent(videoId)}`,
  );
  const metaItem = (metaRes.items as Array<Record<string, unknown>> | undefined)?.[0];
  const snippet = (metaItem?.snippet as Record<string, unknown>) ?? {};
  const cd = (metaItem?.contentDetails as Record<string, unknown>) ?? {};
  const liveStats = (metaItem?.statistics as Record<string, unknown>) ?? {};
  const durationSec = parseIsoDuration(String(cd.duration ?? "")) || 40;
  const publishedDate = typeof snippet.publishedAt === "string" ? snippet.publishedAt.slice(0, 10) : startDate;
  const queryStart = typeof args.start_date === "string" && args.start_date ? args.start_date : publishedDate;

  let summaryReport: Record<string, unknown>;
  try {
    summaryReport = await queryAnalytics({
      ids: "channel==MINE",
      startDate: queryStart,
      endDate,
      filters: `video==${videoId}`,
      metrics: "views,engagedViews,averageViewDuration,averageViewPercentage,estimatedMinutesWatched,likes,comments,shares,subscribersGained",
    });
  } catch {
    summaryReport = await queryAnalytics({
      ids: "channel==MINE",
      startDate: queryStart,
      endDate,
      filters: `video==${videoId}`,
      metrics: "views,averageViewDuration,averageViewPercentage,estimatedMinutesWatched,likes,comments,shares,subscribersGained",
    });
  }

  const sHeaders = ((summaryReport.columnHeaders as Array<{ name: string }>) ?? []).map((h) => h.name);
  const sRow = ((summaryReport.rows as Array<Array<number>>) ?? [])[0] ?? [];
  const metrics: Record<string, number> = {};
  sHeaders.forEach((h, i) => {
    metrics[h] = Number(sRow[i] ?? 0);
  });

  let curveRows: Array<[number, number, number?]> = [];
  try {
    const retReport = await queryAnalytics({
      ids: "channel==MINE",
      startDate: queryStart,
      endDate,
      dimensions: "elapsedVideoTimeRatio",
      metrics: "audienceWatchRatio,relativeRetentionPerformance",
      filters: `video==${videoId}`,
    });
    curveRows = (retReport.rows as Array<[number, number, number?]>) ?? [];
  } catch {
    curveRows = [];
  }

  const views = metrics.views || Number(liveStats.viewCount ?? 0);
  const diagnosis = analyzeYouTubeRetention({
    durationSec,
    views,
    engagedViews: metrics.engagedViews,
    avgViewPercentage: metrics.averageViewPercentage,
    rows: curveRows,
  });

  upsertHistory(
    { youtube_video_id: videoId },
    {
      title: String(snippet.title ?? videoId),
      youtube_video_id: videoId,
      youtube_url: `https://www.youtube.com/shorts/${videoId}`,
      duration_sec: durationSec,
    },
    {
      recorded_at: new Date().toISOString(),
      platform: "youtube",
      views,
      engaged_views: metrics.engagedViews,
      avg_view_duration_sec: metrics.averageViewDuration,
      avg_view_percentage: metrics.averageViewPercentage,
      hook_3s_hold_pct: diagnosis.hook_3s_hold_pct ?? undefined,
      likes: metrics.likes || Number(liveStats.likeCount ?? 0),
      comments: metrics.comments || Number(liveStats.commentCount ?? 0),
      shares: metrics.shares,
      subscribers_gained: metrics.subscribersGained,
      biggest_drop_sec: diagnosis.biggest_drop?.from_sec,
      verdict: diagnosis.verdict,
    },
  );

  return {
    video_id: videoId,
    title: String(snippet.title ?? ""),
    published_at: snippet.publishedAt ?? null,
    duration_sec: durationSec,
    date_range: { start_date: queryStart, end_date: endDate },
    metrics: {
      views,
      engaged_views: metrics.engagedViews ?? null,
      average_view_duration_sec: metrics.averageViewDuration ?? null,
      average_view_percentage: metrics.averageViewPercentage ?? null,
      estimated_minutes_watched: metrics.estimatedMinutesWatched ?? null,
      likes: metrics.likes || Number(liveStats.likeCount ?? 0),
      comments: metrics.comments || Number(liveStats.commentCount ?? 0),
      shares: metrics.shares ?? null,
      subscribers_gained: metrics.subscribersGained ?? null,
    },
    retention: diagnosis,
  };
}

export const youtubeTools: StudioToolDef[] = [
  {
    name: "youtube_auth",
    description: "Authenticate with Google OAuth 2.0 + PKCE for uploading YouTube Shorts, posting comments, and reading YouTube Analytics retention curves.",
    inputSchema: {
      type: "object",
      properties: {
        redirect_uri: { type: "string" },
        open_browser: { type: "boolean" },
        timeout_seconds: { type: "number" },
      },
    },
    handler: youtubeAuth,
  },
  {
    name: "youtube_upload_short",
    description: "Upload a finished vertical MP4 to YouTube Shorts via resumable upload (defaults safely to privacy_status='private').",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
        title: { type: "string" },
        description: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        privacy_status: { type: "string", enum: ["private", "unlisted", "public"] },
        publish_at: { type: "string" },
        category_id: { type: "string" },
        made_for_kids: { type: "boolean" },
        append_shorts_tag: { type: "boolean" },
      },
      required: ["file", "title"],
    },
    handler: youtubeUploadShort,
  },
  {
    name: "youtube_post_comment",
    description: "Post a top-level comment on a YouTube video/Short (pass video_id + text) or reply to an existing comment (pass parent_id + text). Pass pin=true to return a direct pin_action permalink for browser pinning (YouTube Data API v3 has no pin endpoint). Requires youtube.force-ssl OAuth scope.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string", description: "YouTube video ID or Shorts/watch URL (required for top-level comments)." },
        parent_id: { type: "string", description: "Parent comment ID (pass instead of video_id to post a reply)." },
        text: { type: "string", description: "Comment text (1–10,000 characters)." },
        pin: { type: "boolean", description: "Request pinning follow-up metadata (returns pin_action.url for browser pinning once YouTube Advanced Features are unlocked)." },
      },
      required: ["text"],
    },
    handler: youtubePostComment,
  },
  {
    name: "youtube_list_videos",
    description: "List recently uploaded videos/Shorts on the connected YouTube channel with live view, like, and comment counts.",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer" } },
    },
    handler: youtubeListVideos,
  },
  {
    name: "youtube_analytics",
    description: "Review YouTube Shorts statistics and exact second-by-second audience retention curves with automated drop-off diagnostics.",
    inputSchema: {
      type: "object",
      properties: {
        video_id: { type: "string" },
        start_date: { type: "string" },
        end_date: { type: "string" },
        limit: { type: "integer" },
      },
    },
    handler: youtubeAnalytics,
  },
];
