import test from "node:test";
import assert from "node:assert/strict";
import { makeApp, newJob, ndjson, SECRETS } from "./helpers.js";
import { runJob } from "../src/runner.js";
import { cleanup } from "../src/cleanup.js";

const row = (app, id) => app.env.DB.raw.prepare("SELECT * FROM jobs WHERE id=?").get(id);
const opts = (app, fetchImpl, extra = {}) => ({ fetchImpl, now: () => app.clock.t, sleepImpl: async () => {}, ...extra });
const CLIP = Buffer.from("0000001866747970mp42-fake-clip-bytes-0123456789".repeat(10));

/** Fake Cloud Run processor: records the request, "uploads" the clip into the fake bucket, streams events. */
function processor(app, id, events, { clip = CLIP, status = 200 } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (status !== 200) return new Response("no", { status });
    if (clip) await app.env.BUCKET.put(`clips/${id}.mp4`, clip);
    return ndjson(events(clip));
  };
  fn.calls = calls;
  return fn;
}
const okEvents = (clip) => [
  { type: "stage", stage: "downloading", progress: 0 }, { type: "progress", stage: "downloading", progress: 30 },
  { type: "stage", stage: "encoding", progress: 30 }, { type: "progress", stage: "encoding", progress: 75 },
  { type: "stage", stage: "uploading", progress: 90 },
  { type: "result", result: { sizeBytes: clip.length, durationSeconds: 140, width: 1920, height: 1080, fps: 30 } },
];

test("runner: success sends the processor the secret, presigned URLs and exact times; job becomes done", async () => {
  const app = makeApp(); const j = await newJob(app, { start: 2515, end: 2655 });
  const fp = processor(app, j.id, okEvents);
  assert.equal(await runJob(app.env, j.id, opts(app, fp)), "done");
  const call = fp.calls[0];
  assert.equal(call.url, "https://processor.test/process");
  assert.equal(call.init.headers.authorization, `Bearer ${SECRETS.PROCESSOR_SECRET}`);
  assert.equal(call.body.start, 2515); assert.equal(call.body.end, 2655);
  assert.match(call.body.sourceUrl, /^https:\/\/acct\.r2\.cloudflarestorage\.com\/bkt\/uploads\/up_/);
  assert.match(call.body.outputUrl, new RegExp(`/bkt/clips/${j.id}\\.mp4\\?`));
  const r = await app.call("GET", `/api/jobs/${j.id}`);
  assert.equal(r.data.status, "done"); assert.equal(r.data.progress, 100); assert.equal(r.data.stage, null);
  assert.equal(r.data.result.sizeBytes, CLIP.length); assert.equal(r.data.result.width, 1920);
  assert.match(r.data.result.filename, /^match_41m55s-44m15s\.mp4$/);
  assert.ok(!r.text.includes("SKTEST") && !r.text.includes("X-Amz"), "no storage secrets or R2 links in the API");
});

test("runner: progress and stage are written as events arrive and never go backwards", async () => {
  const app = makeApp(); const j = await newJob(app);
  const seen = [];
  const fp = async (u, init) => {
    await app.env.BUCKET.put(`clips/${j.id}.mp4`, CLIP);
    const events = okEvents(CLIP);
    const body = new ReadableStream({
      async start(ctl) {
        for (const e of events) { ctl.enqueue(new TextEncoder().encode(JSON.stringify(e) + "\n")); await new Promise((r) => setTimeout(r, 5)); const x = row(app, j.id); seen.push([x.stage, x.progress]); }
        ctl.close();
      },
    });
    return new Response(body, { status: 200 });
  };
  await runJob(app.env, j.id, opts(app, fp));
  assert.ok(seen.some(([s]) => s === "downloading") && seen.some(([s]) => s === "encoding") && seen.some(([s]) => s === "uploading"));
  const p = seen.map(([, n]) => n); assert.ok(p.every((n, i) => i === 0 || n >= p[i - 1]), String(p));
});

test("runner: only runs a queued job once (no double processing)", async () => {
  const app = makeApp(); const j = await newJob(app);
  const fp = processor(app, j.id, okEvents);
  const [a, b] = await Promise.all([runJob(app.env, j.id, opts(app, fp)), runJob(app.env, j.id, opts(app, fp))]);
  assert.deepEqual([a, b].sort(), ["done", "skipped"]);
  assert.equal(fp.calls.length, 1);
});

test("runner: processor error event becomes a failed job with the processor's code and retryable flag", async () => {
  const app = makeApp(); const j = await newJob(app);
  const fp = processor(app, j.id, () => [{ type: "stage", stage: "downloading", progress: 0 }, { type: "error", error: { code: "not_video", message: "No video was found in that file.", retryable: false } }], { clip: null });
  await runJob(app.env, j.id, opts(app, fp));
  const r = await app.call("GET", `/api/jobs/${j.id}`);
  assert.equal(r.data.status, "failed"); assert.deepEqual(r.data.error, { code: "not_video", message: "No video was found in that file.", retryable: false });
});

test("runner: processor rejects our secret (401) -> non-retryable misconfiguration, no secret leaked", async () => {
  const app = makeApp(); const j = await newJob(app);
  await runJob(app.env, j.id, opts(app, processor(app, j.id, okEvents, { status: 401 })));
  const r = await app.call("GET", `/api/jobs/${j.id}`);
  assert.equal(r.data.error.code, "service_misconfigured"); assert.equal(r.data.error.retryable, false);
  assert.ok(!r.text.includes(SECRETS.PROCESSOR_SECRET));
});

test("runner: processor busy (503) is retried, then succeeds", async () => {
  const app = makeApp(); const j = await newJob(app);
  let n = 0;
  const fp = async () => { if (n++ < 2) return new Response("busy", { status: 503 }); await app.env.BUCKET.put(`clips/${j.id}.mp4`, CLIP); return ndjson(okEvents(CLIP)); };
  assert.equal(await runJob(app.env, j.id, opts(app, fp)), "done"); assert.equal(n, 3);
});

test("runner: always busy -> failed 'busy' (retryable)", async () => {
  const app = makeApp(); const j = await newJob(app);
  await runJob(app.env, j.id, opts(app, async () => new Response("busy", { status: 503 })));
  assert.deepEqual([row(app, j.id).status, JSON.parse(row(app, j.id).error_json).code], ["failed", "busy"]);
});

test("runner: stream ends without a result, network error, missing clip, size mismatch -> failed + retryable", async () => {
  for (const [name, mk] of Object.entries({
    cutOff: (app, id) => async () => ndjson([{ type: "stage", stage: "encoding", progress: 40 }]),
    network: () => async () => { throw new TypeError("fetch failed"); },
    noObject: (app, id) => async () => ndjson(okEvents(CLIP)),
    wrongSize: (app, id) => async () => { await app.env.BUCKET.put(`clips/${id}.mp4`, Buffer.from("x")); return ndjson(okEvents(CLIP)); },
  })) {
    const app = makeApp(); const j = await newJob(app);
    await runJob(app.env, j.id, opts(app, mk(app, j.id)));
    const r = row(app, j.id), e = JSON.parse(r.error_json);
    assert.equal(r.status, "failed", name); assert.equal(e.retryable, true, name); assert.equal(r.stage, null, name);
  }
});

test("runner: PROCESSOR_URL missing -> non-retryable misconfiguration", async () => {
  const app = makeApp();
  const j = await newJob(app);
  app.env.PROCESSOR_URL = "";   // the router refuses to serve with missing config, so call the runner directly
  await runJob(app.env, j.id, opts(app, async () => { throw new Error("must not be called"); }));
  assert.equal(JSON.parse(row(app, j.id).error_json).code, "service_misconfigured");
});

test("runner: url source is passed through unchanged", async () => {
  const app = makeApp();
  const r = await app.call("POST", "/api/jobs", { body: { source: { type: "url", url: "https://cdn.example.com/a.mp4?t=1" }, start: 5, end: 9 } });
  const fp = processor(app, r.data.id, okEvents);
  await runJob(app.env, r.data.id, opts(app, fp));
  assert.equal(fp.calls[0].body.sourceUrl, "https://cdn.example.com/a.mp4?t=1");
});

// ---- download links -----------------------------------------------------------------------
async function doneJob() {
  const app = makeApp(); const j = await newJob(app);
  await runJob(app.env, j.id, opts(app, processor(app, j.id, okEvents)));
  const r = await app.call("GET", `/api/jobs/${j.id}`);
  const link = new URL(r.data.result.downloadUrl);
  return { app, j, link, path: link.pathname + link.search };
}

test("download: attachment headers, correct bytes, signed + expiring", async () => {
  const { app, path, link } = await doneJob();
  assert.equal(link.origin, "https://api.test");
  const r = await app.call("GET", path);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "video/mp4");
  assert.match(r.headers.get("content-disposition"), /^attachment; filename="match_41m55s|^attachment; filename="match_0?0?m?/);
  assert.match(r.headers.get("content-disposition"), /^attachment;/);
  assert.equal(r.headers.get("content-length"), String(CLIP.length));
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.text.length, CLIP.length);
});

test("download: each read of the job gives a fresh link; links expire after 15 minutes", async () => {
  const { app, j, path } = await doneJob();
  app.clock.t += 5 * 60 * 1000;
  const again = new URL((await app.call("GET", `/api/jobs/${j.id}`)).data.result.downloadUrl);
  assert.notEqual(again.search, new URL("https://x" + path).search);
  assert.equal((await app.call("GET", path)).status, 200);          // old link still valid at 5 min
  app.clock.t += 11 * 60 * 1000;
  assert.equal((await app.call("GET", path)).status, 404);          // expired at 16 min
  assert.equal((await app.call("GET", again.pathname + again.search)).status, 200);
});

test("download: tampered signature, changed expiry, other job id, missing params are all refused", async () => {
  const { app, j, path } = await doneJob();
  const u = new URL("https://x" + path);
  const sig = u.searchParams.get("sig"), exp = Number(u.searchParams.get("exp"));
  const base = `/api/download/${j.id}`;
  for (const p of [`${base}?exp=${exp}&sig=${sig.slice(0, -2)}AA`, `${base}?exp=${exp + 3600}&sig=${sig}`, `${base}?exp=${exp}`, `${base}?sig=${sig}`, `${base}`,
    `/api/download/job_${"B".repeat(32)}?exp=${exp}&sig=${sig}`, `${base}?exp=abc&sig=${sig}`]) {
    assert.equal((await app.call("GET", p)).status, 404, p);
  }
});

test("download: Range requests work (Android resume) and bad ranges get 416", async () => {
  const { app, path } = await doneJob();
  let r = await app.call("GET", path, { headers: { range: "bytes=10-19" } });
  assert.equal(r.status, 206); assert.equal(r.headers.get("content-range"), `bytes 10-19/${CLIP.length}`); assert.equal(r.text, CLIP.subarray(10, 20).toString());
  r = await app.call("GET", path, { headers: { range: "bytes=-5" } });
  assert.equal(r.status, 206); assert.equal(r.text, CLIP.subarray(CLIP.length - 5).toString());
  r = await app.call("GET", path, { headers: { range: `bytes=${CLIP.length + 5}-` } });
  assert.equal(r.status, 416);
});

test("download: not available for unfinished jobs, or after the job expires", async () => {
  const { app, j, path } = await doneJob();
  app.env.DB.raw.prepare("UPDATE jobs SET status='processing' WHERE id=?").run(j.id);
  assert.equal((await app.call("GET", path)).status, 404);
  app.env.DB.raw.prepare("UPDATE jobs SET status='done' WHERE id=?").run(j.id);
  app.clock.t += 25 * 3600 * 1000;
  assert.equal((await app.call("GET", path)).status, 404);
});

// ---- retry --------------------------------------------------------------------------------
test("retry: failed + retryable job is re-queued and started again", async () => {
  const app = makeApp(); const j = await newJob(app);
  await runJob(app.env, j.id, opts(app, async () => { throw new TypeError("x"); }));
  const r = await app.call("POST", `/api/jobs/${j.id}/retry`);
  assert.equal(r.status, 200); assert.equal(r.data.status, "queued"); assert.equal(r.data.error, null); assert.equal(r.data.progress, 0);
  assert.deepEqual(app.started, [j.id, j.id]);
  assert.equal(await runJob(app.env, j.id, opts(app, processor(app, j.id, okEvents))), "done");
});

test("retry: refused for running, done, non-retryable, unknown, source-gone and too-many-attempts jobs", async () => {
  const app = makeApp(); const j = await newJob(app);
  assert.equal((await app.call("POST", `/api/jobs/${j.id}/retry`)).data.error.code, "not_failed");       // queued
  await runJob(app.env, j.id, opts(app, processor(app, j.id, () => [{ type: "error", error: { code: "not_video", message: "m", retryable: false } }], { clip: null })));
  assert.equal((await app.call("POST", `/api/jobs/${j.id}/retry`)).data.error.code, "not_retryable");
  assert.equal((await app.call("POST", `/api/jobs/job_${"C".repeat(32)}/retry`)).status, 404);

  const b = makeApp(); const k = await newJob(b);
  b.env.DB.raw.prepare("UPDATE jobs SET status='failed', error_json=? WHERE id=?").run(JSON.stringify({ code: "x", message: "m", retryable: true }), k.id);
  b.env.BUCKET.m.delete(`uploads/${k.uploadId}`);
  assert.equal((await b.call("POST", `/api/jobs/${k.id}/retry`)).status, 410);
  b.env.BUCKET.m.set(`uploads/${k.uploadId}`, Buffer.alloc(5));
  b.env.DB.raw.prepare("UPDATE jobs SET attempts=5 WHERE id=?").run(k.id);
  assert.equal((await b.call("POST", `/api/jobs/${k.id}/retry`)).data.error.code, "too_many_attempts");
});

// ---- cleanup ------------------------------------------------------------------------------
test("cleanup: after 24h jobs, clips, uploads and old rate rows are deleted; fresh ones survive", async () => {
  const app = makeApp();
  const old = await newJob(app, { ip: "198.51.100.1" });
  await runJob(app.env, old.id, opts(app, processor(app, old.id, okEvents)));
  const orphan = (await app.call("POST", "/api/uploads", { body: { filename: "x.mp4", size: 10, contentType: "video/mp4" }, ip: "198.51.100.2" })).data.uploadId;
  await app.env.BUCKET.put(`uploads/${orphan}`, Buffer.alloc(10));
  app.clock.t += 23 * 3600 * 1000;
  const fresh = await newJob(app, { ip: "198.51.100.3" });
  const early = await cleanup(app.env, app.clock.t);
  assert.equal(early.jobs, 0); assert.equal(early.uploads, 0);       // nothing is 24h old yet
  app.clock.t += 1 * 3600 * 1000 + 1000;                 // old job is now > 24h
  const s = await cleanup(app.env, app.clock.t);
  assert.equal(s.jobs, 1); assert.equal(s.uploads, 1);
  assert.equal(app.env.BUCKET.m.has(`clips/${old.id}.mp4`), false);
  assert.equal(app.env.BUCKET.m.has(`uploads/${old.uploadId}`), false);
  assert.equal(app.env.BUCKET.m.has(`uploads/${orphan}`), false);
  assert.equal(row(app, old.id), undefined);
  assert.equal((await app.call("GET", `/api/jobs/${old.id}`)).status, 404);
  assert.ok(row(app, fresh.id), "fresh job kept"); assert.ok(app.env.BUCKET.m.has(`uploads/${fresh.uploadId}`));
  app.clock.t += 24 * 3600 * 1000;
  const s2 = await cleanup(app.env, app.clock.t);
  assert.equal(s2.jobs, 1); assert.equal(app.env.DB.raw.prepare("SELECT COUNT(*) n FROM rate").get().n, 0);
  assert.equal(app.env.BUCKET.m.size, 0);
});

test("cleanup: stalled queued/processing jobs are failed", async () => {
  const app = makeApp(); const j = await newJob(app);
  app.clock.t += 16 * 60 * 1000;
  assert.equal((await cleanup(app.env, app.clock.t)).stalled, 1);
  assert.equal(row(app, j.id).status, "failed");
});

test("runner: heartbeats keep a quiet job from being reaped as stalled", async () => {
  const app = makeApp(); const j = await newJob(app);
  const fp = async () => {
    await app.env.BUCKET.put(`clips/${j.id}.mp4`, CLIP);
    const events = [{ type: "stage", stage: "downloading", progress: 0 }, { type: "ping" }, { type: "ping" }, ...okEvents(CLIP).slice(-1)];
    return new Response(new ReadableStream({
      async start(ctl) {
        for (const e of events) { app.clock.t += 10 * 60 * 1000; ctl.enqueue(new TextEncoder().encode(JSON.stringify(e) + "\n")); await new Promise((r) => setTimeout(r, 5)); }
        ctl.close();
      },
    }));
  };
  // 4 events x 10 minutes of fake time with no progress change: only pings can keep updated_at fresh
  let sawFresh = true;
  const check = setInterval(() => { const x = row(app, j.id); if (x.status === "processing" && app.clock.t - x.updated_at > 15 * 60 * 1000) sawFresh = false; }, 2);
  assert.equal(await runJob(app.env, j.id, opts(app, fp)), "done");
  clearInterval(check);
  assert.ok(sawFresh);
});
