import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server.js";

test("upload -> clip -> download works on one server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "free-"));
  const src = join(dir, "in.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=6", "-f", "lavfi", "-i", "sine=duration=6", "-c:v", "libx264", "-c:a", "aac", "-shortest", "-y", src]);
  const bytes = readFileSync(src);
  const server = createApp({ dataDir: join(dir, "data") });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const j = (p, o = {}) => fetch(base + p, { ...o, headers: { "content-type": "application/json" } }).then(async (r) => ({ s: r.status, b: await r.json() }));
  try {
    assert.equal((await fetch(base + "/")).status, 200);
    const up = await j("/api/uploads", { method: "POST", body: JSON.stringify({ filename: "in.mp4", size: bytes.length, contentType: "video/mp4" }) });
    assert.equal(up.s, 200);
    const put = await fetch(base + up.b.uploadUrl, { method: "PUT", body: bytes });
    assert.equal(put.status, 200);
    const job = await j("/api/jobs", { method: "POST", body: JSON.stringify({ source: { type: "upload", uploadId: up.b.uploadId, filename: "in.mp4" }, start: 1, end: 4 }) });
    assert.equal(job.s, 201);
    let cur;
    for (let i = 0; i < 60; i++) { cur = (await j(`/api/jobs/${job.b.id}`)).b; if (["done", "failed"].includes(cur.status)) break; await new Promise((r) => setTimeout(r, 500)); }
    assert.equal(cur.status, "done", JSON.stringify(cur.error));
    assert.ok(Math.abs(cur.result.durationSeconds - 3) < 0.3);
    const dl = await fetch(cur.result.downloadUrl.replace(/^https?:\/\/[^/]+/, base));
    assert.match(dl.headers.get("content-disposition"), /attachment/);
    assert.ok((await dl.arrayBuffer()).byteLength > 1000);
    const rng = await fetch(base + `/api/download/${job.b.id}`, { headers: { range: "bytes=0-99" } });
    assert.equal(rng.status, 206);
    // bad link is refused
    const bad = await j("/api/jobs", { method: "POST", body: JSON.stringify({ source: { type: "url", url: "http://example.com/a.mp4" }, start: 0, end: 5 }) });
    assert.equal(bad.b.error.code, "blocked_url");
  } finally { server.close(); server.closeAllConnections?.(); }
});
