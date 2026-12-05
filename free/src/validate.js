import { ApiError } from "./util.js";
import { LIMITS } from "./config.js";
import { isPublicIp, isV4, isV6 } from "./ip.js";

const bad = (m, code = "bad_request") => new ApiError(400, code, m);

export function cleanFilename(name) {
  const s = String(name ?? "").replace(/[\u0000-\u001f\u007f\\/]/g, "").trim().slice(0, LIMITS.maxFilename);
  return s;
}

export function validateUploadRequest(b) {
  const filename = cleanFilename(b.filename);
  if (!filename) throw bad("The file needs a name.");
  const size = b.size;
  if (!Number.isInteger(size) || size <= 0) throw bad("The file looks empty.");
  if (size > LIMITS.maxUploadBytes) throw new ApiError(413, "too_large", "Files can be at most 2 GB.");
  const contentType = String(b.contentType ?? "").toLowerCase();
  if (!/^video\/[a-z0-9.+-]+$/.test(contentType) && contentType !== "application/octet-stream") {
    throw new ApiError(415, "unsupported_type", "That doesn't look like a video file.");
  }
  return { filename, size, contentType };
}

/** Quick syntax check. The processor repeats it, plus DNS and redirect checks, when it downloads. */
export function checkSourceUrl(raw) {
  if (typeof raw !== "string" || raw.length > LIMITS.maxUrlLength) throw bad("That link isn't valid.", "blocked_url");
  let u;
  try { u = new URL(raw.trim()); } catch { throw bad("That link isn't a valid web address.", "blocked_url"); }
  if (u.protocol !== "https:") throw bad("Only https:// links are allowed.", "blocked_url");
  if (u.username || u.password) throw bad("Links with a username or password aren't allowed.", "blocked_url");
  if (u.port && u.port !== "443") throw bad("Only the standard https port is allowed.", "blocked_url");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw bad("That address isn't allowed.", "blocked_url");
  }
  if ((isV4(host) || isV6(host)) && !isPublicIp(host)) throw bad("That address isn't allowed.", "blocked_url");
  if (!host.includes(".") && !isV6(host)) throw bad("That address isn't allowed.", "blocked_url");
  u.hash = "";
  return u;
}

export function labelFromUrl(u) {
  const last = decodeURIComponentSafe(u.pathname.split("/").filter(Boolean).pop() || "");
  return cleanFilename(last) || u.hostname;
}
const decodeURIComponentSafe = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

const round3 = (n) => Math.round(n * 1000) / 1000;

export function validateJobRequest(b) {
  const s = b.source;
  if (!s || typeof s !== "object") throw bad("Choose a video first.");
  let source;
  if (s.type === "upload") {
    if (typeof s.uploadId !== "string") throw bad("Missing upload.");
    source = { type: "upload", uploadId: s.uploadId };
  } else if (s.type === "url") {
    source = { type: "url", url: checkSourceUrl(s.url).toString() };
  } else throw bad("Choose an uploaded file or a direct video link.");

  const { start, end } = b;
  if (![start, end].every((n) => typeof n === "number" && Number.isFinite(n))) throw bad("Start and end must be times.");
  if (start < 0) throw bad("Start can't be negative.");
  if (end <= start) throw bad("End must be after start.");
  if (end > 1_000_000) throw bad("That time is too large.");
  const rs = round3(start), re = round3(end);
  if (re - rs > LIMITS.maxClipSeconds + 1e-9) throw bad("Clips can be at most 10 minutes.", "clip_too_long");
  return { source, start: rs, end: re };
}

const fmtT = (s) => {
  s = Math.floor(s);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h${String(m).padStart(2, "0")}m${String(sec).padStart(2, "0")}s` : `${m}m${String(sec).padStart(2, "0")}s`;
};

/** Safe download name, e.g. "match_41m55s-44m15s.mp4". */
export function outName(label, start, end) {
  const base = label.replace(/\.[A-Za-z0-9]{1,5}$/, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 60) || "clip";
  return `${base}_${fmtT(start)}-${fmtT(end)}.mp4`;
}
