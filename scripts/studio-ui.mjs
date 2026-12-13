#!/usr/bin/env node
// Shorts Studio Desktop UI — 100% compliant with TikTok Login Kit, Content Posting API (Direct Post + Inbox), and Display API UX Guidelines.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { editsDir, loadTokens, repoRoot } = await import(path.join(root, "dist", "config.js"));
const { probeMedia } = await import(path.join(root, "dist", "editor.js"));
const { tiktokAnalytics, tiktokAuth, tiktokCreatorInfo, tiktokUpload } = await import(path.join(root, "dist", "tiktok.js"));

const PORT = Number(process.env.SHORTS_STUDIO_UI_PORT ?? 47893);

function findLocalVideos() {
  const dirs = [
    editsDir,
    path.resolve(repoRoot, "..", "published", "videos"),
  ];
  const seen = new Set();
  const list = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    for (const name of fs.readdirSync(d)) {
      if (!name.toLowerCase().endsWith(".mp4")) continue;
      const full = path.join(d, name);
      if (seen.has(name)) continue;
      seen.add(name);
      const stat = fs.statSync(full);
      list.push({ name, file: full, size_mb: Number((stat.size / (1024 * 1024)).toFixed(2)) });
    }
  }
  return list;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Shorts Studio — Desktop Publisher</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #090d16; color: #e5e7eb; font-size: 14px; line-height: 1.5;
    }
    header {
      display: flex; align-items: center; justify-content: space-between;
      padding: 14px 24px; background: #0f1625; border-bottom: 1px solid #1e293b;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand img { width: 36px; height: 36px; border-radius: 9px; }
    .brand h1 { margin: 0; font-size: 17px; color: #fff; }
    .brand span { font-size: 12px; color: #94a3b8; display: block; }
    .account-bar { display: flex; align-items: center; gap: 12px; }
    .avatar { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; background: #1e293b; }
    .pill { padding: 4px 10px; border-radius: 999px; font-size: 12px; background: #172554; color: #93c5fd; border: 1px solid #1d4ed8; }
    .pill.ok { background: #052e16; color: #86efac; border-color: #15803d; }
    .btn {
      border: 0; border-radius: 8px; padding: 9px 15px; font-weight: 600; cursor: pointer;
      font-size: 13px; transition: opacity .15s;
    }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .btn-primary { background: #fe2c55; color: #fff; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; }
    .tabs { display: flex; gap: 6px; padding: 14px 24px 0; border-bottom: 1px solid #1e293b; background: #0c1220; }
    .tab {
      padding: 10px 16px; border: 0; background: transparent; color: #94a3b8; cursor: pointer;
      font-weight: 600; border-bottom: 2px solid transparent;
    }
    .tab.active { color: #fff; border-bottom-color: #fe2c55; }
    main { max-width: 1120px; margin: 22px auto; padding: 0 24px 48px; }
    .grid { display: grid; grid-template-columns: 330px 1fr; gap: 22px; align-items: start; }
    .card {
      background: #111827; border: 1px solid #1f2937; border-radius: 12px; padding: 18px;
    }
    .card h2 { margin: 0 0 12px; font-size: 15px; color: #f8fafc; }
    video { width: 100%; border-radius: 10px; background: #000; max-height: 520px; }
    .field { margin-bottom: 14px; }
    label.lbl { display: block; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; font-size: 13px; }
    select, textarea, input[type="text"], input[type="number"] {
      width: 100%; background: #0b1120; color: #f8fafc; border: 1px solid #334155;
      border-radius: 8px; padding: 9px 11px; font-family: inherit; font-size: 13px;
    }
    textarea { min-height: 82px; resize: vertical; }
    .row { display: flex; gap: 14px; flex-wrap: wrap; align-items: center; }
    .check { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; }
    .check.disabled { opacity: .45; cursor: not-allowed; }
    .subbox {
      margin-top: 10px; padding: 12px; border-radius: 8px; background: #0b1120; border: 1px solid #1e293b;
    }
    .hint { font-size: 12px; color: #94a3b8; margin-top: 4px; }
    .warn { font-size: 12px; color: #fbbf24; margin-top: 6px; }
    .err { font-size: 12px; color: #f87171; margin-top: 6px; }
    .notice {
      padding: 12px 14px; border-radius: 8px; background: #0c1b2a; border: 1px solid #1e3a5f;
      color: #bae6fd; font-size: 13px; margin-top: 14px;
    }
    .notice.success { background: #052e16; border-color: #166534; color: #bbf7d0; }
    .consent {
      font-size: 12.5px; color: #cbd5e1; padding: 10px 12px; border-radius: 8px;
      background: #0f172a; border: 1px solid #334155; margin: 14px 0;
    }
    .consent a { color: #38bdf8; }
    .stats-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; margin-bottom: 18px; }
    .stat { background: #0b1120; border: 1px solid #1e293b; border-radius: 10px; padding: 14px; }
    .stat .k { font-size: 12px; color: #94a3b8; }
    .stat .v { font-size: 22px; font-weight: 700; color: #fff; margin-top: 4px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px; border-bottom: 1px solid #1f2937; }
    th { color: #94a3b8; font-weight: 600; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <img src="/icon.png" alt="Shorts Studio" />
      <div>
        <h1>Shorts Studio</h1>
        <span>Desktop Video Publishing &amp; Retention Studio</span>
      </div>
    </div>
    <div class="account-bar">
      <img id="avatar" class="avatar hidden" alt="Creator avatar" />
      <div id="accountLabel" class="pill">Checking TikTok connection...</div>
      <button id="btnConnect" class="btn btn-secondary">Connect TikTok (Login Kit)</button>
    </div>
  </header>

  <div class="tabs">
    <button class="tab active" data-tab="publish">Publish Video (Content Posting API)</button>
    <button class="tab" data-tab="analytics">Profile &amp; Video Analytics (Display API)</button>
  </div>

  <main>
    <section id="tab-publish" class="grid">
      <div class="card">
        <h2>Video Preview</h2>
        <div class="field">
          <label class="lbl" for="videoSelect">Rendered Video File</label>
          <select id="videoSelect"></select>
        </div>
        <video id="preview" controls playsinline></video>
        <div id="videoMeta" class="hint" style="margin-top:8px;"></div>
        <div id="durationWarn" class="err hidden"></div>
        <div class="field" style="margin-top:12px;">
          <label class="lbl" for="coverRange">Cover Frame Timestamp: <span id="coverLabel">1.0s (1000 ms)</span></label>
          <input id="coverRange" type="range" min="0" max="10000" step="100" value="1000" style="width:100%;" />
          <div class="hint">Scrub to preview and choose the exact thumbnail frame (<code>video_cover_timestamp_ms</code>).</div>
        </div>
      </div>

      <div class="card">
        <h2>Post Details &amp; TikTok Publishing Controls</h2>

        <div id="creatorBanner" class="subbox" style="margin-bottom:14px;">
          <strong>Publishing to TikTok account:</strong> <span id="creatorName">Loading creator info...</span>
          <div id="creatorLimits" class="hint"></div>
        </div>

        <div class="field">
          <label class="lbl" for="modeSelect">Upload Method</label>
          <select id="modeSelect">
            <option value="direct">Direct Post to TikTok Profile (video.publish)</option>
            <option value="inbox">Send to TikTok Draft Inbox (video.upload)</option>
          </select>
        </div>

        <div class="field">
          <label class="lbl" for="captionInput">Title / Caption (editable)</label>
          <textarea id="captionInput" maxlength="2200" placeholder="Enter your TikTok caption and hashtags..."></textarea>
          <div class="hint"><span id="charCount">0</span> / 2200 characters</div>
        </div>

        <div id="directFields">
          <div class="field">
            <label class="lbl" for="privacySelect">Who can watch this video <span style="color:#f87171">*</span></label>
            <select id="privacySelect">
              <option value="">-- Select privacy level --</option>
            </select>
            <div id="privacyHint" class="hint">Required: choose who can view your video (populated from your TikTok creator settings).</div>
          </div>

          <div class="field">
            <label class="lbl">Allow users to (Interaction Settings)</label>
            <div class="row">
              <label id="lblComment" class="check"><input id="chkComment" type="checkbox" /> Comment</label>
              <label id="lblDuet" class="check"><input id="chkDuet" type="checkbox" /> Duet</label>
              <label id="lblStitch" class="check"><input id="chkStitch" type="checkbox" /> Stitch</label>
            </div>
            <div class="hint">All interaction settings are off by default; options disabled in your TikTok account settings are locked.</div>
          </div>

          <div class="field">
            <label class="check" style="font-weight:600; color:#f8fafc;">
              <input id="chkCommercial" type="checkbox" /> Disclose video content (Commercial Content Disclosure)
            </label>
            <div class="hint">Turn on to disclose that this video promotes goods or services in exchange for something of value.</div>
            <div id="commercialOptions" class="subbox hidden">
              <label class="check" style="margin-bottom:8px;">
                <input id="chkBrandOrganic" type="checkbox" />
                <span><strong>Your brand</strong> — You are promoting yourself or your own business.</span>
              </label>
              <label class="check">
                <input id="chkBrandContent" type="checkbox" />
                <span><strong>Branded content</strong> — You are promoting another brand or a third party.</span>
              </label>
              <div id="commercialStatus" class="warn"></div>
            </div>
          </div>
        </div>

        <div id="consentBox" class="consent">
          By posting, you agree to TikTok's <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.
        </div>

        <div class="row">
          <button id="btnPost" class="btn btn-primary" disabled>Post to TikTok</button>
          <span id="postValidation" class="hint"></span>
        </div>

        <div id="postStatus" class="notice hidden"></div>
      </div>
    </section>

    <section id="tab-analytics" class="hidden">
      <div class="card">
        <div class="row" style="justify-content:space-between; margin-bottom:14px;">
          <h2 style="margin:0;">Creator Metrics &amp; Published Videos (Display API)</h2>
          <button id="btnRefreshStats" class="btn btn-secondary">Refresh from TikTok API</button>
        </div>
        <div id="statsCards" class="stats-grid">
          <div class="stat"><div class="k">Account</div><div id="stUser" class="v">—</div></div>
          <div class="stat"><div class="k">Followers</div><div id="stFollowers" class="v">—</div></div>
          <div class="stat"><div class="k">Total Likes</div><div id="stLikes" class="v">—</div></div>
          <div class="stat"><div class="k">Videos</div><div id="stVideos" class="v">—</div></div>
        </div>
        <table>
          <thead>
            <tr>
              <th>Title / Description</th>
              <th>Views</th>
              <th>Likes</th>
              <th>Comments</th>
              <th>Shares</th>
              <th>Duration</th>
            </tr>
          </thead>
          <tbody id="videosBody">
            <tr><td colspan="6" style="color:#94a3b8;">Click "Refresh from TikTok API" to load your video metrics.</td></tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>

  <script>
    const PRIVACY_LABELS = {
      PUBLIC_TO_EVERYONE: "Everyone (Public)",
      MUTUAL_FOLLOW_FRIENDS: "Friends (Mutual followers)",
      FOLLOWER_OF_CREATOR: "Followers",
      SELF_ONLY: "Only you (Private)",
    };

    let creatorInfo = null;
    let videos = [];
    let currentProbe = null;

    const $ = (id) => document.getElementById(id);

    document.querySelectorAll(".tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const t = btn.dataset.tab;
        $("tab-publish").classList.toggle("hidden", t !== "publish");
        $("tab-analytics").classList.toggle("hidden", t !== "analytics");
        if (t === "analytics") loadAnalytics();
      });
    });

    function updateConsentAndValidation() {
      const mode = $("modeSelect").value;
      $("directFields").classList.toggle("hidden", mode !== "direct");
      const isCommercial = $("chkCommercial").checked;
      const brandOrganic = $("chkBrandOrganic").checked;
      const brandContent = $("chkBrandContent").checked;

      $("commercialOptions").classList.toggle("hidden", !isCommercial);

      // TikTok rule: Branded content cannot be set to SELF_ONLY (private)
      const selfOpt = Array.from($("privacySelect").options).find((o) => o.value === "SELF_ONLY");
      if (selfOpt) {
        const blockPrivate = isCommercial && brandContent;
        selfOpt.disabled = blockPrivate;
        selfOpt.title = blockPrivate ? "Branded content visibility cannot be set to private." : "";
        if (blockPrivate && $("privacySelect").value === "SELF_ONLY") {
          $("privacySelect").value = "";
        }
      }

      if (isCommercial) {
        if (brandContent && brandOrganic) {
          $("commercialStatus").textContent = "Your photo/video will be labeled as 'Paid partnership'. Branded content visibility cannot be set to private.";
        } else if (brandContent) {
          $("commercialStatus").textContent = "Your photo/video will be labeled as 'Paid partnership'. Branded content visibility cannot be set to private.";
        } else if (brandOrganic) {
          $("commercialStatus").textContent = "Your photo/video will be labeled as 'Promotional content'.";
        } else {
          $("commercialStatus").textContent = "You need to indicate if your content promotes yourself, a third party, or both.";
        }
      }

      if (mode === "direct" && isCommercial && brandContent) {
        $("consentBox").innerHTML = 'By posting, you agree to TikTok\\'s <a href="https://www.tiktok.com/legal/page/global/bc-policy/en" target="_blank" rel="noreferrer">Branded Content Policy</a> and <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.';
      } else {
        $("consentBox").innerHTML = 'By posting, you agree to TikTok\\'s <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noreferrer">Music Usage Confirmation</a>.';
      }

      let reason = "";
      const maxDur = creatorInfo?.max_video_post_duration_sec ?? 3600;
      if (!creatorInfo) reason = "Connect your TikTok account first.";
      else if (!$("videoSelect").value) reason = "Select a rendered video.";
      else if (currentProbe && currentProbe.duration_sec > maxDur) reason = "Video exceeds your account's maximum post duration (" + maxDur + "s).";
      else if (mode === "direct" && !$("privacySelect").value) reason = "Select a privacy level before posting.";
      else if (mode === "direct" && isCommercial && !brandOrganic && !brandContent) reason = "Select Your brand and/or Branded content to continue.";

      $("btnPost").disabled = Boolean(reason);
      $("btnPost").title = reason;
      $("postValidation").textContent = reason;
      $("btnPost").textContent = mode === "direct" ? "Post to TikTok" : "Send Draft to TikTok Inbox";
    }

    async function loadCreator() {
      try {
        const res = await fetch("/api/creator");
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "Not authenticated");
        creatorInfo = data.creator;
        const nick = creatorInfo.creator_nickname || data.token?.display_name || "Creator";
        const uname = creatorInfo.creator_username || data.token?.username || "";
        $("accountLabel").textContent = uname ? "@" + uname + " (Connected)" : nick + " (Connected)";
        $("accountLabel").classList.add("ok");
        if (creatorInfo.creator_avatar_url) {
          $("avatar").src = creatorInfo.creator_avatar_url;
          $("avatar").classList.remove("hidden");
        }
        $("creatorName").textContent = nick + (uname ? " (@" + uname + ")" : "");
        $("creatorLimits").textContent = "Max video duration: " + (creatorInfo.max_video_post_duration_sec ?? "—") + "s";

        // Populate privacy dropdown dynamically with NO default selected
        const sel = $("privacySelect");
        sel.innerHTML = '<option value="">-- Select privacy level --</option>';
        for (const opt of creatorInfo.privacy_level_options || []) {
          const el = document.createElement("option");
          el.value = opt;
          el.textContent = PRIVACY_LABELS[opt] || opt;
          sel.appendChild(el);
        }

        // Interaction settings: OFF by default, lock if disabled by creator account settings
        const applyToggle = (chkId, lblId, disabledByAccount) => {
          const chk = $(chkId);
          const lbl = $(lblId);
          chk.checked = false;
          chk.disabled = Boolean(disabledByAccount);
          lbl.classList.toggle("disabled", Boolean(disabledByAccount));
          lbl.title = disabledByAccount ? "Disabled in your TikTok account privacy settings" : "";
        };
        applyToggle("chkComment", "lblComment", creatorInfo.comment_disabled);
        applyToggle("chkDuet", "lblDuet", creatorInfo.duet_disabled);
        applyToggle("chkStitch", "lblStitch", creatorInfo.stitch_disabled);
      } catch (e) {
        creatorInfo = null;
        $("accountLabel").textContent = "Not connected";
        $("creatorName").textContent = "Click 'Connect TikTok (Login Kit)' to sign in.";
      }
      updateConsentAndValidation();
    }

    async function loadVideos() {
      const res = await fetch("/api/videos");
      const data = await res.json();
      videos = data.videos || [];
      const sel = $("videoSelect");
      sel.innerHTML = "";
      for (const v of videos) {
        const opt = document.createElement("option");
        opt.value = v.file;
        opt.textContent = v.name + " (" + v.size_mb + " MB)";
        sel.appendChild(opt);
      }
      if (videos.length > 0) await selectVideo(videos[0].file);
    }

    async function selectVideo(file) {
      $("preview").src = "/api/video?file=" + encodeURIComponent(file);
      const res = await fetch("/api/probe?file=" + encodeURIComponent(file));
      currentProbe = await res.json();
      $("videoMeta").textContent = currentProbe.width + "x" + currentProbe.height + " · " + currentProbe.fps + " fps · " + currentProbe.duration_sec + "s · " + currentProbe.size_mb + " MB";
      const maxMs = Math.max(1000, Math.floor((currentProbe.duration_sec - 0.2) * 1000));
      $("coverRange").max = String(maxMs);
      $("coverRange").value = String(Math.min(1000, maxMs));
      $("coverLabel").textContent = ($("coverRange").value / 1000).toFixed(1) + "s (" + $("coverRange").value + " ms)";
      const maxDur = creatorInfo?.max_video_post_duration_sec ?? 3600;
      const tooLong = currentProbe.duration_sec > maxDur;
      $("durationWarn").classList.toggle("hidden", !tooLong);
      $("durationWarn").textContent = tooLong ? "Video duration (" + currentProbe.duration_sec + "s) exceeds TikTok creator limit (" + maxDur + "s)." : "";
      updateConsentAndValidation();
    }

    async function loadAnalytics() {
      $("videosBody").innerHTML = '<tr><td colspan="6" style="color:#94a3b8;">Loading live TikTok Display API metrics...</td></tr>';
      try {
        const res = await fetch("/api/analytics");
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "Failed to load analytics");
        const u = data.user || {};
        $("stUser").textContent = u.display_name || "Connected";
        $("stFollowers").textContent = u.follower_count ?? "—";
        $("stLikes").textContent = u.likes_count ?? "—";
        $("stVideos").textContent = u.video_count ?? (data.videos?.length ?? 0);
        const rows = data.videos || [];
        if (rows.length === 0) {
          $("videosBody").innerHTML = '<tr><td colspan="6" style="color:#94a3b8;">No public videos returned yet.</td></tr>';
          return;
        }
        $("videosBody").innerHTML = rows.map((v) =>
          "<tr><td>" + (v.title || v.video_description || v.id).slice(0, 72) + "</td><td>" + v.views + "</td><td>" + v.likes + "</td><td>" + v.comments + "</td><td>" + v.shares + "</td><td>" + v.duration_sec + "s</td></tr>"
        ).join("");
      } catch (e) {
        $("videosBody").innerHTML = '<tr><td colspan="6" style="color:#f87171;">' + e.message + "</td></tr>";
      }
    }

    $("videoSelect").addEventListener("change", (e) => selectVideo(e.target.value));
    $("coverRange").addEventListener("input", (e) => {
      const ms = Number(e.target.value);
      $("coverLabel").textContent = (ms / 1000).toFixed(1) + "s (" + ms + " ms)";
      $("preview").currentTime = ms / 1000;
    });
    $("captionInput").addEventListener("input", () => {
      $("charCount").textContent = String($("captionInput").value.length);
    });
    ["modeSelect", "privacySelect", "chkCommercial", "chkBrandOrganic", "chkBrandContent"].forEach((id) => {
      $(id).addEventListener("change", updateConsentAndValidation);
    });

    $("btnConnect").addEventListener("click", async () => {
      $("btnConnect").disabled = true;
      $("btnConnect").textContent = "Waiting for TikTok Login...";
      try {
        const res = await fetch("/api/auth", { method: "POST" });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "OAuth failed");
        await loadCreator();
      } catch (e) {
        alert("TikTok login error: " + e.message);
      } finally {
        $("btnConnect").disabled = false;
        $("btnConnect").textContent = "Connect TikTok (Login Kit)";
      }
    });

    $("btnRefreshStats").addEventListener("click", loadAnalytics);

    $("btnPost").addEventListener("click", async () => {
      const mode = $("modeSelect").value;
      const isCommercial = $("chkCommercial").checked;
      const payload = {
        file: $("videoSelect").value,
        mode,
        caption: $("captionInput").value.trim(),
        privacy_level: $("privacySelect").value || "SELF_ONLY",
        video_cover_timestamp_ms: Number($("coverRange").value),
        disable_comment: !$("chkComment").checked,
        disable_duet: !$("chkDuet").checked,
        disable_stitch: !$("chkStitch").checked,
        brand_organic_toggle: isCommercial ? $("chkBrandOrganic").checked : false,
        brand_content_toggle: isCommercial ? $("chkBrandContent").checked : false,
        poll_timeout_seconds: 90,
      };
      $("btnPost").disabled = true;
      $("postStatus").className = "notice";
      $("postStatus").classList.remove("hidden");
      $("postStatus").textContent = "Uploading video chunks to TikTok... Please wait.";
      try {
        const res = await fetch("/api/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "Upload failed");
        $("postStatus").className = "notice success";
        $("postStatus").innerHTML =
          "<strong>Submitted to TikTok!</strong> Status: <code>" + (data.status || "PROCESSING") + "</code> · Publish ID: <code>" + data.publish_id + "</code><br/>" +
          "Your video has been sent to TikTok and may take a few minutes to process and appear on your profile.";
      } catch (e) {
        $("postStatus").className = "notice";
        $("postStatus").style.borderColor = "#991b1b";
        $("postStatus").style.color = "#fecaca";
        $("postStatus").textContent = "Upload error: " + e.message;
      } finally {
        updateConsentAndValidation();
      }
    });

    // Pre-fill editable caption example
    $("captionInput").value = "I gave 1 sheep max-intelligence DNA vs 100 humans in WorldBox. After 150 years I built ONE bridge... #worldbox #worldboxgameplay #worldboxexperiment #gaming #simulation #fyp";
    $("charCount").textContent = String($("captionInput").value.length);

    loadCreator();
    loadVideos();
  </script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(HTML);
      return;
    }
    if (url.pathname === "/icon.png" && req.method === "GET") {
      const iconPath = path.join(repoRoot, "docs", "icon-1024.png");
      res.writeHead(200, { "Content-Type": "image/png" });
      fs.createReadStream(iconPath).pipe(res);
      return;
    }
    if (url.pathname === "/api/creator" && req.method === "GET") {
      const creator = await tiktokCreatorInfo();
      const token = loadTokens().tiktok ?? null;
      sendJson(res, 200, { creator, token: token ? { display_name: token.display_name, username: token.username } : null });
      return;
    }
    if (url.pathname === "/api/videos" && req.method === "GET") {
      sendJson(res, 200, { videos: findLocalVideos() });
      return;
    }
    if (url.pathname === "/api/probe" && req.method === "GET") {
      const file = url.searchParams.get("file") || "";
      const p = await probeMedia(file);
      sendJson(res, 200, p);
      return;
    }
    if (url.pathname === "/api/video" && req.method === "GET") {
      const file = url.searchParams.get("file") || "";
      if (!file || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const stat = fs.statSync(file);
      const range = req.headers.range;
      if (range) {
        const [s, e] = range.replace(/bytes=/, "").split("-");
        const start = parseInt(s, 10);
        const end = e ? parseInt(e, 10) : stat.size - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": "video/mp4",
        });
        fs.createReadStream(file, { start, end }).pipe(res);
      } else {
        res.writeHead(200, { "Content-Length": stat.size, "Content-Type": "video/mp4" });
        fs.createReadStream(file).pipe(res);
      }
      return;
    }
    if (url.pathname === "/api/auth" && req.method === "POST") {
      const result = await tiktokAuth({ open_browser: true, timeout_seconds: 180 });
      sendJson(res, 200, result);
      return;
    }
    if (url.pathname === "/api/upload" && req.method === "POST") {
      const body = await readJsonBody(req);
      const result = await tiktokUpload(body);
      sendJson(res, 200, result);
      return;
    }
    if (url.pathname === "/api/analytics" && req.method === "GET") {
      const data = await tiktokAnalytics({ max_count: 10 });
      let user = null;
      try {
        const tok = loadTokens().tiktok;
        if (tok?.access_token) {
          const uRes = await fetch(
            "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url,follower_count,following_count,likes_count,video_count",
            { headers: { Authorization: `Bearer ${tok.access_token}` } },
          );
          if (uRes.ok) {
            const uJson = await uRes.json();
            user = uJson?.data?.user ?? null;
          }
        }
      } catch { /* ignore if user.info.stats unavailable */ }
      sendJson(res, 200, { ...data, user });
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  } catch (err) {
    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Shorts Studio Desktop UI running at http://127.0.0.1:${PORT}`);
});
