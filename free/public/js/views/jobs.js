// "Clips" screen: history of jobs started on this phone.
import { loadJobs, effectiveStatus, refreshJob, isActive } from "../jobs.js";
import { isConfigured } from "../api.js";
import { formatTime } from "../time.js";
import { esc, timeAgo } from "../util.js";

export const STATUS_LABEL = { queued: "Waiting", processing: "Processing", done: "Ready", failed: "Failed", expired: "Expired" };

export function mountJobs(root) {
  function render() {
    const jobs = loadJobs();
    if (!jobs.length) {
      root.innerHTML = `
        <h1 class="page-title">Clips</h1>
        <div class="empty">
          <strong>No clips yet</strong>
          Clips you create show up here. Finished clips are kept for 24 hours, then deleted.
          <br><a class="btn primary" href="#/">Create a clip</a>
        </div>`;
      return;
    }
    root.innerHTML = `<h1 class="page-title">Clips</h1>` + jobs.map((j) => {
      const status = effectiveStatus(j);
      const i = j.input ?? {};
      const range = i.start != null && i.end != null ? `${formatTime(i.start)} to ${formatTime(i.end)}, ${formatTime(i.end - i.start)} long` : "";
      return `<a class="job-item" href="#/job/${encodeURIComponent(j.id)}">
        <div class="job-top"><span class="job-title">${esc(i.label || "Clip")}</span><span class="chip-status ${esc(status)}">${STATUS_LABEL[status] ?? esc(status)}</span></div>
        <div class="job-sub">${esc(range)}</div>
        <div class="job-sub">${esc(timeAgo(j.createdAt))}${status === "processing" && typeof j.progress === "number" ? `, ${Math.round(j.progress)}%` : ""}</div>
      </a>`;
    }).join("");
  }

  render();
  window.addEventListener("jobs-changed", render);

  // Bring unfinished jobs up to date once when the screen opens.
  if (isConfigured()) {
    loadJobs().filter(isActive).forEach((j) => refreshJob(j.id).catch(() => {}));
  }

  return () => window.removeEventListener("jobs-changed", render);
}
