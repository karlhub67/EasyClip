// SSRF policy. Every outbound request (source download, redirects, result upload) goes through
// createFetcher(): https only, port 443 only, every resolved address must be public, and the
// connection is pinned to the address we checked (no second DNS lookup, so no rebinding).
import dns from "node:dns";
import net from "node:net";
import https from "node:https";

export class PolicyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function parseV4(ip) {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? p : null;
}

function v4Allowed([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;       // carrier-grade NAT
  if (a === 169 && b === 254) return false;                  // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;                                // multicast, reserved, broadcast
  return true;
}

function parseV6(ip) {
  if (ip.includes("%")) return null;                         // zone ids are never public
  let s = ip;
  let tail = [];
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);          // embedded IPv4 like ::ffff:1.2.3.4
  if (m) {
    const v4 = parseV4(m[2]);
    if (!v4) return null;
    tail = [(v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]];
    s = m[1] + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(fill).fill("0") : []), ...rest].map((g) => parseInt(g, 16));
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  if (tail.length) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}

const embeddedV4 = (g, i) => [g[i] >> 8, g[i] & 255, g[i + 1] >> 8, g[i + 1] & 255];

/** True only for globally routable unicast addresses. Anything unparseable is blocked. */
export function isPublicIp(ip) {
  if (typeof ip !== "string") return false;
  if (net.isIPv4(ip)) return v4Allowed(parseV4(ip));
  if (!net.isIPv6(ip)) return false;
  const g = parseV6(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false;                                  // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false;       // ::1
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Allowed(embeddedV4(g, 6)); // ::ffff:a.b.c.d
  if (g.slice(0, 6).every((x) => x === 0)) return false;                      // ::a.b.c.d (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Allowed(embeddedV4(g, 6));   // NAT64
  if (g[0] === 0x2002) return v4Allowed(embeddedV4(g, 1));                    // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false;                            // Teredo
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false;                        // documentation
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false; // discard
  if ((g[0] & 0xfe00) === 0xfc00) return false;                               // unique local
  if ((g[0] & 0xffc0) === 0xfe80) return false;                               // link-local
  if ((g[0] & 0xff00) === 0xff00) return false;                               // multicast
  return (g[0] & 0xe000) === 0x2000;                                          // only 2000::/3 is global unicast
}

/** Syntax check shared by every hop. Returns a URL object or throws PolicyError. */
export function checkUrlSyntax(raw, { protocols = ["https:"], ports = ["", "443"] } = {}) {
  let u;
  try { u = new URL(raw); } catch { throw new PolicyError("blocked_url", "That link isn't a valid web address."); }
  if (!protocols.includes(u.protocol)) throw new PolicyError("blocked_url", "Only https:// links are allowed.");
  if (u.username || u.password) throw new PolicyError("blocked_url", "Links with a username or password aren't allowed.");
  if (!ports.includes(u.port)) throw new PolicyError("blocked_url", "Only the standard https port is allowed.");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local")) {
    throw new PolicyError("blocked_url", "That address isn't allowed.");
  }
  return u;
}

const defaultResolve = (hostname) =>
  new Promise((res, rej) => dns.lookup(hostname, { all: true, verbatim: true }, (e, a) => (e ? rej(e) : res(a))));

/**
 * Builds the only outbound HTTP client the processor uses.
 * The options exist so tests can use local servers; server.js always uses the defaults.
 */
export function createFetcher({
  resolve = defaultResolve,
  isAllowedIp = isPublicIp,
  request = https.request,
  protocols = ["https:"],
  ports = ["", "443"],
  maxRedirects = 5,
  idleTimeoutMs = 30_000,
} = {}) {
  async function vet(raw) {
    const u = checkUrlSyntax(raw, { protocols, ports });
    const host = u.hostname.replace(/^\[|\]$/g, "");
    let addrs;
    if (net.isIP(host)) addrs = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    else {
      try { addrs = await resolve(host); } catch { throw new PolicyError("download_failed", "Couldn't find that server."); }
    }
    if (!addrs?.length) throw new PolicyError("download_failed", "Couldn't find that server.");
    // One private answer among public ones is still blocked: attackers mix them on purpose.
    if (!addrs.every((a) => isAllowedIp(a.address))) throw new PolicyError("blocked_url", "That address isn't allowed.");
    return { u, pin: addrs[0] };
  }

  function once(u, pin, { method, headers, body, signal }) {
    return new Promise((resolveReq, reject) => {
      const req = request({
        protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ""), port: u.port || undefined,
        path: u.pathname + u.search, method, headers,
        lookup: (_h, opts, cb) => (opts?.all ? cb(null, [{ address: pin.address, family: pin.family }]) : cb(null, pin.address, pin.family)),
        signal,
      }, resolveReq);
      req.setTimeout(idleTimeoutMs, () => req.destroy(new PolicyError("timeout", "The server took too long to respond.")));
      req.on("error", reject);
      if (body) body.on("error", (e) => req.destroy(e)).pipe(req); else req.end();
    });
  }

  /** GET that follows redirects manually, re-checking every hop. Resolves to the final 2xx response. */
  async function get(raw, { signal, headers = {} } = {}) {
    let current = raw;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const { u, pin } = await vet(current);
      const res = await once(u, pin, { method: "GET", headers: { "user-agent": "ClipForge/1", accept: "*/*", ...headers }, signal });
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        current = new URL(res.headers.location, u).toString();
        continue;
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        throw new PolicyError("download_failed", `The source server answered ${res.statusCode}.`);
      }
      return res;
    }
    throw new PolicyError("download_failed", "The link redirects too many times.");
  }

  /** PUT of a stream to a presigned URL. No redirects are followed. */
  async function put(raw, bodyStream, size, { signal, contentType = "video/mp4" } = {}) {
    const { u, pin } = await vet(raw);
    const res = await once(u, pin, { method: "PUT", headers: { "content-type": contentType, "content-length": String(size) }, body: bodyStream, signal });
    res.resume();
    if (res.statusCode < 200 || res.statusCode >= 300) throw new PolicyError("upload_failed", `Saving the clip failed (${res.statusCode}).`);
  }

  return { get, put };
}
