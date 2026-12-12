import fs from "node:fs";
import {
  findBinary,
  getEnv,
  historyFile,
  loadHistory,
  loadTokens,
  overlayBin,
  reloadDotEnv,
  tokensFile,
  type StudioToolDef,
  type ToolInfo,
} from "./config.js";
import { editorTools } from "./editor.js";
import { elevenLabsTools } from "./elevenlabs.js";
import { sfxTools } from "./sfx.js";
import { tiktokAnalytics, tiktokTools } from "./tiktok.js";
import { youtubeAnalytics, youtubeTools } from "./youtube.js";

async function studioStatus() {
  reloadDotEnv();
  const tokens = loadTokens();
  const history = loadHistory();
  const now = Date.now();

  return {
    binaries: {
      ffmpeg: findBinary("ffmpeg"),
      ffprobe: findBinary("ffprobe"),
      overlay: fs.existsSync(overlayBin) ? overlayBin : null,
    },
    elevenlabs: {
      api_key_configured: Boolean(getEnv("ELEVENLABS_API_KEY")),
      default_voice_id: getEnv("ELEVENLABS_VOICE_ID") ?? null,
      default_model_id: getEnv("ELEVENLABS_MODEL_ID") ?? "eleven_v4",
    },
    youtube: {
      client_configured: Boolean(getEnv("YOUTUBE_CLIENT_ID") && getEnv("YOUTUBE_CLIENT_SECRET")),
      authenticated: Boolean(tokens.youtube?.access_token),
      channel_title: tokens.youtube?.channel_title ?? null,
      channel_id: tokens.youtube?.channel_id ?? null,
      has_refresh_token: Boolean(tokens.youtube?.refresh_token),
      token_valid: Boolean(tokens.youtube && now < tokens.youtube.expires_at),
      scopes: tokens.youtube?.scope ? tokens.youtube.scope.split(" ").filter(Boolean) : [],
    },
    tiktok: {
      client_configured: Boolean(getEnv("TIKTOK_CLIENT_KEY") && getEnv("TIKTOK_CLIENT_SECRET")),
      redirect_uri: getEnv("TIKTOK_REDIRECT_URI") ?? "http://127.0.0.1:47892/tiktok/callback",
      authenticated: Boolean(tokens.tiktok?.access_token),
      username: tokens.tiktok?.username ?? null,
      display_name: tokens.tiktok?.display_name ?? null,
      has_refresh_token: Boolean(tokens.tiktok?.refresh_token),
      token_valid: Boolean(tokens.tiktok && now < tokens.tiktok.expires_at),
      scopes: tokens.tiktok?.scope ? tokens.tiktok.scope.split(",").filter(Boolean) : [],
    },
    storage: {
      tokens_file: tokensFile,
      history_file: historyFile,
      tracked_videos: history.length,
    },
  };
}

async function studioReview(args: Record<string, unknown>) {
  const refresh = Boolean(args.refresh ?? false);
  const errors: Record<string, string> = {};
  const tokens = loadTokens();

  if (refresh) {
    if (tokens.youtube?.access_token) {
      try {
        const trackedYtIds = loadHistory()
          .map((h) => h.youtube_video_id)
          .filter((x): x is string => Boolean(x))
          .slice(0, Number(args.limit ?? 10));
        if (trackedYtIds.length > 0) {
          for (const vid of trackedYtIds) await youtubeAnalytics({ video_id: vid });
        } else {
          await youtubeAnalytics({ limit: Number(args.limit ?? 10) });
        }
      } catch (e) {
        errors.youtube = e instanceof Error ? e.message : String(e);
      }
    }
    if (tokens.tiktok?.access_token) {
      try {
        await tiktokAnalytics({ limit: Number(args.limit ?? 20) });
      } catch (e) {
        errors.tiktok = e instanceof Error ? e.message : String(e);
      }
    }
  }

  const history = loadHistory();
  const rows = history.slice(0, Number(args.limit ?? 25)).map((h) => {
    const latestYt = h.snapshots.filter((s) => s.platform === "youtube").slice(-1)[0] ?? null;
    const latestTt = h.snapshots.filter((s) => s.platform === "tiktok").slice(-1)[0] ?? null;
    const totalViews = (latestYt?.views ?? 0) + (latestTt?.views ?? 0);
    return {
      id: h.id,
      title: h.title,
      hook_text: h.hook_text ?? null,
      duration_sec: h.duration_sec ?? null,
      total_views: totalViews,
      youtube: h.youtube_video_id
        ? {
            video_id: h.youtube_video_id,
            url: h.youtube_url ?? `https://www.youtube.com/shorts/${h.youtube_video_id}`,
            views: latestYt?.views ?? null,
            engaged_views: latestYt?.engaged_views ?? null,
            avg_view_percentage: latestYt?.avg_view_percentage ?? null,
            hook_3s_hold_pct: latestYt?.hook_3s_hold_pct ?? null,
            biggest_drop_sec: latestYt?.biggest_drop_sec ?? null,
            verdict: latestYt?.verdict ?? null,
          }
        : null,
      tiktok: h.tiktok_video_id || h.tiktok_publish_id
        ? {
            video_id: h.tiktok_video_id ?? null,
            publish_id: h.tiktok_publish_id ?? null,
            mode: h.tiktok_mode ?? null,
            views: latestTt?.views ?? null,
            likes: latestTt?.likes ?? null,
            comments: latestTt?.comments ?? null,
            shares: latestTt?.shares ?? null,
            avg_view_percentage: latestTt?.avg_view_percentage ?? null,
            hook_3s_hold_pct: latestTt?.hook_3s_hold_pct ?? null,
            verdict: latestTt?.verdict ?? null,
          }
        : null,
    };
  });

  rows.sort((a, b) => b.total_views - a.total_views);

  const verdicts = rows.flatMap((r) => [r.youtube?.verdict, r.tiktok?.verdict].filter(Boolean));
  return {
    summary: {
      total_tracked_videos: history.length,
      viral_candidates: verdicts.filter((v) => v === "VIRAL_CANDIDATE").length,
      strong: verdicts.filter((v) => v === "STRONG").length,
      hook_failures: verdicts.filter((v) => v === "HOOK_FAILURE").length,
      mid_drop_offs: verdicts.filter((v) => v === "MID_DROP_OFF").length,
    },
    videos: rows,
    ...(Object.keys(errors).length > 0 ? { refresh_errors: errors } : {}),
  };
}

const metaStudioTools: StudioToolDef[] = [
  {
    name: "studio_status",
    description: "Check readiness of Shorts Studio binaries (ffmpeg, ffprobe, studio-overlay), ElevenLabs API key, YouTube/TikTok OAuth connections, and history.",
    inputSchema: { type: "object", properties: {} },
    handler: studioStatus,
  },
  {
    name: "studio_review",
    description: "Review cross-platform YouTube Shorts & TikTok performance and retention verdicts. Pass refresh=true to pull fresh API metrics first.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: { type: "boolean" },
        limit: { type: "integer" },
      },
    },
    handler: studioReview,
  },
];

export const studioTools: StudioToolDef[] = [
  ...metaStudioTools,
  ...elevenLabsTools,
  ...sfxTools,
  ...editorTools,
  ...youtubeTools,
  ...tiktokTools,
];

const studioToolMap = new Map<string, StudioToolDef>(studioTools.map((t) => [t.name, t]));

export const studioToolInfos: ToolInfo[] = studioTools.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}));

export function hasStudioTool(name: string): boolean {
  return studioToolMap.has(name);
}

export async function callStudioTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const tool = studioToolMap.get(name);
  if (!tool) throw new Error(`Unknown studio tool: ${name}`);
  return tool.handler(args);
}
