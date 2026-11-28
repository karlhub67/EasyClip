// "New clip" screen: choose a source, set times, create the job.
import { CONFIG } from "../config.js";
import { formatTime, parseTime, digitsToTime, validateRange } from "../time.js";
import { parseYouTube, validateDirectUrl, validateFile } from "../source.js";
import { createYouTubePlayer, htmlVideoAdapter } from "../player.js";
import * as api from "../api.js";
import { upsertJob, activeJobs } from "../jobs.js";
import { $, esc, formatBytes, toast } from "../util.js";

export function initClipView() {
  const root = $("#view-clip");
  const q = (sel) => $(sel, root);
  const el = {
    banners: q("#banner-slot"),
    tabs: [...root.querySelectorAll(".tab")],
    panels: { youtube: q("#panel-youtube"), file: q("#panel-file"), url: q("#panel-url") },
    ytInput: q("#yt-input"), ytLoad: q("#yt-load"), ytMsg: q("#yt-msg"), ytStage: q("#yt-stage"), ytHost: q("#yt-host"),
    fileInput: q("#file-input"), pickerTitle: q("#picker-title"), fileChip: q("#file-chip"), fileName: q("#file-name"),
    fileMeta: q("#file-meta"), fileMsg: q("#file-msg"), fileStage: q("#file-stage"), fileVideo: q("#file-video"),
    urlInput: q("#url-input"), urlLoad: q("#url-load"), urlMsg: q("#url-msg"), urlStage: q("#url-stage"), urlVideo: q("#url-video"),
    start: q("#start-input"), end: q("#end-input"),
    startErr: q("#start-error"), endErr: q("#end-error"), rangeErr: q("#range-error"),
    length: q("#length-value"), strip: q("#strip"), stripFill: q("#strip-fill"),
    preview: q("#preview-btn"), reset: q("#reset-btn"),
    progress: q("#progress"), progressLabel: q("#progress-label"), progressPct: q("#progress-pct"),
    progressBar: q("#progress-bar"), cancel: q("#cancel-btn"),
    createError: q("#create-error"), create: q("#create-btn"), hint: q("#create-hint"),
  };

  const state = {
    tab: "youtube",
    yt: null,                       // YouTube player adapter once loaded
    file: null, fileObjectUrl: null,
    directUrl: null,                // validated direct link
    filePlayer: htmlVideoAdapter(el.fileVideo),
    urlPlayer: htmlVideoAdapter(el.urlVideo),
    range: null, mediaDuration: null,
    busy: false, abort: null,
    previewTimer: null,
  };

  /* ---------- small helpers ---------- */
  const message = (target, text, kind = "error") => {
    target.innerHTML = text ? `<p class="msg ${kind}" role="${kind === "error" ? "alert" : "status"}">${esc(text)}</p>` : "";
  };
  const activePlayer = () => {
    if (state.tab === "youtube") return state.yt;
    if (state.tab === "file") return state.file ? state.filePlayer : null;
    return state.directUrl ? state.urlPlayer : null;
  };
  const pauseAll = () => {
    try { state.yt?.pause(); } catch { /* player not ready */ }
    el.fileVideo.pause();
    el.urlVideo.pause();
  };

  /* ---------- tabs ---------- */
  function setTab(tab) {
    stopPreview();
    pauseAll();
    state.tab = tab;
    el.tabs.forEach((t) => {
      const on = t.dataset.tab === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    for (const [name, panel] of Object.entries(el.panels)) panel.hidden = name !== tab;
    refresh();
  }
  el.tabs.forEach((t) => t.addEventListener("click", () => setTab(t.dataset.tab)));
  q(".tabs").addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = el.tabs.findIndex((t) => t.dataset.tab === state.tab);
    const next = el.tabs[(i + (e.key === "ArrowRight" ? 1 : el.tabs.length - 1)) % el.tabs.length];
    setTab(next.dataset.tab);
    next.focus();
  });

  /* ---------- YouTube ---------- */
  async function loadYouTube() {
    const parsed = parseYouTube(el.ytInput.value);
    if (!parsed) {
      message(el.ytMsg, "That doesn't look like a YouTube link. Regular, Shorts, live and youtu.be links work.");
      return;
    }
    message(el.ytMsg, "");
    stopPreview();
    state.yt?.destroy?.();
    state.yt = null;
    el.ytStage.hidden = false;
    el.ytLoad.disabled = true;
    el.ytLoad.textContent = "Loading";
    try {
      state.yt = await createYouTubePlayer(el.ytHost, parsed.id, parsed.startSeconds, {
        onError: (m) => message(el.ytMsg, m),
      });
      if (parsed.startSeconds != null && !el.start.value) setTime(el.start, parsed.startSeconds);
    } catch (e) {
      el.ytStage.hidden = true;
      message(el.ytMsg, e.message);
    } finally {
      el.ytLoad.disabled = false;
      el.ytLoad.textContent = "Load";
      refresh();
    }
  }
  el.ytLoad.addEventListener("click", loadYouTube);
  el.ytInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadYouTube(); } });

  /* ---------- uploaded file ---------- */
  el.fileInput.addEventListener("change", () => {
    const f = el.fileInput.files?.[0];
    if (!f) return;
    const problem = validateFile(f, CONFIG.MAX_UPLOAD_BYTES);
    if (problem) { message(el.fileMsg, problem); el.fileInput.value = ""; return; }
    message(el.fileMsg, "");
    if (state.fileObjectUrl) URL.revokeObjectURL(state.fileObjectUrl);
    state.file = f;
    state.fileObjectUrl = URL.createObjectURL(f);
    el.fileVideo.src = state.fileObjectUrl;
    el.fileStage.hidden = false;
    el.fileName.textContent = f.name;
    el.fileMeta.textContent = formatBytes(f.size);
    el.fileChip.hidden = false;
    el.pickerTitle.textContent = "Choose a different video";
    refresh();
  });
  el.fileVideo.addEventListener("loadedmetadata", refresh);
  el.fileVideo.addEventListener("error", () => {
    if (state.file) message(el.fileMsg, "This phone can't preview that format. You can still type the times and upload it.", "warn");
  });

  /* ---------- direct link ---------- */
  function loadDirectUrl() {
    const check = validateDirectUrl(el.urlInput.value);
    if (!check.ok) {
      state.directUrl = null;
      el.urlStage.hidden = true;
      message(el.urlMsg, check.error);
      refresh();
      return;
    }
    message(el.urlMsg, "");
    state.directUrl = check.url;
    el.urlStage.hidden = false;
    el.urlVideo.src = check.url;
    refresh();
  }
  el.urlLoad.addEventListener("click", loadDirectUrl);
  el.urlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadDirectUrl(); } });
  el.urlInput.addEventListener("input", () => {
    if (state.directUrl && validateDirectUrl(el.urlInput.value).url !== state.directUrl) {
      state.directUrl = null;
      refresh();
    }
  });
  el.urlVideo.addEventListener("loadedmetadata", () => { message(el.urlMsg, ""); refresh(); });
  el.urlVideo.addEventListener("error", () => {
    if (state.directUrl) message(el.urlMsg, "This phone can't play that link here. You can still type the times. The server will try to fetch it.", "warn");
  });

  /* ---------- time fields ---------- */
  function setTime(input, seconds) {
    input.value = formatTime(seconds);
    refresh();
  }
  for (const input of [el.start, el.end]) {
    input.addEventListener("input", () => {
      input.value = digitsToTime(input.value);
      refresh();
    });
    // Select the whole time on tap so the next digits replace it. Skipped if typing already started.
    const selectAll = () => {
      const before = input.value;
      setTimeout(() => { if (document.activeElement === input && input.value === before) input.select(); }, 0);
    };
    input.addEventListener("focus", selectAll);
    input.addEventListener("click", selectAll);
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") input.blur(); });
  }
  root.querySelectorAll("[data-nudge]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const [which, delta] = btn.dataset.nudge.split(":");
      const input = which === "start" ? el.start : el.end;
      const current = parseTime(input.value) ?? 0;
      setTime(input, Math.max(0, current + Number(delta)));
    });
  });
  function setFromPlayer(input, label) {
    const p = activePlayer();
    if (!p) { toast("Load a video first"); return; }
    const t = Math.floor(p.getTime());
    setTime(input, t);
    toast(`${label} set to ${formatTime(t)}`);
  }
  q("#set-start").addEventListener("click", () => setFromPlayer(el.start, "Start"));
  q("#set-end").addEventListener("click", () => setFromPlayer(el.end, "End"));

  el.reset.addEventListener("click", () => {
    stopPreview();
    el.start.value = "";
    el.end.value = "";
    refresh();
  });

  /* ---------- preview the selected segment ---------- */
  function stopPreview() {
    clearInterval(state.previewTimer);
    state.previewTimer = null;
    el.preview.textContent = "Preview clip";
  }
  el.preview.addEventListener("click", () => {
    if (state.previewTimer) { activePlayer()?.pause(); stopPreview(); return; }
    const p = activePlayer();
    const r = state.range;
    if (!p) { toast("Load a video first"); return; }
    if (!r?.ready) { toast("Set a valid start and end first"); return; }
    p.seek(r.start);
    p.play();
    el.preview.textContent = "Stop preview";
    state.previewTimer = setInterval(() => {
      if (p.getTime() >= r.end) { p.pause(); stopPreview(); }
    }, 150);
  });

  /* ---------- validation and button state ---------- */
  function createState() {
    const r = state.range;
    if (state.busy) return { ok: false, hint: "" };
    if (state.tab === "youtube") {
      return { ok: false, hint: "YouTube videos can't be clipped directly. Open My file or Direct link to choose what to clip." };
    }
    if (state.tab === "file" && !state.file) return { ok: false, hint: "Choose a video file to clip." };
    if (state.tab === "url" && !state.directUrl) return { ok: false, hint: "Load a direct video link to clip." };
    if (r.startMissing || r.endMissing) return { ok: false, hint: "Set a start and an end time." };
    if (!r.ready) return { ok: false, hint: r.startError || r.endError || r.rangeError || "Check the times." };
    if (!api.isConfigured()) return { ok: false, hint: "The server isn't connected yet, so clips can't be created." };
    return { ok: true, hint: "" };
  }

  function showError(target, text) {
    if (!text) { target.hidden = true; target.textContent = ""; return; }
    target.hidden = false;
    target.textContent = text;
  }

  function refresh() {
    const p = activePlayer();
    state.mediaDuration = p?.getDuration() ?? null;
    const r = validateRange(el.start.value, el.end.value, {
      maxClip: CONFIG.MAX_CLIP_SECONDS, mediaDuration: state.mediaDuration,
    });
    state.range = r;

    showError(el.startErr, r.startError);
    showError(el.endErr, r.endError);
    showError(el.rangeErr, r.rangeError);
    el.start.setAttribute("aria-invalid", String(!!r.startError));
    el.end.setAttribute("aria-invalid", String(!!r.endError));

    el.length.textContent = r.duration != null && !r.rangeError ? formatTime(r.duration) : "--:--";
    const total = state.mediaDuration;
    const showStrip = !!total && r.start != null && r.end != null && r.end > r.start && r.end <= total + 1;
    el.strip.hidden = !showStrip;
    if (showStrip) {
      el.stripFill.style.setProperty("--l", `${(r.start / total) * 100}%`);
      el.stripFill.style.setProperty("--w", `${((r.end - r.start) / total) * 100}%`);
    }

    const cs = createState();
    el.create.disabled = !cs.ok;
    el.hint.textContent = cs.hint;
  }

  /* ---------- create the clip ---------- */
  function showProgress(label, fraction) {
    el.progress.hidden = false;
    el.progressLabel.textContent = label;
    const known = typeof fraction === "number";
    el.progressBar.classList.toggle("indeterminate", !known);
    el.progressBar.style.setProperty("--p", known ? `${Math.round(fraction * 100)}%` : "0%");
    el.progressPct.textContent = known ? `${Math.round(fraction * 100)}%` : "";
  }

  el.cancel.addEventListener("click", () => state.abort?.abort());

  el.create.addEventListener("click", async () => {
    if (!createState().ok) return;
    const r = state.range;
    state.busy = true;
    state.abort = new AbortController();
    showError(el.createError, "");
    el.createError.innerHTML = "";
    stopPreview();
    pauseAll();
    refresh();
    el.create.disabled = true;

    try {
      let source;
      let label;
      if (state.tab === "file") {
        label = state.file.name;
        showProgress("Preparing upload", null);
        const upload = await api.createUpload(state.file, state.abort.signal);
        showProgress(`Uploading ${formatBytes(state.file.size)}`, 0);
        await api.putFile(upload.uploadUrl, state.file, (f) => showProgress(`Uploading ${formatBytes(state.file.size)}`, f), state.abort.signal);
        source = { type: "upload", uploadId: upload.uploadId, filename: state.file.name };
      } else {
        label = new URL(state.directUrl).hostname;
        showProgress("Starting your clip", null);
        source = { type: "url", url: state.directUrl };
      }
      showProgress("Starting your clip", null);
      el.cancel.hidden = true;
      const job = await api.createJob({ source, start: r.start, end: r.end }, state.abort.signal);
      upsertJob({ ...job, input: { label, sourceType: source.type, start: r.start, end: r.end, duration: r.duration, ...job.input } });
      location.hash = `#/job/${encodeURIComponent(job.id)}`;
    } catch (e) {
      if (e.name === "AbortError") toast("Upload cancelled");
      else el.createError.innerHTML = `<p class="msg error" role="alert">${esc(e.message)}</p>`;
    } finally {
      state.busy = false;
      state.abort = null;
      el.progress.hidden = true;
      el.cancel.hidden = false;
      refresh();
    }
  });

  /* ---------- banners ---------- */
  function renderBanners() {
    const parts = [];
    if (!api.isConfigured()) {
      parts.push(`<div class="banner info"><strong>Server not connected yet</strong>You can load videos and set times now. Creating clips starts working once the backend is deployed.</div>`);
    }
    const active = activeJobs();
    if (active.length) {
      const first = active[0];
      parts.push(`<div class="banner work"><strong>${active.length === 1 ? "1 clip is still processing" : `${active.length} clips are still processing`}</strong><a href="#/job/${encodeURIComponent(first.id)}">View progress</a></div>`);
    }
    el.banners.innerHTML = parts.join("");
  }
  window.addEventListener("jobs-changed", renderBanners);

  // YouTube and some video files only report their length after they start loading.
  setInterval(() => {
    if (root.hidden || document.hidden) return;
    const d = activePlayer()?.getDuration() ?? null;
    if (d !== state.mediaDuration) refresh();
  }, 1000);

  renderBanners();
  refresh();

  return {
    show() { root.hidden = false; renderBanners(); refresh(); },
    hide() { stopPreview(); pauseAll(); root.hidden = true; },
  };
}
