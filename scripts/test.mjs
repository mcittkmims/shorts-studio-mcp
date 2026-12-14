#!/usr/bin/env node
// Unit, MCP stdio handshake, and end-to-end FFmpeg + studio-overlay render test for Shorts Studio MCP.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmpDir = fs.mkdtempSync(path.join("/tmp", "shorts-studio-test-"));
process.env.SHORTS_STUDIO_CONFIG_DIR = path.join(tmpDir, "cfg");
process.env.SHORTS_STUDIO_OUT = path.join(tmpDir, "out");

const { findBinary } = await import(path.join(root, "dist", "config.js"));
const { extractWordTimings } = await import(path.join(root, "dist", "elevenlabs.js"));
const { buildCaptionChunks, editVideo, inspectFrames, probeMedia } = await import(path.join(root, "dist", "editor.js"));
const { analyzeYouTubeRetention, extractYouTubeVideoId, youtubePostComment } = await import(path.join(root, "dist", "youtube.js"));
const { computeTikTokChunkPlan } = await import(path.join(root, "dist", "tiktok.js"));
const { studioToolInfos } = await import(path.join(root, "dist", "tools.js"));
const FFMPEG = findBinary("ffmpeg") ?? "ffmpeg";

try {
  // 1. ElevenLabs alignment parser
  const restWords = extractWordTimings({
    characters: [..."I gave 1 genius."],
    character_start_times_seconds: [0, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8],
    character_end_times_seconds: [0.1, 0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8, 0.9],
  });
  assert.deepEqual(restWords.map((w) => w.word), ["I", "gave", "1", "genius."]);

  const wsWords = extractWordTimings({
    chars: [..."War began"],
    char_start_times_ms: [0, 80, 160, 240, 300, 380, 460, 540, 620],
    char_durations_ms: [80, 80, 80, 60, 80, 80, 80, 80, 100],
  });
  assert.equal(wsWords.length, 2);
  assert.equal(wsWords[1].end, 0.72);
  console.log("PASS: ElevenLabs character->word alignment parser");

  // 2. Caption chunking & keyword highlights
  const chunks = buildCaptionChunks([
    { word: "I", start: 0.0, end: 0.15 },
    { word: "gave", start: 0.16, end: 0.35 },
    { word: "one", start: 0.36, end: 0.52 },
    { word: "genius", start: 0.54, end: 0.92 },
    { word: "nothing.", start: 0.94, end: 1.35 },
  ]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[1].words[0].color, "#38BDF8");
  console.log("PASS: Caption chunking & keyword highlights");

  // 3. YouTube retention analyzer
  const viral = analyzeYouTubeRetention({
    durationSec: 40,
    views: 50000,
    engagedViews: 41000,
    avgViewPercentage: 92,
    rows: [[0, 1], [0.08, 0.86], [0.5, 0.79], [0.8, 0.83], [1, 0.75]],
  });
  assert.equal(viral.verdict, "VIRAL_CANDIDATE");
  assert.equal(viral.rewatch_spikes.length, 1);

  const badHook = analyzeYouTubeRetention({
    durationSec: 40,
    views: 1000,
    engagedViews: 320,
    avgViewPercentage: 42,
    rows: [[0, 1], [0.08, 0.45], [0.5, 0.35], [1, 0.2]],
  });
  assert.equal(badHook.verdict, "HOOK_FAILURE");
  console.log("PASS: YouTube Shorts retention diagnostics");

  // 3b. YouTube video ID extractor & youtube_post_comment validation
  assert.equal(extractYouTubeVideoId("9n-LBOU06Fk"), "9n-LBOU06Fk");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/shorts/9n-LBOU06Fk?feature=share"), "9n-LBOU06Fk");
  assert.equal(extractYouTubeVideoId("https://www.youtube.com/watch?v=isyH-uhC0C8&t=5s"), "isyH-uhC0C8");
  assert.equal(extractYouTubeVideoId("https://youtu.be/9n-LBOU06Fk"), "9n-LBOU06Fk");
  await assert.rejects(() => youtubePostComment({ video_id: "9n-LBOU06Fk", text: "   " }), /text is required/);
  await assert.rejects(() => youtubePostComment({ text: "hello" }), /Either video_id .* or parent_id/);
  console.log("PASS: YouTube video ID extraction & youtube_post_comment validation");

  // 4. TikTok chunk planner
  assert.equal(computeTikTokChunkPlan(3 * 1024 * 1024).total_chunk_count, 1);
  const big = computeTikTokChunkPlan(125 * 1024 * 1024);
  assert.equal(big.total_chunk_count, 12);
  assert.equal(big.ranges.reduce((acc, r) => acc + r.length, 0), 125 * 1024 * 1024);
  console.log("PASS: TikTok chunk planner");

  // 5. MCP stdio handshake
  const child = spawn(process.execPath, [path.join(root, "dist", "index.js")], {
    env: { ...process.env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const responses = new Map();
  let buf = "";
  child.stdout.on("data", (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) responses.set(msg.id, msg);
    }
  });
  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      const deadline = Date.now() + 8000;
      const poll = () => {
        if (responses.has(id)) return resolve(responses.get(id));
        if (Date.now() > deadline) return reject(new Error(`Timeout waiting for MCP ${method}`));
        setTimeout(poll, 30);
      };
      poll();
    });

  const init = await rpc(1, "initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0" },
  });
  assert.equal(init.result?.serverInfo?.name, "shorts-studio-mcp");
  const toolsRes = await rpc(2, "tools/list");
  assert.equal(toolsRes.result.tools.length, studioToolInfos.length);
  assert.ok(toolsRes.result.tools.some((t) => t.name === "youtube_post_comment"));
  const resList = await rpc(3, "resources/list");
  assert.ok(resList.result.resources.some((r) => r.uri === "shorts-studio://setup"));
  const statusCall = await rpc(4, "tools/call", { name: "studio_status", arguments: {} });
  assert.ok(!statusCall.result.isError);
  child.kill();
  console.log(`PASS: MCP server registered all ${studioToolInfos.length} tools + shorts-studio://setup resource`);

  // 6. End-to-end 1080x1920 edit + native overlay render + per-track loudness stability + frame inspection
  const clip1 = path.join(tmpDir, "clip1.mp4");
  const voFile = path.join(tmpDir, "vo.mp3");
  const alignFile = path.join(tmpDir, "vo.alignment.json");
  const musicFile = path.join(tmpDir, "music.mp3");
  const sfxFile = path.join(tmpDir, "sfx_hit.mp3");

  execFileSync(FFMPEG, [
    "-v", "error", "-y",
    "-f", "lavfi", "-i", "testsrc2=size=270x480:rate=30:duration=4.2",
    "-f", "lavfi", "-i", "sine=frequency=220:duration=4.2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip1,
  ]);
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=4.0,volume=-18dB", "-c:a", "libmp3lame", voFile]);
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=110:duration=2.0", "-c:a", "libmp3lame", musicFile]);
  // Loud 0.3s transient SFX spike mid-timeline to guarantee it NEVER causes post-SFX voice volume drop
  execFileSync(FFMPEG, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=0.3,volume=0dB", "-c:a", "libmp3lame", sfxFile]);
  fs.writeFileSync(
    alignFile,
    JSON.stringify({
      text: "One genius survived.",
      words: [
        { word: "One", start: 0.2, end: 0.6 },
        { word: "genius", start: 0.65, end: 1.4 },
        { word: "survived.", start: 1.45, end: 3.6 },
      ],
    }),
  );

  const edited = await editVideo({
    name: "smoke",
    width: 1080,
    height: 1920,
    fps: 30,
    clips: [{ file: clip1, start: 0, end: 4.0, volume: 0.0, zoom: { from: 1.0, to: 1.25 }, shake: { at: 1.5, duration: 0.25, intensity: 10 } }],
    voiceover: { file: voFile },
    music: { file: musicFile, volume: 0.16, duck: true },
    sfx: [{ file: sfxFile, at: 1.5, volume: 0.7 }],
    overlays: {
      hook: { text: "1 GENIUS VS 100 IDIOTS", start: 0, end: 2.0 },
      year_badges: [{ text: "YEAR 1000", start: 0, end: 4.0 }],
      scoreboards: [{ left_label: "GENIUS", left_value: "1", right_label: "IDIOTS", right_value: "0", start: 0, end: 4.0 }],
    },
  });

  const probed = await probeMedia(edited.file);
  assert.equal(probed.width, 1080);
  assert.equal(probed.height, 1920);
  assert.equal(probed.video_codec, "h264");
  assert.equal(probed.audio_codec, "aac");
  // Verify audio RMS before SFX (0.2-1.2s) vs after SFX (2.2-3.5s) stays stable (<1.5 dB drift)
  const getMeanDb = (ss, t) => {
    const res = spawnSync(
      FFMPEG,
      ["-hide_banner", "-ss", String(ss), "-t", String(t), "-i", edited.file, "-af", "volumedetect", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    const m = (res.stderr ?? "").match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
    assert.ok(m, `Expected mean_volume from volumedetect, got: ${res.stderr}`);
    return Number(m[1]);
  };
  const preSfxDb = getMeanDb(0.2, 1.0);
  const postSfxDb = getMeanDb(2.2, 1.3);
  assert.ok(
    Math.abs(postSfxDb - preSfxDb) < 1.5,
    `Voice level drifted after loud SFX: pre=${preSfxDb} dB, post=${postSfxDb} dB`,
  );
  const sheet = await inspectFrames({ file: edited.file, timestamps: [0.8, 2.4] });
  assert.ok(fs.existsSync(sheet.file));
  console.log(
    `PASS: End-to-end 1080x1920 render, loudness stability (pre=${preSfxDb} dB, post=${postSfxDb} dB) & QA sheet (${probed.duration_sec}s, ${probed.size_mb} MB)`,
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
