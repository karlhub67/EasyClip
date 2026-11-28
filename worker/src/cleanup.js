// Hourly: delete expired jobs, uploads and clips from R2 and D1, fail stalled jobs, drop old rate rows.
import { LIMITS } from "./config.js";
import { clipKey, STALLED } from "./handlers.js";

const BATCH = 100, ROUNDS = 5;

async function deleteRows(env, table, ids) {
  for (let i = 0; i < ids.length; i += 50) {
    await env.DB.batch(ids.slice(i, i + 50).map((id) => env.DB.prepare(`DELETE FROM ${table} WHERE id = ?1`).bind(id)));
  }
}

export async function cleanup(env, nowMs) {
  const stats = { jobs: 0, uploads: 0, stalled: 0, rate: 0 };

  for (let round = 0; round < ROUNDS; round++) {
    const jobs = (await env.DB.prepare(
      "SELECT j.id AS id, u.id AS upload_id, u.key AS upload_key FROM jobs j LEFT JOIN uploads u ON u.id = j.upload_id WHERE j.expires_at <= ?1 LIMIT ?2",
    ).bind(nowMs, BATCH).all()).results;
    if (!jobs.length) break;
    await env.BUCKET.delete(jobs.flatMap((j) => [clipKey(j.id), ...(j.upload_key ? [j.upload_key] : [])]));
    await deleteRows(env, "jobs", jobs.map((j) => j.id));
    await deleteRows(env, "uploads", jobs.filter((j) => j.upload_id).map((j) => j.upload_id));
    stats.jobs += jobs.length;
  }

  for (let round = 0; round < ROUNDS; round++) {
    const ups = (await env.DB.prepare("SELECT id, key FROM uploads WHERE expires_at <= ?1 LIMIT ?2").bind(nowMs, BATCH).all()).results;
    if (!ups.length) break;
    await env.BUCKET.delete(ups.map((u) => u.key));
    await deleteRows(env, "uploads", ups.map((u) => u.id));
    stats.uploads += ups.length;
  }

  const st = await env.DB.prepare("UPDATE jobs SET status='failed', stage=NULL, error_json=?1, updated_at=?2 WHERE status IN ('queued','processing') AND updated_at < ?3")
    .bind(JSON.stringify(STALLED), nowMs, nowMs - LIMITS.staleProcessingMs).run();
  stats.stalled = st.meta.changes;

  const rt = await env.DB.prepare("DELETE FROM rate WHERE exp < ?1").bind(Math.floor(nowMs / 1000)).run();
  stats.rate = rt.meta.changes;
  return stats;
}
