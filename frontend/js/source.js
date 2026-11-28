// Pure helpers for recognising and checking video sources.
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

function ytHost(hostname) {
  return hostname.toLowerCase().replace(/^(www|m|music)\./, "");
}
export function isYouTubeHost(hostname) {
  return ["youtube.com", "youtu.be", "youtube-nocookie.com"].includes(ytHost(hostname));
}

/** "41m55s", "1h2m3s", "2515" -> seconds. Otherwise null. */
export function parseTimeParam(value) {
  if (!value) return null;
  if (/^\d+$/.test(value)) return Number(value);
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

/** Regular, Shorts, live/replay, embed and youtu.be links -> { id, startSeconds } or null. */
export function parseYouTube(input) {
  let text = String(input ?? "").trim();
  if (!text) return null;
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;
  let u;
  try { u = new URL(text); } catch { return null; }
  if (!isYouTubeHost(u.hostname)) return null;

  const parts = u.pathname.split("/").filter(Boolean);
  let id = null;
  if (ytHost(u.hostname) === "youtu.be") id = parts[0];
  else if (parts[0] === "watch") id = u.searchParams.get("v");
  else if (["shorts", "live", "embed", "v"].includes(parts[0])) id = parts[1];

  if (!id || !YT_ID.test(id)) return null;
  return { id, startSeconds: parseTimeParam(u.searchParams.get("t") ?? u.searchParams.get("start")) };
}

/**
 * First-pass check of a direct video link. The Worker repeats these checks (and more)
 * before it fetches anything; this only gives quick feedback on the phone.
 */
export function validateDirectUrl(input) {
  const text = String(input ?? "").trim();
  if (!text) return { ok: false, error: "Paste a link to a video file." };
  let u;
  try { u = new URL(text); } catch { return { ok: false, error: "That isn't a valid link. Start it with https://" }; }
  if (u.protocol !== "https:") return { ok: false, error: "Use a secure link that starts with https://" };
  if (isYouTubeHost(u.hostname)) {
    return { ok: false, youtube: true, error: "That's a YouTube link. Use the YouTube tab to find your times, then clip from your own file or an authorized direct link." };
  }
  if (u.username || u.password) return { ok: false, error: "Links with a username or password aren't supported." };
  const host = u.hostname.toLowerCase();
  const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
  if (isIp) return { ok: false, error: "Use a link with a website name, not an IP address." };
  if (!host.includes(".") || /\.(local|localhost|internal|lan|home|corp)$/.test(host) || host === "localhost") {
    return { ok: false, error: "That address isn't reachable from the internet." };
  }
  return { ok: true, url: u.href };
}

/** Returns an error message, or null if the file looks usable. */
export function validateFile(file, maxBytes) {
  if (!file) return "Choose a video file.";
  const looksLikeVideo = (file.type || "").startsWith("video/") || /\.(mp4|m4v|mov|mkv|webm|avi|3gp|ts)$/i.test(file.name || "");
  if (!looksLikeVideo) return "That doesn't look like a video. Choose an MP4, MOV, MKV or WebM file.";
  if (file.size <= 0) return "That file is empty.";
  if (file.size > maxBytes) {
    return `That file is ${(file.size / 1024 ** 3).toFixed(1)} GB. The limit is ${(maxBytes / 1024 ** 3).toFixed(0)} GB.`;
  }
  return null;
}
