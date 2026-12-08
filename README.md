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

`film/` renders the site into an 82-second, 1080p, 60 fps film with a female voice-over, an original
score and sound design. The concept: **the heart rate is the tempo.** A cold open on an ECG monitor
speeds up from 54 to 120 BPM, and at the drop the heartbeat becomes the track's kick. From then on
every cut, camera move, word and click lands on the 120 BPM grid. At the end card the beat slows back
to 60. Every frame is deterministic, and every frame has real motion blur.

| Time | Scene |
| --- | --- |
| 0–10 s | Cold open: ECG sweep, "Every heartbeat tells a story", RUN / LIFT / FIGHT / RISE, MAKE YOURS, then the camera flies through the letters of COUNT. into the hero. |
| 10–38 s | The site on a floating screen: hero cuts on the beat, the Pulse Island in macro, a scroll burst that makes the island's BPM climb, the menu, the dashboard (real clicks), and the tracker gauge. |
| 38–46 s | The breakdown: three live phones running the mobile site in 3D, orbiting and pushing in on the beat. |
| 46–54 s | Programs, spoken one per beat, then a strobe build, then a quarter-beat of black silence. |
| 54–60 s | The second drop: TRACK. TRAIN. TRANSFORM., a one-cut-per-beat montage, then a flight through PULSE. |
| 60–74 s | Features, numbers, the manifesto, and a real sign-up (typed, submitted, "You're in, Dany."). |
| 74–82 s | End card. |

| File | Role |
| --- | --- |
| `film/vtime.js` | Virtual clock injected into every frame of the page. `requestAnimationFrame`, timers, `performance.now`, `Date.now` and every CSS or Web animation advance only when the renderer says so. |
| `film/director.html` / `director.js` | The edit. Hosts the live site in an iframe on a virtual camera (keyed moves with hard cuts, 3D tilt, hand-held breathing, beat-synced shake and punch-ins) and three more iframes in 3D phones. It also drives scrolling, pointer moves, real clicks and typing, and draws the cold open, kinetic type, the text windows the camera flies through, chapter captions, subtitles, light leaks, depth of field, grain and the end card. It reports how fast the picture moves at any instant, which sets the motion-blur samples. |
| `film/render.js` | Playwright renderer. Plans the motion-blur samples for every frame (1 when still, up to 16 on a whip), balances the work across parallel workers, then each worker replays earlier frames exactly and captures its slice at 2× for supersampling. Writes `samples.json` and `cues.json` (the timeline for the score, with heartbeat and gauge telemetry recorded from the site). |
| `film/blur.py` | Averages each frame's samples in linear light: a 180° shutter, so highlights streak like they do on film. |
| `film/qc.py` | Flags any frame that lost its picture (missing, or far less detail than both neighbours) so it can be re-rendered. |
| `film/make_vo.py` + `vo_script.json` | Voice-over generated offline with Kokoro TTS (voice `af_heart`). |
| `film/make_audio.py` | Original score at 120 BPM in F minor: accelerating heartbeat intro, two drops with braams and impacts, a breakdown, snare-roll builds, and a slowing heartbeat on the end card. Sound design follows the picture: whooshes come from the camera's measured speed, and there are heartbeats, island plucks, clicks, keystrokes, gauge ticks and fly-throughs. It ducks the music under the voice and masters to −14 LUFS. Pure numpy, no samples. |
| `film/finish.py` + `encode.sh` | The grade: Lanczos downscale, then a bloom and a faint blue anamorphic streak added in linear light. Piped straight into H.264 High / AAC, BT.709. |

```bash
# 1. voice-over (Kokoro model + voices from github.com/thewh1teagle/kokoro-onnx releases)
python3 film/make_vo.py kokoro-v1.0.onnx voices-v1.0.bin /tmp/vo
# 2. frames: every motion-blur sample at 2x (+ samples.json, cues.json), then merge the samples
node film/render.js --out /tmp/frames --workers 3 --dpr 2
python3 film/blur.py /tmp/frames
python3 film/qc.py /tmp/frames /tmp/frames/cues.json   # prints frames to re-render, if any
# 3. score, sound design, mix
python3 film/make_audio.py /tmp/frames/cues.json /tmp/vo /tmp/mix.wav
# 4. grade and encode
film/encode.sh /tmp/frames /tmp/mix.wav fitpulse-film.mp4
```

Quick previews: `node film/render.js --out /tmp/pv --step 30 --blur 0` renders every 30th frame
without motion blur. `--from` and `--to` render a range, and `--blur 0` turns motion blur off.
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
