import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHandler } from "../src/index.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

/** D1-shaped wrapper over a real SQLite database (node:sqlite). */
export function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a.map((v) => (v === undefined ? null : v))),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  return {
    raw: db,
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => { const out = []; db.exec("BEGIN"); try { for (const s of stmts) out.push(await s.run()); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } return out; },
  };
}

/** R2-shaped in-memory bucket. */
export function fakeR2() {
  const m = new Map();
  return {
    m,
    put: async (k, v) => { m.set(k, Buffer.from(v)); },
    head: async (k) => (m.has(k) ? { size: m.get(k).length } : null),
    get: async (k, o) => {
      if (!m.has(k)) return null;
      const b = m.get(k), r = o?.range;
      const part = r ? b.subarray(r.offset, r.offset + r.length) : b;
      return { size: b.length, body: new Blob([part]).stream() };
    },
    delete: async (keys) => { for (const k of [].concat(keys)) m.delete(k); },
  };
}

export const SECRETS = { SIGNING_SECRET: "sign".repeat(10), PROCESSOR_SECRET: "proc".repeat(10), R2_ACCESS_KEY_ID: "AKTEST", R2_SECRET_ACCESS_KEY: "SKTEST-never-leak" };

export function makeEnv(extra = {}) {
  return { DB: fakeD1(), BUCKET: fakeR2(), JOB_RUNNER: {}, ...SECRETS, PROCESSOR_URL: "https://processor.test", R2_ACCOUNT_ID: "acct", R2_BUCKET: "bkt", ALLOWED_ORIGIN: "https://app.test", ...extra };
}

export function makeApp(env = makeEnv()) {
  const clock = { t: Date.UTC(2026, 10, 28, 12, 0, 0) };
  const started = [];
  const handler = createHandler({ now: () => clock.t, startRun: (_e, _c, id) => started.push(id) });
  const call = async (method, path, { body, ip = "203.0.113.7", headers = {} } = {}) => {
    const init = { method, headers: { "cf-connecting-ip": ip, ...headers } };
    if (body !== undefined) { init.body = typeof body === "string" ? body : JSON.stringify(body); init.headers["content-type"] = init.headers["content-type"] ?? "application/json"; }
    const res = await handler.fetch(new Request(`https://api.test${path}`, init), env, { waitUntil() {} });
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, data, text };
  };
  return { env, clock, started, call, handler };
}

export const FILE = { filename: "match.mp4", size: 1000, contentType: "video/mp4" };

/** Creates an upload, "uploads" the file into the fake bucket, returns its id. */
export async function uploaded(app, ip) {
  const r = await app.call("POST", "/api/uploads", { body: FILE, ip });
  await app.env.BUCKET.put(`uploads/${r.data.uploadId}`, Buffer.alloc(1000));
  return r.data.uploadId;
}

export async function newJob(app, { ip, start = 10, end = 20 } = {}) {
  const uploadId = await uploaded(app, ip);
  const r = await app.call("POST", "/api/jobs", { body: { source: { type: "upload", uploadId, filename: "match.mp4" }, start, end }, ip });
  return { ...r, uploadId, id: r.data?.id };
}

export const ndjson = (events) => new Response(new Blob([events.map((e) => JSON.stringify(e)).join("\n") + "\n"]).stream(), { status: 200, headers: { "content-type": "application/x-ndjson" } });
