// Worker runner <-> real processor server <-> real FFmpeg. R2 is replaced by a tiny local HTTP server.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeApp, newJob } from "./helpers.js";
import { runJob } from "../src/runner.js";
import { createServer } from "../../processor/src/server.js";
import { createFetcher } from "../../processor/src/ssrf.js";
import { makeSource, onsets, tmp } from "../../processor/test/helpers.js";
import { writeFileSync } from "node:fs";

const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));

test("e2e: upload -> job -> processor cuts 4s-6s with real FFmpeg -> clip in bucket -> signed download", async () => {
  const app = makeApp();
  const j = await newJob(app, { start: 4, end: 6 });
  const dir = tmp(), src = join(dir, "s.mp4"); makeSource(src);
  await app.env.BUCKET.put(`uploads/${j.uploadId}`, readFileSync(src));

  // Fake R2 S3 endpoint: GET/PUT objects by path /bkt/<key>
  const s3 = http.createServer(async (req, res) => {
    const key = decodeURIComponent(new URL(req.url, "http://x").pathname.replace(/^\/bkt\//, ""));
    if (req.method === "GET") { const o = await app.env.BUCKET.get(key); if (!o) { res.writeHead(404); return res.end(); } res.writeHead(200, { "content-length": o.size }); return res.end(Buffer.from(await new Response(o.body).arrayBuffer())); }
    if (req.method === "PUT") { const c = []; for await (const d of req) c.push(d); await app.env.BUCKET.put(key, Buffer.concat(c)); res.writeHead(200); return res.end(); }
    res.writeHead(405); res.end();
  });
  const s3port = await listen(s3);
  const local = createFetcher({ protocols: ["http:"], ports: [String(s3port)], request: http.request, resolve: async () => [{ address: "127.0.0.1", family: 4 }], isAllowedIp: () => true });
  const proc = createServer({ secret: app.env.PROCESSOR_SECRET, fetcher: local });
  const pport = await listen(proc);

  // Worker -> processor over real HTTP; only the storage host is redirected to the local S3 stand-in.
  const fetchImpl = (url, init) => {
    const b = JSON.parse(init.body);
    const rewrite = (u) => u.replace("https://acct.r2.cloudflarestorage.com", `http://r2.test:${s3port}`);
    return fetch(`http://127.0.0.1:${pport}/process`, { ...init, body: JSON.stringify({ ...b, sourceUrl: rewrite(b.sourceUrl), outputUrl: rewrite(b.outputUrl) }) });
  };
  assert.equal(await runJob(app.env, j.id, { fetchImpl, now: () => app.clock.t }), "done");

  const job = await app.call("GET", `/api/jobs/${j.id}`);
  assert.equal(job.data.status, "done");
  assert.ok(Math.abs(job.data.result.durationSeconds - 2) < 0.1, String(job.data.result.durationSeconds));
  assert.equal(job.data.result.width, 320); assert.equal(job.data.result.height, 240);

  const link = new URL(job.data.result.downloadUrl);
  const dl = await app.call("GET", link.pathname + link.search);
  assert.equal(dl.status, 200); assert.match(dl.headers.get("content-disposition"), /^attachment;/);
  const out = join(dir, "out.mp4"); writeFileSync(out, app.env.BUCKET.m.get(`clips/${j.id}.mp4`));
  const { vOn, aOn } = onsets(out);
  assert.ok(Math.abs(vOn - 1) < 0.1 && Math.abs(aOn - 1) < 0.1, `cut/sync off: video ${vOn}, audio ${aOn}`);
  s3.close(); proc.close();
});
