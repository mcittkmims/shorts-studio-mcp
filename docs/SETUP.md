# Shorts Studio MCP — Credential Setup & Tool Guide

Shorts Studio MCP provides **21 tools** (usable over MCP or via `node scripts/studio.mjs <tool> '<json>'`) covering ElevenLabs narration, real human-recorded CC0 SFX libraries, 9:16 vertical editing, uploading to YouTube Shorts and TikTok, posting YouTube comments, and audience retention diagnostics.

---

## Quick Setup (5 Minutes)

Copy `.env.example` to `.env` in the repository root (`.env` is gitignored):

```bash
cp .env.example .env
```

OAuth access/refresh tokens are **never** written inside the repository—they are stored at `~/.config/shorts-studio/tokens.json` with `chmod 600` (override directory via `SHORTS_STUDIO_CONFIG_DIR`).

### 1. ElevenLabs
1. Go to [ElevenLabs API Keys](https://elevenlabs.io/app/settings/api-keys) and create a key with **Text-to-Speech**, **Sound Generation**, and **Voices/User Read** permissions.
2. Add `ELEVENLABS_API_KEY=...` to `.env`.
3. Browse voices and choose a signature storytelling voice:
   ```bash
   node scripts/studio.mjs elevenlabs_voices '{"search":"narrative"}'
   ```
4. Optionally set `ELEVENLABS_VOICE_ID=...` and `ELEVENLABS_MODEL_ID=eleven_v4` in `.env`.

### 2. YouTube Shorts & Analytics (Google Cloud OAuth)
1. Open [Google Cloud Console](https://console.cloud.google.com/) and create or select a project.
2. Under *APIs & Services → Library*, enable **both**:
   - **YouTube Data API v3**
   - **YouTube Analytics API**
3. Under *Google Auth Platform / OAuth consent screen*, configure an **External** app in **Testing** mode and add your Google account under **Test users**.
4. Under *Credentials → Create Credentials → OAuth client ID*, select **Desktop app**.
5. Copy `YOUTUBE_CLIENT_ID` and `YOUTUBE_CLIENT_SECRET` into `.env`.
6. Authenticate once:
   ```bash
   node scripts/studio.mjs youtube_auth '{}'
   ```

> [!NOTE]
> Unaudited Google Cloud projects are limited by YouTube to `private` uploads until verified. `youtube_upload_short` defaults safely to `privacy_status: "private"`.

### 3. TikTok Content Posting & Display API
1. Go to [TikTok for Developers](https://developers.tiktok.com/) and create an app.
2. Add **Login Kit**, **Content Posting API**, and **Display API**.
3. Under **Login Kit → Redirect URI**, register:
   ```text
   http://127.0.0.1:47892/tiktok/callback
   ```
   (Or set a custom localhost callback in `TIKTOK_REDIRECT_URI` inside `.env`.)
4. Copy `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET` into `.env`.
5. Authenticate once:
   ```bash
   node scripts/studio.mjs tiktok_auth '{}'
   ```

> [!IMPORTANT]
> **Draft Inbox vs. Direct Post:** Before TikTok completes app audit, `mode: "direct"` is restricted to `SELF_ONLY` (private). Using **`mode: "inbox"`** (the default in `tiktok_upload`) delivers your finished MP4 straight to your TikTok app inbox as a ready-to-publish draft immediately.
>
> **TikTok Retention Metrics:** TikTok's public Display API returns `view_count`, `like_count`, `comment_count`, and `share_count`. To evaluate TikTok Studio's watch-time and full-watch % alongside YouTube's retention curve, save those figures with `tiktok_log_retention` and review both via `studio_review`.

### 4. Real CC0 Sound Effects (Optional Freesound Key)
`sfx_search` and `sfx_download` work **out of the box with zero API key** via the Lots of Sounds CC0 Public Domain catalog (real human recordings sourced from Freesound CC0).
If you want access to the full Freesound CC0 catalog (hundreds of thousands of recordings):
1. Request a free API key at [Freesound API v2](https://freesound.org/apiv2/apply/).
2. Add `FREESOUND_API_KEY=...` to `.env`.

---

## Tool Reference

| Tool | Purpose |
|---|---|
| `studio_status` | Verify `ffmpeg`, `ffprobe`, `native/studio-overlay`, API keys, and OAuth token health |
| `studio_review` | Cross-platform YouTube Shorts + TikTok performance & retention summary (`refresh: true` pulls fresh API data) |
| `elevenlabs_voices` | Browse/filter ElevenLabs voices |
| `elevenlabs_usage` | Check remaining ElevenLabs character quota |
| `elevenlabs_generate` | Generate narration MP3 + exact word-level `.alignment.json` via `/with-timestamps` |
| `elevenlabs_sfx` | Generate AI SFX via ElevenLabs `/sound-generation` (optional fallback) |
| `sfx_search` | Search real human-recorded CC0 sound effects & music beds (Lots of Sounds zero-key API, Freesound API v2, or local `out/sfx_lib/`) |
| `sfx_download` | Download a real CC0 sound effect into `out/sfx_lib/` for `video_edit` |
| `video_probe` | Inspect media duration, resolution, fps, codecs, and file size via `ffprobe` |
| `video_edit` | Full 9:16 edit pipeline: clips, speed ramps, Nearest-Neighbor pixel zoom, shake, time-invariant broadcast vocal leveling, peak-normalized SFX, sidechain-ducked music, transparent master limiter, and clean borderless captions/hooks/year badges/scoreboards |
| `video_inspect_frames` | Extract QA frames + combined contact sheet PNG (returned inline over MCP) |
| `youtube_auth` | Run Google OAuth 2.0 + PKCE login (upload, comments, read, and analytics scopes) |
| `youtube_upload_short` | Resumable upload to YouTube Shorts (`private` by default) |
| `youtube_post_comment` | Post a top-level comment (`video_id` + `text`, optional `pin: true` for browser-pin follow-up) or reply (`parent_id` + `text`) |
| `youtube_list_videos` | List recent channel uploads with live stats |
| `youtube_analytics` | Pull channel stats or single-video **second-by-second retention curve** + automated drop-off verdict |
| `tiktok_auth` | Run TikTok OAuth v2 + PKCE login |
| `tiktok_creator_info` | Query allowed privacy levels & max video duration |
| `tiktok_upload` | Chunked `FILE_UPLOAD` to TikTok (`mode: "inbox"` draft or `mode: "direct"`) |
| `tiktok_analytics` | Fetch TikTok video views, likes, comments, shares, and engagement rates |
| `tiktok_log_retention` | Log TikTok Studio watch-time / full-watch % into studio history for `studio_review` |

## Configuration Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `SHORTS_STUDIO_OUT` | `<repo>/out` | Output directory for audio, SFX, edited MP4s, and QA frames |
| `SHORTS_STUDIO_OVERLAY` | `<repo>/native/studio-overlay` | Path to compiled Swift overlay renderer |
| `SHORTS_STUDIO_CONFIG_DIR` | `~/.config/shorts-studio` | Secure directory storing `tokens.json` and `history.json` |
