/*
 * FitPulse — film director.
 *
 * Hosts the live website (desktop, plus three phones running the mobile layout) inside a virtual
 * camera rig and drives everything frame by frame. render.js injects vtime.js (virtual clock) into
 * every frame and calls renderSample(f, k) in order, capturing after each call. Everything here is a
 * pure function of time, and the sites only move when their virtual clocks are advanced, so any
 * worker that replays the same calls gets the same pixels.
 *
 * Concept: the heart rate is the tempo. A resting heartbeat accelerates into a 120 BPM workout,
 * the edit cuts on that beat, and the end card cools back down to rest.
 */
(() => {
  'use strict';

  const FPS = 60;
  const DURATION = 82;
  const FRAMES = Math.round(DURATION * FPS);
  const T0 = 10; // the drop: first downbeat at 120 BPM (beat 0.5 s, bar 2 s)
  const SITE_START = 9.2; // the desktop site's clock starts here (its hero builds through the drop)
  const SHUTTER = 0.5; // 180° shutter: motion-blurred frames integrate over half a frame

  /* ------------------------------------------------------------------ math */
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const seg = (t, a, b) => clamp((t - a) / (b - a), 0, 1);
  const E = {
    lin: (k) => k,
    sine: (k) => -(Math.cos(Math.PI * k) - 1) / 2,
    io2: (k) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2),
    io: (k) => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2),
    io4: (k) => (k < 0.5 ? 8 * k ** 4 : 1 - (-2 * k + 2) ** 4 / 2),
    io5: (k) => (k < 0.5 ? 16 * k ** 5 : 1 - (-2 * k + 2) ** 5 / 2),
    in2: (k) => k * k,
    in3: (k) => k ** 3,
    in5: (k) => k ** 5,
    out: (k) => 1 - (1 - k) ** 3,
    out4: (k) => 1 - (1 - k) ** 4,
    out5: (k) => 1 - (1 - k) ** 5,
    expo: (k) => (k >= 1 ? 1 : 1 - 2 ** (-10 * k)),
    expoIn: (k) => (k <= 0 ? 0 : 2 ** (10 * k - 10)),
    back: (k) => { const c1 = 1.5, c3 = c1 + 1; return 1 + c3 * (k - 1) ** 3 + c1 * (k - 1) ** 2; },
  };
  const gauss = (x, mu, s) => Math.exp(-((x - mu) ** 2) / (2 * s * s));
  const mulberry = (seed) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const f2 = (v) => v.toFixed(2);
  const f3 = (v) => v.toFixed(3);
  const decay = (t, at, tau) => (t >= at ? Math.exp(-(t - at) / tau) : 0);
  const EPS = 1e-9;

  /* ------------------------------------------------------------------ dom */
  const $ = (s) => document.querySelector(s);
  const el = {
    world: $('#world'), screen: $('#screen'), site: $('#site'), shade: $('#screenShade'), glare: $('#glare'),
    bokeh: $('#bokeh'), floor: $('#floorGlow'), dof: $('#dof'), leak1: $('#leak1'), leak2: $('#leak2'),
    phones: $('#phones'), rig: $('#rig'), phone: [$('#ph0'), $('#ph1'), $('#ph2')],
    win: $('#win'), winHole: $('#winHole'), winLine: $('#winLine'), winSolid: $('#winSolid'),
    winHoleG: $('#winHoleG'), winLineG: $('#winLineG'), winSolidG: $('#winSolidG'), winBg: $('#winBg'),
    intro: $('#intro'), ecg: $('#ecg'), ecgPath: $('#ecgPath'), ecgHead: $('#ecgHead'), bpmBig: $('#bpmBig'),
    bpmRead: $('#bpmRead'), bpmVal: $('#bpmRead b'), introTitle: $('#introTitle'),
    type: $('#type'), typeBg: $('#typeBg'),
    end: $('#end'), endGlow: $('#endGlow'), endMark: $('#endMark'), endWord: $('#endWord'), endTag: $('#endTag'),
    endPath: $('#endPath'), endBpm: $('#endBpm'), endBpmVal: $('#endBpm b'), endKick: $('#endKick'),
    flare: $('#flare'), flareCore: $('#flareCore'), flash: $('#flash'),
    caption: $('#caption'), capScrim: $('#capScrim'), capNum: $('#caption .num'), capLine: $('#caption .line'), capTxt: $('#caption .txt'),
    subs: $('#subs .box'), barTop: $('#bars i:first-child'), barBot: $('#bars i:last-child'), grain: $('#grain'), fade: $('#fade'),
  };
  el.phoneScr = el.phone.map((p) => p.querySelector('.scr'));
  el.phoneFrame = el.phone.map((p) => p.querySelector('iframe'));
  el.phoneGloss = el.phone.map((p) => p.querySelector('.gloss'));
  el.phoneDim = el.phone.map((p) => p.querySelector('.dim'));

  // style writes are skipped when nothing changed (keeps every frame cheap)
  const cache = new Map();
  const css = (node, prop, value) => {
    let m = cache.get(node);
    if (!m) { m = {}; cache.set(node, m); }
    if (m[prop] === value) return;
    m[prop] = value;
    if (prop.startsWith('--')) node.style.setProperty(prop, value);
    else node.style[prop] = value;
  };
  const attr = (node, name, value) => {
    let m = cache.get(node);
    if (!m) { m = {}; cache.set(node, m); }
    const k = `@${name}`;
    if (m[k] === value) return;
    m[k] = value;
    node.setAttribute(name, value);
  };
  const show = (node, on) => css(node, 'visibility', on ? 'visible' : 'hidden');

  const splitChars = (node) => {
    const out = [];
    const walk = (n) => {
      [...n.childNodes].forEach((c) => {
        if (c.nodeType === 3) {
          const frag = document.createDocumentFragment();
          for (const ch of c.textContent) {
            const s = document.createElement('span');
            s.className = 'ch';
            s.textContent = ch;
            frag.appendChild(s);
            out.push(s);
          }
          c.replaceWith(frag);
        } else walk(c);
      });
    };
    walk(node);
    return out;
  };

  /* ================================================================== TIMELINE */

  // The resting heart accelerates to 120 BPM, then becomes the kick of the track at T0.
  const INTRO_BEATS = [1.10, 2.17, 3.17, 4.08, 4.90, 5.64, 6.31, 6.92, 7.48, 8.0, 8.5, 9.0, 9.5];
  // ... and the end card cools back down to rest.
  const END_BEATS = [74.0, 74.5, 75.0, 75.52, 76.08, 76.68, 77.34, 78.06, 78.86, 79.76, 80.76];
  const bpmOf = (beats, i, first) => (i <= 0 ? first : Math.round(60 / (beats[i] - beats[i - 1])));
  const beatIndex = (beats, t) => { let i = -1; while (i + 1 < beats.length && beats[i + 1] <= t + EPS) i++; return i; };

  // Voice-over: start + duration (measured from the generated WAVs). `subs` = show subtitles.
  const VO = [
    { id: 'vo01', t: 1.25, d: 2.075, text: 'Every heartbeat... tells a story.' },
    { id: 'vo02a', t: 7.55, d: 1.021, text: 'Make yours...' },
    { id: 'vo02b', t: 8.97, d: 0.745, text: 'count.' },
    { id: 'vo03', t: 11.05, d: 1.272, text: 'This is FitPulse.', subs: true },
    { id: 'vo04', t: 18.55, d: 1.951, text: 'A navigation... with a pulse.', subs: true },
    { id: 'vo05', t: 26.35, d: 1.409, text: 'Your health, at a glance.', subs: true },
    { id: 'vo06', t: 32.45, d: 1.809, text: 'Every run. In real time.', subs: true },
    { id: 'vo07a', t: 38.95, d: 1.088, text: 'Three screens.', subs: true },
    { id: 'vo07b', t: 40.47, d: 0.886, text: 'One rhythm.', subs: true },
    { id: 'vo08a', t: 46.47, d: 0.826, text: 'Boxing.' },
    { id: 'vo08b', t: 47.47, d: 0.691, text: 'Running.' },
    { id: 'vo08c', t: 48.47, d: 0.804, text: 'Strength.' },
    { id: 'vo08d', t: 49.47, d: 0.877, text: 'Recovery.' },
    { id: 'vo09', t: 64.25, d: 3.346, text: "Strength isn't given. It's built... one beat at a time." },
    { id: 'vo10', t: 68.4, d: 2.028, text: 'Sign in... for fitness success.', subs: true },
    { id: 'vo11', t: 75.3, d: 1.771, text: 'FitPulse. Feel the pulse.' },
  ];

  const CHAPTERS = [
    { a: 18.25, b: 20.9, num: '01', txt: 'Pulse Island' },
    { a: 26.15, b: 28.5, num: '02', txt: 'My Health' },
    { a: 32.15, b: 34.5, num: '03', txt: 'Real-time tracking' },
    { a: 38.7, b: 41.4, num: '04', txt: 'The app' },
    { a: 46.1, b: 48.3, num: '05', txt: 'Programs' },
    { a: 60.6, b: 62.7, num: '06', txt: 'Features' },
    { a: 68.15, b: 70.3, num: '07', txt: 'Join FitPulse' },
  ];

  // big moments: flash, world shake, camera punch, anamorphic streak
  const HITS = [
    { t: 10.0, flash: 0.55, shake: 9, streak: 1 },
    { t: 14.0, flash: 0.08, shake: 2 }, { t: 15.0, flash: 0.05 }, { t: 16.0, flash: 0.08, shake: 2 }, { t: 17.0, flash: 0.05 },
    { t: 18.0, flash: 0.14, shake: 4, punch: 0.02 },
    { t: 24.0, flash: 0.06 },
    { t: 27.0, flash: 0.06 },
    { t: 32.0, flash: 0.14, shake: 4, punch: 0.02 },
    { t: 38.0, flash: 0.2, shake: 3 },
    { t: 46.0, flash: 0.3, shake: 6, punch: 0.025 },
    { t: 54.0, flash: 0.5, shake: 10, streak: 1 },
    { t: 54.5, flash: 0.2, shake: 4 }, { t: 55.0, flash: 0.3, shake: 6 }, { t: 55.5, flash: 0.2, shake: 4 }, { t: 56.0, flash: 0.3, shake: 6 },
    { t: 56.5, flash: 0.2, shake: 4 }, { t: 57.0, flash: 0.16, shake: 3 }, { t: 57.5, flash: 0.16, shake: 3 }, { t: 58.0, flash: 0.22, shake: 4 },
    { t: 59.0, flash: 0.3, shake: 6 },
    { t: 60.0, flash: 0.45, shake: 8, streak: 0.8 },
    { t: 68.0, flash: 0.12, shake: 3 },
    { t: 70.0, flash: 0.06 },
    { t: 72.5, flash: 0.1, shake: 2 },
    { t: 74.0, flash: 0.95, streak: 1 },
  ];
  // the strobe that builds into the second drop (eighth notes)
  const STROBE = [52.0, 52.25, 52.5, 52.75, 53.0, 53.25, 53.5];

  // kinetic type
  const TYPE = [
    // the intro: words on the accelerating heartbeat
    { t: 4.90, d: 0.74, text: 'RUN', kind: 'outline', size: 250 },
    { t: 5.64, d: 0.67, text: 'LIFT', kind: 'outline', size: 250 },
    { t: 6.31, d: 0.61, text: 'FIGHT', kind: 'outline', size: 250 },
    { t: 6.92, d: 0.56, text: 'RISE', kind: 'outline', size: 250 },
    { t: 7.48, d: 0.52, text: 'MAKE', kind: 'solid', size: 250 },
    { t: 8.0, d: 0.98, text: 'YOURS', kind: 'solid', size: 250 },
    // programs: the voice names each card as it lands
    { t: 46.47, d: 1.0, text: 'BOXING', kind: 'outline', size: 290, y: 800, drift: -90 },
    { t: 47.47, d: 1.0, text: 'RUNNING', kind: 'outline', size: 290, y: 800, drift: -90 },
    { t: 48.47, d: 1.0, text: 'STRENGTH', kind: 'outline', size: 290, y: 800, drift: -90 },
    { t: 49.47, d: 1.45, text: 'RECOVERY', kind: 'outline', size: 290, y: 800, drift: -90, x: 820 },
    // the drop
    { t: 54.0, d: 0.5, text: 'TRACK.', kind: 'solid', size: 330, bg: true },
    { t: 55.0, d: 0.5, text: 'TRAIN.', kind: 'solid', size: 330, bg: true },
    { t: 56.0, d: 0.5, text: 'TRANSFORM.', kind: 'solid', size: 290, bg: true },
  ];

  // the world seen through giant letters, then flown through
  const WINDOWS = [
    { a: 9.0, solidTo: 9.5, zoomAt: 10.0, zoomEnd: 10.42, text: 'COUNT.', size: 430, base: 700, focus: { ch: 4, fx: 0.5, fy: 0.38 } },
    { a: 59.0, solidTo: 59.0, zoomAt: 60.0, zoomEnd: 60.42, text: 'PULSE', size: 480, base: 712, focus: { ch: 2, fx: 0.2, fy: 0.5 } },
  ];

  // the desktop screen is hidden in these spans (type on black, phones, end card)
  const HIDDEN = [[0, 9.45], [38.3, 46.0], [53.75, 54.5], [55.0, 55.5], [56.0, 56.5], [58.0, 59.0], [74.0, DURATION + 1]];
  // the phones are on stage in these spans
  const PHONES_ON = [[37.3, 46.05], [58.0, 59.0]];
  const inSpans = (spans, t) => spans.some(([a, b]) => t >= a - EPS && t < b - EPS);

  /* ------------------------------------------------------------------ keyed tracks
     A key carries the easing used to ARRIVE at it. A key with `cut` starts a new shot:
     the previous key holds right up to it, then its values apply at once. */
  const findSeg = (keys, t) => {
    if (t <= keys[0].t) return [keys[0], keys[0], 0];
    for (let i = 1; i < keys.length; i++) {
      const b = keys[i];
      if (t < b.t - EPS) {
        const a = keys[i - 1];
        if (b.cut) return [a, a, 0];
        return [a, b, (E[b.e || 'io'])((t - a.t) / (b.t - a.t))];
      }
    }
    const last = keys[keys.length - 1];
    return [last, last, 0];
  };

  let A = null; // section anchors (scroll positions), measured once the site is ready

  // ---- desktop scroll (site scrollY)
  let scrollKeys = [];
  const buildScroll = () => {
    const tr = A.trackerH - 1080;
    const pgY = (p) => A.programs + p * A.progDist;
    A.pgY = pgY;
    scrollKeys = [
      { t: 0, y: 0 },
      { t: 22.0, y: 0 },
      { t: 24.0, y: A.health + 1150, e: 'io4' }, // the burst: the heart rate climbs
      { t: 25.09, y: A.health + 1150 },
      { t: 25.95, y: A.health, e: 'io' }, // menu link → glide to My Health
      { t: 26.2, y: A.health },
      { t: 27.0, y: A.panel - 120, e: 'io' },
      { t: 29.0, y: A.panel - 120 },
      { t: 29.5, y: A.panel - 60, e: 'sine' },
      { t: 31.5, y: A.panel - 60 },
      { t: 32.0, y: A.tracker, e: 'io5' }, // whip down into the tracker
      { t: 32.6, y: A.tracker },
      { t: 36.2, y: A.tracker + 0.75 * tr, e: 'io2' },
      { t: 36.6, y: A.tracker + 0.79 * tr, e: 'out' },
      // programs: each card lands on the beat its name is spoken
      { t: 46.0, y: pgY(0), cut: 1 },
      { t: 46.95, y: pgY(0) },
      { t: 47.45, y: pgY(0.307), e: 'io' },
      { t: 47.95, y: pgY(0.307) },
      { t: 48.45, y: pgY(0.717), e: 'io' },
      { t: 48.95, y: pgY(0.717) },
      { t: 49.45, y: pgY(1), e: 'io' },
      { t: 50.0, y: pgY(1) },
      { t: 52.0, y: pgY(0.6), e: 'sine' },
      // the strobe
      { t: 52.0, y: pgY(0.717), cut: 1 },
      { t: 52.25, y: pgY(0), cut: 1 },
      { t: 52.5, y: pgY(1), cut: 1 },
      { t: 52.75, y: pgY(0.307), cut: 1 },
      { t: 53.0, y: pgY(0.75), cut: 1 },
      { t: 53.25, y: pgY(0.02), cut: 1 },
      { t: 53.5, y: pgY(0.98), cut: 1 },
      // the drop montage
      { t: 54.5, y: A.tracker + 0.42 * tr, cut: 1 },
      { t: 55.0, y: A.tracker + 0.5 * tr, e: 'lin' },
      { t: 55.5, y: pgY(0.84), cut: 1 },
      { t: 56.0, y: pgY(0.96), e: 'lin' },
      { t: 56.5, y: 0, cut: 1 },
      { t: 57.5, y: 0 },
      { t: 57.5, y: A.panel - 120, cut: 1 },
      { t: 59.0, y: A.panel - 120 },
      // inside the letters of PULSE
      { t: 59.0, y: 0, cut: 1 },
      { t: 59.25, y: A.tracker + 0.62 * tr, cut: 1 },
      { t: 59.5, y: pgY(0.307), cut: 1 },
      { t: 59.75, y: A.features, cut: 1 },
      // features, numbers, manifesto
      { t: 61.8, y: A.features + 170, e: 'sine' },
      { t: 62.6, y: A.numbers - 430, e: 'io' },
      { t: 64.0, y: A.numbers - 350, e: 'sine' },
      { t: 67.4, y: A.mtext - 400, e: 'io2' },
      { t: 68.0, y: A.join, e: 'io5' },
      { t: DURATION, y: A.join },
    ];
  };
  const scrollAt = (t) => {
    const [a, b, k] = findSeg(scrollKeys, t);
    return lerp(a.y, b.y, k);
  };

  // ---- pointer. Plain points are viewport coords; D(x, y) are document coords (ride with the page).
  const D = (x, y) => ({ x, y, doc: true });
  const LINKS = [690, 774, 864, 934, 1011, 1103]; // island links when expanded (y = 48)
  const pointerKeys = [
    { t: 15.6, p: { x: 1640, y: 1060 } },
    { t: 17.3, p: { x: 380, y: 791 }, e: 'io' }, // hero "Sign up": the magnetic pull
    { t: 17.6, p: { x: 384, y: 794 }, e: 'sine' },
    { t: 18.25, p: { x: 600, y: 160 }, e: 'io' },
    { t: 18.5, p: { x: LINKS[0], y: 48 }, e: 'out' },
    { t: 18.65, p: { x: LINKS[0] + 2, y: 48 } },
    { t: 19.0, p: { x: LINKS[1], y: 48 }, e: 'io' },
    { t: 19.15, p: { x: LINKS[1] + 2, y: 48 } },
    { t: 19.5, p: { x: LINKS[2], y: 48 }, e: 'io' },
    { t: 19.65, p: { x: LINKS[2] + 2, y: 48 } },
    { t: 20.0, p: { x: LINKS[3], y: 48 }, e: 'io' },
    { t: 20.15, p: { x: LINKS[3] + 2, y: 48 } },
    { t: 20.5, p: { x: LINKS[4], y: 48 }, e: 'io' },
    { t: 20.65, p: { x: LINKS[4] + 2, y: 48 } },
    { t: 21.0, p: { x: LINKS[5], y: 48 }, e: 'io' },
    { t: 21.2, p: { x: LINKS[5] + 2, y: 48 } },
    { t: 21.8, p: { x: 1180, y: 320 }, e: 'io' },
    { t: 23.4, p: { x: 1186, y: 326 } },
    { t: 23.85, p: { x: 1092, y: 40 }, e: 'io' }, // burger beside the compact island
    { t: 24.1, p: { x: 1093, y: 41 } },
    { t: 24.8, p: { x: 224, y: 250 }, e: 'io' }, // menu: "My Health"
    { t: 25.1, p: { x: 226, y: 252 } },
    { t: 26.1, p: { x: 900, y: 760 }, e: 'io' },
    { t: 27.3, p: D(1257, 2173), e: 'io' }, // weekly stats: calories
    { t: 27.6, p: D(1258, 2174) },
    { t: 28.35, p: D(1519, 2152), e: 'io' }, // + add task
    { t: 28.6, p: D(1520, 2153) },
    { t: 29.3, p: D(1561, 2515), e: 'io' }, // view all
    { t: 29.6, p: D(1562, 2516) },
    { t: 31.0, p: { x: 1520, y: 920 }, e: 'io' },
    { t: 37.0, p: { x: 1580, y: 950 }, e: 'sine' },
    { t: 46.0, p: { x: 1720, y: 1040 } },
    { t: 68.6, p: { x: 1720, y: 1040 } },
    { t: 69.7, p: { x: 380, y: 732 }, e: 'io' }, // CTA "Sign up"
    { t: 70.0, p: { x: 382, y: 733 } },
    { t: 70.5, p: { x: 1100, y: 486 }, e: 'io' }, // modal: name
    { t: 71.05, p: { x: 1104, y: 580 }, e: 'io' }, // email
    { t: 71.75, p: { x: 1108, y: 672 }, e: 'io' }, // password
    { t: 72.3, p: { x: 960, y: 767 }, e: 'io' }, // create account
    { t: 72.6, p: { x: 962, y: 768 } },
    { t: 73.3, p: { x: 1180, y: 880 }, e: 'io' },
    { t: DURATION, p: { x: 1200, y: 900 }, e: 'sine' },
  ];
  // clicks: press at t, release (= click) 90 ms later, wherever the pointer is
  const CLICKS = [
    { t: 24.0, what: 'burger' },
    { t: 25.0, what: 'menu-link' },
    { t: 27.5, what: 'stat' },
    { t: 28.5, what: 'add-task' },
    { t: 29.5, what: 'view-all' },
    { t: 70.0, what: 'signup' },
    { t: 72.5, what: 'submit' },
  ];
  // typing into the sign-up form (the caret is hidden in film mode; the text appears key by key)
  const TYPING = [
    { t0: 70.45, t1: 71.0, field: 'name', text: 'Dany Carter' },
    { t0: 71.12, t1: 71.66, field: 'email', text: 'dany@fitpulse.app' },
    { t0: 71.8, t1: 72.16, field: 'password', text: 'pulse2026' },
  ];

  // ---- camera. fx/fy = point of the site at frame centre; s = zoom; rx/ry/rz degrees;
  // cover (0..1) keeps the screen edges out of frame; d3 (0..1) scales every rotation.
  // Chrome rasterises a 3D-rotated layer at base resolution, so macro shots stay flat (d3 = 0).
  const camKeys = [
    { t: 0, fx: 960, fy: 540, s: 1.0, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0 },
    { t: 9.4 },
    { t: 10.0, s: 1.05, e: 'sine' },
    { t: 10.42, s: 1.24, e: 'in3' }, // through the letters
    { t: 11.8, fx: 985, fy: 530, s: 1.27, e: 'out4' },
    { t: 14.0, fx: 1000, fy: 520, s: 1.3, e: 'sine' },
    // coverage of the hero, cut on the beat
    { t: 14.0, fx: 1250, fy: 250, s: 2.0, cut: 1 }, // athlete
    { t: 15.0, fx: 1290, fy: 236, s: 2.1, e: 'sine' },
    { t: 15.0, fx: 520, fy: 520, s: 1.7, cut: 1 }, // title
    { t: 16.0, fx: 640, fy: 530, s: 1.76, e: 'sine' },
    { t: 16.0, fx: 1630, fy: 400, s: 2.5, cut: 1 }, // live heart-rate chip
    { t: 17.0, fx: 1690, fy: 395, s: 2.62, e: 'sine' },
    { t: 17.0, fx: 480, fy: 760, s: 1.9, cut: 1 }, // the pointer finds "Sign up"
    { t: 17.55, fx: 430, fy: 775, s: 2.0, e: 'sine' },
    // whip up into the Pulse Island
    // (cover off: the screen floats, its top edge in frame, the island centred)
    { t: 18.0, fx: 640, fy: 130, s: 2.4, cover: 0, e: 'io5' },
    { t: 18.4, fx: 655, fy: 130, s: 2.4, e: 'out' },
    { t: 21.1, fx: 1110, fy: 130, s: 2.4, e: 'io2' },
    { t: 22.0, fx: 960, fy: 150, s: 2.05, e: 'io' },
    { t: 23.9, fx: 960, fy: 120, s: 2.6, e: 'io' }, // the burst: BPM climbs on the compact island
    { t: 24.05, fx: 960, fy: 120, s: 2.62, e: 'sine' },
    { t: 24.75, fx: 960, fy: 540, s: 1.0, cover: 1, e: 'io4' }, // the menu opens
    { t: 25.1, s: 1.0, e: 'sine' },
    { t: 26.0, fx: 960, fy: 560, s: 0.86, rx: 7, ry: -14, cover: 0, d3: 1, e: 'io' },
    { t: 27.0, fx: 960, fy: 550, s: 0.9, rx: 4, ry: 6, e: 'sine' },
    // My Health
    { t: 27.0, fx: 1230, fy: 470, s: 1.8, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, cut: 1 },
    { t: 28.0, fx: 1290, fy: 470, s: 1.85, e: 'sine' },
    { t: 28.55, fx: 1440, fy: 480, s: 1.9, e: 'io' },
    { t: 29.0, fx: 1450, fy: 482, s: 1.9, e: 'sine' },
    { t: 29.5, fx: 1355, fy: 700, s: 1.7, e: 'io' },
    { t: 30.0, fx: 1350, fy: 705, s: 1.7, e: 'sine' },
    { t: 30.8, fx: 960, fy: 560, s: 0.88, rx: 5, ry: 12, cover: 0, d3: 1, e: 'io' },
    { t: 31.55, fx: 960, fy: 560, s: 0.9, rx: 4, ry: 8, e: 'sine' },
    { t: 32.0, fx: 960, fy: 540, s: 1.05, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, e: 'io5' }, // whip into the tracker
    // tracker
    { t: 32.6, s: 1.07, e: 'sine' },
    { t: 34.0, fx: 1400, fy: 690, s: 1.95, e: 'io' },
    { t: 35.2, fx: 1395, fy: 686, s: 2.05, e: 'sine' },
    { t: 36.0, fx: 700, fy: 600, s: 1.6, e: 'io' },
    { t: 36.8, fx: 650, fy: 590, s: 1.62, e: 'sine' },
    { t: 37.6, fx: 960, fy: 560, s: 0.86, rx: 6, ry: -12, cover: 0, d3: 1, e: 'io' },
    { t: 38.3, fx: 960, fy: 600, s: 0.56, rx: 14, ry: -30, e: 'in3' }, // recedes into the dark
    // programs: arrives travelling left, like the phones leaving
    { t: 46.0, fx: 1209, fy: 540, s: 1.3, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, cut: 1 },
    { t: 46.45, fx: 745, fy: 540, s: 1.3, e: 'out4' },
    { t: 46.95, fx: 750, fy: 540, s: 1.32, e: 'sine' },
    { t: 47.45, fx: 960, fy: 540, s: 1.35, e: 'io' },
    { t: 47.95, fx: 960, fy: 535, s: 1.38, e: 'sine' },
    { t: 48.45, fx: 960, fy: 540, s: 1.35, e: 'io' },
    { t: 48.95, fx: 965, fy: 535, s: 1.38, e: 'sine' },
    { t: 49.45, fx: 1209, fy: 540, s: 1.35, e: 'io' },
    { t: 50.0, fx: 1209, fy: 540, s: 1.37, e: 'sine' },
    { t: 51.2, fx: 960, fy: 560, s: 0.92, rx: 6, ry: -14, cover: 0, d3: 1, e: 'io' },
    { t: 52.0, fx: 960, fy: 560, s: 0.96, rx: 5, ry: -8, e: 'sine' },
    // strobe: eighth-note cuts across the cards
    { t: 52.0, fx: 960, fy: 470, s: 1.75, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, cut: 1 },
    { t: 52.25, fx: 975, fy: 465, s: 1.8, e: 'lin' },
    { t: 52.25, fx: 835, fy: 520, s: 1.6, cut: 1 },
    { t: 52.5, fx: 845, fy: 515, s: 1.66, e: 'lin' },
    { t: 52.5, fx: 1115, fy: 450, s: 1.9, cut: 1 },
    { t: 52.75, fx: 1125, fy: 445, s: 1.96, e: 'lin' },
    { t: 52.75, fx: 960, fy: 600, s: 1.7, cut: 1 },
    { t: 53.0, fx: 950, fy: 595, s: 1.76, e: 'lin' },
    { t: 53.0, fx: 930, fy: 420, s: 2.1, cut: 1 },
    { t: 53.25, fx: 935, fy: 415, s: 2.18, e: 'lin' },
    { t: 53.25, fx: 811, fy: 500, s: 2.0, cut: 1 },
    { t: 53.5, fx: 815, fy: 495, s: 2.1, e: 'lin' },
    { t: 53.5, fx: 1140, fy: 480, s: 2.2, cut: 1 },
    { t: 53.75, fx: 1145, fy: 476, s: 2.35, e: 'in2' },
    // the drop
    { t: 54.5, fx: 1400, fy: 690, s: 1.95, cut: 1 }, // gauge
    { t: 55.0, fx: 1405, fy: 692, s: 2.2, e: 'out' },
    { t: 55.5, fx: 1240, fy: 470, s: 1.75, cut: 1 }, // fight night
    { t: 56.0, fx: 1230, fy: 470, s: 1.9, e: 'out' },
    { t: 56.5, fx: 1260, fy: 250, s: 2.0, cut: 1 }, // athlete
    { t: 57.0, fx: 1280, fy: 240, s: 2.25, e: 'out' },
    { t: 57.0, fx: 1180, fy: 130, s: 2.45, cover: 0, cut: 1 }, // island BPM
    { t: 57.5, fx: 1150, fy: 125, s: 2.6, e: 'out' },
    { t: 57.5, fx: 960, fy: 560, s: 0.94, rx: 6, ry: 18, cover: 0, d3: 1, cut: 1 }, // dashboard orbit
    { t: 58.0, fx: 960, fy: 560, s: 1.0, rx: 4, ry: 2, e: 'out' },
    // inside the letters of PULSE: full frame
    { t: 59.0, fx: 960, fy: 540, s: 1.0, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, cut: 1 },
    { t: 60.0, s: 1.04, e: 'sine' },
    { t: 60.42, s: 1.2, e: 'in3' },
    // features
    { t: 61.0, fx: 760, fy: 470, s: 1.55, e: 'out' },
    { t: 61.9, fx: 820, fy: 460, s: 1.6, e: 'sine' },
    { t: 62.6, fx: 960, fy: 620, s: 1.32, e: 'io' }, // numbers: all four, a slow push
    { t: 64.0, fx: 960, fy: 600, s: 1.38, e: 'sine' },
    { t: 64.6, fx: 960, fy: 640, s: 1.25, e: 'io' }, // manifesto
    { t: 67.4, fx: 960, fy: 520, s: 1.4, e: 'io2' },
    { t: 68.0, fx: 960, fy: 540, s: 1.05, e: 'io5' }, // whip to join
    // join
    { t: 69.3, fx: 720, fy: 560, s: 1.25, e: 'io' },
    { t: 69.95, fx: 520, fy: 700, s: 1.75, e: 'io' },
    { t: 70.6, fx: 960, fy: 500, s: 1.55, e: 'io' }, // the modal opens; follow the typing
    { t: 71.05, fx: 960, fy: 500, s: 1.6, e: 'sine' },
    { t: 71.6, fx: 960, fy: 590, s: 1.6, e: 'io' },
    { t: 72.15, fx: 960, fy: 680, s: 1.6, e: 'io' },
    { t: 72.5, fx: 960, fy: 720, s: 1.6, e: 'io' },
    { t: 73.1, fx: 960, fy: 520, s: 1.5, e: 'io' }, // "You're in, Dany."
    { t: 73.98, fx: 960, fy: 480, s: 2.7, e: 'in3' }, // into the heartbeat
    { t: DURATION, fx: 960, fy: 480, s: 2.7 },
  ];
  const CAM_CH = ['fx', 'fy', 's', 'rx', 'ry', 'rz', 'cover', 'd3'];
  for (let i = 0; i < camKeys.length; i++) {
    for (const c of CAM_CH) if (camKeys[i][c] === undefined) camKeys[i][c] = camKeys[i - 1][c];
  }
  // depth-of-field band centre (percent of frame height)
  const dofCentre = (t) => ((t >= 17.95 && t < 24.6) || (t >= 57.0 && t < 57.5) ? 32 : 50);

  const camera = (t) => {
    const [a, b, k] = findSeg(camKeys, t);
    const c = {};
    for (const ch of CAM_CH) c[ch] = ch === 's' ? Math.exp(lerp(Math.log(a.s), Math.log(b.s), k)) : lerp(a[ch], b[ch], k);
    // hand-held breathing: slow, layered, never repeats inside the film
    c.rx = (c.rx + 0.16 * Math.sin(t * 0.83 + 0.4) + 0.07 * Math.sin(t * 2.07 + 1.3)) * c.d3;
    c.ry = (c.ry + 0.2 * Math.sin(t * 0.61 + 2.1) + 0.08 * Math.sin(t * 1.73 + 0.2)) * c.d3;
    c.rz = (c.rz + 0.09 * Math.sin(t * 0.47 + 4.0) + 0.04 * Math.sin(t * 1.31)) * c.d3;
    c.fx += 3.2 * Math.sin(t * 0.37 + 1.1) + 1.1 * Math.sin(t * 1.13 + 0.5);
    c.fy += 2.4 * Math.sin(t * 0.43 + 2.7) + 0.9 * Math.sin(t * 1.29 + 2.0);
    c.s *= 1 + 0.004 * Math.sin(t * 0.29 + 0.8);
    for (const h of HITS) if (h.punch && t >= h.t) c.s *= 1 + h.punch * Math.exp(-(t - h.t) / 0.14);
    if (c.cover > 0) {
      const s = c.s * 0.985;
      const mx = Math.max(0, 960 * (1 - 1 / s));
      const my = Math.max(0, 540 * (1 - 1 / s));
      c.fx = lerp(c.fx, clamp(c.fx, 960 - mx, 960 + mx), c.cover);
      c.fy = lerp(c.fy, clamp(c.fy, 540 - my, 540 + my), c.cover);
    }
    return c;
  };

  // ---- the whole picture: shakes on hits, a pump on the beat in the high-energy parts
  const world = (t) => {
    let sx = 0, sy = 0, amp = 0;
    for (const h of HITS) {
      if (!h.shake || t < h.t || t > h.t + 0.8) continue;
      const u = t - h.t;
      const e = h.shake * Math.exp(-u / 0.17);
      sx += e * (0.62 * Math.sin(u * 63 + h.t) + 0.38 * Math.sin(u * 37 + 1.7 * h.t));
      sy += e * (0.6 * Math.sin(u * 55 + 2.1 * h.t) + 0.4 * Math.sin(u * 29 + h.t));
      amp = Math.max(amp, e);
    }
    let pump = 0;
    // heartbeats in the intro push the whole frame
    for (const b of INTRO_BEATS) pump = Math.max(pump, 0.012 * decay(t, b, 0.12));
    // the kick in the drops
    const drop = (t >= T0 && t < 18) || (t >= 54 && t < 60);
    if (drop) {
      const beat = T0 + Math.floor((t - T0) / 0.5 + EPS) * 0.5;
      pump = Math.max(pump, 0.006 * decay(t, beat, 0.09));
    }
    for (const b of END_BEATS) pump = Math.max(pump, 0.006 * decay(t, b, 0.14));
    const s = 1 + pump + (amp > 0 ? (2 * amp + 2) / 1080 : 0);
    return { sx, sy, s };
  };

  // ---- the phone rig: three phones running the live mobile site
  const BASE = [
    { x: -560, y: 40, z: -240, ry: 26 },
    { x: 0, y: 0, z: 80, ry: 0 },
    { x: 560, y: 40, z: -240, ry: -26 },
  ];
  let phoneAnchors = null;
  const phoneScrollAt = (i, t) => {
    if (!phoneAnchors) return 0;
    const start = [phoneAnchors.health + 300, 0, phoneAnchors.tracker + 200][i];
    // "One rhythm": from 40.5, every phone steps on every beat
    let steps = 0;
    for (let b = 40.5; b <= 45.5 + EPS; b += 0.5) steps += E.out(seg(t, b, b + 0.32));
    // the drop: one more burst of steps
    for (let b = 58.0; b <= 58.5 + EPS; b += 0.5) steps += 1.3 * E.out(seg(t, b, b + 0.28));
    return start + steps * 230;
  };
  const rig = (t) => {
    const g = { x: 0, y: 0, z: 0, rx: 4, ry: 0, s: 1 };
    const ph = BASE.map((b) => ({ ...b, rx: 0, dim: 0, blur: 0 }));
    if (t < 50) {
      // entrance: rising from below, centre first
      [0.15, 0, 0.3].forEach((d, i) => {
        const k = E.out5(seg(t, 37.35 + d, 38.55 + d));
        ph[i].y += (1 - k) * 1450;
        ph[i].rx += (1 - k) * 58;
        ph[i].z -= (1 - k) * 320;
      });
      g.ry = lerp(-26, -6, E.out4(seg(t, 37.35, 39.2))) + 14 * E.sine(seg(t, 39.2, 42.0)) - 26 * E.io(seg(t, 43.6, 45.6));
      g.y = 6 * Math.sin(t * 1.1);
      // push into the centre phone
      const push = E.io(seg(t, 42.0, 43.2)) * (1 - E.io(seg(t, 43.6, 44.8)));
      g.s = 1 + 0.58 * push - 0.08 * E.io(seg(t, 43.6, 45.6));
      g.y += 150 * push;
      ph[0].dim = ph[2].dim = 0.55 * push;
      ph[0].blur = ph[2].blur = 7 * push;
      // exit: whip off to the left
      const ex = E.in3(seg(t, 45.6, 46.02));
      g.x = -2700 * ex;
      g.ry -= 30 * ex;
    } else {
      // the drop: fanned out, swinging round
      const k = E.out(seg(t, 58.0, 59.0));
      ph[0].x = -630; ph[2].x = 630;
      ph[0].ry = 32; ph[2].ry = -32;
      ph[1].z = 140;
      g.ry = lerp(24, -10, k);
      g.s = 0.94 + 0.04 * k;
      g.y = -10;
    }
    return { g, ph };
  };

  // simple projection of the rig (for motion blur and nothing else)
  const PERSP = 2400;
  const rigPoints = (t) => {
    const { g, ph } = rig(t);
    const pts = [];
    const rot = (p, rx, ry) => {
      const cy = Math.cos(ry * Math.PI / 180), sy = Math.sin(ry * Math.PI / 180);
      let x = p.x * cy + p.z * sy, z = -p.x * sy + p.z * cy;
      const cx = Math.cos(rx * Math.PI / 180), sx = Math.sin(rx * Math.PI / 180);
      const y = p.y * cx - z * sx; z = p.y * sx + z * cx;
      return { x, y, z };
    };
    ph.forEach((p) => {
      for (const [cx, cy] of [[-229, -480], [229, -480], [-229, 480], [229, 480], [0, 0]]) {
        let q = rot({ x: cx, y: cy, z: 0 }, p.rx, p.ry);
        q = { x: q.x + p.x, y: q.y + p.y, z: q.z + p.z };
        q = rot(q, g.rx, g.ry);
        q = { x: q.x * g.s + g.x, y: q.y * g.s + g.y, z: q.z * g.s + g.z };
        const k = PERSP / (PERSP - q.z);
        pts.push([960 + q.x * k, 540 + q.y * k, k * g.s]);
      }
    });
    return pts;
  };

  /* ------------------------------------------------------------------ motion → samples per frame */
  const typeState = (ev, t) => {
    const u = t - ev.t;
    const kin = E.out4(seg(u, 0, ev.bg ? 0.16 : 0.2));
    const s = (ev.bg ? 1.32 : 1.18) - (ev.bg ? 0.32 : 0.18) * kin + (ev.bg ? 0.06 * seg(u, 0, ev.d) : 0);
    const x = (ev.x || 960) + (ev.drift || 0) * u;
    return { s, x };
  };
  const winScale = (w, t) => {
    if (t < w.a) return 1;
    if (t < w.zoomAt) {
      const kin = E.out4(seg(t, w.a, w.a + 0.16));
      return (1.2 - 0.2 * kin) * (1 + 0.07 * E.sine(seg(t, w.a + 0.16, w.zoomAt)));
    }
    return 1.07 * Math.exp(Math.log(34 / 1.07) * E.in3(seg(t, w.zoomAt, w.zoomEnd)));
  };

  // camOnly: what the score hears as movement (camera, rigs, fly-throughs), without shake or type
  const motionAt = (t, camOnly = false) => {
    const h = SHUTTER / FPS;
    const t2 = t + h;
    let disp = 0;
    if (!inSpans(HIDDEN, t)) {
      const c1 = camera(t), c2 = camera(t2);
      for (const [X, Y] of [[0, 0], [1920, 0], [0, 1080], [1920, 1080], [960, 540]]) {
        const x = (X - 960) / c1.s + c1.fx, y = (Y - 540) / c1.s + c1.fy;
        const X2 = (x - c2.fx) * c2.s + 960, Y2 = (y - c2.fy) * c2.s + 540;
        disp = Math.max(disp, Math.hypot(X2 - X, Y2 - Y));
      }
      disp += (Math.abs(c2.rx - c1.rx) + Math.abs(c2.ry - c1.ry) + Math.abs(c2.rz - c1.rz)) * Math.PI / 180 * 900;
      if (scrollKeys.length) disp += Math.abs(scrollAt(t2) - scrollAt(t)) * c2.s;
    }
    if (inSpans(PHONES_ON, t)) {
      const p1 = rigPoints(t), p2 = rigPoints(t2);
      let m = 0;
      p1.forEach((p, i) => { m = Math.max(m, Math.hypot(p2[i][0] - p[0], p2[i][1] - p[1])); });
      for (let i = 0; i < 3; i++) m = Math.max(m, Math.abs(phoneScrollAt(i, t2) - phoneScrollAt(i, t)) * p2[i * 5 + 4][2]);
      disp = Math.max(disp, m);
    }
    for (const ev of TYPE) {
      if (camOnly || t < ev.t || t >= ev.t + ev.d) continue;
      const a = typeState(ev, t), b = typeState(ev, t2);
      disp = Math.max(disp, Math.abs(b.s - a.s) * (ev.w || 800) / 2 + Math.abs(b.x - a.x));
    }
    for (const w of WINDOWS) {
      if (t < w.a || t >= w.zoomEnd) continue;
      disp = Math.max(disp, Math.abs(winScale(w, t2) - winScale(w, t)) * 900);
    }
    if (camOnly) return disp;
    // world shake
    const w1 = world(t), w2 = world(t2);
    disp += Math.hypot(w2.sx - w1.sx, w2.sy - w1.sy) + Math.abs(w2.s - w1.s) * 1100;
    return disp;
  };
  const sampleCache = new Map();
  const samples = (f) => {
    if (sampleCache.has(f)) return sampleCache.get(f);
    const d = motionAt(f / FPS);
    const n = d < 3.5 ? 1 : clamp(Math.ceil(d / 3), 2, 16);
    sampleCache.set(f, n);
    return n;
  };

  /* ------------------------------------------------------------------ site driving */
  let siteWin = null, siteFP = null, siteVT = null;
  let phoneWin = [], phoneFP = [], phoneVT = [];
  let lastSiteMs = 0;
  let lastT = -1;
  let lastScroll = null;
  let lastPointer = null;
  let phoneLast = null;
  const phoneLastScroll = [null, null, null];

  const pointerAt = (t) => {
    if (t < pointerKeys[0].t) return null;
    const [a, b, k] = findSeg(pointerKeys, t);
    const sy = siteWin.scrollY;
    const v = (p) => (p.doc ? { x: p.x, y: p.y - sy } : p);
    const pa = v(a.p);
    if (a === b) return pa;
    const pb = v(b.p);
    return { x: lerp(pa.x, pb.x, k), y: lerp(pa.y, pb.y, k) };
  };

  const typing = (t) => {
    const doc = siteWin.document;
    for (const ty of TYPING) {
      if (t < ty.t0 - 0.05 || lastT > ty.t1 + 0.05) continue;
      const input = doc.querySelector(`#auth input[name="${ty.field}"]`);
      if (!input) continue;
      if (lastT < ty.t0 - 0.05 + EPS && t >= ty.t0 - 0.05) input.focus({ preventScroll: true });
      const n = Math.round(ty.text.length * seg(t, ty.t0, ty.t1));
      const v = ty.text.slice(0, n);
      if (input.value !== v) {
        input.value = v;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  };

  const driveSite = (t) => {
    const y = scrollAt(t);
    const [a] = findSeg(scrollKeys, t);
    // a cut (a jump of more than a few hundred px in one step) moves without velocity
    if (lastScroll === null || Math.abs(y - lastScroll) > 0.004) {
      if (a.cut && lastScroll !== null && Math.abs(y - lastScroll) > 300) siteFP.jump(y);
      else siteFP.scrollTo(y, true);
      lastScroll = y;
    }
    const p = pointerAt(t);
    if (p && (!lastPointer || Math.abs(p.x - lastPointer.x) + Math.abs(p.y - lastPointer.y) > 0.01)) {
      siteFP.pointer(p.x, p.y);
      lastPointer = p;
    }
    for (const c of CLICKS) {
      if (c.t > lastT && c.t <= t + EPS && p) siteFP.press(p.x, p.y);
      const r = c.t + 0.09;
      if (r > lastT && r <= t + EPS && p) siteFP.release(p.x, p.y);
    }
    typing(t);
  };

  const drivePhones = (t) => {
    if (!inSpans(PHONES_ON, t)) { phoneLast = null; return; }
    for (let i = 0; i < 3; i++) {
      const y = phoneScrollAt(i, t);
      if (phoneLastScroll[i] === null || Math.abs(y - phoneLastScroll[i]) > 0.004) {
        phoneFP[i].jump(y);
        phoneLastScroll[i] = y;
      }
    }
    const ms = phoneLast === null ? 1000 / FPS : (t - phoneLast) * 1000;
    if (ms > 1e-6) for (let i = 0; i < 3; i++) phoneVT[i].advance(ms);
    phoneLast = t;
  };

  /* ------------------------------------------------------------------ backdrop */
  const drawBokeh = () => {
    const ctx = el.bokeh.getContext('2d');
    const r = mulberry(7);
    const W = el.bokeh.width, H = el.bokeh.height;
    ctx.clearRect(0, 0, W, H);
    ctx.globalCompositeOperation = 'lighter';
    const cols = [[90, 130, 255], [140, 110, 255], [170, 200, 255], [60, 100, 255]];
    for (let i = 0; i < 46; i++) {
      const x = r() * W, y = r() * H;
      const rad = 14 + r() ** 2 * 120;
      const c = cols[Math.floor(r() * 4)];
      const a = 0.04 + r() * 0.13;
      const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
      g.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},${a * 0.55})`);
      g.addColorStop(0.72, `rgba(${c[0]},${c[1]},${c[2]},${a})`);
      g.addColorStop(0.86, `rgba(${c[0]},${c[1]},${c[2]},${a * 0.5})`);
      g.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, rad, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  // pre-baked grain plates, cycled at 30 Hz like real film
  const grainPlates = [];
  const bakeGrain = () => {
    const ctx = el.grain.getContext('2d');
    const W = el.grain.width, H = el.grain.height;
    const r = mulberry(99);
    for (let p = 0; p < 6; p++) {
      const img = ctx.createImageData(W, H);
      for (let i = 0; i < img.data.length; i += 4) {
        const v = 128 + (r() + r() + r() - 1.5) * 120;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
        img.data[i + 3] = 255;
      }
      grainPlates.push(img);
    }
  };
  let lastPlate = -1;

  /* ------------------------------------------------------------------ intro: the monitor sweep */
  const SWEEP = { x0: -40, t0: 0.75, v: 241, y0: 560, amp: 150 };
  const sweepX = (t) => SWEEP.x0 + SWEEP.v * (t - SWEEP.t0);
  const ecgShape = (u) => 0.1 * gauss(u, -0.16, 0.035) - 0.14 * gauss(u, -0.035, 0.012) + gauss(u, 0, 0.014)
    - 0.3 * gauss(u, 0.03, 0.012) + 0.26 * gauss(u, 0.26, 0.06);
  const ecgY = [];
  let ecgGrad = null;
  const buildEcg = () => {
    let d = '';
    for (let x = 0, i = 0; x <= 1920; x += 1.5, i++) {
      const tau = SWEEP.t0 + (x - SWEEP.x0) / SWEEP.v;
      let v = 0;
      for (const b of INTRO_BEATS) v += ecgShape(tau - b);
      const y = SWEEP.y0 - v * SWEEP.amp;
      ecgY.push(y);
      d += `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(2)}`;
    }
    el.ecgPath.setAttribute('d', d);
    const NS = 'http://www.w3.org/2000/svg';
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<linearGradient id="ecgGrad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1920" y2="0">'
      + '<stop offset="0" stop-color="#7f9cff" stop-opacity="0"/><stop offset=".7" stop-color="#93adff" stop-opacity=".5"/>'
      + '<stop offset="1" stop-color="#ffffff" stop-opacity="1"/></linearGradient>';
    el.ecg.prepend(defs);
    el.ecgPath.style.stroke = 'url(#ecgGrad)';
    ecgGrad = defs.firstChild;
  };
  const ecgAt = (x) => ecgY[clamp(Math.round(x / 1.5), 0, ecgY.length - 1)];

  let titleL1 = [], titleL2 = [], endChars = [];

  /* ------------------------------------------------------------------ kinetic type */
  const buildType = () => {
    for (const ev of TYPE) {
      const n = document.createElement('div');
      n.className = `w ${ev.kind}`;
      n.textContent = ev.text;
      n.style.fontSize = `${ev.size}px`;
      el.type.appendChild(n);
      ev.node = n;
    }
  };
  const measureType = () => {
    for (const ev of TYPE) { ev.w = ev.node.offsetWidth; ev.h = ev.node.offsetHeight; }
  };
  const drawType = (t) => {
    let bg = 0;
    for (const ev of TYPE) {
      const on = t >= ev.t - EPS && t < ev.t + ev.d - EPS;
      show(ev.node, on);
      if (!on) { css(ev.node, 'opacity', '0'); continue; }
      const u = t - ev.t;
      const { s, x } = typeState(ev, t);
      const y = ev.y || 540;
      let o = 1; // words land on the beat at full strength (scale and blur do the entrance)
      let blur = (1 - E.out4(seg(u, 0, 0.18))) * (ev.bg ? 10 : 6);
      if (ev.kind === 'outline' && ev.drift) {
        // programs: the word wipes in from the left and dissolves as the next one lands
        o = seg(u, 0, 0.08) * (1 - seg(u, ev.d - 0.14, ev.d));
        const wipe = E.out4(seg(u, 0, 0.32));
        css(ev.node, 'clipPath', `inset(-20% ${f2((1 - wipe) * 100)}% -20% 0)`);
      }
      css(ev.node, 'opacity', f3(o));
      css(ev.node, 'filter', blur > 0.05 ? `blur(${f2(blur)}px)` : 'none');
      css(ev.node, 'transform', `translate3d(${f2(x - ev.w / 2)}px, ${f2(y - ev.h / 2)}px, 0) scale(${f3(s)})`);
      if (ev.bg) bg = 1;
    }
    css(el.typeBg, 'opacity', bg ? '1' : '0');
  };

  /* ------------------------------------------------------------------ text windows */
  let curWin = null;
  // centre of the widest filled run of a glyph on one row: the middle of a letter's stem,
  // which is where the camera flies through (rendered, so it matches the real font)
  const stemCentre = (ch, size, rise) => {
    const cv = document.createElement('canvas');
    cv.width = Math.ceil(size * 1.4);
    cv.height = Math.ceil(size * 1.4);
    const g = cv.getContext('2d');
    g.font = `800 ${size}px Outfit`;
    g.fillStyle = '#fff';
    const base = Math.round(size * 1.15);
    g.fillText(ch, 0, base);
    const row = g.getImageData(0, Math.round(base - rise), cv.width, 1).data;
    let best = [0, 0], from = -1;
    for (let x = 0; x <= cv.width; x++) {
      const on = x < cv.width && row[x * 4 + 3] > 128;
      if (on && from < 0) from = x;
      if (!on && from >= 0) { if (x - from > best[1] - best[0]) best = [from, x]; from = -1; }
    }
    return { x: (best[0] + best[1]) / 2, width: best[1] - best[0] };
  };
  const setupWindow = (w) => {
    for (const n of [el.winHole, el.winLine, el.winSolid]) {
      n.textContent = w.text;
      n.setAttribute('font-size', w.size);
      n.setAttribute('y', w.base);
      n.setAttribute('letter-spacing', `${-0.03 * w.size}`);
    }
    if (!w.fx) {
      const ext = el.winSolid.getExtentOfChar(w.focus.ch);
      const rise = 0.7 * w.size * (1 - w.focus.fy);
      const stem = stemCentre(w.text[w.focus.ch], w.size, rise);
      w.fx = ext.x + stem.x;
      w.fy = w.base - rise;
      w.stem = stem.width;
    }
  };
  const drawWindow = (t) => {
    const w = WINDOWS.find((q) => t >= q.a - EPS && t < q.zoomEnd - EPS) || null;
    if (w !== curWin) {
      curWin = w;
      if (w) setupWindow(w);
      [el.winHoleG, el.winLineG, el.winSolidG].forEach((n) => cache.delete(n));
    }
    show(el.win, !!w);
    if (!w) return;
    const s = winScale(w, t);
    const tf = `translate(${f2(w.fx)} ${f2(w.fy)}) scale(${(s).toFixed(4)}) translate(${f2(-w.fx)} ${f2(-w.fy)})`;
    attr(el.winHoleG, 'transform', tf);
    attr(el.winLineG, 'transform', tf);
    attr(el.winSolidG, 'transform', tf);
    // solid white first (when it has a solid phase), then the letters open onto the site
    const solid = w.solidTo > w.a ? 1 - E.io(seg(t, w.solidTo, w.solidTo + 0.14)) : 0;
    css(el.winSolid, 'opacity', f3(solid));
    css(el.winLine, 'opacity', f3((1 - solid) * (1 - seg(t, w.zoomAt, w.zoomAt + 0.2))));
    attr(el.winLine, 'stroke-width', f2(2 / s));
    // a blur on the slam-in
    const kin = E.out4(seg(t, w.a, w.a + 0.18));
    css(el.win, 'filter', kin < 0.995 ? `blur(${f2((1 - kin) * 8)}px)` : 'none');
  };

  /* ------------------------------------------------------------------ subtitles */
  const subPhrases = [];
  const buildSubs = () => {
    for (const v of VO) {
      if (!v.subs) continue;
      const words = v.text.split(/\s+/);
      const weights = words.map((w) => 1.2 + w.replace(/[^a-z]/gi, '').length * 0.32);
      const pauses = words.map((w) => (/\.\.\.$/.test(w) ? 0.42 : /[.!?]$/.test(w) ? 0.26 : /,$/.test(w) ? 0.12 : 0));
      const pauseSum = pauses.reduce((s, p) => s + p, 0) - pauses[pauses.length - 1];
      const wSum = weights.reduce((s, w) => s + w, 0);
      const speak = Math.max(0.3, v.d - pauseSum - 0.1);
      let t = v.t + 0.05;
      const timed = words.map((w, i) => {
        const start = t;
        t += (weights[i] / wSum) * speak + (i < words.length - 1 ? pauses[i] : 0);
        return { w, start };
      });
      subPhrases.push({ words: timed, vo: v, a: timed[0].start - 0.08, b: v.t + v.d + 0.35 });
    }
    // a following line in the same scene replaces the previous one
    subPhrases.forEach((p, i) => { const n = subPhrases[i + 1]; if (n && n.a < p.b) p.b = n.a; });
  };
  let subCur = null;
  let subSpans = [];
  const drawSubs = (t) => {
    const p = subPhrases.find((q) => t >= q.a && t < q.b) || null;
    if (p !== subCur) {
      subCur = p;
      el.subs.textContent = '';
      subSpans = [];
      if (p) {
        p.words.forEach((tw, i) => {
          const s = document.createElement('span');
          s.className = 'wd';
          s.textContent = (i ? ' ' : '') + tw.w;
          el.subs.appendChild(s);
          subSpans.push(s);
        });
      }
      cache.delete(el.subs);
    }
    if (!p) { css(el.subs, 'opacity', '0'); return; }
    const o = Math.min(seg(t, p.a, p.a + 0.16), 1 - seg(t, p.b - 0.14, p.b));
    css(el.subs, 'opacity', f3(o));
    css(el.subs, 'transform', `translateY(${f2((1 - E.out(seg(t, p.a, p.a + 0.3))) * 10)}px)`);
    p.words.forEach((tw, i) => {
      const k = E.out(seg(t, tw.start - 0.04, tw.start + 0.2));
      const s = subSpans[i];
      s.style.opacity = f3(0.32 + 0.68 * k);
      s.style.transform = `translateY(${f2((1 - k) * 4)}px)`;
    });
  };

  /* ------------------------------------------------------------------ chapter caption */
  let capCur = null;
  const drawCaption = (t) => {
    const c = CHAPTERS.find((q) => t >= q.a - 0.01 && t < q.b + 0.6) || null;
    if (c !== capCur) {
      capCur = c;
      if (c) { el.capNum.textContent = c.num; el.capTxt.textContent = c.txt; }
    }
    if (!c) { css(el.caption, 'opacity', '0'); css(el.capScrim, 'opacity', '0'); return; }
    const kin = E.out4(seg(t, c.a, c.a + 0.6));
    const kout = E.in2(seg(t, c.b, c.b + 0.45));
    css(el.caption, 'opacity', f3(kin * (1 - kout)));
    css(el.capScrim, 'opacity', f3(kin * (1 - kout)));
    css(el.caption, 'transform', `translateX(${f2((1 - kin) * -26 + kout * -14)}px)`);
    css(el.capLine, 'transform', `scaleX(${f3(E.out4(seg(t, c.a + 0.1, c.a + 0.8)) * (1 - kout))})`);
    css(el.capTxt, 'letterSpacing', `${(0.42 - 0.16 * kin).toFixed(3)}em`);
  };

  /* ================================================================== FRAME */
  const draw = (t, f) => {
    /* the whole picture */
    const w = world(t);
    css(el.world, 'transform', `translate3d(${f2(w.sx)}px, ${f2(w.sy)}px, 0) scale(${w.s.toFixed(4)})`);

    /* the desktop screen */
    const c = camera(t);
    const hidden = inSpans(HIDDEN, t);
    const recede = t < 46 ? 1 - E.in2(seg(t, 37.9, 38.3)) : 1;
    show(el.screen, !hidden);
    css(el.screen, 'opacity', f3(hidden ? 0 : recede));
    if (!hidden) {
      css(el.screen, 'transformOrigin', `${f2(c.fx)}px ${f2(c.fy)}px`);
      const rot = c.d3 > 0.0005 ? ` rotateX(${f3(c.rx)}deg) rotateY(${f3(c.ry)}deg) rotateZ(${f3(c.rz)}deg)` : '';
      css(el.screen, 'transform', `translate3d(${f2(960 - c.fx)}px, ${f2(540 - c.fy)}px, 0)${rot} scale(${(c.s).toFixed(4)})`);
      const tilt = Math.abs(c.ry) + Math.abs(c.rx) * 0.6;
      css(el.glare, 'opacity', f3(clamp((tilt - 2) / 12, 0, 1) * 0.9));
      css(el.glare, 'transform', `translateX(${f2(c.ry * 34 + c.rx * 10)}px)`);
      // the screen darkens as it recedes and as it falls into the end card
      css(el.shade, 'opacity', f3(Math.max(t < 46 ? 0.6 * E.in2(seg(t, 37.7, 38.3)) : 0, E.in2(seg(t, 73.75, 74.0)) * 0.6)));
    }

    /* the phones */
    const phonesOn = inSpans(PHONES_ON, t);
    show(el.phones, phonesOn);
    if (phonesOn) {
      const { g, ph } = rig(t);
      css(el.rig, 'transform', `translate3d(${f2(g.x)}px, ${f2(g.y)}px, ${f2(g.z)}px) rotateX(${f3(g.rx)}deg) rotateY(${f3(g.ry)}deg) scale(${f3(g.s)})`);
      ph.forEach((p, i) => {
        css(el.phone[i], 'transform', `translate3d(${f2(p.x)}px, ${f2(p.y)}px, ${f2(p.z)}px) rotateX(${f3(p.rx)}deg) rotateY(${f3(p.ry)}deg)`);
        css(el.phoneDim[i], 'opacity', f3(p.dim));
        css(el.phone[i], 'filter', p.blur > 0.05 ? `blur(${f2(p.blur)}px)` : 'none');
        // a light sweep across the glass on every bar
        const bar = Math.floor((t - T0) / 2 + EPS);
        const u = seg(t - (T0 + bar * 2), 0, 0.9);
        css(el.phoneGloss[i], 'backgroundPosition', `${f2(130 - E.io(u) * 160 + i * 6)}% 0`);
      });
    }

    /* backdrop parallax */
    const px = (960 - c.fx) * 0.05 + Math.sin(t * 0.11) * 40;
    const py = (540 - c.fy) * 0.04 + Math.cos(t * 0.09) * 26;
    const pump = INTRO_BEATS.reduce((m, b) => Math.max(m, decay(t, b, 0.18)), 0);
    css(el.bokeh, 'transform', `translate3d(${f2(px - c.ry * 5)}px, ${f2(py + c.rx * 5)}px, 0) scale(${f3(1 + (c.s - 1) * 0.06 + pump * 0.03)})`);
    css(el.bokeh, 'opacity', f3(t < T0 ? 0.35 + 0.35 * seg(t, 0, 8) + 0.4 * pump : 0.9));
    css(el.floor, 'opacity', f3(0.6 + 0.4 * clamp(1 - c.s, 0, 1) * 2));

    /* depth of field on macro shots */
    const dofAmt = hidden ? 0 : clamp((c.s - 1.55) / 0.5, 0, 1) * 0.95;
    css(el.dof, 'opacity', f3(dofAmt));
    css(el.dof, '--dc', `${dofCentre(t)}%`);
    show(el.dof, dofAmt > 0.01);

    /* light */
    const wide = clamp((1.02 - c.s) / 0.15, 0, 1);
    css(el.leak1, 'transform', `translate3d(${f2(-500 + Math.sin(t * 0.13) * 520 + t * 6)}px, ${f2(-420 + Math.cos(t * 0.17) * 160)}px, 0)`);
    css(el.leak2, 'transform', `translate3d(${f2(1300 + Math.cos(t * 0.11) * 420)}px, ${f2(560 + Math.sin(t * 0.15) * 160)}px, 0)`);
    let flash = 0;
    for (const h of HITS) if (h.flash && t >= h.t - 0.04) flash = Math.max(flash, h.flash * (t < h.t ? seg(t, h.t - 0.04, h.t) : Math.exp(-(t - h.t) / 0.2)));
    for (const s of STROBE) flash = Math.max(flash, 0.32 * decay(t, s, 0.045));
    const leakBase = t < T0 ? 0 : 0.18 + wide * 0.3;
    const endFade = 1 - seg(t, 74.0, 75.0);
    css(el.leak1, 'opacity', f3(clamp(leakBase + flash * 0.6, 0, 1) * endFade));
    css(el.leak2, 'opacity', f3(clamp(leakBase * 0.8 + flash * 0.4, 0, 1) * endFade));
    css(el.flash, 'opacity', f3(flash));
    let streak = 0;
    for (const h of HITS) if (h.streak && t >= h.t - 0.06) streak = Math.max(streak, h.streak * (t < h.t ? seg(t, h.t - 0.06, h.t) : Math.exp(-(t - h.t) / 0.32)));
    css(el.flare, 'opacity', f3(streak));
    css(el.flare, 'transform', `scaleX(${f3(0.4 + streak * 0.8)})`);
    css(el.flareCore, 'opacity', f3(streak * 0.8));
    css(el.flareCore, 'transform', `scale(${f3(0.5 + streak * 0.7)})`);

    /* intro: the monitor sweep, the heart rate, the words */
    const introOn = t < 9.0;
    show(el.intro, introOn);
    if (introOn) {
      const hx = sweepX(t);
      css(el.ecg, 'clipPath', `inset(-40px ${f2(clamp(1920 - hx, 0, 1960))}px -40px 0)`);
      attr(ecgGrad, 'x1', f2(hx - 1150));
      attr(ecgGrad, 'x2', f2(hx));
      const bi = beatIndex(INTRO_BEATS, t);
      const beat = bi >= 0 ? decay(t, INTRO_BEATS[bi], 0.16) : 0;
      css(el.ecgPath, 'strokeWidth', f2(3.2 + beat * 2));
      const words = t >= 4.85 ? 0.38 : 1;
      css(el.ecg, 'opacity', f3(seg(t, 0.4, 0.9) * words * (1 - seg(t, 8.8, 9.0))));
      const onScreen = hx > -10 && hx < 1930;
      css(el.ecgHead, 'opacity', onScreen ? f3(seg(t, 0.75, 1.0) * (0.85 + 0.15 * beat) * (t >= 4.85 ? 0.6 : 1)) : '0');
      css(el.ecgHead, 'transform', `translate3d(${f2(hx)}px, ${f2(ecgAt(hx))}px, 0) scale(${f3(1 + beat * 0.6)})`);
      // heart rate: 54 at rest → 120
      const bpm = bi >= 0 ? bpmOf(INTRO_BEATS, bi, 54) : 54;
      if (el.bpmVal.textContent !== String(bpm)) { el.bpmVal.textContent = bpm; el.bpmBig.textContent = bpm; }
      css(el.bpmRead, 'opacity', f3(seg(t, 0.9, 1.4) * (1 - seg(t, 8.7, 9.0))));
      css(el.bpmRead, 'transform', `scale(${f3(1 + beat * 0.08)})`);
      css(el.bpmBig, 'opacity', f3(seg(t, 1.0, 2.0) * (1 - seg(t, 8.7, 9.0)) * (0.8 + 0.2 * beat)));
      css(el.bpmBig, 'transform', `scale(${f3(1 + beat * 0.03 + t * 0.004)})`);
      // the title
      const titleChars = (chars, t0) => chars.forEach((ch, i) => {
        const k = E.out5(seg(t, t0 + i * 0.032, t0 + i * 0.032 + 0.85));
        const ko = E.in3(seg(t, 4.35 + i * 0.01, 4.85 + i * 0.01));
        ch.style.opacity = f3(k * (1 - ko));
        ch.style.transform = `translate3d(0, ${f2((1 - k) * 46 - ko * 18)}px, 0)`;
        ch.style.filter = `blur(${f2((1 - k) * 14 + ko * 10)}px)`;
      });
      if (t < 5) {
        titleChars(titleL1, 1.22);
        titleChars(titleL2, 2.36);
      }
      show(el.introTitle, t < 4.9);
      css(el.introTitle, 'transform', `scale(${f3(1 + t * 0.006)})`);
    }

    drawType(t);
    drawWindow(t);

    /* end card */
    const endOn = t >= 73.95;
    show(el.end, endOn);
    if (endOn) {
      const bi = beatIndex(END_BEATS, t);
      const pulse = bi >= 0 ? decay(t, END_BEATS[bi], 0.16) : 0;
      const glowPulse = bi >= 0 ? decay(t, END_BEATS[bi], 0.3) : 0;
      css(el.endGlow, 'opacity', f3(E.out(seg(t, 74.0, 75.4)) * (0.8 + 0.2 * glowPulse)));
      css(el.endGlow, 'transform', `scale(${f3(0.7 + 0.3 * E.out(seg(t, 74.0, 76.2)))})`);
      const km = E.back(seg(t, 74.2, 74.9));
      css(el.endMark, 'opacity', f3(seg(t, 74.2, 74.45)));
      css(el.endMark, 'transform', `scale(${f3((0.4 + 0.6 * km) * (1 + pulse * 0.06))}) rotate(${f2((1 - km) * -18)}deg)`);
      endChars.forEach((ch, i) => {
        const k = E.out5(seg(t, 74.45 + i * 0.045, 75.35 + i * 0.045));
        ch.style.transform = `translate3d(0, ${f2((1 - k) * 110)}%, 0)`;
        ch.style.opacity = f3(seg(t, 74.45 + i * 0.045, 74.75 + i * 0.045));
      });
      const kt = E.out4(seg(t, 76.1, 76.95));
      css(el.endTag, 'opacity', f3(kt));
      css(el.endTag, 'transform', `translateY(${f2((1 - kt) * 18)}px)`);
      css(el.endTag, 'filter', `blur(${f2((1 - kt) * 8)}px)`);
      const kd = E.io(seg(t, 74.9, 76.6));
      css(el.endPath, 'strokeDasharray', '1 1');
      css(el.endPath, 'strokeDashoffset', f3(1 - kd));
      css(el.endPath, 'strokeWidth', f2(2.6 + pulse * 1.4));
      css(el.endPath, 'filter', `drop-shadow(0 0 ${f2(8 + pulse * 10)}px rgba(93, 255, 58, ${f3(0.75 + pulse * 0.25)}))`);
      const kb = E.out4(seg(t, 76.6, 77.3));
      css(el.endBpm, 'opacity', f3(kb * 0.95));
      css(el.endBpm, 'transform', `translateY(${f2((1 - kb) * 10)}px) scale(${f3(1 + pulse * 0.05)})`);
      const bpm = bi >= 0 ? bpmOf(END_BEATS, bi, 120) : 120;
      if (el.endBpmVal.textContent !== String(bpm)) el.endBpmVal.textContent = bpm;
      const ke = E.out4(seg(t, 77.6, 78.5));
      css(el.endKick, 'opacity', f3(ke * 0.95));
      css(el.endKick, 'letterSpacing', `${(0.5 - 0.18 * ke).toFixed(3)}em`);
      css(el.end, 'transform', `scale(${f3(1.05 - 0.05 * E.out(seg(t, 74.0, 82)))})`);
    }

    /* letterbox: closed for the intro, snaps open on the drop, returns for the end */
    const barH = 132 * Math.max(t < T0 ? 1 : 0, E.io(seg(t, 74.3, 75.6)));
    css(el.barTop, 'height', `${f2(barH)}px`);
    css(el.barBot, 'height', `${f2(barH)}px`);

    drawCaption(t);
    drawSubs(t);

    /* grain */
    const plate = Math.floor(f / 2) % grainPlates.length;
    if (plate !== lastPlate) { el.grain.getContext('2d').putImageData(grainPlates[plate], 0, 0); lastPlate = plate; }

    /* fades */
    css(el.fade, 'opacity', f3(Math.max(1 - E.sine(seg(t, 0, 0.6)), E.in2(seg(t, 80.9, 82)))));
  };

  /* ================================================================== API */
  let cur = { f: -1, k: 0, n: 1 };
  const telemetry = { beats: [], gauge: [] };
  let lastCycles = 0;
  let lastGauge = '';
  let gaugeEl = null;
  const record = (t) => {
    const cyc = siteFP.heart.cycles;
    if (Math.floor(cyc) > Math.floor(lastCycles)) telemetry.beats.push(+t.toFixed(4));
    lastCycles = cyc;
    if (!gaugeEl) gaugeEl = siteWin.document.querySelector('.tracker .js-gauge-val');
    const g = gaugeEl ? gaugeEl.textContent : '';
    if (g !== lastGauge) { telemetry.gauge.push([+t.toFixed(4), +g || 0]); lastGauge = g; }
  };

  const renderSample = (f, k = 0) => {
    const n = samples(f);
    const ok = (f === cur.f && k === cur.k + 1) || (f === cur.f + 1 && k === 0 && cur.k === cur.n - 1);
    if (!ok) throw new Error(`samples must be rendered in order (got ${f}/${k}, after ${cur.f}/${cur.k})`);
    if (k >= n) throw new Error(`frame ${f} has ${n} samples`);
    cur = { f, k, n };
    const t = (f + (SHUTTER * k) / n) / FPS;
    if (t >= SITE_START - EPS) {
      driveSite(t);
      const ms = (t - SITE_START) * 1000;
      if (ms - lastSiteMs > 1e-6) siteVT.advance(ms - lastSiteMs);
      lastSiteMs = ms;
      record(t);
    }
    drivePhones(t);
    draw(t, f);
    lastT = t;
    return t;
  };
  const renderFrame = (f) => { const n = samples(f); let t = 0; for (let k = 0; k < n; k++) t = renderSample(f, k); return t; };

  const CUES = () => ({
    fps: FPS, duration: DURATION, frames: FRAMES, siteStart: SITE_START, t0: T0, bpm: 120,
    vo: VO.map(({ id, t, d }) => ({ id, t, d })),
    introBeats: INTRO_BEATS, endBeats: END_BEATS,
    clicks: CLICKS.map((c) => ({ t: c.t, what: c.what })),
    hovers: pointerKeys.filter((k) => k.p.y === 48 && k.e).map((k) => k.t),
    typing: TYPING.map(({ t0, t1, text }) => ({ t0, t1, n: text.length })),
    hits: HITS.map((h) => ({ t: h.t, flash: h.flash || 0, shake: h.shake || 0 })),
    strobe: STROBE,
    type: TYPE.map(({ t, d, text, bg }) => ({ t, d, text, bg: !!bg })),
    windows: WINDOWS.map(({ a, zoomAt, zoomEnd, text }) => ({ a, zoomAt, zoomEnd, text })),
    camera: camKeys.map((k) => ({ t: k.t, s: k.s, e: k.e || 'io', cut: !!k.cut })),
    scroll: scrollKeys.map((k) => ({ t: k.t, y: Math.round(k.y), cut: !!k.cut })),
    siteBeats: telemetry.beats,
    gauge: telemetry.gauge,
    // camera speed at 30 Hz (pixels per half frame), for whooshes that follow the real moves
    motion: Array.from({ length: Math.round(DURATION * 30) }, (_, i) => Math.round(motionAt(i / 30 + 1 / 240, true))),
    renderedTo: cur.f,
  });

  // debugging aid: ?off=dof,leaks,grain,... hides layers to compare renders
  const OFF = new Set((new URLSearchParams(location.search).get('off') || '').split(',').filter(Boolean));
  const OFF_SEL = { dof: '#dof', leaks: '#leaks', grain: '#grain', glare: '#glare', vignette: '#vignette', shade: '#screenShade', flare: '#flare', subs: '#subs' };
  OFF.forEach((k) => { if (OFF_SEL[k]) document.querySelector(OFF_SEL[k]).style.display = 'none'; });

  const frameReady = (iframe) => new Promise((res) => {
    const ok = () => iframe.contentWindow && iframe.contentWindow.FP;
    if (iframe.contentDocument && iframe.contentDocument.readyState === 'complete' && ok()) res();
    else iframe.addEventListener('load', res, { once: true });
  });

  const ready = (async () => {
    titleL1 = splitChars(el.introTitle.querySelector('.l1'));
    titleL2 = splitChars(el.introTitle.querySelector('.l2'));
    endChars = splitChars(el.endWord);
    buildEcg();
    buildSubs();
    buildType();
    drawBokeh();
    bakeGrain();
    await Promise.all([el.site, ...el.phoneFrame].map(frameReady));
    siteWin = el.site.contentWindow;
    siteFP = siteWin.FP;
    siteVT = siteWin.__vt;
    phoneWin = el.phoneFrame.map((f) => f.contentWindow);
    phoneFP = phoneWin.map((w) => w.FP);
    phoneVT = phoneWin.map((w) => w.__vt);
    if (!siteVT || phoneVT.some((v) => !v)) throw new Error('virtual time is not injected into the site frames');
    await Promise.all([siteFP.ready, ...phoneFP.map((p) => p.ready)]);
    if (document.fonts) await document.fonts.ready;
    measureType();
    const top = (s) => siteFP.top(s);
    const h = (s) => { const r = siteFP.rect(s); return r ? r.height : 0; };
    A = {
      health: top('#health'), panel: top('.health__panel'), tracker: top('#tracker'), trackerH: h('#tracker'),
      app: top('#app'), programs: top('#programs'), programsH: h('#programs'),
      features: top('#features'), numbers: top('.numbers'), mtext: top('.manifesto__text'), join: top('#join'),
    };
    A.progDist = A.programsH - 1080;
    buildScroll();
    // the phones: let their entrance animations finish, then park them where their scene starts
    const pTop = (s) => phoneFP[0].top(s);
    phoneAnchors = { health: pTop('#health'), tracker: pTop('#tracker'), app: pTop('#app'), programs: pTop('#programs') };
    for (let i = 0; i < 3; i++) {
      for (let s = 0; s < 240; s++) phoneVT[i].advance(1000 / 60);
      phoneFP[i].jump(phoneScrollAt(i, 0));
      for (let s = 0; s < 90; s++) phoneVT[i].advance(1000 / 60);
    }
    WINDOWS.forEach(setupWindow);
    draw(0, 0);
    return { frames: FRAMES, fps: FPS, anchors: A, phoneAnchors };
  })();

  window.director = {
    ready, renderSample, renderFrame, samples, cues: CUES, FRAMES, FPS, camera, motionAt,
    get anchors() { return A; },
  };
})();
