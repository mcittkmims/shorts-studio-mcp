#!/usr/bin/env node
// Standalone Shorts Studio MCP server (ElevenLabs, FFmpeg + CoreGraphics Editor, YouTube Shorts, TikTok).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "./config.js";
import { callStudioTool, studioToolInfos } from "./tools.js";

const instructions = [
  "End-to-end 9:16 YouTube Shorts & TikTok studio: ElevenLabs narration/SFX, FFmpeg + native macOS CoreGraphics editing, official YouTube/TikTok uploads, and audience retention review.",
  "Start with studio_status to check ffmpeg, studio-overlay, API keys, and OAuth tokens. Read shorts-studio://setup for credential setup.",
  "Recommended pipeline: elevenlabs_generate (MP3 + word alignment) -> video_edit (9:16 + auto captions/HUD/ducked music) -> video_inspect_frames (visual QA) -> youtube_upload_short / tiktok_upload -> youtube_analytics / tiktok_analytics / studio_review.",
].join("\n");

const server = new Server(
  { name: "shorts-studio-mcp", version: "0.1.0" },
  { capabilities: { tools: {}, resources: {} }, instructions },
);

const resources = [
  {
    uri: "shorts-studio://setup",
    name: "Shorts Studio Setup & Tool Guide",
    description: "Credential setup (ElevenLabs, YouTube Data & Analytics APIs, TikTok API) and full tool guide.",
    mimeType: "text/markdown",
    file: path.join(repoRoot, "docs", "SETUP.md"),
  },
];

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: resources.map(({ uri, name, description, mimeType }) => ({ uri, name, description, mimeType })),
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const entry = resources.find((r) => r.uri === req.params.uri);
  if (!entry) throw new Error(`unknown resource: ${req.params.uri}`);
  if (!fs.existsSync(entry.file)) throw new Error(`resource file missing: ${path.basename(entry.file)}`);
  return {
    contents: [{ uri: entry.uri, mimeType: entry.mimeType, text: fs.readFileSync(entry.file, "utf8") }],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: studioToolInfos,
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  try {
    const result = await callStudioTool(name, args);
    const content: Array<Record<string, unknown>> = [{ type: "text", text: JSON.stringify(result, null, 2) }];
    if (result && typeof result === "object" && "file" in result) {
      const file = String((result as { file: string }).file);
      const mimeType = file.endsWith(".png") ? "image/png" : file.endsWith(".jpg") ? "image/jpeg" : null;
      if (mimeType && fs.existsSync(file)) {
        content.push({ type: "image", data: fs.readFileSync(file).toString("base64"), mimeType });
      }
    }
    return { content };
  } catch (e) {
    return { content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
});

await server.connect(new StdioServerTransport());
