# FitPulse

A single-page website built from the FitPulse fitness-app concept (three-phone mockup), plus a
cinematic product film rendered from the live site.

Plain HTML, CSS and JavaScript with no dependencies and no build step. Open `index.html` directly,
or serve the folder:

```bash
python3 -m http.server 8080   # then visit http://127.0.0.1:8080
```

## The site

| Section | What happens |
| --- | --- |
| **Loader** | An ECG line draws itself, then the page opens through a circular mask cut at the R-peak. |
| **Pulse Island** (navbar) | A dynamic-island bar that morphs on springs between a full and a compact state. Its border is a living ECG whose spike follows the hovered link. It also carries a liquid highlight blob, a live BPM readout that rises with scroll speed, a mini ECG strip, a scroll-progress ring, and a satellite menu button. |
| **Hero** | Athlete cut-out with motion-trail ghosts, a particle field, a masked giant wordmark, and parallax chips. |
| **My Health** | Glass dashboard with working stat filters, an add-task control and an expanding task list. |
| **Tracker** | Pinned scene: scrolling fills a 55-tick gauge and counts duration, distance and pace. |
| **The App** | Pinned 3D choreography of the three phone screens from the design. |
| **Programs** | Vertical scroll drives a horizontal track of program cards. |
| **Features** | Bento grid with live visuals, counters and a manifesto whose words light up as you scroll. |
| **Join** | Call to action with a validated sign-up / log-in modal (tabs, focus trap). |

Everything runs on one `requestAnimationFrame` clock. The page respects `prefers-reduced-motion`, works with
keyboard and touch, and has been checked at 390 to 2560 px wide with no console errors and no horizontal overflow.

URL flags: `?nointro` skips the loader. `?film` is capture mode, used by the film renderer.

## The film

`film/` renders the site into an 84-second, 1080p, 60 fps showcase with a female voice-over, an
original score and sound design. Every frame is deterministic.

| File | Role |
| --- | --- |
| `film/vtime.js` | Virtual clock injected into the page. `requestAnimationFrame`, timers, `performance.now`, `Date.now` and every CSS or Web animation advance only when the renderer says so. |
| `film/director.html` / `director.js` | Hosts the live site in an iframe inside a virtual camera rig (focus point, zoom, 3D tilt, hand-held breathing). Also choreographs scrolling, pointer moves and real clicks (menu, dashboard, sign-up), and draws the cold open, chapter captions, subtitles, light leaks, depth of field, grain and end card. |
| `film/render.js` | Playwright renderer. Splits the film across parallel workers; each one replays earlier frames exactly, then captures its slice at 2× for supersampling. Writes `cues.json`, which includes heartbeat and gauge telemetry recorded from the site. |
| `film/make_vo.py` + `vo_script.json` | Voice-over generated offline with Kokoro TTS (voice `af_heart`). |
| `film/make_audio.py` | Original score at 100 BPM in D minor, plus sound design synced to the picture: heartbeats on the site's own heartbeats, gauge ticks, clicks, whooshes, risers and impacts. Also does voice ducking and the final mix to −14 LUFS. Pure numpy, no samples. |
| `film/encode.sh` | Downscales the 2× frames with Lanczos and encodes H.264 High / AAC, BT.709. |

```bash
# 1. voice-over (Kokoro model + voices from github.com/thewh1teagle/kokoro-onnx releases)
python3 film/make_vo.py kokoro-v1.0.onnx voices-v1.0.bin /tmp/vo
# 2. frames (+ cues.json)
node film/render.js --out /tmp/frames --workers 3 --dpr 2
# 3. score, sound design, mix
python3 film/make_audio.py /tmp/frames/cues.json /tmp/vo /tmp/mix.wav
# 4. encode
film/encode.sh /tmp/frames /tmp/mix.wav fitpulse-film.mp4
```

`node film/render.js --step 30` renders every 30th frame as a quick preview.
`director.html?render&off=dof,grain` hides individual layers when you are comparing renders.

## Credits

- **Design:** FitPulse fitness-app concept (Studio Incubator).
- **Photography:** [Unsplash](https://unsplash.com) (Unsplash License), regraded and cut out with `tools/`. Photo IDs:
  1434682881908-b43d0467b798, 1550345332-09e3ac987658, 1549719386-74dfcbf7dbed, 1552674605-db6ffd4facb5,
  1509563268479-0f004cf3f58b, 1594882645126-14020914d58d, 1591117207239-788bf8de6c3b,
  1532384748853-8f54a8f476e2, 1622599511051-16f55a1234d0, 1599552683573-9dc48255fe85,
  1595078475328-1ab05d0a6a0e (each at `https://images.unsplash.com/photo-<id>`).
- **Type:** Outfit and Instrument Serif (SIL Open Font License), self-hosted.
- **Voice:** Kokoro-82M (Apache 2.0).
- **Music and sound effects:** original, synthesised in `film/make_audio.py`.
