import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, secretMatches } from "../src/server.js";
import { createFetcher } from "../src/ssrf.js";
import { runJob, validateRequest } from "../src/run.js";
import { makeSource, tmp } from "./helpers.js";

const SECRET = "s".repeat(40);
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));

// "Internet": serves a source video, accepts the PUT of the finished clip.
async function world() {
  const dir = tmp(), srcPath = join(dir, "src.mp4");
  makeSource(srcPath);
  const store = { put: null, putType: null };
  const net = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/video.mp4") { const b = readFileSync(srcPath); res.writeHead(200, { "content-length": b.length }); return res.end(b); }
    if (req.method === "GET" && req.url === "/notvideo") { res.writeHead(200); return res.end("hello"); }
    if (req.method === "GET" && req.url === "/huge") { res.writeHead(200, { "content-length": 3 * 1024 ** 3 }); return res.end(); }
    if (req.method === "PUT" && req.url.startsWith("/out")) {
      const chunks = []; req.on("data", (c) => chunks.push(c));
      req.on("end", () => { store.put = Buffer.concat(chunks); store.putType = req.headers["content-type"]; res.writeHead(200); res.end(); });
      return;
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(net);
  const fetcher = createFetcher({
    protocols: ["http:"], ports: [String(port)], request: http.request,
    resolve: async () => [{ address: "127.0.0.1", family: 4 }], isAllowedIp: () => true,   // test world only
  });
  return { net, port, fetcher, store, base: `http://files.test:${port}` };
}

async function post(port, body, headers = { authorization: `Bearer ${SECRET}` }) {
  const res = await fetch(`http://127.0.0.1:${port}/process`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  const text = await res.text();
  let events = [];
  if (res.headers.get("content-type")?.includes("ndjson")) events = text.trim().split("\n").map((l) => JSON.parse(l));
  return { status: res.status, text, events };
}

test("secret check is exact and rejects anything else", () => {
  assert.equal(secretMatches(`Bearer ${SECRET}`, SECRET), true);
  for (const h of [undefined, "", "Bearer", "Bearer x", `bearer ${SECRET}`, SECRET, `Bearer ${SECRET}x`]) assert.equal(secretMatches(h, SECRET), false, String(h));
  assert.equal(secretMatches(`Bearer `, ""), false);
});

test("request validation: limits and ordering", () => {
  const ok = { sourceUrl: "https://a.b/c", outputUrl: "https://a.b/d", start: 0, end: 600 };
  validateRequest(ok);
  for (const bad of [{ ...ok, end: 601 }, { ...ok, start: 10, end: 10 }, { ...ok, start: -1 }, { ...ok, end: "9" }, { ...ok, sourceUrl: 5 }, null]) {
    assert.throws(() => validateRequest(bad), (e) => e.code === "bad_request");
  }
});

test("server: no/wrong secret is rejected before anything runs", async () => {
  let ran = false;
  const srv = createServer({ secret: SECRET, run: async () => { ran = true; } });
  const port = await listen(srv);
  assert.equal((await post(port, {}, {})).status, 401);
  assert.equal((await post(port, {}, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/other`)).status, 404);
  assert.equal(ran, false);
  srv.close();
});

test("server: full run (download, FFmpeg cut, upload) streams stage/progress/result and uploads an MP4", async () => {
  const w = await world();
  const srv = createServer({ secret: SECRET, fetcher: w.fetcher });
  const port = await listen(srv);
  const before = readdirSync(tmpdir()).filter((n) => n.startsWith("clip-")).length;
  const r = await post(port, { sourceUrl: `${w.base}/video.mp4`, outputUrl: `${w.base}/out/1`, start: 4, end: 6 });
  assert.equal(r.status, 200);
  const stages = r.events.filter((e) => e.type === "stage").map((e) => e.stage);
  assert.deepEqual(stages, ["downloading", "encoding", "uploading"]);
  const last = r.events.at(-1);
  assert.equal(last.type, "result");
  assert.ok(Math.abs(last.result.durationSeconds - 2) < 0.1);
  assert.equal(last.result.sizeBytes, w.store.put.length);
  assert.equal(w.store.putType, "video/mp4");
  assert.equal(w.store.put.subarray(4, 8).toString(), "ftyp");
  const pct = r.events.filter((e) => e.progress !== undefined).map((e) => e.progress);
  assert.ok(pct.every((p, i) => i === 0 || p >= pct[i - 1]), `progress went backwards: ${pct}`);
  assert.equal(readdirSync(tmpdir()).filter((n) => n.startsWith("clip-")).length, before, "temp dir cleaned up");
  srv.close(); w.net.close();
});

test("server: failures come back as an error event with a code and retryable flag", async () => {
  const w = await world();
  const srv = createServer({ secret: SECRET, fetcher: w.fetcher });
  const port = await listen(srv);
  const run = (path, start = 0, end = 2) => post(port, { sourceUrl: `${w.base}${path}`, outputUrl: `${w.base}/out/x`, start, end }).then((r) => r.events.at(-1));
  let e = await run("/notvideo"); assert.equal(e.error.code, "not_video"); assert.equal(e.error.retryable, false);
  e = await run("/missing"); assert.equal(e.error.code, "download_failed"); assert.equal(e.error.retryable, true);
  e = await run("/huge"); assert.equal(e.error.code, "source_too_large");
  e = await run("/video.mp4", 20, 22); assert.equal(e.error.code, "out_of_range");
  e = await run("/video.mp4", 8, 15); assert.equal(e.error.code, "out_of_range");
  const bad = await post(port, { sourceUrl: `${w.base}/video.mp4`, outputUrl: `${w.base}/out/x`, start: 5, end: 1 });
  assert.equal(bad.events.at(-1).error.code, "bad_request");
  srv.close(); w.net.close();
});

test("server: the real fetcher refuses private targets even with a valid secret", async () => {
  const srv = createServer({ secret: SECRET });   // default (production) fetcher
  const port = await listen(srv);
  for (const sourceUrl of ["https://169.254.169.254/computeMetadata/v1/", "https://127.0.0.1/x", "http://example.com/x.mp4", "https://metadata.google.internal/x"]) {
    const r = await post(port, { sourceUrl, outputUrl: "https://example.com/out", start: 0, end: 5 });
    assert.equal(r.events.at(-1).error.code, "blocked_url", sourceUrl);
  }
  srv.close();
});

test("server: a second job while busy gets 503, and FFmpeg is stopped if the caller disconnects", async () => {
  let aborted = false;
  const run = (_j, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }));
  const srv = createServer({ secret: SECRET, run, maxConcurrent: 1 });
  const port = await listen(srv);
  const ac = new AbortController();
  const first = fetch(`http://127.0.0.1:${port}/process`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` }, body: "{}", signal: ac.signal }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await post(port, {})).status, 503);
  ac.abort(); await first;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(aborted, true);
  srv.close();
});

test("server: sends heartbeats during a quiet job", async () => {
  const run = async (_j, { emit }) => { await new Promise((r) => setTimeout(r, 120)); emit({ type: "result", result: {} }); };
  const srv = createServer({ secret: SECRET, run, heartbeatMs: 30 });
  const port = await listen(srv);
  const r = await post(port, {});
  assert.ok(r.events.filter((e) => e.type === "ping").length >= 2, JSON.stringify(r.events));
  srv.close();
});
