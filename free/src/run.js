// One clip job: download -> probe -> cut/encode -> upload. Emits events; always cleans its temp dir.
import { createWriteStream, createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { PolicyError } from "./ssrf.js";
import { MediaError, probe, encode } from "./ffmpeg.js";

export const MAX_CLIP_SECONDS = 600;
export const MAX_SOURCE_BYTES = 2 * 1024 ** 3;

// Overall progress bands.
const BAND = { downloading: [0, 30], encoding: [30, 90], uploading: [90, 100] };
const at = (stage, f) => Math.round(BAND[stage][0] + (BAND[stage][1] - BAND[stage][0]) * Math.max(0, Math.min(1, f)));

export function validateRequest(r) {
  const bad = (m) => new MediaError("bad_request", m);
  if (!r || typeof r !== "object") throw bad("Missing request.");
  if (typeof r.sourceUrl !== "string" || typeof r.outputUrl !== "string") throw bad("Missing source or output address.");
  const { start, end } = r;
  if (![start, end].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) throw bad("Start and end must be numbers of seconds.");
  if (end <= start) throw bad("End must be after start.");
  if (end - start > MAX_CLIP_SECONDS) throw bad("Clips can be at most 10 minutes.");
}

async function download(fetcher, url, dest, { onProgress, signal, maxBytes }) {
  const res = await fetcher.get(url, { signal });
  const len = Number(res.headers["content-length"]);
  if (len > maxBytes) { res.destroy(); throw new MediaError("source_too_large", "That file is over the 2 GB limit."); }
  let got = 0, lastTick = 0;
  const counter = new Transform({
    transform(chunk, _e, cb) {
      got += chunk.length;
      if (got > maxBytes) return cb(new MediaError("source_too_large", "That file is over the 2 GB limit."));
      const now = Date.now();
      if (len && now - lastTick > 500) { lastTick = now; onProgress(got / len); }
      cb(null, chunk);
    },
  });
  await pipeline(res, counter, createWriteStream(dest), { signal });
  onProgress(1);
}

/**
 * @param req   { sourceUrl, outputUrl, start, end }
 * @param emit  ({type:"stage"|"progress"|"result", ...}) => void
 * @returns the result object (also emitted). Throws on failure (callers map errors with toError()).
 */
export async function runJob(req, { fetcher, emit, signal, maxSourceBytes = MAX_SOURCE_BYTES }) {
  validateRequest(req);
  const dir = await mkdtemp(join(tmpdir(), "clip-"));
  const input = join(dir, "source"), output = join(dir, "clip.mp4");
  let lastPct = -1, lastAt = 0;
  const progress = (stage, f) => {
    const pct = at(stage, f), now = Date.now();
    if (pct !== lastPct && (now - lastAt > 800 || pct === BAND[stage][1])) { lastPct = pct; lastAt = now; emit({ type: "progress", stage, progress: pct }); }
  };
  try {
    emit({ type: "stage", stage: "downloading", progress: 0 });
    await download(fetcher, req.sourceUrl, input, { onProgress: (f) => progress("downloading", f), signal, maxBytes: maxSourceBytes });

    const src = await probe(input, { signal });
    if (src.duration != null && req.start >= src.duration) throw new MediaError("out_of_range", "The start time is after the end of the video.");
    if (src.duration != null && req.end > src.duration + 1) throw new MediaError("out_of_range", "The end time is after the end of the video.");
    const end = src.duration != null ? Math.min(req.end, src.duration) : req.end;
    const duration = Number((end - req.start).toFixed(3));

    emit({ type: "stage", stage: "encoding", progress: at("encoding", 0) });
    await encode({ input, output, start: req.start, duration, src, onProgress: (f) => progress("encoding", f), signal });

    const out = await probe(output, { signal });
    const { size } = await stat(output);
    emit({ type: "stage", stage: "uploading", progress: at("uploading", 0) });
    await fetcher.put(req.outputUrl, createReadStream(output), size, { signal });

    const result = { sizeBytes: size, durationSeconds: Number((out.duration ?? duration).toFixed(2)), width: out.width, height: out.height, fps: Math.round((out.fps ?? 0) * 100) / 100 };
    emit({ type: "result", result });
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Maps any thrown error to the {code, message, retryable} the Worker stores. */
export function toError(e) {
  if (e instanceof PolicyError) return { code: e.code, message: e.message, retryable: ["download_failed", "upload_failed", "timeout"].includes(e.code) };
  if (e instanceof MediaError) return { code: e.code, message: e.message, retryable: e.retryable };
  if (e?.name === "AbortError") return { code: "cancelled", message: "Processing was cancelled.", retryable: true };
  if (e?.code === "ENOSPC") return { code: "no_space", message: "The server ran out of space for this file.", retryable: false };
  return { code: "internal", message: "Something went wrong while processing. Try again.", retryable: true };
}
