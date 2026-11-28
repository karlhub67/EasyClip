import { LIMITS, RATE } from "./config.js";
import { ApiError, ID_RE, json, newId, readJson, sign, verify, SECURITY_HEADERS } from "./util.js";
import { limit } from "./ratelimit.js";
import { r2Url } from "./sigv4.js";
import { checkSourceUrl, labelFromUrl, outName, validateJobRequest, validateUploadRequest } from "./validate.js";

export const uploadKey = (id) => `uploads/${id}`;
export const clipKey = (id) => `clips/${id}.mp4`;
const MAX_ACTIVE_PER_IP = 3;

const iso = (ms) => new Date(ms).toISOString();
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

/** Contract shape (docs/api-contract.md). A fresh expiring downloadUrl is made on every read. */
export async function toApi(job, c) {
  let result = null;
  if (job.status === "done") {
    const exp = Math.floor(c.now() / 1000) + LIMITS.downloadUrlTtlS;
    const sig = await sign(c.env.SIGNING_SECRET, `dl.${job.id}.${exp}`);
    result = { downloadUrl: `${c.origin}/api/download/${job.id}?exp=${exp}&sig=${sig}`, filename: job.out_name, ...parse(job.result_json) };
  }
  return {
    id: job.id, status: job.status, progress: job.progress, stage: job.stage,
    createdAt: iso(job.created_at), expiresAt: iso(job.expires_at),
    input: { label: job.label, sourceType: job.source_type, start: job.start_s, end: job.end_s, duration: Math.round((job.end_s - job.start_s) * 1000) / 1000 },
    result,
    error: job.status === "failed" ? parse(job.error_json) : null,
  };
}

const getRow = (env, id) => env.DB.prepare("SELECT * FROM jobs WHERE id = ?1").bind(id).first();

async function loadJob(c, id) {
  if (!ID_RE.job.test(id)) throw new ApiError(404, "not_found", "This clip was deleted or never existed.");
  const job = await getRow(c.env, id);
  if (!job || job.expires_at <= c.now()) throw new ApiError(404, "not_found", "This clip was deleted or never existed.");
  return job;
}

export const STALLED = { code: "stalled", message: "Processing stopped unexpectedly. Try again.", retryable: true };

/** A job that stopped reporting is failed (retryable) instead of spinning forever. */
export async function reapIfStalled(c, job) {
  if (!["queued", "processing"].includes(job.status) || c.now() - job.updated_at < LIMITS.staleProcessingMs) return job;
  await c.env.DB.prepare("UPDATE jobs SET status='failed', stage=NULL, error_json=?1, updated_at=?2 WHERE id=?3 AND status IN ('queued','processing')")
    .bind(JSON.stringify(STALLED), c.now(), job.id).run();
  return getRow(c.env, job.id);
}

// ---- POST /api/uploads --------------------------------------------------------------------
export async function createUpload(c) {
  const { filename, size, contentType } = validateUploadRequest(await readJson(c.request, LIMITS.maxBodyBytes));
  await limit(c.env, c.ip, "upload", RATE.upload, c.now());
  const id = newId("up"), key = uploadKey(id), now = c.now();
  await c.env.DB.prepare("INSERT INTO uploads (id, key, filename, size, content_type, ip_hash, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)")
    .bind(id, key, filename, size, contentType, c.ip, now, now + LIMITS.jobTtlMs).run();
  const uploadUrl = await r2Url(c.env, "PUT", key, LIMITS.uploadUrlTtlS, new Date(now));
  return json({ uploadId: id, uploadUrl }, 201);
}

// ---- POST /api/jobs -----------------------------------------------------------------------
export async function createJob(c) {
  const { source, start, end } = validateJobRequest(await readJson(c.request, LIMITS.maxBodyBytes));
  await limit(c.env, c.ip, "job", RATE.createJob, c.now());
  const active = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE ip_hash = ?1 AND status IN ('queued','processing')").bind(c.ip).first();
  if (active.n >= MAX_ACTIVE_PER_IP) throw new ApiError(429, "too_many_active", "You already have clips processing. Wait for one to finish.", { retryAfter: 60 });

  const id = newId("job"), now = c.now(), expiresAt = now + LIMITS.jobTtlMs;
  let label, sourceUrl = null, uploadId = null;

  if (source.type === "upload") {
    const up = await c.env.DB.prepare("SELECT * FROM uploads WHERE id = ?1").bind(source.uploadId).first();
    if (!ID_RE.upload.test(source.uploadId) || !up || up.expires_at <= now) throw new ApiError(400, "upload_missing", "That upload expired or doesn't exist. Upload the file again.");
    if (up.used_by) throw new ApiError(409, "upload_used", "That upload was already used. Upload the file again.");
    const head = await c.env.BUCKET.head(up.key);
    if (!head) throw new ApiError(400, "upload_missing", "The upload didn't finish. Upload the file again.");
    if (head.size > LIMITS.maxUploadBytes) {
      await c.env.BUCKET.delete(up.key);
      throw new ApiError(413, "too_large", "Files can be at most 2 GB.");
    }
    // Single use: only one job can claim an upload. The claim also extends the upload's life to the job's.
    const claim = await c.env.DB.prepare("UPDATE uploads SET used_by = ?1, expires_at = ?2 WHERE id = ?3 AND used_by IS NULL").bind(id, expiresAt, up.id).run();
    if (!claim.meta.changes) throw new ApiError(409, "upload_used", "That upload was already used. Upload the file again.");
    label = up.filename; uploadId = up.id;
  } else {
    const u = checkSourceUrl(source.url);
    sourceUrl = u.toString(); label = labelFromUrl(u);
  }

  await c.env.DB.prepare(
    "INSERT INTO jobs (id, status, progress, stage, created_at, updated_at, expires_at, source_type, source_url, upload_id, label, out_name, start_s, end_s, ip_hash) VALUES (?1,'queued',0,NULL,?2,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
  ).bind(id, now, expiresAt, source.type, sourceUrl, uploadId, label, outName(label, start, end), start, end, c.ip).run();

  c.startRun(id);
  return json(await toApi(await getRow(c.env, id), c), 201);
}

// ---- GET /api/jobs/:id --------------------------------------------------------------------
export async function getJob(c, id) {
  await limit(c.env, c.ip, "read", RATE.read, c.now());
  let job = await loadJob(c, id);
  job = await reapIfStalled(c, job);
  return json(await toApi(job, c));
}

// ---- POST /api/jobs/:id/retry -------------------------------------------------------------
export async function retryJob(c, id) {
  await limit(c.env, c.ip, "retry", RATE.retry, c.now());
  const job = await loadJob(c, id);
  const cur = await reapIfStalled(c, job);
  if (cur.status !== "failed") throw new ApiError(409, "not_failed", "Only a failed clip can be retried.");
  if (parse(cur.error_json)?.retryable === false) throw new ApiError(409, "not_retryable", "This clip can't be retried. Check the video and times, then start a new clip.");
  if (cur.attempts >= LIMITS.maxAttempts) throw new ApiError(429, "too_many_attempts", "This clip failed too many times. Start a new clip.");
  if (cur.upload_id) {
    const up = await c.env.DB.prepare("SELECT key FROM uploads WHERE id = ?1").bind(cur.upload_id).first();
    if (!up || !(await c.env.BUCKET.head(up.key))) throw new ApiError(410, "source_gone", "The uploaded file is no longer available. Upload it again.");
  }
  const active = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM jobs WHERE ip_hash = ?1 AND status IN ('queued','processing')").bind(c.ip).first();
  if (active.n >= MAX_ACTIVE_PER_IP) throw new ApiError(429, "too_many_active", "You already have clips processing. Wait for one to finish.", { retryAfter: 60 });
  const r = await c.env.DB.prepare("UPDATE jobs SET status='queued', progress=0, stage=NULL, error_json=NULL, result_json=NULL, attempts=attempts+1, updated_at=?1 WHERE id=?2 AND status='failed'")
    .bind(c.now(), id).run();
  if (!r.meta.changes) throw new ApiError(409, "not_failed", "Only a failed clip can be retried.");
  c.startRun(id);
  return json(await toApi(await getRow(c.env, id), c));
}

// ---- GET /api/download/:id?exp&sig --------------------------------------------------------
function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || "");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  let a, b;
  if (m[1] === "") { const n = Number(m[2]); if (!n) return "bad"; a = Math.max(0, size - n); b = size - 1; }
  else { a = Number(m[1]); b = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1); }
  return a > b || a >= size ? "bad" : { offset: a, length: b - a + 1 };
}

export async function download(c, id) {
  const url = new URL(c.request.url);
  const exp = Number(url.searchParams.get("exp")), sig = url.searchParams.get("sig") || "";
  const gone = new ApiError(404, "not_found", "This download link expired. Open the clip again for a new one.");
  if (!ID_RE.job.test(id) || !Number.isInteger(exp) || exp * 1000 < c.now()) throw gone;
  if (!(await verify(c.env.SIGNING_SECRET, `dl.${id}.${exp}`, sig))) throw gone;
  await limit(c.env, c.ip, "dl", RATE.download, c.now());
  const job = await getRow(c.env, id);
  if (!job || job.status !== "done" || job.expires_at <= c.now()) throw gone;

  const key = clipKey(id);
  const head = await c.env.BUCKET.head(key);
  if (!head) throw gone;
  const range = parseRange(c.request.headers.get("range"), head.size);
  if (range === "bad") return new Response(null, { status: 416, headers: { "content-range": `bytes */${head.size}`, ...SECURITY_HEADERS } });
  const obj = await c.env.BUCKET.get(key, range ? { range } : undefined);
  if (!obj) throw gone;

  const name = job.out_name;
  const headers = {
    ...SECURITY_HEADERS,
    "content-type": "video/mp4",
    "content-disposition": `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    "accept-ranges": "bytes",
    "cache-control": "private, no-store",
    "content-length": String(range ? range.length : head.size),
  };
  if (range) headers["content-range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${head.size}`;
  return new Response(c.request.method === "HEAD" ? null : obj.body, { status: range ? 206 : 200, headers });
}
