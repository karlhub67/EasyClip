// Pure time helpers. No DOM access, so they can be unit-tested in Node.
const pad = (n) => String(n).padStart(2, "0");

/** 2515 -> "41:55", 5400 -> "1:30:00" */
export function formatTime(totalSeconds) {
  const t = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** "41:55" or "1:02:03" -> seconds. Returns null if the text isn't a valid time. */
export function parseTime(text) {
  const t = String(text ?? "").trim();
  let m = /^(\d{1,3}):([0-5]\d)$/.exec(t);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(t);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return null;
}

/**
 * Calculator-style entry for the phone number pad (which has no colon key):
 * typing 4155 gives "41:55", typing 14415 gives "1:44:15".
 */
export function digitsToTime(raw) {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return "";
  const d = digits.replace(/^0+/, "").slice(-6);
  if (!d) return "00:00";
  if (d.length <= 4) {
    const p = d.padStart(4, "0");
    return `${p.slice(0, 2)}:${p.slice(2)}`;
  }
  return `${Number(d.slice(0, -4))}:${d.slice(-4, -2)}:${d.slice(-2)}`;
}

/**
 * Checks the start/end fields together.
 * Empty fields are "missing" (not an error yet); filled-but-wrong fields get a message.
 */
export function validateRange(startText, endText, { maxClip = 600, mediaDuration = null } = {}) {
  const out = {
    start: null, end: null, duration: null,
    startMissing: !String(startText ?? "").trim(),
    endMissing: !String(endText ?? "").trim(),
    startError: null, endError: null, rangeError: null, ready: false,
  };
  const FORMAT_HELP = "Use MM:SS or H:MM:SS, like 41:55. Seconds go up to 59.";

  if (!out.startMissing) {
    out.start = parseTime(startText);
    if (out.start === null) out.startError = FORMAT_HELP;
  }
  if (!out.endMissing) {
    out.end = parseTime(endText);
    if (out.end === null) out.endError = FORMAT_HELP;
  }

  if (out.start !== null && out.end !== null) {
    if (out.end <= out.start) {
      out.endError = "End time must be later than the start time.";
    } else {
      out.duration = out.end - out.start;
      if (out.duration > maxClip) {
        out.rangeError = `Clips can be up to ${formatTime(maxClip)} long. This one is ${formatTime(out.duration)}.`;
      }
    }
  }
  if (mediaDuration && out.start !== null && out.start >= mediaDuration) {
    out.startError = `The video is only ${formatTime(mediaDuration)} long.`;
  } else if (mediaDuration && out.end !== null && out.end > Math.ceil(mediaDuration)) {
    out.endError = `The video is only ${formatTime(mediaDuration)} long.`;
  }

  out.ready = out.start !== null && out.end !== null && out.duration !== null &&
    !out.startError && !out.endError && !out.rangeError;
  return out;
}
