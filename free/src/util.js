export class ApiError extends Error {
  constructor(status, code, message, extra = {}) { super(message); this.status = status; this.code = code; this.extra = extra; }
}

export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...headers } });

export const errorResponse = (e, headers = {}) =>
  json({ error: { code: e.code, message: e.message } }, e.status, { ...headers, ...(e.extra?.retryAfter ? { "retry-after": String(e.extra.retryAfter) } : {}) });

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export { b64url, fromB64url };

/** Unguessable id: 192 random bits. */
export const newId = (prefix) => `${prefix}_${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
export const ID_RE = { job: /^job_[A-Za-z0-9_-]{32}$/, upload: /^up_[A-Za-z0-9_-]{32}$/ };

const enc = new TextEncoder();
const hmacKey = (secret, usage) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usage);

export async function sign(secret, message) {
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret, ["sign"]), enc.encode(message))));
}
/** Constant-time check (WebCrypto verify). */
export async function verify(secret, message, sig) {
  let bytes;
  try { bytes = fromB64url(sig); } catch { return false; }
  return crypto.subtle.verify("HMAC", await hmacKey(secret, ["verify"]), bytes, enc.encode(message));
}

/** Reads a small JSON body. Rejects other content types and big bodies. */
export async function readJson(request, maxBytes) {
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) throw new ApiError(415, "unsupported_type", "Send JSON.");
  const len = Number(request.headers.get("content-length"));
  if (len > maxBytes) throw new ApiError(413, "too_large", "Request is too big.");
  const text = await request.text();
  if (text.length > maxBytes) throw new ApiError(413, "too_large", "Request is too big.");
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== "object" || Array.isArray(v)) throw 0;
    return v;
  } catch { throw new ApiError(400, "bad_request", "That request wasn't valid."); }
}
