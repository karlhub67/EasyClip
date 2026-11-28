// Same policy as processor/src/ssrf.js isPublicIp (a test keeps them identical).

const isV4 = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s) && s.split(".").every((n) => Number(n) <= 255 && String(Number(n)) === n);
const isV6 = (s) => s.includes(":") && /^[0-9a-fA-F:.]+$/.test(s);

function v4Allowed([a, b, c]) {
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return a < 224;
}

function parseV6(ip) {
  let s = ip, tail = [];
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    if (!isV4(m[2])) return null;
    const p = m[2].split(".").map(Number);
    tail = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = m[1] + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 1) return null;
  const groups = [...head, ...(halves.length === 2 ? Array(fill).fill("0") : []), ...rest].map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g))) return null;
  if (tail.length) { groups[6] = tail[0]; groups[7] = tail[1]; }
  return groups;
}
const e4 = (g, i) => [g[i] >> 8, g[i] & 255, g[i + 1] >> 8, g[i + 1] & 255];

export function isPublicIp(ip) {
  if (typeof ip !== "string") return false;
  if (isV4(ip)) return v4Allowed(ip.split(".").map(Number));
  if (!isV6(ip)) return false;
  const g = parseV6(ip);
  if (!g) return false;
  if (g.every((x) => x === 0)) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return false;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return v4Allowed(e4(g, 6));
  if (g.slice(0, 6).every((x) => x === 0)) return false;
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4Allowed(e4(g, 6));
  if (g[0] === 0x2002) return v4Allowed(e4(g, 1));
  if (g[0] === 0x2001 && g[1] === 0) return false;
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false;
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false;
  if ((g[0] & 0xfe00) === 0xfc00) return false;
  if ((g[0] & 0xffc0) === 0xfe80) return false;
  if ((g[0] & 0xff00) === 0xff00) return false;
  return (g[0] & 0xe000) === 0x2000;
}
export { isV4, isV6 };
