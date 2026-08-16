# Subtitle Overlay

A Chrome extension that finds the video on whatever page you're on, takes an `.srt` or `.vtt` file
off your disk, and renders it as real subtitles on that video.

## Install

1. Go to `chrome://extensions`.
2. Turn on **Developer mode**.
3. **Load unpacked** → pick this folder.

To try it against the included test page, also open the extension's **Details** and turn on
**Allow access to file URLs**, then open `test/test.html`. The clip has a timecode burned into the
picture and every cue in `test/sample.srt` names the second it should appear on, so drift is visible
without guessing — and the nudge buttons should visibly move the text against that clock.

## Testing

`test/test.html` holds four videos, one per detection path that can break: a plain one in the
document, one inside an open shadow root, one in an iframe (which the popup must address by frame,
not by tab), and one injected three seconds after load to exercise the mutation observer.

The fixture files alongside it each target a specific parsing path:

| File                       | What it should do                                                  |
| -------------------------- | ------------------------------------------------------------------ |
| `sample.srt`               | 10 cues matching the burned-in clock; cue 3 renders italic          |
| `sample.vtt`               | Same timings; cue 2 sits left, cue 5 near the top                   |
| `sample-windows1252.srt`   | Accents read cleanly — mojibake here means decoding regressed       |
| `broken.srt`               | 2 cues load, "1 malformed entry skipped" appears                    |
| `not-subtitles.srt`        | Rejected with an error, nothing applied                             |

Worth checking by hand: fullscreen (cues should follow), reload (cues should return on their own),
**Remove** then reload (they should stay gone), and an SPA like YouTube (navigating to a different
video should drop the old cues rather than leave them running against the new one).

All four test videos are 30 seconds on the same host, so they share a storage key and will restore
each other's file. That's the keying working as designed, not a bug.

When something misbehaves: popup errors surface under right-click the toolbar icon → **Inspect
popup**; content script errors go to the page's own DevTools console (pick the frame in the context
dropdown for the iframe case). After editing `content.js` you must both reload the extension on
`chrome://extensions` *and* refresh the page — the old script stays live in already-open tabs.

## How it renders

Cues go into a native `TextTrack` built with `video.addTextTrack()` and `new VTTCue()`, rather than
a positioned `<div>` drawn over the player. That decision drives most of the rest of the design:

- The browser owns timing, line breaking, resize behaviour and **fullscreen**, so none of that is
  code here that can rot.
- Constructing cues in JS instead of pointing a `<track src>` at a file sidesteps CORS and the
  `crossorigin` attribute entirely — the usual thing that breaks the naive version of this.
- Appearance is yours to set globally at `chrome://settings/captions`. Chrome applies those
  preferences to any native text track, this one included, which is why the extension ships no
  styling of its own and no font-size control.

The trade-off: styling from inside the extension would be limited to the `::cue` pseudo-element, and
Picture-in-Picture shows no cues at all — PiP composites raw video frames and nothing else. If you
ever need to break out of those limits, the fallback is a custom overlay in a closed shadow root
driven by `requestVideoFrameCallback`, re-parented on `fullscreenchange`. It's a lot more code, and
it's the part that actually rots, so it's worth confirming you need it first.

## Layout

```
manifest.json
src/
  content/content.js   detection, track building, offset, persistence  (one frame each)
  popup/               the UI: video picker, file input, timing nudge
  lib/parse.js         SubRip + WebVTT → plain cue objects
  lib/decode.js        encoding detection
test/                  a local page and a synced sample file
```

The split is deliberate: the content script does no parsing and no file I/O, and the popup never
touches storage. Nothing is shared between them but the message shapes, so neither needs a module
loader and neither can break the other by changing an internal.

### Messages

| Message         | Direction        | Effect                                                     |
| --------------- | ---------------- | ---------------------------------------------------------- |
| `PING`          | popup → all frames | Each frame answers with one `VIDEO_REPORT` per video found |
| `VIDEO_REPORT`  | frame → popup    | Video dimensions, duration, and current subtitle state      |
| `APPLY`         | popup → one frame | Build the track from cues, save to storage                 |
| `SET_OFFSET`    | popup → one frame | Rebuild the track with shifted times, save                 |
| `CLEAR`         | popup → one frame | Empty the track, forget the saved entry                    |

Replies are broadcast as `VIDEO_REPORT` rather than returned through `sendResponse` because a tab
can have many frames and `sendResponse` only delivers one of them. Frame identity comes from
`sender.frameId`, so the popup can address exactly the frame holding the video you picked.

## What it handles

**Detection** walks open shadow roots, not just the document, and runs in every frame — so a player
inside an `<iframe>` or a web component is found. A debounced `MutationObserver` catches videos added
later. Because SPAs swap a video's `src` rather than the element, `loadedmetadata` and `emptied`
listeners detect a *new* video in an *old* element and drop stale cues.

**Parsing** treats SubRip and WebVTT as one dialect, so a mislabelled file still works. It reads VTT
cue settings (`align`, `line`, `position`, `size`), lifts ASS `{\an8}` overrides into real cue
positioning, strips `<font>` tags that WebVTT ignores, drops malformed blocks instead of the whole
file, and reports how many it dropped.

**Encoding** is checked rather than assumed. Plenty of subtitle files are Windows-1252 and decode as
mojibake under a plain `readAsText`; this tries UTF-8 strictly, honours UTF-16 byte-order marks, and
falls back to Windows-1252.

**Timing offset** is the difference between a toy and something usable — real files are rarely in
sync. ±0.5s buttons, arrow keys for ±0.1s, click the value to reset. The popup shows the first cue
as a literal SubRip block and rewrites its timecodes as you nudge, so you can read the correction.

**Persistence** keys on hostname plus duration rounded to the second, since URLs carry session junk
and duration doesn't change. Twenty most recent files are kept; older entries are evicted.

## Known limits

- **Picture-in-Picture** shows nothing. Not fixable with any rendering approach.
- **DRM sites** (Netflix, Disney+) expose a normal `<video>` with a readable `currentTime`, so this
  works — but those players manage their own text tracks aggressively and may re-enable them.
- **Closed shadow roots** are invisible by design. Rare in video players.
- Several videos of the same length on one host share a storage key, and will restore the same file.
- The mutation observer rescans with `querySelectorAll('*')` to find shadow hosts. Debounced at
  250ms, but on a very heavy page it's the first thing to profile.

## Changing things

The two knobs most likely to matter are at the top of `src/content/content.js`: `SCAN_DEBOUNCE_MS`
and `MAX_STORED`. Nudge step sizes live in the `keydown` handler and the `data-delta` attributes in
`popup.html`.
