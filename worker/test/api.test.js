import test from "node:test";
import assert from "node:assert/strict";
import { makeApp, makeEnv, newJob, uploaded, FILE, SECRETS } from "./helpers.js";
import { isPublicIp as workerIp } from "../src/ip.js";
import { isPublicIp as processorIp } from "../../processor/src/ssrf.js";

const urlJob = (url, extra = {}) => ({ source: { type: "url", url }, start: 0, end: 30, ...extra });

test("missing configuration is a clean 500, not a crash", async () => {
  const app = makeApp(makeEnv({ SIGNING_SECRET: "" }));
  const r = await app.call("GET", "/api/health");
  assert.equal(r.status, 500); assert.equal(r.data.error.code, "not_configured");
});

test("POST /api/uploads: returns an expiring presigned PUT and never leaks the secret key", async () => {
  const app = makeApp();
  const r = await app.call("POST", "/api/uploads", { body: FILE });
  assert.equal(r.status, 201);
  assert.match(r.data.uploadId, /^up_[A-Za-z0-9_-]{32}$/);
  const u = new URL(r.data.uploadUrl);
  assert.equal(u.host, "acct.r2.cloudflarestorage.com");
  assert.equal(u.pathname, `/bkt/uploads/${r.data.uploadId}`);
  assert.equal(u.searchParams.get("X-Amz-Expires"), "900");
  assert.ok(u.searchParams.get("X-Amz-Signature"));
  assert.ok(!r.text.includes(SECRETS.R2_SECRET_ACCESS_KEY));
});

test("POST /api/uploads: rejects bad size, type, name, body", async () => {
  const app = makeApp();
  const code = async (body, opts = {}) => (await app.call("POST", "/api/uploads", { body, ...opts }));
  assert.equal((await code({ ...FILE, size: 0 })).status, 400);
  assert.equal((await code({ ...FILE, size: 1.5 })).status, 400);
  assert.equal((await code({ ...FILE, size: 2 * 1024 ** 3 + 1 })).data.error.code, "too_large");
  assert.equal((await code({ ...FILE, size: 2 * 1024 ** 3 })).status, 201);
  assert.equal((await code({ ...FILE, contentType: "text/html" })).status, 415);
  assert.equal((await code({ ...FILE, filename: "" })).status, 400);
  assert.equal((await code("not json")).status, 400);
  assert.equal((await code("{}", { headers: { "content-type": "text/plain" } })).status, 415);
});

test("rate limit: 21st upload from one IP is refused with Retry-After; other IPs unaffected; resets next window", async () => {
  const app = makeApp();
  for (let i = 0; i < 20; i++) assert.equal((await app.call("POST", "/api/uploads", { body: FILE })).status, 201);
  const r = await app.call("POST", "/api/uploads", { body: FILE });
  assert.equal(r.status, 429); assert.equal(r.data.error.code, "rate_limited"); assert.ok(Number(r.headers.get("retry-after")) > 0);
  assert.equal((await app.call("POST", "/api/uploads", { body: FILE, ip: "198.51.100.9" })).status, 201);
  app.clock.t += 3600 * 1000;
  assert.equal((await app.call("POST", "/api/uploads", { body: FILE })).status, 201);
});

test("raw IP addresses are never stored", async () => {
  const app = makeApp();
  await app.call("POST", "/api/uploads", { body: FILE, ip: "203.0.113.7" });
  const rows = JSON.stringify(app.env.DB.raw.prepare("SELECT * FROM uploads").all()) + JSON.stringify(app.env.DB.raw.prepare("SELECT * FROM rate").all());
  assert.ok(!rows.includes("203.0.113.7"));
});

test("POST /api/jobs (upload): 201, queued, unguessable id, runner started, contract shape", async () => {
  const app = makeApp();
  const r = await newJob(app, { start: 2515, end: 2655 });
  assert.equal(r.status, 201);
  assert.match(r.data.id, /^job_[A-Za-z0-9_-]{32}$/);
  assert.deepEqual(app.started, [r.data.id]);
  assert.equal(r.data.status, "queued"); assert.equal(r.data.result, null); assert.equal(r.data.error, null);
  assert.deepEqual(r.data.input, { label: "match.mp4", sourceType: "upload", start: 2515, end: 2655, duration: 140 });
  assert.equal(new Date(r.data.expiresAt) - new Date(r.data.createdAt), 24 * 3600 * 1000);
  const ids = new Set(); for (let i = 0; i < 5; i++) { ids.add((await newJob(makeApp())).id); }
  assert.equal(ids.size, 5);
});

test("upload is single-use; missing, unfinished and oversized uploads are refused", async () => {
  const app = makeApp();
  const first = await newJob(app);
  const again = await app.call("POST", "/api/jobs", { body: { source: { type: "upload", uploadId: first.uploadId }, start: 0, end: 5 } });
  assert.equal(again.status, 409); assert.equal(again.data.error.code, "upload_used");
  assert.equal((await app.call("POST", "/api/jobs", { body: { source: { type: "upload", uploadId: "up_" + "x".repeat(32) }, start: 0, end: 5 } })).data.error.code, "upload_missing");
  const noFile = (await app.call("POST", "/api/uploads", { body: FILE })).data.uploadId;
  assert.equal((await app.call("POST", "/api/jobs", { body: { source: { type: "upload", uploadId: noFile }, start: 0, end: 5 } })).data.error.code, "upload_missing");
  const big = (await app.call("POST", "/api/uploads", { body: FILE })).data.uploadId;
  app.env.BUCKET.head = async () => ({ size: 3 * 1024 ** 3 });
  const del = []; app.env.BUCKET.delete = async (k) => del.push(k);
  const r = await app.call("POST", "/api/jobs", { body: { source: { type: "upload", uploadId: big }, start: 0, end: 5 } });
  assert.equal(r.status, 413); assert.deepEqual(del, [`uploads/${big}`]);
});

test("time rules: 10-minute limit, order, numbers only", async () => {
  const app = makeApp();
  const post = (b) => app.call("POST", "/api/jobs", { body: b });
  const u = (extra) => urlJob("https://cdn.example.com/a.mp4", extra);
  assert.equal((await post(u({ start: 0, end: 600 }))).status, 201);
  assert.equal((await post(u({ start: 0, end: 600.01 }))).data.error.code, "clip_too_long");
  assert.equal((await post(u({ start: 100, end: 100 }))).status, 400);
  assert.equal((await post(u({ start: 100, end: 50 }))).status, 400);
  assert.equal((await post(u({ start: -1, end: 5 }))).status, 400);
  assert.equal((await post(u({ start: "1", end: 5 }))).status, 400);
  assert.equal((await post(u({ start: 0, end: null }))).status, 400);
  assert.equal((await post({ source: { type: "ftp" }, start: 0, end: 5 })).status, 400);
});

test("link sources: only public https is accepted (syntax level)", async () => {
  const app = makeApp();
  const bad = ["http://cdn.example.com/a.mp4", "https://localhost/a.mp4", "https://127.0.0.1/a.mp4", "https://2130706433/a.mp4", "https://0x7f.0.0.1/a.mp4",
    "https://169.254.169.254/latest/meta-data", "https://10.0.0.5/a.mp4", "https://192.168.1.10/a.mp4", "https://[::1]/a.mp4", "https://[::ffff:127.0.0.1]/a.mp4",
    "https://[fe80::1]/a.mp4", "https://user:pw@cdn.example.com/a.mp4", "https://cdn.example.com:8443/a.mp4", "https://metadata.google.internal/x", "https://printer.local/x",
    "https://intranet/x", "file:///etc/passwd", "javascript:alert(1)", "https://" + "a".repeat(2100) + ".com/x", "not a url"];
  for (const url of bad) {
    const r = await app.call("POST", "/api/jobs", { body: urlJob(url) });
    assert.equal(r.status, 400, url); assert.equal(r.data.error.code, "blocked_url", url);
  }
  assert.equal(app.started.length, 0);
  const ok = await app.call("POST", "/api/jobs", { body: urlJob("https://cdn.example.com/videos/My%20Match.mp4?token=abc#frag") });
  assert.equal(ok.status, 201); assert.equal(ok.data.input.label, "My Match.mp4");
  assert.ok(!ok.text.includes("token=abc"), "link query strings are never echoed");
});

test("worker and processor use the same IP policy", () => {
  const samples = ["0.0.0.0", "8.8.8.8", "10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.32.0.1", "192.168.0.1", "100.64.0.1", "224.0.0.1", "1.1.1.1",
    "::", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "2002:7f00:1::1", "2606:4700:4700::1111", "2001:db8::1", "ff02::1", "abc", "", "1.2.3", "999.1.1.1"];
  for (const s of samples) assert.equal(workerIp(s), processorIp(s), s);
});

test("at most 3 active clips per IP; others can still create", async () => {
  const app = makeApp();
  for (let i = 0; i < 3; i++) assert.equal((await newJob(app)).status, 201);
  const r = await newJob(app);
  assert.equal(r.status, 429); assert.equal(r.data.error.code, "too_many_active");
  assert.equal((await newJob(app, { ip: "198.51.100.1" })).status, 201);
});

test("GET /api/jobs/:id: 404 for bad, unknown and expired ids", async () => {
  const app = makeApp();
  assert.equal((await app.call("GET", "/api/jobs/job_short")).data.error.code, "not_found");
  assert.equal((await app.call("GET", "/api/jobs/job_" + "A".repeat(32))).status, 404);
  assert.equal((await app.call("GET", "/api/jobs/../../etc")).status, 404);
  const j = await newJob(app);
  assert.equal((await app.call("GET", `/api/jobs/${j.id}`)).status, 200);
  app.clock.t += 24 * 3600 * 1000 + 1;
  assert.equal((await app.call("GET", `/api/jobs/${j.id}`)).status, 404);
});

test("a job that stops reporting becomes failed + retryable instead of spinning forever", async () => {
  const app = makeApp();
  const j = await newJob(app);
  app.env.DB.raw.prepare("UPDATE jobs SET status='processing', stage='encoding' WHERE id=?").run(j.id);
  app.clock.t += 16 * 60 * 1000;
  const r = await app.call("GET", `/api/jobs/${j.id}`);
  assert.equal(r.data.status, "failed"); assert.equal(r.data.error.code, "stalled"); assert.equal(r.data.error.retryable, true);
});

test("CORS: only the configured site; preflight works; errors carry CORS too", async () => {
  const app = makeApp();
  const pre = await app.handler.fetch(new Request("https://api.test/api/jobs", { method: "OPTIONS", headers: { origin: "https://app.test" } }), app.env, { waitUntil() {} });
  assert.equal(pre.status, 204); assert.equal(pre.headers.get("access-control-allow-origin"), "https://app.test");
  const ok = await app.call("POST", "/api/uploads", { body: FILE, headers: { origin: "https://app.test" } });
  assert.equal(ok.headers.get("access-control-allow-origin"), "https://app.test");
  const err = await app.call("GET", "/api/jobs/nope", { headers: { origin: "https://app.test" } });
  assert.equal(err.headers.get("access-control-allow-origin"), "https://app.test");
  const evil = await app.call("POST", "/api/uploads", { body: FILE, headers: { origin: "https://evil.test" } });
  assert.equal(evil.headers.get("access-control-allow-origin"), null);
});

test("unknown routes and methods", async () => {
  const app = makeApp();
  assert.equal((await app.call("GET", "/")).status, 404);
  assert.equal((await app.call("DELETE", "/api/jobs/x")).status, 405);
  assert.equal((await app.call("GET", "/api/uploads")).status, 405);
});
