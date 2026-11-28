// Runs one job: asks the processor (Cloud Run) to cut the clip and records its progress in D1.
// The processor streams JSON lines over the same request, so it never needs to call the Worker back.
import { LIMITS } from "./config.js";
import { clipKey, uploadKey } from "./handlers.js";
import { r2Url } from "./sigv4.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function update(env, id, fields, now) {
  const cols = Object.keys(fields);
  const set = cols.map((c, i) => `${c} = ?${i + 1}`).join(", ");
  await env.DB.prepare(`UPDATE jobs SET ${set}, updated_at = ?${cols.length + 1} WHERE id = ?${cols.length + 2} AND status = 'processing'`)
    .bind(...cols.map((c) => fields[c]), now(), id).run();
}

const fail = (env, id, error, now) =>
  env.DB.prepare("UPDATE jobs SET status='failed', stage=NULL, error_json=?1, updated_at=?2 WHERE id=?3 AND status IN ('queued','processing')")
    .bind(JSON.stringify(error), now(), id).run();

export async function runJob(env, id, { fetchImpl = fetch, now = Date.now, sleepImpl = sleep } = {}) {
  const claim = await env.DB.prepare("UPDATE jobs SET status='processing', stage='downloading', progress=0, updated_at=?1 WHERE id=?2 AND status='queued'").bind(now(), id).run();
  if (!claim.meta.changes) return "skipped";            // already running, finished or deleted
  const job = await env.DB.prepare("SELECT * FROM jobs WHERE id = ?1").bind(id).first();

  try {
    if (!/^https:\/\//.test(env.PROCESSOR_URL || "")) throw Object.assign(new Error("PROCESSOR_URL not set"), { config: true });
    const sourceUrl = job.source_type === "upload" ? await r2Url(env, "GET", uploadKey(job.upload_id), LIMITS.sourceUrlTtlS, new Date(now())) : job.source_url;
    const outputUrl = await r2Url(env, "PUT", clipKey(id), LIMITS.outputUrlTtlS, new Date(now()));
    const body = JSON.stringify({ sourceUrl, outputUrl, start: job.start_s, end: job.end_s });

    let res;
    for (let attempt = 0; ; attempt++) {
      res = await fetchImpl(`${env.PROCESSOR_URL.replace(/\/+$/, "")}/process`, {
        method: "POST", body,
        headers: { authorization: `Bearer ${env.PROCESSOR_SECRET}`, "content-type": "application/json" },
        signal: AbortSignal.timeout(LIMITS.processorTimeoutMs),
      });
      if (res.status === 503 && attempt < 3) { await res.body?.cancel(); await sleepImpl(3000 * (attempt + 1)); continue; }
      break;
    }
    if (!res.ok) {
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return await fail(env, id, { code: "service_misconfigured", message: "The processing service isn't set up correctly.", retryable: false }, now), "failed";
      return await fail(env, id, { code: res.status === 503 ? "busy" : "processor_unavailable", message: "The processing service is busy or unavailable. Try again in a minute.", retryable: true }, now), "failed";
    }

    let terminal = null, buf = "";
    const dec = new TextDecoder();
    const handle = async (line) => {
      if (!line.trim()) return;
      let ev; try { ev = JSON.parse(line); } catch { return; }
      if (ev.type === "ping") {
        await env.DB.prepare("UPDATE jobs SET updated_at = ?1 WHERE id = ?2 AND status = 'processing'").bind(now(), id).run();
      } else if (ev.type === "stage" || ev.type === "progress") {
        const p = Math.max(0, Math.min(99, Math.round(Number(ev.progress) || 0)));
        const stage = ["downloading", "encoding", "uploading"].includes(ev.stage) ? ev.stage : null;
        await update(env, id, { stage, progress: p }, now);
      } else if (ev.type === "result") {
        const r = ev.result || {};
        const head = await env.BUCKET.head(clipKey(id));
        if (!head || head.size !== r.sizeBytes) { terminal = { fail: { code: "result_missing", message: "The clip wasn't saved correctly. Try again.", retryable: true } }; return; }
        terminal = { done: { sizeBytes: head.size, durationSeconds: r.durationSeconds, width: r.width, height: r.height, fps: r.fps } };
      } else if (ev.type === "error") {
        const e = ev.error || {};
        terminal = { fail: { code: String(e.code || "internal"), message: String(e.message || "Processing failed."), retryable: e.retryable !== false } };
      }
    };
    for await (const chunk of res.body) {
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); await handle(line); }
    }
    await handle(buf);

    if (terminal?.done) {
      await update(env, id, { status: "done", stage: null, progress: 100, result_json: JSON.stringify(terminal.done) }, now);
      return "done";
    }
    await fail(env, id, terminal?.fail ?? { code: "processor_disconnected", message: "Processing stopped unexpectedly. Try again.", retryable: true }, now);
    return "failed";
  } catch (e) {
    console.error("job failed:", id, e?.config ? e.message : e?.name);
    await fail(env, id, e?.config
      ? { code: "service_misconfigured", message: "The processing service isn't set up correctly.", retryable: false }
      : { code: "processor_unavailable", message: "Couldn't reach the processing service. Try again in a minute.", retryable: true }, now);
    return "failed";
  }
}

/** Durable Object: one instance per job id, so a job can't run twice at once. */
export class JobRunner {
  constructor(_state, env) { this.env = env; }
  async fetch(request) {
    const { jobId } = await request.json();
    await runJob(this.env, jobId);
    return new Response("ok");
  }
}
