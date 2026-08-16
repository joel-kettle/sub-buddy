import { parse, formatTimecode, formatDuration } from "../lib/parse.js";
import { decodeTextFile } from "../lib/decode.js";

const OFFSET_SEND_DELAY = 90;
const NO_VIDEO_GRACE = 700;
const OFFSET_LIMIT = 120;

const els = {
  videos: document.getElementById("videos"),
  sourceBlock: document.getElementById("sourceBlock"),
  drop: document.getElementById("drop"),
  file: document.getElementById("file"),
  timingBlock: document.getElementById("timingBlock"),
  nudge: document.getElementById("nudge"),
  offset: document.getElementById("offset"),
  preview: document.getElementById("preview"),
  foot: document.getElementById("foot"),
  meta: document.getElementById("meta"),
  remove: document.getElementById("remove"),
  status: document.getElementById("status"),
};

const state = {
  tabId: null,
  /** @type {Map<string, object>} id -> video report (plus frameId) */
  videos: new Map(),
  selected: null,
  offset: 0,
  encoding: null,
  reachable: true,
  settled: false,
};

let offsetTimer = 0;

// ------------------------------------------------------------------ plumbing

function send(message, frameId) {
  const options = frameId === undefined ? undefined : { frameId };
  return chrome.tabs.sendMessage(state.tabId, message, options).catch(() => null);
}

function current() {
  return state.selected ? state.videos.get(state.selected) : null;
}

function absorb(report, frameId) {
  state.videos.set(report.id, { ...report, frameId });
  state.settled = true;
}

/** A video went away mid-session — fall back to another rather than a dead panel. */
function reselect() {
  const best = bestVideo();
  state.selected = best ? best.id : null;
  state.offset = best ? best.offset || 0 : 0;
  state.encoding = null;
}

function bestVideo() {
  const all = [...state.videos.values()];
  all.sort((a, b) => {
    if (a.loaded !== b.loaded) return a.loaded ? -1 : 1;
    if (a.playing !== b.playing) return a.playing ? -1 : 1;
    return b.width * b.height - a.width * a.height;
  });
  return all[0] || null;
}

// -------------------------------------------------------------------- render

function render() {
  renderVideos();
  const video = current();

  els.sourceBlock.hidden = !video;
  els.timingBlock.hidden = !video || !video.loaded || !video.first;
  els.foot.hidden = !video || !video.loaded;

  if (!video) return;

  els.drop.classList.toggle("loaded", !!video.loaded);
  els.drop.querySelector(".drop-main").textContent = video.loaded
    ? video.name || "Subtitles loaded"
    : "Choose a file";
  els.drop.querySelector(".drop-sub").textContent = video.loaded
    ? "Choose another file to replace"
    : ".srt or .vtt — or drop one here";

  if (video.loaded) {
    const count = video.cueCount.toLocaleString();
    els.meta.textContent = state.encoding ? `${count} cues · ${state.encoding}` : `${count} cues`;
  }

  renderTiming();
}

function renderVideos() {
  els.videos.textContent = "";

  if (!state.reachable) {
    els.videos.append(note("Subtitle Overlay can't run on this page. Chrome blocks extensions on its own pages and on the Web Store."));
    return;
  }
  if (!state.videos.size) {
    els.videos.append(
      note(state.settled ? "No video found on this page." : "Looking for a video…")
    );
    return;
  }

  const all = [...state.videos.values()].sort((a, b) => b.width * b.height - a.width * a.height);
  for (const video of all) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "video";
    button.setAttribute("aria-pressed", String(video.id === state.selected));

    const name = document.createElement("span");
    name.className = "video-name";
    name.textContent = video.embedded ? `${video.title} (embedded)` : video.title || "Video";

    const spec = document.createElement("span");
    spec.className = "video-spec";
    spec.textContent = formatDuration(video.duration);

    button.append(name, spec);
    button.addEventListener("click", () => selectVideo(video.id));
    els.videos.append(button);
  }
}

function renderTiming() {
  const video = current();
  if (!video || !video.loaded || !video.first) return;

  const sign = state.offset < 0 ? "−" : "+";
  els.offset.textContent = `${sign}${Math.abs(state.offset).toFixed(2)}s`;
  els.offset.classList.toggle("zero", state.offset === 0);

  const { start, end, text } = video.first;
  els.preview.textContent = "";
  els.preview.append(
    span("cue-index", "0001\n"),
    span("cue-time", `${formatTimecode(start + state.offset)} --> ${formatTimecode(end + state.offset)}\n`),
    span("cue-text", text)
  );
}

function span(className, text) {
  const el = document.createElement("span");
  el.className = className;
  el.textContent = text;
  return el;
}

function note(text) {
  const p = document.createElement("p");
  p.className = "empty";
  p.textContent = text;
  return p;
}

function say(text, kind = "error") {
  els.status.textContent = text || "";
  els.status.classList.toggle("show", !!text);
  els.status.classList.toggle("info", kind === "info");
}

// ------------------------------------------------------------------- actions

function selectVideo(id) {
  state.selected = id;
  state.encoding = null;
  const video = state.videos.get(id);
  state.offset = video ? video.offset || 0 : 0;
  say("");
  render();
}

async function loadFile(file) {
  const video = current();
  if (!video) return;

  say("");
  let parsed, encoding;
  try {
    const decoded = await decodeTextFile(file);
    encoding = decoded.encoding;
    parsed = parse(decoded.text);
  } catch {
    say("Couldn't read that file.");
    return;
  }

  if (!parsed.cues.length) {
    say("No cues in that file. It should be SubRip (.srt) or WebVTT (.vtt) text.");
    return;
  }

  const result = await send(
    { type: "APPLY", videoId: video.id, cues: parsed.cues, offset: 0, name: file.name },
    video.frameId
  );

  if (!result || !result.ok) {
    state.videos.delete(video.id);
    reselect();
    render();
    say("That video is no longer on the page.");
    return;
  }

  state.encoding = encoding;
  state.offset = 0;
  absorb(result.video, video.frameId);
  render();

  if (parsed.dropped) {
    say(`${parsed.dropped} malformed ${parsed.dropped === 1 ? "entry" : "entries"} skipped.`, "info");
  }
}

function nudge(delta) {
  const video = current();
  if (!video || !video.loaded) return;

  const next = Math.round((state.offset + delta) * 100) / 100;
  state.offset = Math.max(-OFFSET_LIMIT, Math.min(OFFSET_LIMIT, next));
  renderTiming();

  clearTimeout(offsetTimer);
  offsetTimer = setTimeout(pushOffset, OFFSET_SEND_DELAY);
}

async function pushOffset() {
  const video = current();
  if (!video) return;
  const result = await send(
    { type: "SET_OFFSET", videoId: video.id, offset: state.offset },
    video.frameId
  );
  if (result && result.ok) absorb(result.video, video.frameId);
}

async function removeSubtitles() {
  const video = current();
  if (!video) return;
  const result = await send({ type: "CLEAR", videoId: video.id }, video.frameId);
  if (result && result.ok) {
    absorb(result.video, video.frameId);
    state.offset = 0;
    state.encoding = null;
  } else {
    state.videos.delete(video.id);
    reselect();
  }
  els.file.value = "";
  render();
}

// -------------------------------------------------------------------- events

els.drop.addEventListener("click", () => els.file.click());

els.file.addEventListener("change", () => {
  const file = els.file.files && els.file.files[0];
  if (file) loadFile(file);
});

for (const button of els.nudge.querySelectorAll(".step")) {
  button.addEventListener("click", () => nudge(Number(button.dataset.delta)));
}

els.offset.addEventListener("click", () => {
  if (state.offset !== 0) nudge(-state.offset);
});

els.nudge.addEventListener("keydown", (event) => {
  const step = { ArrowLeft: -0.1, ArrowRight: 0.1, ArrowDown: -0.5, ArrowUp: 0.5 }[event.key];
  if (step === undefined) return;
  event.preventDefault();
  nudge(step);
});

els.remove.addEventListener("click", removeSubtitles);

for (const type of ["dragenter", "dragover"]) {
  document.addEventListener(type, (event) => {
    event.preventDefault();
    if (current()) els.drop.classList.add("over");
  });
}

document.addEventListener("dragleave", (event) => {
  if (event.relatedTarget === null) els.drop.classList.remove("over");
});

document.addEventListener("drop", (event) => {
  event.preventDefault();
  els.drop.classList.remove("over");
  const file = event.dataTransfer && event.dataTransfer.files[0];
  if (file) loadFile(file);
});

chrome.runtime.onMessage.addListener((message, sender) => {
  if (!message || message.type !== "VIDEO_REPORT") return;
  if (!sender.tab || sender.tab.id !== state.tabId) return;

  const known = state.videos.has(message.video.id);
  absorb(message.video, sender.frameId);

  if (!state.selected || !state.videos.has(state.selected)) {
    const best = bestVideo();
    if (best) {
      state.selected = best.id;
      state.offset = best.offset || 0;
    }
  } else if (!known && message.video.id === state.selected) {
    state.offset = message.video.offset || 0;
  } else if (message.video.id === state.selected && !current().loaded) {
    state.offset = 0;
  }

  render();
});

// ----------------------------------------------------------------------- init

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
state.tabId = tab ? tab.id : null;
render();

if (state.tabId == null) {
  state.reachable = false;
  render();
} else {
  const delivered = await chrome.tabs
    .sendMessage(state.tabId, { type: "PING" })
    .then(() => true)
    .catch(() => false);

  if (!delivered && !state.videos.size) {
    // A rejected PING means no content script in the top frame. That's normal
    // on a page whose video lives in an iframe, so wait before saying so.
    setTimeout(() => {
      if (!state.videos.size) {
        state.reachable = /^https?:|^file:/.test(tab.url || "");
        state.settled = true;
        render();
      }
    }, NO_VIDEO_GRACE);
  } else {
    setTimeout(() => {
      state.settled = true;
      render();
    }, NO_VIDEO_GRACE);
  }
}
