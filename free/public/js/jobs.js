// Job history lives in this browser (localStorage); the Worker is the source of truth for status.
import { CONFIG } from "./config.js";
import * as api from "./api.js";

const KEY = "clipforge.jobs.v1";
const ACTIVE = new Set(["queued", "processing"]);

function read() {
  try { return JSON.parse(localStorage.getItem(KEY)) ?? []; } catch { return []; }
}
function write(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(0, CONFIG.MAX_SAVED_JOBS))); } catch { /* storage full or blocked */ }
  window.dispatchEvent(new Event("jobs-changed"));
}

export const loadJobs = () =>
  read().sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
export const getLocal = (id) => read().find((j) => j.id === id) ?? null;
export const isActive = (job) => !!job && !job.gone && ACTIVE.has(job.status);
export const activeJobs = () => loadJobs().filter(isActive);

/** What to show: finished jobs past their expiry (or deleted by the server) read as "expired". */
export function effectiveStatus(job) {
  if (job.gone) return "expired";
  if (!isActive(job) && job.expiresAt && Date.parse(job.expiresAt) < Date.now()) return "expired";
  return job.status;
}

export function upsertJob(job) {
  const list = read();
  const i = list.findIndex((j) => j.id === job.id);
  const old = i >= 0 ? list[i] : {};
  const merged = { ...old, ...job, gone: false, input: { ...old.input, ...job.input } };
  if (i >= 0) list[i] = merged; else list.unshift(merged);
  write(list);
  return merged;
}

export function removeJob(id) {
  write(read().filter((j) => j.id !== id));
}

function markGone(id) {
  const list = read();
  const j = list.find((x) => x.id === id);
  if (j) { j.gone = true; write(list); }
}

/** Fetches the latest status once and saves it. */
export async function refreshJob(id) {
  try {
    const job = await api.getJob(id);
    return upsertJob(job);
  } catch (e) {
    if (e.code === "not_found" || e.status === 404) markGone(id);
    throw e;
  }
}

/**
 * Polls one job until it finishes or fails. Pauses while the tab is hidden.
 * Returns a stop function. onError(err | null) reports connection trouble.
 */
export function watchJob(id, onError) {
  let stopped = false;
  let timer = null;
  let delay = CONFIG.POLL_MS;

  async function tick() {
    if (stopped) return;
    if (document.hidden) { timer = setTimeout(tick, 1000); return; }
    try {
      const job = await refreshJob(id);
      delay = CONFIG.POLL_MS;
      onError?.(null);
      if (!isActive(job)) return;
    } catch (e) {
      if (e.code === "not_found" || e.status === 404) return;
      onError?.(e);
      delay = Math.min(delay * 1.5, 15000);
    }
    if (!stopped) timer = setTimeout(tick, delay);
  }
  tick();
  return () => { stopped = true; clearTimeout(timer); };
}
