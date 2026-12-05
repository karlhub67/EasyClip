// ClipForge "free" edition: ONE server does everything (site, API, upload, FFmpeg, download).
// No R2, no Cloud Run, no database, no card. Jobs live in memory and files in a temp folder,
// so a restart of the host forgets them (clips are only kept 24 h anyway).
import http from "node:http";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rm, stat, readdir, readFile } from "node:fs/promises";
import { join, extname, normalize, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createFetcher } from "./ssrf.js";
import { runJob, toError } from "./run.js";
import { ApiError, newId, ID_RE } from "./util.js";
import { LIMITS } from "./config.js";
import { validateUploadRequest, validateJobRequest, labelFromUrl, outName, checkSourceUrl, cleanFilename } from "./validate.js";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png", ".ico": "image/x-icon" };
const CSP = "default-src 'self'; script-src 'self' https://www.youtube.com https://s.ytimg.com; frame-src https://www.youtube.com https://www.youtube-nocookie.com; img-src 'self' data: https://i.ytimg.com; media-src 'self' blob: https:; connect-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const BASE_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin", "permissions-policy": "camera=(), microphone=(), geolocation=()" };

export function createApp({ dataDir = process.env.DATA_DIR || "/tmp/clipforge", fetcher = createFetcher(), maxConcurrent = Number(process.env.MAX_CONCURRENT || 1), now = Date.now, run = runJob } = {}) {
  const jobs = new Map();     // id -> job record
  const uploads = new Map();  // id -> upload record
  const hits = new Map();     // ip:kind -> [timestamps]
  const queue = [];
  let active = 0;

  const rate = (ip, kind, limit, windowMs) => {
    const k = `${ip}:${kind}`, t = now();
    const arr = (hits.get(k) || []).filter((x) => t - x < windowMs);
    if (arr.length >= limit) throw new ApiError(429, "rate_limited", "Too many requests. Wait a few minutes and try again.");
    arr.push(t); hits.set(k, arr);
  };

  const send = (res, status, obj, extra = {}) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...BASE_HEADERS, ...extra });
    res.end(JSON.stringify(obj));
  };
  const readJson = async (req) => {
    let body = "";
    for await (const c of req) { body += c; if (body.length > LIMITS.maxBodyBytes) throw new ApiError(413, "too_large", "Request too big."); }
    try { return JSON.parse(body || "{}"); } catch { throw new ApiError(400, "bad_request", "Invalid JSON."); }
  };
  const origin = (req) => `${(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim()}://${req.headers.host}`;

  const view = (job, req) => ({
    id: job.id, status: job.status, progress: job.progress, stage: job.stage,
    createdAt: new Date(job.createdAt).toISOString(), expiresAt: new Date(job.createdAt + LIMITS.jobTtlMs).toISOString(),
    input: job.input,
    result: job.status === "done" ? { downloadUrl: `${origin(req)}/api/download/${job.id}`, filename: job.filename, ...job.result } : null,
    error: job.status === "failed" ? job.error : null,
  });

  const jobDir = (id) => join(dataDir, "jobs", id);

  async function execute(job) {
    job.status = "processing"; job.stage = "downloading"; job.progress = 0; job.error = null;
    const out = join(jobDir(job.id), "clip.mp4");
    await mkdir(jobDir(job.id), { recursive: true });
    const local = {
      async get(url, opts) {
        if (url !== "local:in") return fetcher.get(url, opts);
        const up = uploads.get(job.source.uploadId);
        let st;
        try { st = await stat(up.path); } catch { throw new ApiError(410, "source_gone", "The uploaded file is gone. Upload it again."); }
        const rs = createReadStream(up.path); rs.headers = { "content-length": String(st.size) };
        return rs;
      },
      async put(_url, stream, _size, opts) { await pipeline(stream, createWriteStream(out), { signal: opts?.signal }); },
    };
    const emit = (ev) => {
      if (ev.type === "stage" || ev.type === "progress") { job.stage = ev.stage; job.progress = ev.progress; }
      if (ev.type === "result") job.result = ev.result;
    };
    try {
      await run({ sourceUrl: job.source.type === "url" ? job.source.url : "local:in", outputUrl: "local:out", start: job.input.start, end: job.input.end }, { fetcher: local, emit });
      job.status = "done"; job.progress = 100; job.stage = null;
      if (job.source.type === "upload") { const up = uploads.get(job.source.uploadId); if (up) rm(up.path, { force: true }).catch(() => {}); }
    } catch (e) {
      const err = e instanceof ApiError ? { code: e.code, message: e.message, retryable: false } : toError(e);
      job.status = "failed"; job.error = err; job.stage = null;
      rm(out, { force: true }).catch(() => {});
    }
  }

  function pump() {
    while (active < maxConcurrent && queue.length) {
      const job = jobs.get(queue.shift());
      if (!job || job.status !== "queued") continue;
      active++;
      execute(job).finally(() => { active--; pump(); });
    }
  }
  const enqueue = (job) => { job.status = "queued"; job.progress = null; job.stage = null; queue.push(job.id); pump(); };

  async function cleanup() {
    const t = now();
    for (const [id, j] of jobs) if (t - j.createdAt > LIMITS.jobTtlMs && j.status !== "processing") { jobs.delete(id); await rm(jobDir(id), { recursive: true, force: true }); }
    for (const [id, u] of uploads) if (t - u.createdAt > LIMITS.jobTtlMs) { uploads.delete(id); await rm(u.path, { force: true }); }
  }

  async function serveStatic(req, res, pathname) {
    let rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, "");
    if (!rel || rel.endsWith(sep)) rel += "index.html";
    const file = join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 404, { error: { code: "not_found" } });
    let target = file;
    try { if (!(await stat(file)).isFile()) throw 0; } catch { target = join(PUBLIC_DIR, "index.html"); if (extname(rel)) return send(res, 404, { error: { code: "not_found" } }); }
    res.writeHead(200, { "content-type": MIME[extname(target)] || "application/octet-stream", "content-security-policy": CSP, "cache-control": "no-cache", ...BASE_HEADERS });
    if (req.method === "HEAD") return res.end();
    createReadStream(target).pipe(res);
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://x");
    const p = url.pathname.replace(/(.)\/+$/, "$1");
    const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
    let m;
    if (!p.startsWith("/api/")) {
      if (!["GET", "HEAD"].includes(req.method)) return send(res, 405, { error: { code: "not_found" } });
      return serveStatic(req, res, p);
    }
    if (p === "/api/health" && req.method === "GET") return send(res, 200, { ok: true });

    if (p === "/api/uploads" && req.method === "POST") {
      rate(ip, "upload", 20, 3600_000);
      const v = validateUploadRequest(await readJson(req));
      const id = newId("up");
      uploads.set(id, { id, createdAt: now(), path: join(dataDir, "uploads", id), filename: v.filename, size: v.size, received: false, used: false });
      return send(res, 200, { uploadId: id, uploadUrl: `/api/upload/${id}` });
    }
    if ((m = p.match(/^\/api\/upload\/([^/]+)$/)) && req.method === "PUT") {
      const up = ID_RE.upload.test(m[1]) && uploads.get(m[1]);
      if (!up) throw new ApiError(404, "not_found", "Upload not found.");
      if (up.received) throw new ApiError(409, "upload_used", "That upload was already sent.");
      await mkdir(join(dataDir, "uploads"), { recursive: true });
      let got = 0;
      const ws = createWriteStream(up.path);
      try {
        await pipeline(req, async function* (src) { for await (const c of src) { got += c.length; if (got > up.size || got > LIMITS.maxUploadBytes) throw new ApiError(413, "too_large", "The file is bigger than declared."); yield c; } }, ws);
      } catch (e) { await rm(up.path, { force: true }); throw e instanceof ApiError ? e : new ApiError(400, "upload_failed", "The upload was interrupted."); }
      if (got !== up.size) { await rm(up.path, { force: true }); throw new ApiError(400, "upload_failed", "The upload was incomplete."); }
      up.received = true;
      return send(res, 200, { ok: true });
    }
    if (p === "/api/jobs" && req.method === "POST") {
      rate(ip, "job", 20, 3600_000);
      const mine = [...jobs.values()].filter((j) => j.ip === ip && ["queued", "processing"].includes(j.status)).length;
      if (mine >= 3) throw new ApiError(429, "too_many_active", "You already have 3 clips in progress. Wait for one to finish.");
      const v = validateJobRequest(await readJson(req));
      let label, source = v.source;
      if (source.type === "upload") {
        const up = ID_RE.upload.test(source.uploadId) && uploads.get(source.uploadId);
        if (!up || !up.received) throw new ApiError(400, "upload_missing", "The file wasn't uploaded. Try again.");
        if (up.used) throw new ApiError(409, "upload_used", "That upload was already used.");
        up.used = true; label = up.filename;
      } else label = labelFromUrl(new URL(source.url));
      const id = newId("job");
      const job = { id, ip, createdAt: now(), source, attempts: 1, filename: outName(label, v.start, v.end), result: null, error: null,
        input: { label, sourceType: source.type, start: v.start, end: v.end, duration: Number((v.end - v.start).toFixed(3)) } };
      jobs.set(id, job); enqueue(job);
      return send(res, 201, view(job, req));
    }
    if ((m = p.match(/^\/api\/jobs\/([^/]+)$/)) && req.method === "GET") {
      const job = ID_RE.job.test(m[1]) && jobs.get(m[1]);
      if (!job) throw new ApiError(404, "not_found", "That clip was deleted or never existed.");
      return send(res, 200, view(job, req));
    }
    if ((m = p.match(/^\/api\/jobs\/([^/]+)\/retry$/)) && req.method === "POST") {
      const job = ID_RE.job.test(m[1]) && jobs.get(m[1]);
      if (!job) throw new ApiError(404, "not_found", "That clip was deleted or never existed.");
      if (job.status !== "failed") throw new ApiError(409, "not_failed", "Only failed clips can be retried.");
      if (!job.error?.retryable) throw new ApiError(409, "not_retryable", "Retrying won't help for this one.");
      if (job.attempts >= LIMITS.maxAttempts) throw new ApiError(429, "too_many_attempts", "Too many attempts.");
      job.attempts++; enqueue(job);
      return send(res, 200, view(job, req));
    }
    if ((m = p.match(/^\/api\/download\/([^/]+)$/)) && ["GET", "HEAD"].includes(req.method)) {
      const job = ID_RE.job.test(m[1]) && jobs.get(m[1]);
      if (!job || job.status !== "done") throw new ApiError(404, "not_found", "That clip isn't available.");
      const file = join(jobDir(job.id), "clip.mp4");
      let size;
      try { size = (await stat(file)).size; } catch { throw new ApiError(404, "not_found", "That clip was deleted."); }
      let start = 0, end = size - 1, status = 200;
      const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
      if (r && (r[1] || r[2])) {
        if (r[1]) { start = Number(r[1]); if (r[2]) end = Math.min(Number(r[2]), size - 1); }
        else { start = Math.max(0, size - Number(r[2])); }
        if (start > end || start >= size) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
        status = 206;
      }
      res.writeHead(status, { "content-type": "video/mp4", "content-length": end - start + 1, "accept-ranges": "bytes", "content-disposition": `attachment; filename="${job.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`, "cache-control": "private, no-store", ...BASE_HEADERS, ...(status === 206 ? { "content-range": `bytes ${start}-${end}/${size}` } : {}) });
      if (req.method === "HEAD") return res.end();
      return createReadStream(file, { start, end }).pipe(res);
    }
    throw new ApiError(/^\/api\//.test(p) ? 405 : 404, "not_found", "Not found.");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      if (e instanceof ApiError) return send(res, e.status, { error: { code: e.code, message: e.message } });
      console.error("unhandled:", e?.message);
      send(res, 500, { error: { code: "internal", message: "Something went wrong. Try again." } });
    });
  });
  server.requestTimeout = 0;      // big uploads on slow phones must not be cut at 5 minutes
  server.headersTimeout = 60_000;
  server.cleanup = cleanup;
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = createApp();
  setInterval(() => server.cleanup().catch(() => {}), 10 * 60_000).unref();
  server.listen(Number(process.env.PORT || 7860), () => console.log("clipforge listening"));
}
