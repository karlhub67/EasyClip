import { ApiError, sign } from "./util.js";

/** Stable, non-reversible id for an IP (the raw address is never stored). */
export const ipHash = async (env, ip) => (await sign(env.SIGNING_SECRET, `ip:${ip || "unknown"}`)).slice(0, 22);

export async function limit(env, ipH, name, rule, nowMs) {
  const nowS = Math.floor(nowMs / 1000);
  const w = Math.floor(nowS / rule.windowS);
  const end = (w + 1) * rule.windowS;
  const row = await env.DB.prepare(
    "INSERT INTO rate (k, w, n, exp) VALUES (?1, ?2, 1, ?3) ON CONFLICT(k, w) DO UPDATE SET n = n + 1 RETURNING n",
  ).bind(`${name}:${ipH}`, w, end).first();
  if (row.n > rule.limit) {
    throw new ApiError(429, "rate_limited", "Too many requests. Wait a few minutes and try again.", { retryAfter: end - nowS });
  }
}
