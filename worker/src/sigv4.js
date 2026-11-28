// AWS Signature V4 presigned URLs for Cloudflare R2's S3 API (path-style). No dependencies.
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (s) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const encodePath = (p) => p.split("/").map(rfc3986).join("/");

/**
 * @param host        e.g. "<account>.r2.cloudflarestorage.com"
 * @param path        absolute path, e.g. "/bucket/uploads/up_x"
 * @param expiresIn   seconds (max 604800)
 * @param date        Date (injectable for tests)
 */
export async function presign({ method, host, path, accessKeyId, secretAccessKey, region = "auto", service = "s3", expiresIn, date = new Date() }) {
  const amz = date.toISOString().replace(/[-:]|\.\d{3}/g, "");   // 20130524T000000Z
  const day = amz.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const params = {
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": amz,
    "X-Amz-Expires": String(expiresIn),
    "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(params).sort().map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`).join("&");
  const canonical = [method, encodePath(path), query, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", amz, scope, await sha256(canonical)].join("\n");
  let k = await hmac(enc.encode("AWS4" + secretAccessKey), day);
  for (const part of [region, service, "aws4_request"]) k = await hmac(k, part);
  const signature = hex(await hmac(k, toSign));
  return `https://${host}${encodePath(path)}?${query}&X-Amz-Signature=${signature}`;
}

export const r2Url = (env, method, key, expiresIn, date) =>
  presign({
    method, host: `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, path: `/${env.R2_BUCKET}/${key}`,
    accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, expiresIn, date,
  });
