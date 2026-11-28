import test from "node:test";
import assert from "node:assert/strict";
import { parseTime, formatTime, digitsToTime, validateRange } from "../frontend/js/time.js";
import { parseYouTube, parseTimeParam, validateDirectUrl, validateFile } from "../frontend/js/source.js";

test("parseTime accepts MM:SS and H:MM:SS", () => {
  assert.equal(parseTime("41:55"), 2515);
  assert.equal(parseTime("44:15"), 2655);
  assert.equal(parseTime("1:02:03"), 3723);
  assert.equal(parseTime("00:00"), 0);
  assert.equal(parseTime("125:30"), 7530);
});
test("parseTime rejects bad input", () => {
  for (const bad of ["", "41", "41:5", "41:60", "1:60:00", "a:b", "41:55:", "-1:00", "1:2:3:4", "01:02:03:04"]) {
    assert.equal(parseTime(bad), null, bad);
  }
});
test("formatTime", () => {
  assert.equal(formatTime(140), "02:20");
  assert.equal(formatTime(2515), "41:55");
  assert.equal(formatTime(3723), "1:02:03");
  assert.equal(formatTime(-5), "00:00");
});
test("digitsToTime calculator-style entry", () => {
  assert.equal(digitsToTime("5"), "00:05");
  assert.equal(digitsToTime("4155"), "41:55");
  assert.equal(digitsToTime("14415"), "1:44:15");
  assert.equal(digitsToTime("104415"), "10:44:15");
  assert.equal(digitsToTime("00:055"), "00:55");
  assert.equal(digitsToTime("0"), "00:00");
  assert.equal(digitsToTime(""), "");
  assert.equal(digitsToTime("abc"), "");
});
test("the 41:55 to 44:15 example gives 02:20", () => {
  const r = validateRange("41:55", "44:15");
  assert.equal(r.ready, true);
  assert.equal(r.duration, 140);
  assert.equal(formatTime(r.duration), "02:20");
});
test("validateRange errors", () => {
  assert.equal(validateRange("", "").ready, false);
  assert.equal(validateRange("", "").startMissing, true);
  assert.match(validateRange("44:15", "41:55").endError, /later/);
  assert.match(validateRange("10:00", "10:00").endError, /later/);
  assert.ok(validateRange("99:99", "100:00").startError);
  assert.match(validateRange("00:00", "10:01", { maxClip: 600 }).rangeError, /up to 10:00/);
  assert.equal(validateRange("00:00", "10:00", { maxClip: 600 }).ready, true);
  assert.match(validateRange("00:10", "02:00", { mediaDuration: 90 }).endError, /only 01:30/);
  assert.match(validateRange("05:00", "06:00", { mediaDuration: 90 }).startError, /only/);
});
test("parseYouTube handles every link style", () => {
  const id = "dQw4w9WgXcQ";
  const ok = [
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?v=${id}&feature=share`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?si=abc`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?feature=share`,
    `https://www.youtube.com/embed/${id}`,
    `youtube.com/watch?v=${id}`,
  ];
  for (const url of ok) assert.equal(parseYouTube(url)?.id, id, url);
  assert.equal(parseYouTube(`https://youtu.be/${id}?t=2515`).startSeconds, 2515);
  assert.equal(parseYouTube(`https://www.youtube.com/watch?v=${id}&t=41m55s`).startSeconds, 2515);
});
test("parseYouTube rejects non-YouTube and malformed links", () => {
  for (const bad of ["", "hello", "https://vimeo.com/123", "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=short", "https://www.youtube.com/", "https://evil.com/?u=youtube.com/watch?v=dQw4w9WgXcQ"]) {
    assert.equal(parseYouTube(bad), null, bad);
  }
});
test("parseTimeParam", () => {
  assert.equal(parseTimeParam("90"), 90);
  assert.equal(parseTimeParam("1h2m3s"), 3723);
  assert.equal(parseTimeParam("45s"), 45);
  assert.equal(parseTimeParam(""), null);
  assert.equal(parseTimeParam("abc"), null);
});
test("validateDirectUrl blocks unsafe targets", () => {
  assert.equal(validateDirectUrl("https://example.com/clip.mp4").ok, true);
  for (const bad of ["http://example.com/a.mp4", "https://localhost/a.mp4", "https://127.0.0.1/a.mp4",
    "https://192.168.1.5/a.mp4", "https://[::1]/a.mp4", "https://intranet/a.mp4", "https://nas.local/a.mp4",
    "https://user:pw@example.com/a.mp4", "ftp://example.com/a.mp4", "not a url", ""]) {
    assert.equal(validateDirectUrl(bad).ok, false, bad);
  }
  assert.equal(validateDirectUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").youtube, true);
});
test("validateFile", () => {
  const max = 2 * 1024 ** 3;
  assert.equal(validateFile({ name: "a.mp4", type: "video/mp4", size: 100 }, max), null);
  assert.equal(validateFile({ name: "a.mkv", type: "", size: 100 }, max), null);
  assert.ok(validateFile({ name: "a.pdf", type: "application/pdf", size: 100 }, max));
  assert.ok(validateFile({ name: "a.mp4", type: "video/mp4", size: 0 }, max));
  assert.ok(validateFile({ name: "a.mp4", type: "video/mp4", size: max + 1 }, max));
});
