// One clip: progress while it runs, download when ready, error and retry when it fails.
import { getLocal, upsertJob, removeJob, watchJob, refreshJob, effectiveStatus } from "../jobs.js";
import * as api from "../api.js";
import { formatTime } from "../time.js";
import { esc, formatBytes, safeUrl, timeLeft, toast } from "../util.js";
import { STATUS_LABEL } from "./jobs.js";

const STAGE_LABEL = {
  downloading: "Fetching your video",
  encoding: "Cutting and encoding",
  uploading: "Finishing up",
};

export function mountJob(root, id) {
  let stop = () => {};
  let connectionError = null;
  let busy = false;

  function startWatching() {
    stop();
    stop = watchJob(id, (err) => { connectionError = err; render(); });
  }

  function details(job) {
    const i = job.input ?? {};
    const hasRange = i.start != null && i.end != null;
    return `<div class="card"><dl class="kv">
      <div class="wide"><dt>Source</dt><dd>${esc(i.label || "Video")}</dd></div>
      ${hasRange ? `<div><dt>Start</dt><dd>${formatTime(i.start)}</dd></div><div><dt>End</dt><dd>${formatTime(i.end)}</dd></div>` : ""}
    </dl></div>`;
  }

  function render() {
    const job = getLocal(id);
    if (!job) {
      root.innerHTML = api.isConfigured()
        ? `<div class="empty"><strong>Loading clip</strong>One moment.</div>`
        : `<div class="empty"><strong>Clip not found</strong>It isn't saved on this phone.<br><a class="btn primary" href="#/">Create a clip</a></div>`;
      return;
    }
    const status = effectiveStatus(job);
    const label = STATUS_LABEL[status] ?? status;
    const head = (title) => `<div class="status-head"><span class="dot ${esc(status)}"></span><h1>${esc(title)}</h1></div>`;
    const back = `<p style="margin-bottom:8px"><a href="#/jobs">All clips</a></p>`;
    const remove = `<button type="button" class="btn ghost block" data-act="remove">Remove from my list</button>`;
    let body = "";

    if (status === "queued" || status === "processing") {
      const p = typeof job.progress === "number" ? Math.max(0, Math.min(100, job.progress)) : null;
      const stage = STAGE_LABEL[job.stage] || (status === "queued" ? "Waiting for a free worker" : "Working on your clip");
      body = `${head(label)}
        <div class="card">
          <div class="progress-top"><span>${esc(stage)}</span><span>${p != null ? `${Math.round(p)}%` : ""}</span></div>
          <div class="bar ${p == null ? "indeterminate" : ""}" ${p != null ? `style="--p:${p}%"` : ""}><i></i></div>
          <p class="note">You can close this page. Your clip keeps processing and will be waiting in Clips when you come back.</p>
          ${connectionError ? `<p class="msg warn" role="status">${esc(connectionError.message)} Trying again.</p>` : ""}
        </div>
        ${details(job)}`;
    } else if (status === "done" && job.result) {
      const r = job.result;
      const href = safeUrl(r.downloadUrl);
      body = `${head("Your clip is ready")}
        <div class="card">
          ${href ? `<a class="btn primary block big" href="${esc(href)}" download="${esc(r.filename || "clip.mp4")}" rel="noopener">Download clip</a>` : `<p class="msg error">The download link is missing. Try refreshing it.</p>`}
          <dl class="kv" style="margin-top:16px">
            <div><dt>File size</dt><dd>${esc(formatBytes(r.sizeBytes))}</dd></div>
            <div><dt>Length</dt><dd>${r.durationSeconds != null ? formatTime(r.durationSeconds) : "-"}</dd></div>
            <div><dt>Resolution</dt><dd>${r.width && r.height ? `${r.width} x ${r.height}` : "-"}</dd></div>
            <div><dt>Frame rate</dt><dd>${r.fps ? `${Math.round(r.fps * 100) / 100} fps` : "-"}</dd></div>
          </dl>
          <p class="note">${job.expiresAt ? `Available for ${esc(timeLeft(job.expiresAt).replace(" left", ""))} more, then it's deleted.` : ""} If the download doesn't start, tap Refresh link.</p>
          <div class="actions"><button type="button" class="btn secondary" data-act="refresh">Refresh link</button></div>
        </div>
        ${details(job)}`;
    } else if (status === "failed") {
      const err = job.error ?? {};
      const canRetry = err.retryable !== false;
      body = `${head("Clip failed")}
        <div class="card">
          <p class="msg error" role="alert">${esc(err.message || "Something went wrong while making this clip.")}</p>
          <div class="actions">
            ${canRetry ? `<button type="button" class="btn primary big" data-act="retry" ${busy ? "disabled" : ""}>${busy ? "Retrying" : "Retry"}</button>` : `<a class="btn primary big" href="#/">Start a new clip</a>`}
          </div>
        </div>
        ${details(job)}`;
    } else {
      body = `${head("Clip expired")}
        <div class="card"><p>Finished clips are deleted after 24 hours to keep storage small. Make the clip again to get a new download.</p>
          <div class="actions"><a class="btn primary" href="#/">Create a clip</a></div></div>
        ${details(job)}`;
    }
    root.innerHTML = `${back}${body}<div class="actions">${remove}</div>`;
  }

  root.onclick = async (e) => {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === "remove") {
      stop();
      removeJob(id);
      toast("Removed from your list");
      location.hash = "#/jobs";
    } else if (act === "refresh") {
      try { await refreshJob(id); toast("Link refreshed"); } catch (err) { toast(err.message); }
    } else if (act === "retry") {
      busy = true; render();
      try {
        const job = await api.retryJob(id);
        upsertJob(job);
        startWatching();
      } catch (err) {
        toast(err.message);
      } finally {
        busy = false; render();
      }
    }
  };

  window.addEventListener("jobs-changed", render);
  const clock = setInterval(render, 30000);
  render();
  if (api.isConfigured()) startWatching();

  return () => {
    stop();
    clearInterval(clock);
    window.removeEventListener("jobs-changed", render);
    root.onclick = null;
  };
}
