import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const tmp = () => mkdtempSync(join(tmpdir(), "clipt-"));

/** 10 s test video: black + silent for 0-5 s, white + 880 Hz tone for 5-10 s. Lets tests check cut position and A/V sync. */
export function makeSource(path, { w = 320, h = 240, fps = 25, audio = true, rotate = 0 } = {}) {
  const fc = `color=black:s=${w}x${h}:r=${fps}:d=5[a];color=white:s=${w}x${h}:r=${fps}:d=5[b];[a][b]concat=n=2:v=1:a=0[v]`;
  const args = ["-y", "-loglevel", "error", "-filter_complex", fc];
  if (audio) args.push("-f", "lavfi", "-i", "aevalsrc='if(lt(t,5),0,0.5*sin(2*PI*880*t))':s=44100:d=10");
  args.push("-map", "[v]");
  if (audio) args.push("-map", "0:a");
  if (rotate) args.push("-metadata:s:v", `rotate=${rotate}`);
  args.push("-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "50");
  if (audio) args.push("-c:a", "aac");
  args.push(path);
  const r = spawnSync("ffmpeg", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
}

/** Time (s) when video turns white and when audio starts, measured from the decoded output. */
export function onsets(path) {
  const v = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-vf", "scale=2:2,format=gray", "-f", "rawvideo", "-"], { maxBuffer: 1e9 });
  const frames = Math.floor(v.stdout.length / 4);
  const fps = Number(spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=avg_frame_rate", "-of", "csv=p=0", path], { encoding: "utf8" }).stdout.split("/").reduce((a, b) => a / b));
  let vOn = null;
  for (let i = 0; i < frames; i++) if (v.stdout[i * 4] > 128) { vOn = i / fps; break; }
  const a = spawnSync("ffmpeg", ["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"], { maxBuffer: 1e9 });
  let aOn = null;
  for (let i = 0; i + 1 < a.stdout.length; i += 2) if (Math.abs(a.stdout.readInt16LE(i)) > 2000) { aOn = i / 2 / 8000; break; }
  return { vOn, aOn };
}
