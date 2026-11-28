import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { probe, encode, buildFilter } from "../src/ffmpeg.js";
import { makeSource, onsets, tmp } from "./helpers.js";

async function cut(srcOpts, start, duration) {
  const d = tmp(), input = join(d, "in.mp4"), output = join(d, "out.mp4");
  makeSource(input, srcOpts);
  const src = await probe(input);
  const ticks = [];
  await encode({ input, output, start, duration, src, onProgress: (f) => ticks.push(f) });
  const out = await probe(output);
  return { src, out, output, ticks };
}
const codecs = async (p) => {
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,codec_type,profile,pix_fmt", "-of", "json", p], { encoding: "utf8" });
  return JSON.parse(r.stdout).streams;
};

test("exact cut: right length, and the cut lands where asked (4.0 s + 2.0 s, change at 5.0 s => 1.0 s in)", async () => {
  const { out, output, ticks } = await cut({}, 4, 2);
  assert.ok(Math.abs(out.duration - 2) < 0.1, `duration ${out.duration}`);
  const { vOn, aOn } = onsets(output);
  assert.ok(Math.abs(vOn - 1) < 0.1, `video change at ${vOn}`);
  assert.ok(Math.abs(aOn - 1) < 0.1, `audio start at ${aOn}`);
  assert.ok(Math.abs(vOn - aOn) < 0.08, `A/V offset ${vOn - aOn}`);
  assert.ok(ticks.length > 0 && ticks.at(-1) <= 1);
});

test("cut that is not on a keyframe (start 4.4, source keyframes every 2 s) is still exact", async () => {
  const { out, output } = await cut({}, 4.4, 1.6);
  assert.ok(Math.abs(out.duration - 1.6) < 0.1, `duration ${out.duration}`);
  const { vOn, aOn } = onsets(output);
  assert.ok(Math.abs(vOn - 0.6) < 0.1, `video change at ${vOn}`);
  assert.ok(Math.abs(aOn - 0.6) < 0.1, `audio start at ${aOn}`);
});

test("output is MP4 with H.264 + AAC, yuv420p", async () => {
  const { output } = await cut({}, 1, 1);
  const s = await codecs(output);
  assert.equal(s.find((x) => x.codec_type === "video").codec_name, "h264");
  assert.equal(s.find((x) => x.codec_type === "video").pix_fmt, "yuv420p");
  assert.equal(s.find((x) => x.codec_type === "audio").codec_name, "aac");
});

test("caps 1440p/60fps source at 1920x1080 and 30 fps", async () => {
  const { out } = await cut({ w: 2560, h: 1440, fps: 60 }, 4, 2);
  assert.equal(out.width, 1920); assert.equal(out.height, 1080);
  assert.ok(Math.abs(out.fps - 30) < 0.1, `fps ${out.fps}`);
});

test("caps portrait 2160x3840 to 1080x1920 (keeps aspect)", async () => {
  const { out } = await cut({ w: 1080 * 2, h: 1920 * 2, fps: 30 }, 4, 1.5);
  assert.equal(out.width, 1080); assert.equal(out.height, 1920);
});

test("never upscales a small video, keeps its fps", async () => {
  const { out } = await cut({ w: 320, h: 240, fps: 24 }, 1, 2);
  assert.equal(out.width, 320); assert.equal(out.height, 240);
  assert.ok(Math.abs(out.fps - 24) < 0.1);
});

test("odd source size is never made bigger (321x241 -> 320x240)", async () => {
  const { out } = await cut({ w: 321, h: 241 }, 1, 1);
  assert.ok(out.width <= 321 && out.height <= 241, `${out.width}x${out.height}`);
  assert.equal(out.width % 2, 0); assert.equal(out.height % 2, 0);
});

test("source without audio still produces a valid clip", async () => {
  const { out, output } = await cut({ audio: false }, 1, 2);
  assert.equal(out.hasAudio, false);
  assert.ok(Math.abs(out.duration - 2) < 0.1);
  assert.ok((await codecs(output)).every((s) => s.codec_type === "video"));
});

test("filter never contains an upscale and keeps the 30 fps cap only when needed", () => {
  assert.ok(buildFilter({ width: 3840, height: 2160, fps: 60 }).includes("fps=30"));
  assert.ok(!buildFilter({ width: 1280, height: 720, fps: 30 }).includes("fps="));
  assert.ok(buildFilter({ width: 640, height: 360, fps: 25 }).includes("min(iw,1920)"));
});

test("probe rejects non-video files", async () => {
  const { writeFileSync } = await import("node:fs");
  const p = join(tmp(), "x.bin"); writeFileSync(p, "this is not a video");
  await assert.rejects(probe(p), (e) => e.code === "not_video");
});
