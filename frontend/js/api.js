// The only file that talks to the Worker API. Contract: docs/api-contract.md
import { CONFIG } from "./config.js";

export const isConfigured = () => CONFIG.API_BASE !== null;

export class ApiError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function request(path, { method = "GET", body, signal } = {}) {
  if (!isConfigured()) throw new ApiError("not_configured", "The server isn't connected yet.");
  let res;
  try {
    res = await fetch(CONFIG.API_BASE + path, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal,
      cache: "no-store",
    });
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new ApiError("network", "Can't reach the server. Check your connection and try again.");
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const fallback = res.status === 429
      ? "Too many requests. Wait a minute and try again."
      : `The server returned an error (${res.status}). Try again.`;
    throw new ApiError(data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? fallback, res.status);
  }
  return data;
}

const contentTypeOf = (file) => file.type || "video/mp4";

/** Asks the Worker for a one-time upload address for this file. */
export const createUpload = (file, signal) =>
  request("/api/uploads", {
    method: "POST",
    body: { filename: file.name, size: file.size, contentType: contentTypeOf(file) },
    signal,
  });

/** Sends the file straight to storage, with progress (0 to 1) and cancel support. */
export function putFile(uploadUrl, file, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl);
    xhr.setRequestHeader("Content-Type", contentTypeOf(file));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(new ApiError("upload_failed", `Upload failed (${xhr.status}). Try again.`, xhr.status)));
    xhr.onerror = () => reject(new ApiError("network", "The upload was interrupted. Check your connection and try again."));
    xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(file);
  });
}

export const createJob = (payload, signal) => request("/api/jobs", { method: "POST", body: payload, signal });
export const getJob = (id, signal) => request(`/api/jobs/${encodeURIComponent(id)}`, { signal });
export const retryJob = (id) => request(`/api/jobs/${encodeURIComponent(id)}/retry`, { method: "POST" });
