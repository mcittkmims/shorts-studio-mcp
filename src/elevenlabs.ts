import fs from "node:fs";
import path from "node:path";
import { audioDir, ensureDir, getEnv, requireEnv, safeSlug, sfxDir, type StudioToolDef } from "./config.js";

const API_BASE = "https://api.elevenlabs.io/v1";

export type WordTiming = {
  word: string;
  start: number;
  end: number;
};

export type ElevenLabsRawAlignment = {
  characters?: string[];
  chars?: string[];
  character_start_times_seconds?: number[];
  character_end_times_seconds?: number[];
  char_start_times_ms?: number[];
  char_durations_ms?: number[];
};

export function extractWordTimings(alignment?: ElevenLabsRawAlignment | null): WordTiming[] {
  if (!alignment) return [];
  const chars = alignment.characters ?? alignment.chars ?? [];
  if (chars.length === 0) return [];

  let starts: number[] = [];
  let ends: number[] = [];

  if (alignment.character_start_times_seconds && alignment.character_end_times_seconds) {
    starts = alignment.character_start_times_seconds;
    ends = alignment.character_end_times_seconds;
  } else if (alignment.char_start_times_ms && alignment.char_durations_ms) {
    starts = alignment.char_start_times_ms.map((ms) => ms / 1000);
    ends = alignment.char_start_times_ms.map((ms, i) => (ms + (alignment.char_durations_ms?.[i] ?? 0)) / 1000);
  } else {
    return [];
  }

  const words: WordTiming[] = [];
  let buf = "";
  let wordStart = -1;
  let wordEnd = 0;

  const flush = () => {
    const cleaned = buf.trim();
    if (cleaned && wordStart >= 0) {
      words.push({
        word: cleaned,
        start: Number(wordStart.toFixed(3)),
        end: Number(Math.max(wordEnd, wordStart + 0.04).toFixed(3)),
      });
    }
    buf = "";
    wordStart = -1;
    wordEnd = 0;
  };

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const s = starts[i] ?? wordEnd;
    const e = ends[i] ?? s;
    if (/\s/.test(ch)) {
      flush();
    } else {
      if (wordStart < 0) wordStart = s;
      buf += ch;
      wordEnd = Math.max(wordEnd, e);
    }
  }
  flush();
  return words;
}

function apiKey(): string {
  return requireEnv(
    "ELEVENLABS_API_KEY",
    "Set ELEVENLABS_API_KEY in .env or your environment (https://elevenlabs.io/app/settings/api-keys).",
  );
}

async function elFetch(endpoint: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${API_BASE}${endpoint}`, {
    ...init,
    headers: {
      "xi-api-key": apiKey(),
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`ElevenLabs API ${res.status} on ${endpoint}: ${errText.slice(0, 500)}`);
  }
  return res;
}

export async function listVoices(args: Record<string, unknown>) {
  const res = await elFetch("/voices");
  const data = (await res.json()) as {
    voices?: Array<{
      voice_id: string;
      name: string;
      category?: string;
      description?: string;
      labels?: Record<string, string>;
      preview_url?: string;
    }>;
  };
  let voices = data.voices ?? [];
  const search = typeof args.search === "string" ? args.search.toLowerCase().trim() : "";
  const category = typeof args.category === "string" ? args.category.toLowerCase().trim() : "";
  if (category) voices = voices.filter((v) => (v.category ?? "").toLowerCase() === category);
  if (search) {
    voices = voices.filter((v) => {
      const hay = `${v.name} ${v.description ?? ""} ${Object.values(v.labels ?? {}).join(" ")}`.toLowerCase();
      return hay.includes(search);
    });
  }
  const limit = Number(args.limit ?? 30);
  return {
    total_matching: voices.length,
    default_voice_id: getEnv("ELEVENLABS_VOICE_ID") ?? null,
    voices: voices.slice(0, limit).map((v) => ({
      voice_id: v.voice_id,
      name: v.name,
      category: v.category ?? null,
      labels: v.labels ?? {},
      description: v.description ?? null,
      preview_url: v.preview_url ?? null,
    })),
  };
}

export async function getUsage() {
  const res = await elFetch("/user/subscription");
  const sub = (await res.json()) as Record<string, unknown>;
  const used = Number(sub.character_count ?? 0);
  const limit = Number(sub.character_limit ?? 0);
  return {
    tier: sub.tier ?? null,
    status: sub.status ?? null,
    character_count: used,
    character_limit: limit,
    remaining_characters: Math.max(0, limit - used),
    next_reset_iso: sub.next_character_count_reset_unix
      ? new Date(Number(sub.next_character_count_reset_unix) * 1000).toISOString()
      : null,
  };
}

export async function generateSpeech(args: Record<string, unknown>) {
  const text = String(args.text ?? "").trim();
  if (!text) throw new Error("text is required and cannot be empty");

  const voiceId = String(args.voice_id ?? getEnv("ELEVENLABS_VOICE_ID") ?? "").trim();
  if (!voiceId) {
    throw new Error("voice_id is required (pass voice_id or set ELEVENLABS_VOICE_ID in .env; call elevenlabs_voices to browse).");
  }

  const modelId = String(args.model_id ?? getEnv("ELEVENLABS_MODEL_ID") ?? "eleven_v4");
  const outputFormat = String(args.output_format ?? "mp3_44100_128");
  const slug = safeSlug(args.name as string | undefined, "vo");

  const voiceSettings: Record<string, unknown> = {};
  if (args.stability !== undefined) voiceSettings.stability = Number(args.stability);
  if (args.similarity_boost !== undefined) voiceSettings.similarity_boost = Number(args.similarity_boost);
  if (args.style !== undefined) voiceSettings.style = Number(args.style);
  if (args.use_speaker_boost !== undefined) voiceSettings.use_speaker_boost = Boolean(args.use_speaker_boost);
  if (args.speed !== undefined) voiceSettings.speed = Number(args.speed);

  const body: Record<string, unknown> = { text, model_id: modelId };
  if (Object.keys(voiceSettings).length > 0) body.voice_settings = voiceSettings;
  if (typeof args.previous_text === "string" && args.previous_text) body.previous_text = args.previous_text;
  if (typeof args.next_text === "string" && args.next_text) body.next_text = args.next_text;

  const res = await elFetch(
    `/text-to-speech/${encodeURIComponent(voiceId)}/with-timestamps?output_format=${encodeURIComponent(outputFormat)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
  );

  const payload = (await res.json()) as {
    audio_base64?: string;
    alignment?: ElevenLabsRawAlignment;
    normalized_alignment?: ElevenLabsRawAlignment;
  };
  if (!payload.audio_base64) throw new Error("ElevenLabs returned no audio_base64 data");

  ensureDir(audioDir);
  const ext = outputFormat.startsWith("pcm") ? "pcm" : outputFormat.startsWith("ulaw") ? "ulaw" : "mp3";
  const audioFile = path.join(audioDir, `${slug}.${ext}`);
  const alignmentFile = path.join(audioDir, `${slug}.alignment.json`);

  fs.writeFileSync(audioFile, Buffer.from(payload.audio_base64, "base64"));

  const words = extractWordTimings(payload.normalized_alignment ?? payload.alignment);
  const durationSec = words.length > 0 ? words[words.length - 1].end : null;

  fs.writeFileSync(
    alignmentFile,
    JSON.stringify({ text, voice_id: voiceId, model_id: modelId, output_format: outputFormat, audio_file: audioFile, duration_sec: durationSec, words }, null, 2),
  );

  return {
    audio_file: audioFile,
    alignment_file: alignmentFile,
    voice_id: voiceId,
    model_id: modelId,
    duration_sec: durationSec,
    word_count: words.length,
    words,
  };
}

export async function generateSfx(args: Record<string, unknown>) {
  const prompt = String(args.prompt ?? "").trim();
  if (!prompt) throw new Error("prompt is required (e.g. 'deep cinematic meteor boom impact')");

  const slug = safeSlug(args.name as string | undefined, "sfx");
  const body: Record<string, unknown> = { text: prompt };
  if (args.duration_seconds !== undefined) body.duration_seconds = Number(args.duration_seconds);
  if (args.prompt_influence !== undefined) body.prompt_influence = Number(args.prompt_influence);

  const res = await elFetch("/sound-generation", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  ensureDir(sfxDir);
  const sfxFile = path.join(sfxDir, `${slug}.mp3`);
  fs.writeFileSync(sfxFile, buf);

  return {
    sfx_file: sfxFile,
    bytes: buf.length,
    prompt,
    duration_seconds: args.duration_seconds ?? "auto",
  };
}

export const elevenLabsTools: StudioToolDef[] = [
  {
    name: "elevenlabs_voices",
    description: "List available ElevenLabs voices with labels, categories, and preview URLs.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Optional substring filter matching name, description, or labels." },
        category: { type: "string", description: "Optional category filter (e.g. 'premade', 'cloned', 'generated')." },
        limit: { type: "integer", description: "Max voices to return (default 30)." },
      },
    },
    handler: listVoices,
  },
  {
    name: "elevenlabs_usage",
    description: "Check your ElevenLabs subscription tier and remaining character quota.",
    inputSchema: { type: "object", properties: {} },
    handler: getUsage,
  },
  {
    name: "elevenlabs_generate",
    description: "Generate narration audio via ElevenLabs /with-timestamps, saving an MP3 and word-level .alignment.json in out/audio/ ready for video_edit.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Narration script text (80-115 words fits a tight 40s Short)." },
        voice_id: { type: "string", description: "ElevenLabs voice ID (defaults to ELEVENLABS_VOICE_ID)." },
        name: { type: "string", description: "Base filename without extension." },
        model_id: { type: "string", description: "Model ID (default eleven_v4; alternatives: eleven_v4_turbo, eleven_v3, eleven_multilingual_v2)." },
        output_format: { type: "string", description: "Audio format (default mp3_44100_128)." },
        stability: { type: "number", description: "Voice stability 0.0 to 1.0." },
        similarity_boost: { type: "number", description: "Voice similarity boost 0.0 to 1.0." },
        style: { type: "number", description: "Style exaggeration 0.0 to 1.0." },
        speed: { type: "number", description: "Speech speed multiplier (typically 0.7 to 1.2)." },
        use_speaker_boost: { type: "boolean" },
        previous_text: { type: "string" },
        next_text: { type: "string" },
      },
      required: ["text"],
    },
    handler: generateSpeech,
  },
  {
    name: "elevenlabs_sfx",
    description: "Generate a custom sound effect (whoosh, explosion, horn, sword clash) via ElevenLabs Sound Generation and save it to out/sfx/.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Text description of the sound effect." },
        name: { type: "string", description: "Base filename without extension." },
        duration_seconds: { type: "number", description: "Optional exact duration in seconds (0.5 to 22)." },
        prompt_influence: { type: "number", description: "Prompt adherence 0.0 to 1.0 (default 0.3)." },
      },
      required: ["prompt"],
    },
    handler: generateSfx,
  },
];
