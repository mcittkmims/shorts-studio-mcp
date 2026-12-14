<div align="center">

# Shorts Studio MCP

**End-to-end 9:16 YouTube Shorts & TikTok production, uploading, and retention analytics over MCP & CLI.**

[![Platform: macOS](https://img.shields.io/badge/macOS-CoreGraphics_%2B_FFmpeg-000000?logo=apple&logoColor=white)](#requirements)
[![MCP Tools: 21](https://img.shields.io/badge/MCP_Tools-21-6366f1)](#tool-reference)
[![Stack](https://img.shields.io/badge/TypeScript_%C2%B7_Swift_%C2%B7_FFmpeg-334155)](#architecture)
[![License: MIT](https://img.shields.io/badge/License-MIT-0ea5e9)](LICENSE)

</div>

---

**Shorts Studio MCP** gives AI assistants (Claude, Cursor, Antigravity, or any MCP client) and CLI scripts everything needed to turn raw game or screen clips into finished vertical **YouTube Shorts** and **TikTok** videos, publish them via official APIs, and inspect **second-by-second audience retention curves** to iterate on hooks and pacing.

Designed to pair seamlessly with capture MCP servers (such as [worldbox-mcp](https://github.com/mcittkmims/worldbox-mcp)) or any local MP4 footage.

## What It Can Do

| Domain | Tools | Capabilities |
|---|---|---|
| **ElevenLabs Audio** | `elevenlabs_voices`, `elevenlabs_usage`, `elevenlabs_generate`, `elevenlabs_sfx` | Browse voices, check quota, generate narration via `/with-timestamps` (returns MP3 + word-level `.alignment.json`), and optionally generate custom SFX |
| **Real CC0 SFX Library** | `sfx_search`, `sfx_download` | Search and download real human-recorded CC0 Public Domain sound effects & music beds (Lots of Sounds zero-key API by default, Freesound API v2 when `FREESOUND_API_KEY` is set, or cached `out/sfx_lib/`) |
| **9:16 Video Editing & QA** | `video_probe`, `video_edit`, `video_inspect_frames` | Multi-clip trim & concat, speed ramps, Nearest-Neighbor pixel-art zoom & smooth punch-ins, impact camera shake, broadcast per-track audio mastering (time-invariant vocal leveling, peak-normalized SFX, sidechain-ducked music, transparent master limiter), clean borderless CoreGraphics captions / hooks / year badges / scoreboards, and inline QA contact sheets |
| **YouTube Shorts & Retention** | `youtube_auth`, `youtube_upload_short`, `youtube_post_comment`, `youtube_list_videos`, `youtube_analytics` | Loopback OAuth 2.0 + PKCE with auto-refresh, resumable Short uploads (`private` default), top-level comment & reply posting, channel video listings, and second-by-second `audienceWatchRatio` retention curve diagnostics (3s hook hold, engaged-view ratio, steepest drop-off second, rewatch spikes, verdict) |
| **TikTok Posting & Stats** | `tiktok_auth`, `tiktok_creator_info`, `tiktok_upload`, `tiktok_analytics`, `tiktok_log_retention` | TikTok OAuth v2 + PKCE, chunked `FILE_UPLOAD` to **Draft Inbox** (works pre-audit) or **Direct Post**, Display API view/like/comment/share metrics, and TikTok Studio retention logging |
| **Studio Control** | `studio_status`, `studio_review` | Verify binaries, keys, and OAuth tokens; review cross-platform YouTube Shorts + TikTok performance and retention verdicts side by side |

## Architecture

```mermaid
flowchart LR
    AI["AI Client or CLI"] <-->|"MCP (stdio) or scripts/studio.mjs"| Server["Shorts Studio Server<br/>src/ (TypeScript)"]
    Server -->|"REST + Timestamps"| EL["ElevenLabs API<br/>Narration"]
    Server -->|"CC0 Search & Download"| SFX["Real CC0 SFX<br/>Lots of Sounds / Freesound"]
    Server -->|"CoreGraphics PNGs"| OV["native/studio-overlay<br/>(Swift)"]
    Server -->|"Single-Pass Render"| FF["FFmpeg / FFprobe<br/>1080x1920 H.264 + AAC"]
    Server -->|"OAuth2 + Resumable + Analytics v2"| YT["YouTube Shorts &<br/>Analytics API"]
    Server -->|"OAuth2 PKCE + Content Posting + Display"| TT["TikTok API v2"]
```

- **Zero heavy dependencies:** Only `@modelcontextprotocol/sdk` in `package.json`—uses Node.js 22+ built-in `fetch`, `http`, and `crypto`.
- **Native macOS typography (`native/overlay.swift`):** Renders deduplicated `1080×1920` transparent RGBA PNG overlays in parallel using Apple CoreGraphics/CoreText and feeds a single `ffconcat` stream to FFmpeg, so it works even on minimal FFmpeg builds without `libass`/`drawtext`.
- **Safe credential storage:** Secrets stay in gitignored `.env`; OAuth tokens and performance history live in `~/.config/shorts-studio/` (`chmod 600`).

## Quick Start

### Requirements
- **macOS** with Xcode Command Line Tools (`swiftc`)
- **Node.js 20+**
- **FFmpeg & FFprobe** (`brew install ffmpeg`)

### 1. Build
```bash
./scripts/build.sh
```

### 2. Configure Credentials
```bash
cp .env.example .env
```
Follow [docs/SETUP.md](docs/SETUP.md) to add your ElevenLabs API key, YouTube OAuth desktop client, and/or TikTok app credentials.

### 3. Connect Your MCP Client
```json
{
  "mcpServers": {
    "shorts-studio": {
      "command": "node",
      "args": ["/absolute/path/to/shorts-studio-mcp/dist/index.js"]
    }
  }
}
```

### 4. Or Use Directly From the CLI
```bash
node scripts/studio.mjs --list
node scripts/studio.mjs studio_status '{}'
node scripts/studio.mjs elevenlabs_voices '{"search":"narrative"}'
```

### 5. Run Verification Tests
```bash
npm test
```

## Tool Reference

See [docs/SETUP.md](docs/SETUP.md) (also exposed as the `shorts-studio://setup` MCP resource) for credential setup and complete tool descriptions.

## License

[MIT](LICENSE)
