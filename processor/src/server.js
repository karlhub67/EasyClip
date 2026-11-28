// HTTP entry point for Cloud Run. One route: POST /process (shared secret), answers with NDJSON events.
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createFetcher } from "./ssrf.js";
import { runJob, toError } from "./run.js";

const sha = (s) => createHash("sha256").update(String(s)).digest();
export function secretMatches(header, secret) {
  if (!secret || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  return timingSafeEqual(sha(header.slice(7)), sha(secret));
}

export function createServer({ secret, fetcher = createFetcher(), maxConcurrent = 1, run = runJob, heartbeatMs = 10_000 } = {}) {
  let active = 0;
  return http.createServer(async (req, res) => {
    const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/healthz") return send(200, { ok: true });
    if (req.method !== "POST" || url.pathname !== "/process") return send(404, { error: { code: "not_found" } });
    if (!secretMatches(req.headers.authorization, secret)) return send(401, { error: { code: "unauthorized" } });

    let body = "";
    for await (const c of req) { body += c; if (body.length > 16_384) return send(413, { error: { code: "too_large" } }); }
    let job;
    try { job = JSON.parse(body); } catch { return send(400, { error: { code: "bad_request", message: "Invalid JSON." } }); }
    if (active >= maxConcurrent) return send(503, { error: { code: "busy", message: "Busy, try again shortly." } });

    active++;
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });   // Worker went away: stop FFmpeg, free disk
    res.writeHead(200, { "content-type": "application/x-ndjson", "cache-control": "no-store", "x-accel-buffering": "no" });
    const emit = (ev) => { if (!res.writableEnded) res.write(JSON.stringify(ev) + "\n"); };
    // Keeps the Worker (and any proxy) from thinking a long, quiet download is dead.
    const beat = setInterval(() => emit({ type: "ping" }), heartbeatMs);
    try {
      await run(job, { fetcher, emit, signal: ac.signal });
    } catch (e) {
      emit({ type: "error", error: toError(e) });
    } finally {
      clearInterval(beat);
      active--;
      res.end();
    }
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const secret = process.env.PROCESSOR_SECRET;
  if (!secret || secret.length < 32) { console.error("PROCESSOR_SECRET must be set (32+ characters)."); process.exit(1); }
  createServer({ secret, maxConcurrent: Number(process.env.MAX_CONCURRENT || 1) })
    .listen(Number(process.env.PORT || 8080), () => console.log("processor listening"));
}
