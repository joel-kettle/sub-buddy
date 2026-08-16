/**
 * Subtitle Overlay — content script.
 *
 * Runs in every frame. Owns four things:
 *   1. Finding <video> elements, including inside open shadow roots.
 *   2. Giving each one a stable id so the popup can address it.
 *   3. Building a native TextTrack from cues the popup sends.
 *   4. Remembering cues per (host, duration) so they come back on reload.
 *
 * Deliberately does no parsing and no file I/O — the popup does that and
 * sends plain `{start, end, text}` objects over.
 */
(() => {
  "use strict";

  if (window.__subtitleOverlayInstalled) return;
  window.__subtitleOverlayInstalled = true;

  const SCAN_DEBOUNCE_MS = 250;
  const MAX_STORED = 20;
  const INDEX_KEY = "index";

  /** @type {WeakMap<HTMLVideoElement, string>} */
  const IDS = new WeakMap();
  /** @type {WeakMap<HTMLVideoElement, TextTrack>} */
  const TRACK = new WeakMap();
  /** @type {WeakMap<HTMLVideoElement, {cues: Cue[], offset: number, name: string, key: string|null}>} */
  const STATE = new WeakMap();
  /** Videos we've attached listeners to. */
  const WIRED = new WeakSet();
  /** Keys the user cleared this session — don't auto-restore them again. */
  const DISMISSED = new Set();
  /** Keys we've already tried to restore, so a re-scan doesn't re-query. */
  const RESTORED = new Set();

  // ---------------------------------------------------------------- discovery

  /**
   * Collect videos from a root, descending into open shadow roots.
   * @param {Document|ShadowRoot} root
   * @param {HTMLVideoElement[]} out
   */
  function collect(root, out) {
    let videos, all;
    try {
      videos = root.querySelectorAll("video");
      all = root.querySelectorAll("*");
    } catch {
      return out;
    }
    for (const v of videos) out.push(v);
    for (const el of all) {
      if (el.shadowRoot) collect(el.shadowRoot, out);
    }
    return out;
  }

  function scan() {
    const found = collect(document, []);
    for (const video of found) wire(video);
    return found;
  }

  function wire(video) {
    if (WIRED.has(video)) return;
    WIRED.add(video);
    IDS.set(video, crypto.randomUUID());

    // A single element is reused across navigations on most SPA players, so
    // metadata events — not element identity — tell us a new video started.
    video.addEventListener("loadedmetadata", () => onMetadata(video));
    video.addEventListener("emptied", () => {
      const state = STATE.get(video);
      if (state) {
        clearCues(video);
        STATE.delete(video);
      }
    });

    if (video.readyState >= HTMLMediaElement.HAVE_METADATA) onMetadata(video);
  }

  function onMetadata(video) {
    const state = STATE.get(video);
    if (state) {
      // Same element, different source: the old cues no longer apply.
      if (state.key && state.key !== keyFor(video)) {
        clearCues(video);
        STATE.delete(video);
      } else {
        return;
      }
    }
    restore(video);
  }

  // ----------------------------------------------------------------- identity

  /**
   * Stable enough to survive a reload, loose enough to survive a URL that
   * carries session junk. Duration to the nearest second is the one thing
   * about a video that reliably doesn't change.
   */
  function keyFor(video) {
    const d = video.duration;
    if (!Number.isFinite(d) || d <= 0) return null;
    return `${location.hostname}|${Math.round(d)}`;
  }

  // ------------------------------------------------------------------ tracks

  function ourTrack(video) {
    const existing = TRACK.get(video);
    if (existing) {
      const list = video.textTracks;
      for (let i = 0; i < list.length; i++) {
        if (list[i] === existing) return existing;
      }
    }
    const track = video.addTextTrack("subtitles", "Subtitle Overlay", "und");
    TRACK.set(video, track);
    return track;
  }

  function clearCues(video) {
    const track = TRACK.get(video);
    if (!track) return;
    // `track.cues` is null while disabled, so switch to hidden before touching it.
    if (track.mode === "disabled") track.mode = "hidden";
    while (track.cues && track.cues.length) {
      try {
        track.removeCue(track.cues[0]);
      } catch {
        break;
      }
    }
    track.mode = "disabled";
  }

  /** Stop the site's own captions so the two don't stack on top of each other. */
  function quietOtherTracks(video, ours) {
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t !== ours && t.mode === "showing") t.mode = "hidden";
    }
  }

  /**
   * @param {HTMLVideoElement} video
   * @param {Cue[]} cues
   * @param {number} offset seconds, positive = subtitles appear later
   */
  function apply(video, cues, offset) {
    const track = ourTrack(video);
    clearCues(video);
    track.mode = "hidden";

    for (const c of cues) {
      const start = Math.max(0, c.start + offset);
      const end = Math.max(start + 0.04, c.end + offset);
      let cue;
      try {
        cue = new VTTCue(start, end, c.text);
      } catch {
        continue;
      }
      try {
        if (c.align) cue.align = c.align;
        if (c.line !== undefined) {
          cue.snapToLines = c.snapToLines !== false;
          cue.line = c.line;
        }
        if (c.position !== undefined) cue.position = c.position;
        if (c.size !== undefined) cue.size = c.size;
      } catch {
        /* a rejected positioning hint is not worth dropping the cue over */
      }
      try {
        track.addCue(cue);
      } catch {
        /* skip malformed cue */
      }
    }

    track.mode = "showing";
    quietOtherTracks(video, track);
  }

  // ----------------------------------------------------------------- storage

  async function readIndex() {
    const got = await chrome.storage.local.get(INDEX_KEY);
    return Array.isArray(got[INDEX_KEY]) ? got[INDEX_KEY] : [];
  }

  async function persist(key, payload) {
    if (!key) return;
    const index = (await readIndex()).filter((e) => e.key !== key);
    index.push({ key, savedAt: Date.now() });

    const stale = index.length > MAX_STORED ? index.splice(0, index.length - MAX_STORED) : [];
    await chrome.storage.local.set({ [INDEX_KEY]: index, [key]: payload });
    if (stale.length) await chrome.storage.local.remove(stale.map((e) => e.key));
  }

  async function forget(key) {
    if (!key) return;
    const index = (await readIndex()).filter((e) => e.key !== key);
    await chrome.storage.local.set({ [INDEX_KEY]: index });
    await chrome.storage.local.remove(key);
  }

  async function restore(video) {
    const key = keyFor(video);
    if (!key || DISMISSED.has(key)) return;

    const marker = key + "@" + (IDS.get(video) || "");
    if (RESTORED.has(marker)) return;
    RESTORED.add(marker);

    let saved;
    try {
      saved = (await chrome.storage.local.get(key))[key];
    } catch {
      return;
    }
    if (!saved || !Array.isArray(saved.cues) || !saved.cues.length) return;
    if (STATE.has(video)) return; // the popup got there first

    STATE.set(video, {
      cues: saved.cues,
      offset: saved.offset || 0,
      name: saved.name || "Saved subtitles",
      key,
    });
    apply(video, saved.cues, saved.offset || 0);
  }

  // -------------------------------------------------------------- reporting

  function describe(video) {
    const state = STATE.get(video);
    const first = state && state.cues.length ? state.cues[0] : null;
    return {
      id: IDS.get(video),
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      playing: !video.paused && !video.ended && video.readyState > 2,
      title: window.top === window ? document.title : location.hostname,
      embedded: window.top !== window,
      loaded: !!state,
      name: state ? state.name : null,
      offset: state ? state.offset : 0,
      cueCount: state ? state.cues.length : 0,
      first: first ? { start: first.start, end: first.end, text: first.text } : null,
    };
  }

  function report() {
    for (const video of scan()) {
      chrome.runtime.sendMessage({ type: "VIDEO_REPORT", video: describe(video) }).catch(() => {});
    }
  }

  function findById(id) {
    for (const video of scan()) {
      if (IDS.get(video) === id) return video;
    }
    return null;
  }

  // -------------------------------------------------------------- messaging

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== "string") return;

    if (msg.type === "PING") {
      report();
      return;
    }

    const video = findById(msg.videoId);
    if (!video) {
      sendResponse({ ok: false, error: "gone" });
      return;
    }

    if (msg.type === "APPLY") {
      const key = keyFor(video);
      const offset = Number(msg.offset) || 0;
      STATE.set(video, { cues: msg.cues, offset, name: msg.name || "Subtitles", key });
      if (key) DISMISSED.delete(key);
      apply(video, msg.cues, offset);
      persist(key, { cues: msg.cues, offset, name: msg.name || "Subtitles" })
        .catch(() => {})
        .finally(() => sendResponse({ ok: true, video: describe(video) }));
      return true;
    }

    if (msg.type === "SET_OFFSET") {
      const state = STATE.get(video);
      if (!state) {
        sendResponse({ ok: false, error: "empty" });
        return;
      }
      state.offset = Number(msg.offset) || 0;
      apply(video, state.cues, state.offset);
      persist(state.key, { cues: state.cues, offset: state.offset, name: state.name })
        .catch(() => {})
        .finally(() => sendResponse({ ok: true, video: describe(video) }));
      return true;
    }

    if (msg.type === "CLEAR") {
      const state = STATE.get(video);
      clearCues(video);
      STATE.delete(video);
      const key = state ? state.key : keyFor(video);
      if (key) DISMISSED.add(key);
      forget(key)
        .catch(() => {})
        .finally(() => sendResponse({ ok: true, video: describe(video) }));
      return true;
    }
  });

  // --------------------------------------------------------------- lifecycle

  let scanTimer = 0;
  const observer = new MutationObserver(() => {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, SCAN_DEBOUNCE_MS);
  });
  observer.observe(document.documentElement || document, { childList: true, subtree: true });

  scan();
})();
