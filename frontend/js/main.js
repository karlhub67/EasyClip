import { initClipView } from "./views/clip.js";
import { mountJobs } from "./views/jobs.js";
import { mountJob } from "./views/job.js";
import { activeJobs } from "./jobs.js";
import { $ } from "./util.js";

const views = { clip: $("#view-clip"), jobs: $("#view-jobs"), job: $("#view-job") };
const clip = initClipView();
let unmount = null;

function show(name) {
  for (const [key, node] of Object.entries(views)) if (key !== "clip") node.hidden = key !== name;
  if (name === "clip") clip.show(); else clip.hide();
  document.querySelectorAll("[data-nav]").forEach((a) => {
    const on = (name === "clip" && a.dataset.nav === "clip") || (name !== "clip" && a.dataset.nav === "jobs");
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
}

function route() {
  unmount?.();
  unmount = null;
  const hash = location.hash || "#/";
  const jobMatch = /^#\/job\/([\w-]{6,80})$/.exec(hash);

  if (jobMatch) {
    show("job");
    unmount = mountJob(views.job, decodeURIComponent(jobMatch[1]));
  } else if (hash === "#/jobs") {
    show("jobs");
    unmount = mountJobs(views.jobs);
  } else {
    show("clip");
  }
  updateBadge();
  window.scrollTo(0, 0);
}

function updateBadge() {
  const n = activeJobs().length;
  const badge = $("#badge");
  badge.hidden = n === 0;
  badge.textContent = String(n);
}

window.addEventListener("hashchange", route);
window.addEventListener("jobs-changed", updateBadge);
window.addEventListener("storage", updateBadge);
updateBadge();
route();
