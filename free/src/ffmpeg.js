// FFprobe/FFmpeg wrappers. No shell is ever used: arguments are passed as an array.
import { spawn } from "node:child_process";

export class MediaError extends Error {
  constructor(code, message, retryable = false) { super(message); this.code = code; this.retryable = retryable; }
}

// Defense in depth: only plain video containers, only local files. Playlist/script formats (hls, concat, sdp...)
// and network protocols can never be opened by FFmpeg, whatever a hostile file says.
export const INPUT_SAFETY = ["-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,asf,ogg,mxf,mpegvideo,m4v", "-protocol_whitelist", "file"];
export const MAX_DIMENSION = 8192;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const rate = (s) => {
  if (!s || typeof s !== "string") return null;
  const [a, b] = s.split("/").map(Number);
  return b ? a / b : Number.isFinite(a) ? a : null;
};

function collect(cmd, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let out = "", err = "";
    p.stdout.on("data", (d) => { if (out.length < 1e6) out += d; });
    p.stderr.on("data", (d) => { if (err.length < 1e5) err += d; });
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim().split("\n").slice(-3).join(" ") || `exit ${code}`))));
  });
}

/** Reads what we need from a media file. Throws MediaError("not_video") if it has no video. */
export async function probe(path, opts) {
  let raw;
  try {
    raw = await collect("ffprobe", ["-v", "error", ...INPUT_SAFETY, "-print_format", "json", "-show_format", "-show_streams", path], opts);
  } catch (e) {
    if (e.name === "AbortError") throw e;
    throw new MediaError("not_video", "That file couldn't be read as a video.");
  }
  const info = JSON.parse(raw);
  const v = info.streams?.find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1);
  if (!v) throw new MediaError("not_video", "No video was found in that file.");
  const a = info.streams.find((s) => s.codec_type === "audio");
  const rot = Math.abs(Number(v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? v.tags?.rotate ?? 0)) % 180 === 90;
  const duration = num(info.format?.duration) ?? num(v.duration);
  if (!(v.width > 0 && v.height > 0) || v.width > MAX_DIMENSION || v.height > MAX_DIMENSION) {
    throw new MediaError("unsupported_video", "That video's picture size isn't supported (max 8192 px).");
  }
  return {
    duration,
    width: rot ? v.height : v.width,   // size as displayed (ffmpeg auto-rotates)
    height: rot ? v.width : v.height,
    fps: rate(v.avg_frame_rate) || rate(v.r_frame_rate),
    hasAudio: Boolean(a),
  };
}

export const LIMITS = { maxWidthLandscape: 1920, maxHeightLandscape: 1080, maxFps: 30 };

/** Filter chain: fit inside 1080p (landscape box 1920x1080, portrait box 1080x1920), never upscale, even sizes. */
export function buildFilter(src) {
  const f = [];
  const landscape = src.width >= src.height;
  const boxW = landscape ? 1920 : 1080, boxH = landscape ? 1080 : 1920;
  f.push(`scale=w='min(iw,${boxW})':h='min(ih,${boxH})':force_original_aspect_ratio=decrease:flags=lanczos`);
  f.push("crop=w='trunc(iw/2)*2':h='trunc(ih/2)*2'");                 // H.264 needs even sizes; this only trims 1px at most
  if (src.fps && src.fps > LIMITS.maxFps + 0.01) f.push(`fps=${LIMITS.maxFps}`);
  f.push("format=yuv420p");
  return f.join(",");
}

export function buildArgs({ input, output, start, duration, src }) {
  const args = [
    "-hide_banner", "-nostdin", "-y", "-loglevel", "error",
    ...INPUT_SAFETY, "-ss", String(start), "-i", input, "-t", String(duration),   // -ss before -i, re-encoding: frame-accurate
    "-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1",
    "-vf", buildFilter(src),
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-profile:v", "high",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2",
  ];
  if (src.hasAudio) args.push("-af", "aresample=async=1:first_pts=0");
  args.push("-movflags", "+faststart", "-max_muxing_queue_size", "1024", "-progress", "pipe:1", "-nostats", output);
  return args;
}

/** Runs FFmpeg. onProgress gets 0..1 of the clip. Rejects with MediaError("encode_failed"). */
export function encode({ input, output, start, duration, src, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", buildArgs({ input, output, start, duration, src }), { stdio: ["ignore", "pipe", "pipe"], signal });
    let err = "", buf = "";
    p.stderr.on("data", (d) => { if (err.length < 1e5) err += d; });
    p.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m) onProgress?.(Math.min(1, Number(m[1]) / 1e6 / duration));
      }
    });
    p.on("error", (e) => reject(e.name === "AbortError" ? e : new MediaError("encode_failed", "Video processing could not start.", true)));
    p.on("close", (code) => {
      if (code === 0) return resolve();
      reject(new MediaError("encode_failed", "The video couldn't be processed. The file may be damaged or use an unsupported format.", false));
      if (process.env.DEBUG_FFMPEG) console.error(err);
    });
  });
}
