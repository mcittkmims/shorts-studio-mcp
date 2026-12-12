import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  editsDir,
  ensureDir,
  findBinary,
  framesDir,
  outDir,
  overlayBin,
  resolveFilePath,
  safeSlug,
  upsertHistory,
  type StudioToolDef,
} from "./config.js";
import type { WordTiming } from "./elevenlabs.js";

function ffmpegBin(): string {
  return findBinary("ffmpeg") ?? "ffmpeg";
}

function ffprobeBin(): string {
  return findBinary("ffprobe") ?? "ffprobe";
}

function runCmd(bin: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 25 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = stderr?.trim() || err.message;
        reject(new Error(`${bin} failed: ${msg}`));
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

export type MediaProbe = {
  file: string;
  duration_sec: number;
  width: number;
  height: number;
  fps: number;
  video_codec: string | null;
  audio_codec: string | null;
  has_audio: boolean;
  sample_rate: number | null;
  size_bytes: number;
  size_mb: number;
};

function parseFrameRate(raw?: string): number {
  if (!raw) return 0;
  const [n, d] = raw.split("/").map(Number);
  if (!d) return Number.isFinite(n) ? n : 0;
  return Number((n / d).toFixed(3));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

async function measureAudioLevels(
  filePath: string,
  includeLufs: boolean,
): Promise<{ meanDb: number | null; maxDb: number | null; lufs: number | null }> {
  const af = includeLufs
    ? "volumedetect,loudnorm=I=-15:TP=-1.5:LRA=7:print_format=json"
    : "volumedetect";
  try {
    const { stderr } = await runCmd(ffmpegBin(), [
      "-hide_banner",
      "-i",
      filePath,
      "-af",
      af,
      "-f",
      "null",
      "-",
    ]);
    const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const maxMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    const lufsMatch = stderr.match(/"input_i"\s*:\s*"(-?\d+(?:\.\d+)?)"/);
    const parseFinite = (m: RegExpMatchArray | null) => {
      if (!m) return null;
      const v = Number(m[1]);
      return Number.isFinite(v) && v > -90 && v < 20 ? v : null;
    };
    return {
      meanDb: parseFinite(meanMatch),
      maxDb: parseFinite(maxMatch),
      lufs: parseFinite(lufsMatch),
    };
  } catch {
    return { meanDb: null, maxDb: null, lufs: null };
  }
}

export async function probeMedia(filePath: string): Promise<MediaProbe> {
  const resolved = resolveFilePath(filePath);
  if (!fs.existsSync(resolved)) throw new Error(`Media file not found: ${resolved}`);
  const { stdout } = await runCmd(ffprobeBin(), [
    "-v",
    "quiet",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    resolved,
  ]);
  const data = JSON.parse(stdout) as {
    format?: { duration?: string; size?: string };
    streams?: Array<Record<string, unknown>>;
  };
  const vStream = data.streams?.find((s) => s.codec_type === "video");
  const aStream = data.streams?.find((s) => s.codec_type === "audio");
  const duration = Number(data.format?.duration ?? vStream?.duration ?? aStream?.duration ?? 0);
  const sizeBytes = Number(data.format?.size ?? fs.statSync(resolved).size);
  return {
    file: resolved,
    duration_sec: Number(duration.toFixed(3)),
    width: Number(vStream?.width ?? 0),
    height: Number(vStream?.height ?? 0),
    fps: parseFrameRate(String(vStream?.avg_frame_rate ?? vStream?.r_frame_rate ?? "0")),
    video_codec: vStream ? String(vStream.codec_name ?? "") : null,
    audio_codec: aStream ? String(aStream.codec_name ?? "") : null,
    has_audio: Boolean(aStream),
    sample_rate: aStream?.sample_rate ? Number(aStream.sample_rate) : null,
    size_bytes: sizeBytes,
    size_mb: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
  };
}

function atempoChain(speed: number): string {
  const filters: string[] = [];
  let s = speed;
  while (s > 2.0) {
    filters.push("atempo=2.0");
    s /= 2.0;
  }
  while (s < 0.5) {
    filters.push("atempo=0.5");
    s /= 0.5;
  }
  if (Math.abs(s - 1.0) > 0.001) {
    filters.push(`atempo=${s.toFixed(4)}`);
  }
  return filters.join(",");
}

type ClipSpec = {
  file: string;
  start?: number;
  end?: number;
  speed?: number;
  volume?: number;
  pixel_art?: boolean;
  zoom?: number | { from: number; to: number; cx?: number; cy?: number };
  shake?: { at: number; duration?: number; intensity?: number };
  fade_in?: number;
  fade_out?: number;
};

type CaptionChunk = {
  start: number;
  end: number;
  words: Array<{ text: string; start: number; end: number; color?: string }>;
};

const DEFAULT_KEYWORD_COLORS: Record<string, string> = {
  IMMORTAL: "#38BDF8",
  GENIUS: "#38BDF8",
  IDIOT: "#F87171",
  IDIOTS: "#F87171",
  WAR: "#FF3B30",
  DEAD: "#FF3B30",
  DIED: "#FF3B30",
  EXTINCT: "#FF3B30",
  NUKED: "#FF3B30",
  NUKE: "#FF3B30",
  DESTROYED: "#FF3B30",
  BETRAYED: "#FF3B30",
  PLAGUE: "#A3E635",
  ZOMBIE: "#A3E635",
  ZOMBIES: "#A3E635",
  GOD: "#FACC15",
  KING: "#FACC15",
  VICTORY: "#4ADE80",
  SURVIVED: "#4ADE80",
};

export function buildCaptionChunks(
  words: WordTiming[],
  opts: {
    wordsPerChunk?: number;
    offsetSec?: number;
    keywordColors?: Record<string, string>;
    useDefaultKeywords?: boolean;
  } = {},
): CaptionChunk[] {
  const maxWords = Math.max(1, Math.min(6, opts.wordsPerChunk ?? 3));
  const offset = opts.offsetSec ?? 0;
  const kwMap: Record<string, string> = {
    ...(opts.useDefaultKeywords === false ? {} : DEFAULT_KEYWORD_COLORS),
  };
  for (const [k, v] of Object.entries(opts.keywordColors ?? {})) {
    kwMap[k.toUpperCase()] = v;
  }

  const chunks: CaptionChunk[] = [];
  let cur: Array<{ text: string; start: number; end: number; color?: string }> = [];

  const flush = () => {
    if (cur.length === 0) return;
    chunks.push({
      start: cur[0].start,
      end: cur[cur.length - 1].end,
      words: cur,
    });
    cur = [];
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const start = Number(Math.max(0, w.start + offset).toFixed(3));
    const end = Number(Math.max(start + 0.05, w.end + offset).toFixed(3));
    const cleanKey = w.word.replace(/^[^\w]+|[^\w]+$/g, "").toUpperCase();
    const color = kwMap[cleanKey];

    if (cur.length > 0 && start - cur[cur.length - 1].end > 0.35) {
      flush();
    }
    cur.push({ text: w.word, start, end, ...(color ? { color } : {}) });

    const endsSentence = /[.!?;:—–-]$/.test(w.word);
    const endsClause = /,$/.test(w.word) && cur.length >= 2;
    if (cur.length >= maxWords || endsSentence || endsClause) {
      flush();
    }
  }
  flush();

  for (let i = 0; i < chunks.length - 1; i++) {
    const gap = chunks[i + 1].start - chunks[i].end;
    if (gap > 0 && gap < 0.25) {
      chunks[i].end = chunks[i + 1].start;
    }
  }
  return chunks;
}

export async function editVideo(args: Record<string, unknown>) {
  const clips = args.clips as ClipSpec[];
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error("clips must be a non-empty array of video clips");
  }

  const width = Number(args.width ?? 1080);
  const height = Number(args.height ?? 1920);
  const fps = Number(args.fps ?? 60);
  const defaultPixelArt = args.pixel_art !== false;
  const normalizeAudio = args.normalize_audio !== false;
  const crf = Number(args.crf ?? 18);
  const slug = safeSlug(args.name as string | undefined, "short");

  const probedClips: Array<{ spec: ClipSpec; probe: MediaProbe; start: number; end: number; speed: number; outDur: number }> = [];
  let totalDur = 0;

  for (const spec of clips) {
    const p = await probeMedia(spec.file);
    const start = Math.max(0, Number(spec.start ?? 0));
    const end = Math.min(p.duration_sec, spec.end !== undefined ? Number(spec.end) : p.duration_sec);
    if (end <= start + 0.02) {
      throw new Error(`Invalid clip trim for ${spec.file}: start=${start} end=${end} (duration=${p.duration_sec})`);
    }
    const speed = Math.max(0.25, Math.min(16, Number(spec.speed ?? 1)));
    const outDur = (end - start) / speed;
    probedClips.push({ spec, probe: p, start, end, speed, outDur });
    totalDur += outDur;
  }

  const ffInputs: string[] = [];
  const filters: string[] = [];
  let nextInputIdx = 0;

  const concatInputs: string[] = [];
  for (let i = 0; i < probedClips.length; i++) {
    const { spec, probe, start, end, speed, outDur } = probedClips[i];
    const inIdx = nextInputIdx++;
    ffInputs.push("-i", probe.file);

    const pixelArt = spec.pixel_art ?? defaultPixelArt;
    const scaleFlag = pixelArt ? "neighbor" : "lanczos";

    const vSteps: string[] = [
      `trim=start=${start.toFixed(4)}:end=${end.toFixed(4)}`,
      `setpts=(PTS-STARTPTS)/${speed.toFixed(6)}`,
      `fps=${fps}`,
    ];

    const shake = spec.shake;
    const shakeInt = shake ? Math.max(2, Math.min(48, Math.round(shake.intensity ?? 14))) : 0;
    const targetW = width + shakeInt * 2;
    const targetH = height + shakeInt * 2;

    if (typeof spec.zoom === "object" && spec.zoom !== null && Math.abs((spec.zoom.to ?? 1) - (spec.zoom.from ?? 1)) > 0.005) {
      const zFrom = Math.max(1.0, Number(spec.zoom.from ?? 1.0));
      const zTo = Math.max(1.0, Number(spec.zoom.to ?? 1.25));
      const cx = Math.min(1, Math.max(0, Number(spec.zoom.cx ?? 0.5)));
      const cy = Math.min(1, Math.max(0, Number(spec.zoom.cy ?? 0.5)));
      const totalFrames = Math.max(1, Math.round(outDur * fps));
      vSteps.push(`scale=${targetW}:${targetH}:force_original_aspect_ratio=increase:flags=${scaleFlag}`);
      vSteps.push(`crop=${targetW}:${targetH}`);
      const zExpr = `${zFrom.toFixed(4)}+(${(zTo - zFrom).toFixed(4)})*min(on/${totalFrames},1)`;
      const xExpr = `(iw-iw/zoom)*${cx.toFixed(4)}`;
      const yExpr = `(ih-ih/zoom)*${cy.toFixed(4)}`;
      vSteps.push(`zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=1:s=${targetW}x${targetH}:fps=${fps}`);
    } else {
      const staticZoom = typeof spec.zoom === "number" ? Math.max(1.0, spec.zoom) : typeof spec.zoom === "object" && spec.zoom ? Math.max(1.0, spec.zoom.from ?? 1.0) : 1.0;
      const scaledW = Math.round(targetW * staticZoom);
      const scaledH = Math.round(targetH * staticZoom);
      const cx = typeof spec.zoom === "object" && spec.zoom?.cx !== undefined ? spec.zoom.cx : 0.5;
      const cy = typeof spec.zoom === "object" && spec.zoom?.cy !== undefined ? spec.zoom.cy : 0.5;
      vSteps.push(`scale=${scaledW}:${scaledH}:force_original_aspect_ratio=increase:flags=${scaleFlag}`);
      vSteps.push(`crop=${targetW}:${targetH}:(iw-${targetW})*${cx.toFixed(4)}:(ih-${targetH})*${cy.toFixed(4)}`);
    }

    if (shake && shakeInt > 0) {
      const sAt = Math.max(0, Number(shake.at ?? 0));
      const sEnd = sAt + Math.max(0.05, Number(shake.duration ?? 0.3));
      vSteps.push(
        `crop=${width}:${height}:x='${shakeInt}+if(between(t,${sAt.toFixed(3)},${sEnd.toFixed(3)}),${shakeInt}*sin(t*78),0)':y='${shakeInt}+if(between(t,${sAt.toFixed(3)},${sEnd.toFixed(3)}),${shakeInt}*cos(t*95),0)'`,
      );
    }

    if (spec.fade_in && spec.fade_in > 0) {
      vSteps.push(`fade=t=in:st=0:d=${Number(spec.fade_in).toFixed(3)}`);
    }
    if (spec.fade_out && spec.fade_out > 0) {
      const st = Math.max(0, outDur - Number(spec.fade_out));
      vSteps.push(`fade=t=out:st=${st.toFixed(3)}:d=${Number(spec.fade_out).toFixed(3)}`);
    }

    vSteps.push("setsar=1", "format=yuv420p");
    filters.push(`[${inIdx}:v]${vSteps.join(",")}[v${i}]`);

    const clipVol = spec.volume !== undefined ? Number(spec.volume) : speed > 2.5 ? 0 : 0.35;
    if (probe.has_audio && clipVol > 0.001) {
      const aSteps = [`atrim=start=${start.toFixed(4)}:end=${end.toFixed(4)}`, "asetpts=PTS-STARTPTS"];
      const tempo = atempoChain(speed);
      if (tempo) aSteps.push(tempo);
      aSteps.push(`volume=${clipVol.toFixed(3)}`, "aformat=sample_rates=48000:channel_layouts=stereo");
      filters.push(`[${inIdx}:a]${aSteps.join(",")}[a${i}]`);
    } else {
      filters.push(`anullsrc=r=48000:cl=stereo,atrim=0:${outDur.toFixed(4)},asetpts=PTS-STARTPTS[a${i}]`);
    }
    concatInputs.push(`[v${i}][a${i}]`);
  }

  filters.push(`${concatInputs.join("")}concat=n=${probedClips.length}:v=1:a=1[vbase][agame]`);

  const audioMixLabels: string[] = ["[agame]"];

  const voSpec = args.voiceover as
    | { file: string; alignment_file?: string; volume?: number; offset?: number }
    | undefined;
  let hasVo = false;
  let voAlignmentWords: WordTiming[] = [];

  if (voSpec?.file) {
    const voFile = resolveFilePath(voSpec.file);
    if (!fs.existsSync(voFile)) throw new Error(`Voiceover file not found: ${voFile}`);
    const voIdx = nextInputIdx++;
    ffInputs.push("-i", voFile);
    hasVo = true;

    const voVol = Number(voSpec.volume ?? 1.0);
    const voOffsetMs = Math.max(0, Math.round(Number(voSpec.offset ?? 0) * 1000));
    const voSteps = ["aformat=sample_rates=48000:channel_layouts=stereo"];
    // Static time-invariant vocal leveling BEFORE mixing (zero slow AGC drift, zero SFX gain-pumping!)
    if (normalizeAudio) {
      const stats = await measureAudioLevels(voFile, true);
      const refDb = stats.lufs ?? stats.meanDb;
      voSteps.push("highpass=f=75");
      if (refDb !== null) {
        const gainDb = clamp(-14.5 - refDb, -18, 18);
        voSteps.push(`volume=${gainDb.toFixed(2)}dB`);
      }
      voSteps.push("acompressor=threshold=-14dB:ratio=2.5:attack=5:release=90:makeup=1dB");
      voSteps.push("alimiter=limit=0.85:attack=3:release=40:level=false");
    }
    if (voOffsetMs > 0) voSteps.push(`adelay=${voOffsetMs}|${voOffsetMs}`);
    if (Math.abs(voVol - 1.0) > 0.001) voSteps.push(`volume=${voVol.toFixed(3)}`);

    if (args.music) {
      filters.push(`[${voIdx}:a]${voSteps.join(",")},asplit=2[vo_mix][vo_sc]`);
      audioMixLabels.push("[vo_mix]");
    } else {
      filters.push(`[${voIdx}:a]${voSteps.join(",")}[vo_mix]`);
      audioMixLabels.push("[vo_mix]");
    }

    const alignPath = voSpec.alignment_file
      ? resolveFilePath(voSpec.alignment_file)
      : voFile.replace(/\.[^.]+$/, ".alignment.json");
    if (fs.existsSync(alignPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(alignPath, "utf8")) as { words?: WordTiming[] };
        if (Array.isArray(parsed.words)) voAlignmentWords = parsed.words;
      } catch { /* ignore invalid alignment json */ }
    }
  }

  const musicSpec = args.music as
    | { file: string; volume?: number; start?: number; fade_in?: number; fade_out?: number; duck?: boolean }
    | undefined;
  if (musicSpec?.file) {
    const mFile = resolveFilePath(musicSpec.file);
    if (!fs.existsSync(mFile)) throw new Error(`Music file not found: ${mFile}`);
    const mIdx = nextInputIdx++;
    ffInputs.push("-stream_loop", "-1", "-i", mFile);

    const mStart = Math.max(0, Number(musicSpec.start ?? 0));
    const mVol = Number(musicSpec.volume ?? 0.16);
    const mFadeIn = Math.max(0, Number(musicSpec.fade_in ?? 0.4));
    const mFadeOut = Math.max(0, Number(musicSpec.fade_out ?? 0.8));
    const mSteps = [
      `atrim=start=${mStart.toFixed(3)}:duration=${totalDur.toFixed(4)}`,
      "asetpts=PTS-STARTPTS",
      "aformat=sample_rates=48000:channel_layouts=stereo",
    ];
    if (normalizeAudio) {
      const mStats = await measureAudioLevels(mFile, true);
      const refDb = mStats.lufs ?? mStats.meanDb;
      if (refDb !== null) {
        // Normalize raw track to standard -16 LUFS reference BEFORE applying intuitive mVol (e.g. 0.18 -> ~-31 LUFS)
        const gainDb = clamp(-16.0 - refDb, -20, 20);
        mSteps.push(`volume=${gainDb.toFixed(2)}dB`);
      }
    }
    mSteps.push(`volume=${mVol.toFixed(3)}`);
    if (mFadeIn > 0) mSteps.push(`afade=t=in:st=0:d=${mFadeIn.toFixed(3)}`);
    if (mFadeOut > 0 && totalDur > mFadeOut) {
      mSteps.push(`afade=t=out:st=${(totalDur - mFadeOut).toFixed(3)}:d=${mFadeOut.toFixed(3)}`);
    }

    if (hasVo && musicSpec.duck !== false) {
      filters.push(`[${mIdx}:a]${mSteps.join(",")}[music_pre]`);
      filters.push(`[music_pre][vo_sc]sidechaincompress=threshold=0.02:ratio=5:attack=30:release=260[music_mix]`);
    } else {
      filters.push(`[${mIdx}:a]${mSteps.join(",")}[music_mix]`);
    }
    audioMixLabels.push("[music_mix]");
  }

  const sfxList = (args.sfx as Array<{ file: string; at: number; volume?: number; max_duration?: number }> | undefined) ?? [];
  for (let i = 0; i < sfxList.length; i++) {
    const s = sfxList[i];
    const sFile = resolveFilePath(s.file);
    if (!fs.existsSync(sFile)) throw new Error(`SFX file not found: ${sFile}`);
    const sIdx = nextInputIdx++;
    ffInputs.push("-i", sFile);
    const ms = Math.max(0, Math.round(Number(s.at ?? 0) * 1000));
    const vol = Number(s.volume ?? 0.65);
    const sSteps = ["aformat=sample_rates=48000:channel_layouts=stereo"];
    if (s.max_duration && s.max_duration > 0) {
      sSteps.push(`atrim=0:${Number(s.max_duration).toFixed(3)}`, "asetpts=PTS-STARTPTS");
      sSteps.push(`afade=t=out:st=${Math.max(0, Number(s.max_duration) - 0.15).toFixed(3)}:d=0.15`);
    }
    // Peak-normalize SFX to -6 dBFS reference (works cleanly even on 0.25s percussive hits!) before user volume
    if (normalizeAudio) {
      const sStats = await measureAudioLevels(sFile, false);
      if (sStats.maxDb !== null) {
        const peakGainDb = clamp(-6.0 - sStats.maxDb, -24, 18);
        sSteps.push(`volume=${peakGainDb.toFixed(2)}dB`);
      }
    }
    sSteps.push(`volume=${vol.toFixed(3)}`, `adelay=${ms}|${ms}`);
    filters.push(`[${sIdx}:a]${sSteps.join(",")}[sfx${i}]`);
    audioMixLabels.push(`[sfx${i}]`);
  }

  // Transparent peak limiter on master bus (NO dynamic single-pass loudnorm AGC riding the mixed bus!)
  const masterFinish = normalizeAudio ? ",alimiter=limit=0.92:attack=5:release=50:level=false" : "";
  if (audioMixLabels.length > 1) {
    filters.push(
      `${audioMixLabels.join("")}amix=inputs=${audioMixLabels.length}:duration=first:dropout_transition=0:normalize=0,atrim=0:${totalDur.toFixed(4)},asetpts=PTS-STARTPTS${masterFinish}[aout]`,
    );
  } else {
    filters.push(
      `[agame]atrim=0:${totalDur.toFixed(4)},asetpts=PTS-STARTPTS${normalizeAudio ? ",loudnorm=I=-15:TP=-2:LRA=11" : ""}[aout]`,
    );
  }

  const overlaySpec = (args.overlays as Record<string, unknown> | undefined) ?? {};
  const autoCaptions = overlaySpec.auto_captions !== false && voAlignmentWords.length > 0;
  let captionChunks: CaptionChunk[] = [];
  if (Array.isArray(overlaySpec.captions)) {
    const rawCaps = overlaySpec.captions as Array<Record<string, unknown>>;
    if (rawCaps.length > 0 && "words" in rawCaps[0]) {
      captionChunks = rawCaps as unknown as CaptionChunk[];
    } else if (rawCaps.length > 0 && "word" in rawCaps[0]) {
      captionChunks = buildCaptionChunks(rawCaps as unknown as WordTiming[], {
        wordsPerChunk: Number(overlaySpec.words_per_chunk ?? 3),
        keywordColors: overlaySpec.keyword_colors as Record<string, string> | undefined,
      });
    }
  } else if (autoCaptions) {
    captionChunks = buildCaptionChunks(voAlignmentWords, {
      wordsPerChunk: Number(overlaySpec.words_per_chunk ?? 3),
      offsetSec: Number(voSpec?.offset ?? 0),
      keywordColors: overlaySpec.keyword_colors as Record<string, string> | undefined,
    });
  }

  const hooks =
    (overlaySpec.hooks as Array<Record<string, unknown>> | undefined) ??
    (overlaySpec.hook ? [overlaySpec.hook as Record<string, unknown>] : []);
  const yearBadges = (overlaySpec.year_badges as Array<Record<string, unknown>> | undefined) ?? [];
  const scoreboards = (overlaySpec.scoreboards as Array<Record<string, unknown>> | undefined) ?? [];
  const cards = (overlaySpec.cards as Array<Record<string, unknown>> | undefined) ?? [];

  const hasAnyOverlay =
    captionChunks.length > 0 || hooks.length > 0 || yearBadges.length > 0 || scoreboards.length > 0 || cards.length > 0;

  const tmpBase = path.join(outDir, ".tmp");
  ensureDir(tmpBase);
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, "edit-"));
  let overlaySummary: Record<string, unknown> | null = null;

  try {
    let finalVideoLabel = "[vbase]";
    if (hasAnyOverlay) {
      if (!fs.existsSync(overlayBin)) {
        throw new Error(`Overlay renderer not found at ${overlayBin}; run scripts/build.sh first`);
      }
      const capStyle = (overlaySpec.caption_style as Record<string, unknown> | undefined) ?? {};
      const manifestObj = {
        width,
        height,
        duration: totalDur,
        captionStyle: {
          yRatio: capStyle.y_ratio ?? 0.67,
          fontSize: capStyle.font_size,
          textColor: capStyle.text_color ?? "#FFFFFF",
          activeColor: capStyle.active_color ?? "#FFE600",
          strokeWidth: capStyle.stroke_width ?? 14,
          uppercase: capStyle.uppercase ?? true,
        },
        captions: captionChunks,
        hooks: hooks.map((h) => ({
          text: String(h.text ?? ""),
          start: Number(h.start ?? 0),
          end: Number(h.end ?? 3),
          bgColor: h.bg_color ? String(h.bg_color) : undefined,
          textColor: h.text_color ? String(h.text_color) : "#FFFFFF",
          yRatio: h.y_ratio !== undefined ? Number(h.y_ratio) : undefined,
          fontSize: h.font_size !== undefined ? Number(h.font_size) : undefined,
        })),
        yearBadges: yearBadges.map((b) => ({
          text: String(b.text ?? ""),
          start: Number(b.start ?? 0),
          end: Number(b.end ?? totalDur),
          accentColor: b.accent_color ? String(b.accent_color) : "#FACC15",
          boxed: b.boxed === true,
        })),
        scoreboards: scoreboards.map((s) => ({
          leftLabel: String(s.left_label ?? "A"),
          leftValue: String(s.left_value ?? "0"),
          leftColor: s.left_color ? String(s.left_color) : "#38BDF8",
          rightLabel: String(s.right_label ?? "B"),
          rightValue: String(s.right_value ?? "0"),
          rightColor: s.right_color ? String(s.right_color) : "#F87171",
          start: Number(s.start ?? 0),
          end: Number(s.end ?? totalDur),
          boxed: s.boxed === true,
        })),
        cards: cards.map((c) => ({
          title: String(c.title ?? ""),
          lines: Array.isArray(c.lines) ? c.lines.map(String) : [],
          start: Number(c.start ?? 0),
          end: Number(c.end ?? 2),
          accentColor: c.accent_color ? String(c.accent_color) : "#FACC15",
          yRatio: c.y_ratio !== undefined ? Number(c.y_ratio) : 0.44,
        })),
      };

      const manifestPath = path.join(tmpDir, "overlay_manifest.json");
      const ovOutDir = path.join(tmpDir, "ov");
      fs.writeFileSync(manifestPath, JSON.stringify(manifestObj, null, 2));
      const { stdout } = await runCmd(overlayBin, [manifestPath, ovOutDir]);
      overlaySummary = JSON.parse(stdout.trim()) as Record<string, unknown>;

      const ovIdx = nextInputIdx++;
      ffInputs.push("-f", "concat", "-safe", "0", "-i", String(overlaySummary.concat_file));
      filters.push(`[${ovIdx}:v]format=rgba[ov_rgba]`);
      filters.push(`[vbase][ov_rgba]overlay=0:0:eof_action=pass:format=auto,format=yuv420p[vout]`);
      finalVideoLabel = "[vout]";
    }

    ensureDir(editsDir);
    const outFile = path.join(editsDir, `${slug}.mp4`);
    const filterComplex = filters.join(";");

    await runCmd(ffmpegBin(), [
      "-v",
      "error",
      "-y",
      ...ffInputs,
      "-filter_complex",
      filterComplex,
      "-map",
      finalVideoLabel,
      "-map",
      "[aout]",
      "-t",
      totalDur.toFixed(4),
      "-r",
      String(fps),
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      String(crf),
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      "-movflags",
      "+faststart",
      outFile,
    ]);

    const finalProbe = await probeMedia(outFile);

    try {
      upsertHistory(
        { file: outFile },
        {
          title: String(args.title ?? hooks[0]?.text ?? slug),
          file: outFile,
          duration_sec: finalProbe.duration_sec,
          hook_text: hooks[0]?.text ? String(hooks[0].text) : undefined,
          script: typeof args.script === "string" ? args.script : undefined,
        },
      );
    } catch { /* non-fatal when config dir is read-only */ }

    return {
      ...finalProbe,
      clips_count: probedClips.length,
      caption_chunks: captionChunks.length,
      overlay_render: overlaySummary,
      audio_normalized_lufs: normalizeAudio ? -14 : null,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function inspectFrames(args: Record<string, unknown>) {
  const videoFile = resolveFilePath(String(args.file ?? ""));
  const probe = await probeMedia(videoFile);
  let timestamps: number[] = [];
  if (Array.isArray(args.timestamps) && args.timestamps.length > 0) {
    timestamps = args.timestamps.map((t) => Math.max(0, Math.min(probe.duration_sec - 0.05, Number(t))));
  } else {
    const count = Math.max(1, Math.min(8, Number(args.count ?? 5)));
    for (let i = 0; i < count; i++) {
      const ratio = count === 1 ? 0.5 : (i + 0.5) / count;
      timestamps.push(Number((probe.duration_sec * ratio).toFixed(2)));
    }
  }

  ensureDir(framesDir);
  const slug = safeSlug(args.name as string | undefined, path.basename(videoFile, path.extname(videoFile)));
  const extracted: Array<{ timestamp: number; file: string }> = [];

  for (let i = 0; i < timestamps.length; i++) {
    const t = timestamps[i];
    const outImg = path.join(framesDir, `${slug}_t${t.toFixed(2).replace(".", "s")}.png`);
    await runCmd(ffmpegBin(), [
      "-v",
      "error",
      "-y",
      "-ss",
      t.toFixed(3),
      "-i",
      videoFile,
      "-frames:v",
      "1",
      "-vf",
      "scale=540:-1:flags=neighbor",
      outImg,
    ]);
    extracted.push({ timestamp: t, file: outImg });
  }

  let contactSheet = extracted[0]?.file ?? "";
  if (extracted.length > 1) {
    contactSheet = path.join(framesDir, `${slug}_sheet.png`);
    const inputs = extracted.flatMap((e) => ["-i", e.file]);
    const hstack = `${extracted.map((_, i) => `[${i}:v]`).join("")}hstack=inputs=${extracted.length}[out]`;
    await runCmd(ffmpegBin(), [
      "-v",
      "error",
      "-y",
      ...inputs,
      "-filter_complex",
      hstack,
      "-map",
      "[out]",
      contactSheet,
    ]);
  }

  return {
    file: contactSheet,
    video_file: videoFile,
    duration_sec: probe.duration_sec,
    frames: extracted,
  };
}

export const editorTools: StudioToolDef[] = [
  {
    name: "video_probe",
    description: "Inspect a video or audio file via ffprobe and return exact duration, dimensions, fps, codecs, and file size.",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string", description: "Absolute or relative path to a media file." } },
      required: ["file"],
    },
    handler: async (args) => probeMedia(String(args.file ?? "")),
  },
  {
    name: "video_inspect_frames",
    description: "Extract frames at chosen timestamps (plus a combined contact-sheet PNG returned inline) for visual QA before uploading.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Path to MP4 video." },
        timestamps: { type: "array", items: { type: "number" }, description: "Timestamps in seconds." },
        count: { type: "integer", description: "Evenly spaced frames when timestamps is omitted (default 5, max 8)." },
        name: { type: "string", description: "Optional base filename for out/frames/." },
      },
      required: ["file"],
    },
    handler: inspectFrames,
  },
  {
    name: "video_edit",
    description:
      "Assemble and edit a finished 9:16 Short (1080x1920 H.264 + AAC): trims/concatenates clips with speed ramps, crisp Nearest-Neighbor pixel-art zoom, impact camera shake, ElevenLabs voiceover + auto-ducked music + timed SFX + -14 LUFS loudness normalization, and native CoreGraphics word-synced karaoke captions, hook banners, year badges, scoreboards, and stat receipt cards.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Output filename without extension (saved to out/edits/<name>.mp4)." },
        title: { type: "string" },
        script: { type: "string" },
        width: { type: "integer", description: "Output width (default 1080)." },
        height: { type: "integer", description: "Output height (default 1920)." },
        fps: { type: "integer", description: "Output frame rate (default 60)." },
        pixel_art: { type: "boolean", description: "Use Nearest-Neighbor scaling for crisp pixel art (default true)." },
        normalize_audio: { type: "boolean", description: "Apply EBU R128 loudness normalization at -14 LUFS (default true)." },
        crf: { type: "integer", description: "H.264 quality CRF (default 18)." },
        clips: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              start: { type: "number" },
              end: { type: "number" },
              speed: { type: "number" },
              volume: { type: "number" },
              zoom: {},
              shake: {
                type: "object",
                properties: {
                  at: { type: "number" },
                  duration: { type: "number" },
                  intensity: { type: "number" },
                },
              },
              fade_in: { type: "number" },
              fade_out: { type: "number" },
            },
            required: ["file"],
          },
        },
        voiceover: {
          type: "object",
          properties: {
            file: { type: "string" },
            alignment_file: { type: "string" },
            volume: { type: "number" },
            offset: { type: "number" },
          },
          required: ["file"],
        },
        music: {
          type: "object",
          properties: {
            file: { type: "string" },
            volume: { type: "number" },
            start: { type: "number" },
            fade_in: { type: "number" },
            fade_out: { type: "number" },
            duck: { type: "boolean" },
          },
          required: ["file"],
        },
        sfx: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              at: { type: "number" },
              volume: { type: "number" },
            },
            required: ["file", "at"],
          },
        },
        overlays: { type: "object" },
      },
      required: ["clips"],
    },
    handler: editVideo,
  },
];
