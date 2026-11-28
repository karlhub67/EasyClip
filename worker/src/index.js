import { ApiError, errorResponse, json, ID_RE, SECURITY_HEADERS } from "./util.js";
import { ipHash } from "./ratelimit.js";
import { createJob, createUpload, download, getJob, retryJob } from "./handlers.js";
import { cleanup } from "./cleanup.js";
export { JobRunner } from "./runner.js";

const REQUIRED = ["DB", "BUCKET", "JOB_RUNNER", "SIGNING_SECRET", "PROCESSOR_SECRET", "PROCESSOR_URL", "R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"];

function corsHeaders(request, env) {
  const origin = request.headers.get("origin");
  if (!env.ALLOWED_ORIGIN || origin !== env.ALLOWED_ORIGIN) return {};
  return {
    "access-control-allow-origin": origin, vary: "Origin",
    "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type",
    "access-control-max-age": "600", "access-control-expose-headers": "retry-after",
  };
}

const defaultStartRun = (env, ctx, jobId) =>
  ctx.waitUntil(env.JOB_RUNNER.get(env.JOB_RUNNER.idFromName(jobId)).fetch("https://runner/run", { method: "POST", body: JSON.stringify({ jobId }) }).catch((e) => console.error("start failed:", e?.name)));

export function createHandler({ now = Date.now, startRun = defaultStartRun } = {}) {
  return {
    async fetch(request, env, ctx) {
      const cors = corsHeaders(request, env);
      try {
        const url = new URL(request.url);
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, ...SECURITY_HEADERS } });
        const missing = REQUIRED.filter((k) => !env[k]);
        if (missing.length) { console.error("missing config:", missing.join(",")); throw new ApiError(500, "not_configured", "The server isn't set up yet."); }

        const c = {
          request, env, now, origin: url.origin,
          ip: await ipHash(env, request.headers.get("cf-connecting-ip")),
          startRun: (id) => startRun(env, ctx, id),
        };
        const p = url.pathname.replace(/\/+$/, "");
        let m;
        let res;
        if (p === "/api/uploads" && request.method === "POST") res = await createUpload(c);
        else if (p === "/api/jobs" && request.method === "POST") res = await createJob(c);
        else if ((m = p.match(/^\/api\/jobs\/([^/]+)$/)) && request.method === "GET") res = await getJob(c, m[1]);
        else if ((m = p.match(/^\/api\/jobs\/([^/]+)\/retry$/)) && request.method === "POST") res = await retryJob(c, m[1]);
        else if ((m = p.match(/^\/api\/download\/([^/]+)$/)) && ["GET", "HEAD"].includes(request.method)) res = await download(c, m[1]);
        else if (p === "/api/health") res = json({ ok: true });
        else throw new ApiError(/^\/api\//.test(p) ? 405 : 404, "not_found", "Not found.");

        const out = new Response(res.body, res);
        for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
        return out;
      } catch (e) {
        if (e instanceof ApiError) return errorResponse(e, cors);
        console.error("unhandled:", e?.name, e?.message);
        return errorResponse(new ApiError(500, "internal", "Something went wrong. Try again."), cors);
      }
    },
    async scheduled(_event, env, ctx) {
      ctx.waitUntil(cleanup(env, now()).then((s) => console.log("cleanup", JSON.stringify(s))));
    },
  };
}

export default createHandler();
