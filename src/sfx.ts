import fs from "node:fs";
import path from "node:path";
import { ensureDir, getEnv, outDir, safeSlug, type StudioToolDef } from "./config.js";

export const sfxLibDir = path.join(outDir, "sfx_lib");

type SfxResult = {
  id: string;
  source: "lotsofsounds" | "freesound" | "local";
  name: string;
  description: string;
  duration_sec: number | null;
  tags: string[];
  license: string;
  download_url?: string;
  file?: string;
};

async function searchLotsOfSounds(query: string, limit: number): Promise<SfxResult[]> {
  const apiKey = getEnv("LOTSOFSOUNDS_API_KEY");
  const base = "https://api.lotsofsounds.com";
  const url = apiKey
    ? `${base}/api/v1/sounds?q=${encodeURIComponent(query)}&limit=${Math.min(limit, 50)}`
    : `${base}/api/v1/sounds/sample?q=${encodeURIComponent(query)}&limit=${Math.min(limit, 12)}`;

  const res = await fetch(url, {
    headers: apiKey ? { "x-api-key": apiKey } : {},
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Lots of Sounds API ${res.status}: ${txt.slice(0, 300)}`);
  }
  const payload = (await res.json()) as {
    data?: Array<{
      id: string;
      name: string;
      description?: string;
      tags?: string[];
      duration?: number;
      stream_url?: string;
      download_url?: string;
    }>;
  };
  return (payload.data ?? []).map((item) => {
    const rel = item.download_url ?? item.stream_url ?? "";
    const fullUrl = rel.startsWith("http") ? rel : rel ? `${base}${rel}` : undefined;
    return {
      id: item.id,
      source: "lotsofsounds",
      name: item.name,
      description: item.description ?? "",
      duration_sec: item.duration !== undefined ? Number(Number(item.duration).toFixed(2)) : null,
      tags: item.tags ?? [],
      license: "CC0 1.0 Public Domain",
      download_url: fullUrl,
    };
  });
}

async function searchFreesound(query: string, limit: number, maxDuration?: number): Promise<SfxResult[]> {
  const token = getEnv("FREESOUND_API_KEY");
  if (!token) {
    throw new Error("FREESOUND_API_KEY is not set in .env (get a free key at https://freesound.org/apiv2/apply/). Or omit source to use CC0 Lots of Sounds with no key.");
  }
  const filters = ['license:"Creative Commons 0"'];
  if (maxDuration && maxDuration > 0) filters.push(`duration:[0.05 TO ${maxDuration}]`);
  const u = new URL("https://freesound.org/apiv2/search/text/");
  u.searchParams.set("query", query);
  u.searchParams.set("filter", filters.join(" "));
  u.searchParams.set("fields", "id,name,description,tags,duration,license,previews");
  u.searchParams.set("page_size", String(Math.min(limit, 30)));
  u.searchParams.set("token", token);

  const res = await fetch(u.toString());
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`Freesound API ${res.status}: ${txt.slice(0, 300)}`);
  }
  const payload = (await res.json()) as {
    results?: Array<{
      id: number;
      name: string;
      description?: string;
      tags?: string[];
      duration?: number;
      license?: string;
      previews?: Record<string, string>;
    }>;
  };
  return (payload.results ?? []).map((r) => ({
    id: `freesound-${r.id}`,
    source: "freesound",
    name: r.name,
    description: (r.description ?? "").slice(0, 180),
    duration_sec: r.duration !== undefined ? Number(Number(r.duration).toFixed(2)) : null,
    tags: r.tags ?? [],
    license: r.license ?? "CC0",
    download_url: r.previews?.["preview-hq-mp3"] ?? r.previews?.["preview-lq-mp3"],
  }));
}

function searchLocal(query: string): SfxResult[] {
  if (!fs.existsSync(sfxLibDir)) return [];
  const q = query.toLowerCase().trim();
  const files = fs.readdirSync(sfxLibDir).filter((f) => /\.(mp3|wav|ogg|m4a|flac)$/i.test(f));
  return files
    .filter((f) => !q || f.toLowerCase().includes(q))
    .map((f) => ({
      id: path.basename(f, path.extname(f)),
      source: "local",
      name: f,
      description: "Local cached SFX",
      duration_sec: null,
      tags: [],
      license: "Local",
      file: path.join(sfxLibDir, f),
    }));
}

export async function sfxSearch(args: Record<string, unknown>) {
  const query = String(args.query ?? "").trim();
  const limit = Number(args.limit ?? 8);
  const maxDur = args.max_duration !== undefined ? Number(args.max_duration) : undefined;
  const source = String(args.source ?? (getEnv("FREESOUND_API_KEY") ? "freesound" : "lotsofsounds"));

  let results: SfxResult[] = [];
  if (source === "local") {
    results = searchLocal(query);
  } else if (source === "freesound") {
    results = await searchFreesound(query, limit, maxDur);
  } else {
    results = await searchLotsOfSounds(query, limit);
    if (maxDur && maxDur > 0) {
      results = results.filter((r) => r.duration_sec === null || r.duration_sec <= maxDur);
    }
  }
  return { source, query, count: results.length, results };
}

export async function sfxDownload(args: Record<string, unknown>) {
  const url = String(args.url ?? "").trim();
  const id = String(args.id ?? "").trim();
  const name = safeSlug((args.name as string | undefined) ?? id, "sfx");

  let targetUrl = url;
  if (!targetUrl && id) {
    if (id.startsWith("fs-")) {
      const apiKey = getEnv("LOTSOFSOUNDS_API_KEY");
      targetUrl = apiKey
        ? `https://api.lotsofsounds.com/api/v1/sounds/${encodeURIComponent(id)}/download`
        : `https://api.lotsofsounds.com/api/v1/sounds/sample/${encodeURIComponent(id)}/stream`;
    } else {
      throw new Error("Provide either url (from sfx_search download_url) or a Lots of Sounds id like 'fs-107589'.");
    }
  }
  if (!targetUrl) throw new Error("url or id is required");

  const headers: Record<string, string> = {};
  if (targetUrl.includes("api.lotsofsounds.com") && getEnv("LOTSOFSOUNDS_API_KEY")) {
    headers["x-api-key"] = getEnv("LOTSOFSOUNDS_API_KEY")!;
  }

  let res = await fetch(targetUrl, { headers, redirect: "follow" });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`SFX download failed (${res.status}) from ${targetUrl}: ${txt.slice(0, 300)}`);
  }

  // Lots of Sounds /stream may return JSON with a presigned URL or direct audio bytes
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("application/json")) {
    const j = (await res.json()) as Record<string, unknown>;
    const dataObj = (j.data as Record<string, unknown> | undefined) ?? {};
    const nextUrl = String(
      j.url ?? j.stream_url ?? j.download_url ?? dataObj.download_url ?? dataObj.stream_url ?? dataObj.url ?? "",
    );
    if (!nextUrl) throw new Error(`Unexpected JSON from SFX endpoint: ${JSON.stringify(j).slice(0, 300)}`);
    res = await fetch(nextUrl, { redirect: "follow" });
    if (!res.ok) throw new Error(`Presigned SFX fetch failed (${res.status})`);
  }

  const finalCt = (res.headers.get("content-type") ?? "").toLowerCase();
  const ext = finalCt.includes("wav") ? "wav" : finalCt.includes("ogg") ? "ogg" : "mp3";
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 256) throw new Error(`Downloaded file is too small (${buf.length} bytes)`);

  ensureDir(sfxLibDir);
  const outPath = path.join(sfxLibDir, `${name}.${ext}`);
  fs.writeFileSync(outPath, buf);

  return {
    file: outPath,
    bytes: buf.length,
    content_type: finalCt || "audio/mpeg",
    source_url: targetUrl,
  };
}

export const sfxTools: StudioToolDef[] = [
  {
    name: "sfx_search",
    description:
      "Search real human-recorded CC0 sound effects (not AI-generated). Uses Lots of Sounds CC0 API with zero key by default, Freesound API v2 (CC0-filtered) when FREESOUND_API_KEY is set, or cached local files in out/sfx_lib/.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search keywords (e.g. 'sword', 'whoosh', 'arrow', 'impact', 'bell', 'dark')." },
        source: { type: "string", enum: ["lotsofsounds", "freesound", "local"], description: "Library source." },
        limit: { type: "integer", description: "Max results (default 8)." },
        max_duration: { type: "number", description: "Optional max duration in seconds." },
      },
      required: ["query"],
    },
    handler: sfxSearch,
  },
  {
    name: "sfx_download",
    description: "Download a real CC0 sound effect from sfx_search into out/sfx_lib/ ready for video_edit.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Lots of Sounds ID (e.g. 'fs-107589')." },
        url: { type: "string", description: "Direct download_url returned by sfx_search." },
        name: { type: "string", description: "Local filename without extension (saved in out/sfx_lib/)." },
      },
    },
    handler: sfxDownload,
  },
];
