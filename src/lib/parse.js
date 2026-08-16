/**
 * One parser for both SubRip and WebVTT.
 *
 * The two formats differ in trivia — a header line, a comma instead of a
 * period in the timestamps, cue settings after the arrow. Everything that
 * matters is shared, so treating them as one dialect keeps this small and
 * means a mislabelled .srt that's really a .vtt still works.
 *
 * Output cues are plain objects, safe to send over `chrome.tabs.sendMessage`.
 */

const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;
const ARROW = /-->/;
const BLOCK_SKIP = /^(WEBVTT|NOTE|STYLE|REGION)\b/i;

/** ASS/SSA position overrides that leak into SubRip files in the wild. */
const ASS_TAG = /\{\\[^}]*\}/g;
const ASS_ALIGN = /\{\\an([1-9])\}/;

/** `<font …>` is a SubRip-ism; WebVTT rendering ignores it, so strip it. */
const FONT_TAG = /<\/?font[^>]*>/gi;

/**
 * @typedef {object} Cue
 * @property {number} start seconds
 * @property {number} end seconds
 * @property {string} text may contain <i> <b> <u> markup
 * @property {string} [align]
 * @property {number} [line]
 * @property {boolean} [snapToLines]
 * @property {number} [position]
 * @property {number} [size]
 */

/**
 * @param {string} raw file contents
 * @returns {{cues: Cue[], format: 'vtt'|'srt', dropped: number}}
 */
export function parse(raw) {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const format = /^\s*WEBVTT/.test(text) ? "vtt" : "srt";

  const blocks = text.split(/\n{2,}/);
  const cues = [];
  let dropped = 0;

  for (const block of blocks) {
    const lines = block.split("\n").filter((l) => l.trim() !== "");
    if (!lines.length) continue;
    if (BLOCK_SKIP.test(lines[0].trim())) continue;

    const arrowAt = lines.findIndex((l) => ARROW.test(l));
    if (arrowAt === -1) continue;

    const timing = readTiming(lines[arrowAt]);
    if (!timing) {
      dropped++;
      continue;
    }

    const body = lines.slice(arrowAt + 1).join("\n");
    if (!body.trim()) continue;

    const cue = { start: timing.start, end: timing.end, text: "" };
    Object.assign(cue, timing.settings);
    applyBody(cue, body);
    if (!cue.text) continue;

    if (cue.end <= cue.start) cue.end = cue.start + 1.5;
    cues.push(cue);
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return { cues, format, dropped };
}

function readTiming(line) {
  const [left, right = ""] = line.split(ARROW);
  const start = readTime(left);
  const endMatch = right.match(TIME);
  const end = endMatch ? toSeconds(endMatch) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return { start, end, settings: readSettings(right.slice(endMatch[0].length + endMatch.index)) };
}

function readTime(chunk) {
  const m = chunk.match(TIME);
  return m ? toSeconds(m) : NaN;
}

function toSeconds(m) {
  const hours = m[1] ? Number(m[1]) : 0;
  const ms = Number(m[4].padEnd(3, "0"));
  return hours * 3600 + Number(m[2]) * 60 + Number(m[3]) + ms / 1000;
}

/** WebVTT cue settings: `align:start line:0 position:50% size:80%` */
function readSettings(tail) {
  const out = {};
  for (const [, key, value] of tail.matchAll(/([a-z]+)\s*:\s*([^\s]+)/gi)) {
    const k = key.toLowerCase();
    if (k === "align") {
      const a = { middle: "center", left: "start", right: "end" }[value] || value;
      if (["start", "center", "end", "left", "right"].includes(a)) out.align = a;
    } else if (k === "line") {
      const n = parseFloat(value);
      if (Number.isFinite(n)) {
        out.line = n;
        out.snapToLines = !value.includes("%");
      }
    } else if (k === "position" || k === "size") {
      const n = parseFloat(value);
      if (Number.isFinite(n) && n >= 0 && n <= 100) out[k] = n;
    }
  }
  return out;
}

/** Clean the cue body and lift any ASS alignment override into cue settings. */
function applyBody(cue, body) {
  const align = body.match(ASS_ALIGN);
  if (align && cue.line === undefined) {
    const n = Number(align[1]);
    if (n >= 7) {
      // Top third.
      cue.line = 5;
      cue.snapToLines = false;
    } else if (n >= 4) {
      cue.line = 50;
      cue.snapToLines = false;
    }
  }

  cue.text = body
    .replace(ASS_TAG, "")
    .replace(FONT_TAG, "")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .trim();
}

/** `12.34` → `00:00:12,340` — the SubRip spelling, used in the popup preview. */
export function formatTimecode(seconds) {
  const millis = Math.round(Math.max(0, seconds) * 1000);
  const total = Math.floor(millis / 1000);
  const ms = millis % 1000;
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)},${pad(ms, 3)}`;
}

/** `6127` → `1:42:07` — for labelling a video in the picker. */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "—";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
