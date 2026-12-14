import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ToolInfo = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type StudioToolDef = ToolInfo & {
  handler: (args: Record<string, unknown>) => Promise<unknown>;
};

const __dir = path.dirname(fileURLToPath(import.meta.url));
// dist/config.js -> repo root is 1 level up
export const repoRoot = path.resolve(__dir, "..");
export const outDir = process.env.SHORTS_STUDIO_OUT ?? path.join(repoRoot, "out");
export const audioDir = path.join(outDir, "audio");
export const sfxDir = path.join(outDir, "sfx");
export const editsDir = path.join(outDir, "edits");
export const framesDir = path.join(outDir, "frames");
export const overlayBin = process.env.SHORTS_STUDIO_OVERLAY ?? path.join(repoRoot, "native", "studio-overlay");

export const studioConfigDir =
  process.env.SHORTS_STUDIO_CONFIG_DIR ?? path.join(os.homedir(), ".config", "shorts-studio");
export const tokensFile = path.join(studioConfigDir, "tokens.json");
export const historyFile = path.join(studioConfigDir, "history.json");

let cachedDotEnv: Record<string, string> | null = null;

function parseDotEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function reloadDotEnv(): Record<string, string> {
  const merged = {
    ...parseDotEnvFile(path.join(repoRoot, ".env")),
    ...parseDotEnvFile(path.join(repoRoot, ".env.local")),
  };
  cachedDotEnv = merged;
  return merged;
}

export function getEnv(key: string): string | undefined {
  const direct = process.env[key];
  if (direct !== undefined && direct !== "") return direct;
  if (!cachedDotEnv) reloadDotEnv();
  const fromFile = cachedDotEnv?.[key];
  return fromFile !== undefined && fromFile !== "" ? fromFile : undefined;
}

export function requireEnv(key: string, hint: string): string {
  const v = getEnv(key);
  if (!v) throw new Error(`Missing ${key}. ${hint}`);
  return v;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

export function safeSlug(name: string | undefined, fallbackPrefix: string): string {
  const base = (name?.trim() || `${fallbackPrefix}_${new Date().toISOString().replace(/[:.]/g, "-")}`)
    .replace(/[^\w.-]/g, "_")
    .replace(/_+/g, "_");
  return base || `${fallbackPrefix}_${Date.now()}`;
}

export type YouTubeToken = {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  scope?: string;
  token_type?: string;
  channel_id?: string;
  channel_title?: string;
};

export type TikTokToken = {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  refresh_expires_at?: number;
  open_id?: string;
  scope?: string;
  display_name?: string;
  username?: string;
};

export type TokenStore = {
  youtube?: YouTubeToken;
  tiktok?: TikTokToken;
};

export function loadTokens(): TokenStore {
  try {
    if (!fs.existsSync(tokensFile)) return {};
    return JSON.parse(fs.readFileSync(tokensFile, "utf8")) as TokenStore;
  } catch {
    return {};
  }
}

export function saveTokens(tokens: TokenStore): void {
  fs.mkdirSync(studioConfigDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokensFile, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  try {
    fs.chmodSync(tokensFile, 0o600);
  } catch { /* ignore on non-posix */ }
}

export type RetentionSnapshot = {
  recorded_at: string;
  platform: "youtube" | "tiktok";
  views: number;
  engaged_views?: number;
  avg_view_duration_sec?: number;
  avg_view_percentage?: number;
  hook_3s_hold_pct?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  subscribers_gained?: number;
  biggest_drop_sec?: number;
  verdict?: string;
};

export type VideoHistoryEntry = {
  id: string;
  title: string;
  created_at: string;
  file?: string;
  duration_sec?: number;
  script?: string;
  hook_text?: string;
  youtube_video_id?: string;
  youtube_url?: string;
  youtube_comment_id?: string;
  youtube_comment_url?: string;
  youtube_comment_pinned?: boolean;
  tiktok_publish_id?: string;
  tiktok_video_id?: string;
  tiktok_mode?: string;
  notes?: string;
  snapshots: RetentionSnapshot[];
};

export function loadHistory(): VideoHistoryEntry[] {
  try {
    if (!fs.existsSync(historyFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(historyFile, "utf8"));
    return Array.isArray(parsed) ? (parsed as VideoHistoryEntry[]) : [];
  } catch {
    return [];
  }
}

export function saveHistory(entries: VideoHistoryEntry[]): void {
  fs.mkdirSync(studioConfigDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(historyFile, JSON.stringify(entries, null, 2), { mode: 0o600 });
}

export function upsertHistory(
  match: { id?: string; file?: string; youtube_video_id?: string; tiktok_video_id?: string; tiktok_publish_id?: string },
  patch: Partial<VideoHistoryEntry>,
  newSnapshot?: RetentionSnapshot,
): VideoHistoryEntry {
  const entries = loadHistory();
  let found = entries.find(
    (e) =>
      (match.id && e.id === match.id) ||
      (match.youtube_video_id && e.youtube_video_id === match.youtube_video_id) ||
      (match.tiktok_video_id && e.tiktok_video_id === match.tiktok_video_id) ||
      (match.tiktok_publish_id && e.tiktok_publish_id === match.tiktok_publish_id) ||
      (match.file && e.file === match.file),
  );
  if (!found) {
    found = {
      id: match.id ?? `vid_${Date.now()}`,
      title: patch.title ?? "Untitled Short",
      created_at: new Date().toISOString(),
      snapshots: [],
      ...patch,
    };
    entries.unshift(found);
  } else {
    Object.assign(found, patch);
  }
  if (newSnapshot) found.snapshots.push(newSnapshot);
  saveHistory(entries);
  return found;
}

export function findBinary(name: string): string | null {
  const commonDirs = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
  for (const dir of commonDirs) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    return execFileSync("/usr/bin/which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export function resolveFilePath(p: string): string {
  if (path.isAbsolute(p)) return p;
  const fromCwd = path.resolve(process.cwd(), p);
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromRoot = path.resolve(repoRoot, p);
  if (fs.existsSync(fromRoot)) return fromRoot;
  const fromOut = path.resolve(outDir, p);
  if (fs.existsSync(fromOut)) return fromOut;
  return fromRoot;
}
