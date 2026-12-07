/*
 * FitPulse — film director.
 *
 * Hosts the live website inside a virtual camera rig and drives it frame by frame.
 * render.js injects vtime.js (virtual clock) into every frame, then calls
 * window.renderFrame(0), renderFrame(1), … and captures the viewport after each one.
 * Everything here is a pure function of time, and the site itself only moves when its
 * virtual clock is advanced, so any worker that replays frames 0..n gets the same pixels.
 */
(() => {
  'use strict';

  const FPS = 60;
  const DURATION = 84;
  const FRAMES = Math.round(DURATION * FPS);
  const SITE_START = 6.9; // the site's own loader begins here (its reveal lands on bar 4 = 9.6 s)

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
    out: (k) => 1 - (1 - k) ** 3,
    out4: (k) => 1 - (1 - k) ** 4,
    out5: (k) => 1 - (1 - k) ** 5,
    expo: (k) => (k >= 1 ? 1 : 1 - 2 ** (-10 * k)),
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

  /* ------------------------------------------------------------------ dom */
  const $ = (s) => document.querySelector(s);
  const el = {
    screen: $('#screen'), site: $('#site'), shade: $('#screenShade'), glare: $('#glare'),
    bokeh: $('#bokeh'), floor: $('#floorGlow'), dof: $('#dof'),
    leak1: $('#leak1'), leak2: $('#leak2'), flare: $('#flare'), flareCore: $('#flareCore'), flash: $('#flash'),
    cold: $('#cold'), coldTitle: $('#coldTitle'), coldPath: $('#coldPath'), coldSvg: $('#coldEcg'), coldHead: $('#coldHead'),
    caption: $('#caption'), capScrim: $('#capScrim'), capNum: $('#caption .num'), capLine: $('#caption .line'), capTxt: $('#caption .txt'),
    subs: $('#subs .box'),
    end: $('#end'), endGlow: $('#endGlow'), endMark: $('#endMark'), endWord: $('#endWord'), endTag: $('#endTag'),
    endPath: $('#endPath'), endKick: $('#endKick'),
    barTop: $('#bars i:first-child'), barBot: $('#bars i:last-child'),
    grain: $('#grain'), fade: $('#fade'),
  };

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

  /* ------------------------------------------------------------------ timeline data */
  // Voice-over: start time + text (durations measured from the rendered WAVs)
  const VO = [
    { id: 'vo01', t: 1.15, d: 2.075, text: 'Every heartbeat... tells a story.' },
    { id: 'vo02', t: 7.2, d: 4.318, text: 'This is FitPulse. A fitness experience, designed to move with you.' },
    { id: 'vo03', t: 12.9, d: 4.655, text: 'Fuel your fitness journey, with a dynamic app built for a healthier lifestyle.' },
    { id: 'vo04', t: 19.9, d: 7.259, text: 'Meet the Pulse Island. A navigation that breathes. It listens to your scroll, and beats faster, the harder you move.' },
    { id: 'vo05', t: 31.5, d: 5.919, text: 'Your health, at a glance. Weekly stats, active tasks, streaks and goals. All in one place.' },
    { id: 'vo06', t: 39.0, d: 6.037, text: 'Track every run in real time. Duration, distance and progress, powered by smart tracking.' },
    { id: 'vo07', t: 49.1, d: 1.89, text: 'Three screens. One rhythm.' },
    { id: 'vo08', t: 56.2, d: 5.292, text: 'Boxing. Running. Strength. Recovery. Whatever your fight, FitPulse keeps the pace.' },
    { id: 'vo09', t: 73.2, d: 2.028, text: 'Sign in... for fitness success.' },
    { id: 'vo10', t: 77.5, d: 1.771, text: 'FitPulse. Feel the pulse.' },
  ];

  const CHAPTERS = [
    { a: 10.8, b: 15.2, num: '00', txt: 'The experience' },
    { a: 19.7, b: 24.0, num: '01', txt: 'Pulse Island' },
    { a: 31.4, b: 35.6, num: '02', txt: 'Health at a glance' },
    { a: 38.9, b: 41.6, num: '03', txt: 'Real-time tracking' },
    { a: 48.7, b: 52.0, num: '04', txt: 'Three screens' },
    { a: 55.9, b: 60.4, num: '05', txt: 'Programs' },
    { a: 65.1, b: 68.4, num: '06', txt: 'Features' },
    { a: 72.5, b: 75.8, num: '07', txt: 'Join FitPulse' },
  ];


  // heartbeats drawn by the cold-open ECG (R peaks) and by the end card line
  const HEARTBEATS = [1.0, 2.2, 3.4, 4.6, 5.8];
  const END_BEATS = [78.86, 80.06, 81.26, 82.46, 83.66];
  // big musical hits: camera punches and light flashes ride on these
  const HITS = [
    { t: 9.6, punch: 0.022, flash: 0.32 },
    { t: 31.2, punch: 0.0, flash: 0.0 },
    { t: 48.0, punch: 0.016, flash: 0.14 },
    { t: 55.2, punch: 0.012, flash: 0.1 },
    { t: 76.8, punch: 0.0, flash: 0.95 },
  ];

  /* ------------------------------------------------------------------ tracks
     Keys carry the easing used to ARRIVE at them. */

  let A = null; // section anchors (scroll positions), measured once the site is ready

  // ---- scroll (site scrollY). FREE hands control to the site itself (menu link navigation).
  const FREE = 'free';
  const CURRENT = 'current';
  let scrollKeys = [];
  const buildScroll = () => {
    const tr = A.trackerH - 1080;
    const ap = A.appH - 1080;
    const pg = A.programsH - 1080;
    scrollKeys = [
      { t: 0, y: 0 },
      { t: 19.0, y: 0 },
      { t: 20.4, y: 760, e: 'io' },
      { t: 24.1, y: 880, e: 'sine' },
      { t: 26.8, y: A.health + 1150, e: 'io4' }, // the burst: heart rate climbs
      { t: 29.2, y: A.health + 1150 },
      { t: 29.2, y: FREE }, // menu link click → the site's own eased scroll to #health
      { t: 30.6, y: CURRENT },
      { t: 33.6, y: A.panel - 120, e: 'io' },
      { t: 37.6, y: A.panel - 70, e: 'sine' },
      { t: 38.7, y: A.tracker, e: 'io' },
      { t: 46.0, y: A.tracker + 0.75 * tr, e: 'io2' },
      { t: 46.4, y: A.tracker + 0.79 * tr, e: 'out' },
      { t: 50.8, y: A.app + 0.56 * ap, e: 'io' },
      { t: 54.3, y: A.app + ap, e: 'sine' },
      { t: 55.6, y: A.programs, e: 'io' },
      { t: 63.4, y: A.programs + pg, e: 'io2' },
      { t: 64.9, y: A.features + 40, e: 'io' },
      { t: 67.6, y: A.mtext - 860, e: 'io2' },
      { t: 71.2, y: A.mtext - 400, e: 'io2' },
      { t: 72.5, y: A.join, e: 'io' },
      { t: DURATION, y: A.join },
    ];
  };

  // ---- pointer. Plain points are viewport coords (the mouse stays put while the page scrolls);
  // D(x, y) points are document coords, so the pointer rides along with the content under it.
  // Targets were measured from the live layout at 1920×1080 (see film/README.md).
  const D = (x, y) => ({ x, y, doc: true });
  const LINKS = [690, 774, 864, 934, 1011, 1103]; // island links when expanded (y = 48)
  const pointerKeys = [
    { t: 12.3, p: { x: 1580, y: 1020 } },
    { t: 14.3, p: { x: 1330, y: 570 }, e: 'io' },
    { t: 15.4, p: { x: 1170, y: 330 }, e: 'io' },
    { t: 16.7, p: { x: 380, y: 791 }, e: 'io' }, // hero "Sign up"
    { t: 18.3, p: { x: 390, y: 796 }, e: 'sine' },
    { t: 19.5, p: { x: 1240, y: 430 }, e: 'io' },
    { t: 21.0, p: { x: 930, y: 42 }, e: 'io' }, // into the compact island → it opens
    { t: 21.45, p: { x: LINKS[0], y: 48 }, e: 'io' },
    { t: 21.6, p: { x: LINKS[0] + 2, y: 48 } },
    { t: 21.95, p: { x: LINKS[1], y: 48 }, e: 'io' },
    { t: 22.1, p: { x: LINKS[1] + 2, y: 48 } },
    { t: 22.45, p: { x: LINKS[2], y: 48 }, e: 'io' },
    { t: 22.6, p: { x: LINKS[2] + 2, y: 48 } },
    { t: 22.95, p: { x: LINKS[3], y: 48 }, e: 'io' },
    { t: 23.1, p: { x: LINKS[3] + 2, y: 48 } },
    { t: 23.45, p: { x: LINKS[4], y: 48 }, e: 'io' },
    { t: 23.6, p: { x: LINKS[4] + 2, y: 48 } },
    { t: 23.95, p: { x: LINKS[5], y: 48 }, e: 'io' },
    { t: 24.15, p: { x: LINKS[5] + 2, y: 48 } },
    { t: 24.8, p: { x: 1230, y: 400 }, e: 'io' },
    { t: 26.7, p: { x: 1236, y: 404 } },
    { t: 27.45, p: { x: 1092, y: 40 }, e: 'io' }, // burger beside the compact island
    { t: 28.2, p: { x: 1093, y: 41 } },
    { t: 28.85, p: { x: 222, y: 250 }, e: 'io' }, // menu: "My Health"
    { t: 29.2, p: { x: 226, y: 252 }, e: 'sine' },
    { t: 30.9, p: { x: 228, y: 253 } },
    { t: 32.9, p: D(1257, 2173), e: 'io' }, // weekly stats: calories
    { t: 33.9, p: D(1259, 2174) },
    { t: 34.7, p: D(1519, 2152), e: 'io' }, // + add task
    { t: 35.5, p: D(1521, 2154) },
    { t: 36.4, p: D(1561, 2515), e: 'io' }, // view all
    { t: 37.3, p: D(1562, 2516) },
    { t: 38.6, p: { x: 1500, y: 900 }, e: 'io' },
    { t: 47.0, p: { x: 1560, y: 940 }, e: 'sine' },
    { t: 51.5, p: { x: 1240, y: 560 }, e: 'io' },
    { t: 54.3, p: { x: 700, y: 600 }, e: 'sine' },
    { t: 56.6, p: { x: 1180, y: 610 }, e: 'io' },
    { t: 63.4, p: { x: 1000, y: 560 }, e: 'sine' },
    { t: 65.6, p: { x: 1500, y: 700 }, e: 'io' },
    { t: 71.6, p: { x: 1640, y: 860 }, e: 'sine' },
    { t: 73.55, p: D(380, 14702), e: 'io' }, // CTA "Sign up"
    { t: 73.95, p: D(383, 14704) },
    { t: 75.2, p: { x: 1010, y: 640 }, e: 'io' },
    { t: DURATION, p: { x: 1030, y: 650 }, e: 'sine' },
  ];
  // clicks: press at t, release (= click) 90 ms later, wherever the pointer is
  const CLICKS = [
    { t: 27.6, what: 'burger' },
    { t: 29.25, what: 'menu-link' },
    { t: 33.55, what: 'stat' },
    { t: 35.2, what: 'add-task' },
    { t: 36.95, what: 'view-all' },
    { t: 74.0, what: 'signup' },
  ];

  // ---- camera. fx/fy = point of the site that sits at frame centre; s = zoom;
  // rx/ry/rz in degrees; cover (0..1) keeps the screen edges out of frame.
  // d3 (0..1) scales every rotation, hand-held included. Chrome rasterises a 3D-rotated
  // layer at base resolution, so full-frame and macro shots stay flat (d3 = 0) and razor sharp;
  // tilt is reserved for pulled-back shots, where the screen is drawn smaller than 1:1.
  const camKeys = [
    { t: 0, fx: 960, fy: 540, s: 0.5, rx: 18, ry: -26, rz: 3, cover: 0, d3: 1 },
    { t: 5.5 },
    { t: 9.45, fx: 960, fy: 516, s: 1.05, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, e: 'io' },
    { t: 10.6, s: 1.05, e: 'sine' },
    { t: 15.0, fx: 1010, fy: 500, s: 1.15, e: 'sine' },
    { t: 16.6, fx: 760, fy: 640, s: 1.32, e: 'io' },
    { t: 18.5, fx: 740, fy: 650, s: 1.37, e: 'sine' },
    { t: 20.3, fx: 960, fy: 150, s: 2.15, cover: 0, e: 'io4' },
    { t: 20.95, fx: 952, fy: 148, s: 2.2, e: 'sine' },
    { t: 21.7, fx: 900, fy: 165, s: 1.85, e: 'io' },
    { t: 23.8, fx: 1010, fy: 165, s: 1.9, e: 'sine' },
    { t: 25.2, fx: 1000, fy: 140, s: 2.3, e: 'io' },
    { t: 26.7, fx: 1030, fy: 132, s: 2.5, e: 'sine' },
    { t: 27.8, fx: 960, fy: 540, s: 0.9, rx: 4, ry: 9, rz: 0, d3: 1, e: 'io4' },
    { t: 30.5, s: 0.95, rx: 3, ry: 5, e: 'sine' },
    { t: 33.0, fy: 560, s: 0.84, rx: 7, ry: -14, e: 'io' },
    { t: 37.5, s: 0.9, rx: 4, ry: 11, e: 'sine' },
    { t: 38.8, fx: 960, fy: 540, s: 1.05, rx: 0, ry: 0, cover: 1, d3: 0, e: 'io' },
    { t: 39.6, s: 1.06, e: 'sine' },
    { t: 42.4, fx: 1400, fy: 680, s: 1.9, e: 'io' },
    { t: 44.6, fx: 700, fy: 700, s: 1.55, e: 'io' },
    { t: 46.5, fx: 960, fy: 560, s: 0.86, rx: 6, ry: -10, cover: 0, d3: 1, e: 'io' },
    { t: 50.6, fy: 600, s: 0.98, rx: -2, ry: 7, e: 'io' },
    { t: 52.4, fx: 960, fy: 560, s: 1.45, rx: 0, ry: 0, cover: 1, d3: 0, e: 'io' },
    { t: 54.2, fy: 600, s: 0.9, rx: 3, ry: -8, cover: 0, d3: 1, e: 'io' },
    { t: 55.7, fy: 540, s: 0.87, rx: 8, ry: 12, e: 'io' },
    { t: 63.3, s: 0.92, rx: 5, ry: -10, e: 'sine' },
    { t: 64.9, fx: 700, fy: 470, s: 1.3, rx: 0, ry: 0, rz: 0, cover: 1, d3: 0, e: 'io' },
    { t: 66.4, fx: 1220, fy: 600, s: 1.25, e: 'io' },
    { t: 67.6, fx: 960, fy: 880, s: 1.2, cover: 0, e: 'io' },
    { t: 71.2, fx: 960, fy: 480, s: 1.35, cover: 1, e: 'io2' },
    { t: 72.6, fx: 960, fy: 540, s: 1.05, e: 'io' },
    { t: 73.8, fx: 560, fy: 640, s: 1.45, e: 'io' },
    { t: 74.9, fx: 960, fy: 545, s: 1.2, e: 'io' },
    { t: 76.0, fx: 960, fy: 540, s: 1.26, e: 'sine' },
    { t: 76.8, fx: 960, fy: 520, s: 1.75, e: 'in3' },
    { t: DURATION, s: 2.2, e: 'out' },
  ];
  const CAM_CH = ['fx', 'fy', 's', 'rx', 'ry', 'rz', 'cover', 'd3'];
  // carry missing channels forward so every key is complete
  for (let i = 0; i < camKeys.length; i++) {
    for (const c of CAM_CH) if (camKeys[i][c] === undefined) camKeys[i][c] = camKeys[i - 1][c];
  }

  const findSeg = (keys, t) => {
    if (t <= keys[0].t) return [keys[0], keys[0], 0];
    for (let i = 1; i < keys.length; i++) {
      const b = keys[i];
      if (t < b.t) {
        const a = keys[i - 1];
        return [a, b, (E[b.e || 'io'])((t - a.t) / (b.t - a.t)), i];
      }
    }
    const last = keys[keys.length - 1];
    return [last, last, 0];
  };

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
    // punch-ins on the big hits
    for (const h of HITS) if (h.punch && t >= h.t) c.s *= 1 + h.punch * Math.exp(-(t - h.t) / 0.14);
    // keep the frame covered when asked (a tiny margin absorbs the breathing rotation)
    if (c.cover > 0) {
      const s = c.s * 0.985;
      const mx = Math.max(0, 960 * (1 - 1 / s));
      const my = Math.max(0, 540 * (1 - 1 / s));
      c.fx = lerp(c.fx, clamp(c.fx, 960 - mx, 960 + mx), c.cover);
      c.fy = lerp(c.fy, clamp(c.fy, 540 - my, 540 + my), c.cover);
    }
    return c;
  };

  /* ------------------------------------------------------------------ site driving */
  let siteWin = null;
  let siteFP = null;
  let siteVT = null;
  let lastSiteMs = 0;
  let lastT = -1;
  let lastScroll = null;
  let lastPointer = null;
  const memo = new WeakMap();

  const scrollAt = (t) => {
    let i = 1;
    while (i < scrollKeys.length && scrollKeys[i].t <= t) i++;
    const a = scrollKeys[i - 1];
    const b = scrollKeys[Math.min(i, scrollKeys.length - 1)];
    if (a.y === FREE) return null;
    let ya = a.y;
    if (ya === CURRENT) {
      if (!memo.has(a)) memo.set(a, { y: siteWin.scrollY });
      ya = memo.get(a).y;
    }
    if (b === a || b.y === FREE || b.y === CURRENT || t >= b.t) return ya;
    const k = (E[b.e || 'io'])((t - a.t) / (b.t - a.t));
    return lerp(ya, b.y, k);
  };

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

  const driveSite = (t) => {
    // scroll
    const y = scrollAt(t);
    if (y !== null && (lastScroll === null || Math.abs(y - lastScroll) > 0.004)) {
      siteFP.scrollTo(y, true);
      lastScroll = y;
    } else if (y === null) lastScroll = null;
    // pointer
    const p = pointerAt(t);
    if (p && (!lastPointer || Math.abs(p.x - lastPointer.x) + Math.abs(p.y - lastPointer.y) > 0.01)) {
      siteFP.pointer(p.x, p.y);
      lastPointer = p;
    }
    // clicks
    for (const c of CLICKS) {
      if (c.t > lastT && c.t <= t && p) siteFP.press(p.x, p.y);
      const r = c.t + 0.09;
      if (r > lastT && r <= t && p) siteFP.release(p.x, p.y);
    }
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

  /* ------------------------------------------------------------------ cold open */
  const coldEcg = { xs: [], ys: [] };
  const COLD_X0 = -40, COLD_X1 = 1960, COLD_T0 = 0.2, COLD_T1 = 6.2;
  const headX = (t) => lerp(COLD_X0, COLD_X1, (t - COLD_T0) / (COLD_T1 - COLD_T0));
  const buildColdEcg = () => {
    const peaks = HEARTBEATS.map((h) => headX(h));
    const shape = (d) => 0.1 * gauss(d, -70, 14) - 0.14 * gauss(d, -13, 4.5) + gauss(d, 0, 5.5) - 0.3 * gauss(d, 12, 4.5) + 0.24 * gauss(d, 95, 20);
    let d = '';
    for (let x = 0; x <= 1920; x += 2) {
      let v = 0;
      for (const px of peaks) v += shape(x - px);
      const y = 96 - v * 80;
      coldEcg.xs.push(x);
      coldEcg.ys.push(y);
      d += `${x ? 'L' : 'M'}${x} ${y.toFixed(2)}`;
    }
    el.coldPath.setAttribute('d', d);
    el.coldPath.removeAttribute('pathLength');
    const NS = 'http://www.w3.org/2000/svg';
    const defs = document.createElementNS(NS, 'defs');
    defs.innerHTML = '<linearGradient id="coldGrad" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="1920" y2="0">'
      + '<stop offset="0" stop-color="#7f9cff" stop-opacity="0"/><stop offset=".72" stop-color="#93adff" stop-opacity=".55"/>'
      + '<stop offset="1" stop-color="#ffffff" stop-opacity="1"/></linearGradient>';
    el.coldSvg.prepend(defs);
    el.coldPath.style.stroke = 'url(#coldGrad)';
    coldEcg.grad = defs.firstChild;
  };
  const coldY = (x) => {
    const i = clamp(Math.round(x / 2), 0, coldEcg.ys.length - 1);
    return coldEcg.ys[i];
  };

  let coldL1 = [], coldL2 = [], endChars = [];

  /* ------------------------------------------------------------------ subtitles */
  // word timings estimated from text: pauses at punctuation, the rest shared by word length
  const subPhrases = [];
  const buildSubs = () => {
    for (const v of VO) {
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
      // split into sentences
      let cur = [];
      timed.forEach((tw, i) => {
        cur.push(tw);
        if (/[.!?]$/.test(tw.w) || i === timed.length - 1) { subPhrases.push({ words: cur, vo: v }); cur = []; }
      });
    }
    subPhrases.forEach((p, i) => {
      p.a = p.words[0].start - 0.08;
      const next = subPhrases[i + 1];
      const lineEnd = p.vo.t + p.vo.d + 0.35;
      p.b = next && next.vo === p.vo ? next.words[0].start - 0.08 : lineEnd;
    });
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
    const o = Math.min(seg(t, p.a, p.a + 0.18), 1 - seg(t, p.b - 0.16, p.b));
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
    const kin = E.out4(seg(t, c.a, c.a + 0.7));
    const kout = E.in2(seg(t, c.b, c.b + 0.5));
    css(el.caption, 'opacity', f3(kin * (1 - kout)));
    css(el.capScrim, 'opacity', f3(kin * (1 - kout)));
    css(el.caption, 'transform', `translateX(${f2((1 - kin) * -26 + kout * -14)}px)`);
    css(el.capLine, 'transform', `scaleX(${f3(E.out4(seg(t, c.a + 0.1, c.a + 0.9)) * (1 - kout))})`);
    css(el.capTxt, 'letterSpacing', `${(0.42 - 0.16 * kin).toFixed(3)}em`);
  };

  /* ------------------------------------------------------------------ frame */
  const draw = (t, f) => {
    /* camera */
    const c = camera(t);
    const vis = E.sine(seg(t, 5.6, 6.9)) * (1 - seg(t, 77.0, 77.4));
    css(el.screen, 'transformOrigin', `${f2(c.fx)}px ${f2(c.fy)}px`);
    const rot = c.d3 > 0.0005 ? ` rotateX(${f3(c.rx)}deg) rotateY(${f3(c.ry)}deg) rotateZ(${f3(c.rz)}deg)` : '';
    css(el.screen, 'transform', `translate3d(${f2(960 - c.fx)}px, ${f2(540 - c.fy)}px, 0)${rot} scale(${(c.s).toFixed(4)})`);
    css(el.screen, 'opacity', f3(vis));
    css(el.screen, 'visibility', vis > 0.001 ? 'visible' : 'hidden');
    const shade = Math.max(0.6 * (1 - E.sine(seg(t, 6.6, 8.6))), E.in2(seg(t, 76.75, 77.2)));
    css(el.shade, 'opacity', f3(shade));
    // glare sweeps with the yaw of the screen
    const tilt = Math.abs(c.ry) + Math.abs(c.rx) * 0.6;
    css(el.glare, 'opacity', f3(clamp((tilt - 2) / 12, 0, 1) * 0.9));
    css(el.glare, 'transform', `translateX(${f2(c.ry * 34 + c.rx * 10)}px)`);

    /* backdrop parallax */
    const px = (960 - c.fx) * 0.05 + Math.sin(t * 0.11) * 40;
    const py = (540 - c.fy) * 0.04 + Math.cos(t * 0.09) * 26;
    css(el.bokeh, 'transform', `translate3d(${f2(px - c.ry * 5)}px, ${f2(py + c.rx * 5)}px, 0) scale(${f3(1 + (c.s - 1) * 0.06)})`);
    css(el.floor, 'opacity', f3(0.6 + 0.4 * clamp(1 - c.s, 0, 1) * 2));

    /* depth of field on macro shots */
    const dof = clamp((c.s - 1.55) / 0.5, 0, 1) * 0.95;
    css(el.dof, 'opacity', f3(dof));
    css(el.dof, '--dc', `${f2(lerp(50, 29, seg(t, 19.6, 20.2) * (1 - seg(t, 27.0, 27.6))))}%`);
    css(el.dof, 'visibility', dof > 0.01 ? 'visible' : 'hidden');

    /* light leaks drift slowly; stronger on wide shots */
    const wide = clamp((1.02 - c.s) / 0.15, 0, 1);
    css(el.leak1, 'transform', `translate3d(${f2(-500 + Math.sin(t * 0.13) * 520 + t * 6)}px, ${f2(-420 + Math.cos(t * 0.17) * 160)}px, 0)`);
    css(el.leak2, 'transform', `translate3d(${f2(1300 + Math.cos(t * 0.11) * 420)}px, ${f2(560 + Math.sin(t * 0.15) * 160)}px, 0)`);
    let flash = 0;
    for (const h of HITS) if (h.flash && t >= h.t - 0.05) flash = Math.max(flash, h.flash * (t < h.t ? seg(t, h.t - 0.05, h.t) : Math.exp(-(t - h.t) / 0.22)));
    const leakBase = t < 6 ? 0 : 0.18 + wide * 0.32;
    css(el.leak1, 'opacity', f3(clamp(leakBase + flash * 0.6, 0, 1) * (1 - seg(t, 77.0, 78.0))));
    css(el.leak2, 'opacity', f3(clamp(leakBase * 0.8 + flash * 0.4, 0, 1) * (1 - seg(t, 77.0, 78.0))));
    css(el.flash, 'opacity', f3(flash));
    // anamorphic streak: on the last cold-open heartbeat, on the drop, and into the end card
    const streak = Math.max(
      Math.exp(-((t - 5.85) ** 2) / 0.02) * 0.9,
      t >= 9.55 ? Math.exp(-(t - 9.6) / 0.3) * (t < 9.6 ? 0 : 1) : 0,
      t >= 76.7 ? Math.exp(-Math.abs(t - 76.85) / 0.35) : 0,
    );
    css(el.flare, 'opacity', f3(streak));
    css(el.flare, 'transform', `scaleX(${f3(0.4 + streak * 0.8)})`);
    css(el.flareCore, 'opacity', f3(streak * 0.8));
    css(el.flareCore, 'transform', `scale(${f3(0.5 + streak * 0.7)})`);

    /* cold open */
    if (t < 7) {
      const hx = headX(t);
      css(el.coldSvg, 'clipPath', `inset(-40px ${f2(clamp(1920 - hx, 0, 1960))}px -40px 0)`);
      coldEcg.grad.setAttribute('x1', f2(hx - 1150));
      coldEcg.grad.setAttribute('x2', f2(hx));
      const onScreen = hx > 0 && hx < 1920;
      css(el.coldHead, 'opacity', onScreen ? f3(seg(t, 0.25, 0.5)) : '0');
      css(el.coldHead, 'transform', `translate3d(${f2(hx)}px, ${f2(600 + coldY(hx))}px, 0)`);
      const beat = HEARTBEATS.reduce((m, h) => Math.max(m, t >= h ? Math.exp(-(t - h) / 0.18) : 0), 0);
      css(el.coldPath, 'strokeWidth', f2(3 + beat * 1.6));
      const coldO = 1 - E.sine(seg(t, 6.0, 6.7));
      css(el.cold, 'opacity', f3(coldO));
      css(el.cold, 'visibility', coldO > 0.001 ? 'visible' : 'hidden');
      const titleChars = (chars, t0) => chars.forEach((ch, i) => {
        const k = E.out5(seg(t, t0 + i * 0.034, t0 + i * 0.034 + 0.9));
        const ko = E.in3(seg(t, 4.75 + i * 0.012, 5.45 + i * 0.012));
        ch.style.opacity = f3(k * (1 - ko));
        ch.style.transform = `translate3d(0, ${f2((1 - k) * 46 - ko * 18)}px, 0)`;
        ch.style.filter = `blur(${f2((1 - k) * 14 + ko * 10)}px)`;
      });
      titleChars(coldL1, 1.12);
      titleChars(coldL2, 2.28);
      css(el.coldTitle, 'transform', `scale(${f3(1 + t * 0.006)})`);
      css(el.coldTitle, 'letterSpacing', `${(-0.04 + seg(t, 4.7, 5.6) * 0.04).toFixed(3)}em`);
    } else css(el.cold, 'visibility', 'hidden');

    /* end card */
    if (t > 76.5) {
      css(el.end, 'visibility', 'visible');
      const glowPulse = END_BEATS.reduce((m, h) => Math.max(m, t >= h ? Math.exp(-(t - h) / 0.3) : 0), 0);
      css(el.endGlow, 'opacity', f3(E.out(seg(t, 76.8, 78.2)) * (0.82 + 0.18 * glowPulse)));
      css(el.endGlow, 'transform', `scale(${f3(0.7 + 0.3 * E.out(seg(t, 76.8, 79)))})`);
      const km = E.back(seg(t, 77.05, 77.75));
      const pulse = END_BEATS.reduce((m, h) => Math.max(m, t >= h ? Math.exp(-(t - h) / 0.16) : 0), 0);
      css(el.endMark, 'opacity', f3(seg(t, 77.05, 77.35)));
      css(el.endMark, 'transform', `scale(${f3((0.4 + 0.6 * km) * (1 + pulse * 0.05))}) rotate(${f2((1 - km) * -18)}deg)`);
      css(el.endPath, 'strokeWidth', f2(2.6 + pulse * 1.4));
      css(el.endPath, 'filter', `drop-shadow(0 0 ${f2(8 + pulse * 10)}px rgba(93, 255, 58, ${f3(0.75 + pulse * 0.25)}))`);
      endChars.forEach((ch, i) => {
        const k = E.out5(seg(t, 77.3 + i * 0.045, 78.2 + i * 0.045));
        ch.style.transform = `translate3d(0, ${f2((1 - k) * 110)}%, 0)`;
        ch.style.opacity = f3(seg(t, 77.3 + i * 0.045, 77.6 + i * 0.045));
      });
      const kt = E.out4(seg(t, 78.55, 79.4));
      css(el.endTag, 'opacity', f3(kt));
      css(el.endTag, 'transform', `translateY(${f2((1 - kt) * 18)}px)`);
      css(el.endTag, 'filter', `blur(${f2((1 - kt) * 8)}px)`);
      const kd = E.io(seg(t, 78.0, 79.8));
      css(el.endPath, 'strokeDasharray', '1 1');
      css(el.endPath, 'strokeDashoffset', f3(1 - kd));
      const ke = E.out4(seg(t, 79.7, 80.6));
      css(el.endKick, 'opacity', f3(ke * 0.95));
      css(el.endKick, 'letterSpacing', `${(0.5 - 0.18 * ke).toFixed(3)}em`);
      css(el.end, 'transform', `scale(${f3(1.04 - 0.04 * E.out(seg(t, 76.8, 84)))})`);
    } else css(el.end, 'visibility', 'hidden');

    /* letterbox: closed for the cold open, opens on the drop, returns for the end */
    const barH = 132 * Math.max(1 - E.io(seg(t, 9.35, 10.0)), E.io(seg(t, 77.2, 78.4)));
    css(el.barTop, 'height', `${f2(barH)}px`);
    css(el.barBot, 'height', `${f2(barH)}px`);

    drawCaption(t);
    drawSubs(t);

    /* grain */
    const plate = Math.floor(f / 2) % grainPlates.length;
    if (plate !== lastPlate) { el.grain.getContext('2d').putImageData(grainPlates[plate], 0, 0); lastPlate = plate; }

    /* fades */
    css(el.fade, 'opacity', f3(Math.max(1 - E.sine(seg(t, 0, 0.7)), E.in2(seg(t, 82.5, 84)))));
  };

  /* ------------------------------------------------------------------ public API */
  let curFrame = -1;
  // telemetry for the sound track: the site's own heartbeats and the tracker gauge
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

  const renderFrame = (f) => {
    if (f !== curFrame + 1) throw new Error(`frames must be rendered in order (got ${f}, expected ${curFrame + 1})`);
    curFrame = f;
    const t = f / FPS;
    if (t >= SITE_START - 1e-9) {
      driveSite(t);
      const ms = (t - SITE_START) * 1000;
      if (ms - lastSiteMs > 1e-6) siteVT.advance(ms - lastSiteMs);
      lastSiteMs = ms;
      record(t);
    }
    draw(t, f);
    lastT = t;
    return t;
  };

  const CUES = () => ({
    fps: FPS, duration: DURATION, frames: FRAMES, siteStart: SITE_START,
    vo: VO.map(({ id, t, d }) => ({ id, t, d })),
    clicks: CLICKS.map((c) => ({ t: c.t, what: c.what })),
    hovers: pointerKeys.filter((k, i) => i >= 7 && i <= 18 && i % 2 === 1).map((k) => k.t),
    heartbeats: HEARTBEATS,
    endBeats: END_BEATS,
    hits: HITS.map((h) => h.t),
    camera: camKeys.map((k) => ({ t: k.t, s: k.s, e: k.e || 'io' })),
    scroll: scrollKeys.map((k) => ({ t: k.t, y: typeof k.y === 'number' ? Math.round(k.y) : k.y })),
    siteBeats: telemetry.beats,
    gauge: telemetry.gauge,
    renderedTo: curFrame,
  });

  // debugging aid: ?off=dof,leaks,grain,glare,radius hides layers to compare renders
  const OFF = new Set((new URLSearchParams(location.search).get('off') || '').split(',').filter(Boolean));
  const OFF_SEL = { dof: '#dof', leaks: '#leaks', grain: '#grain', glare: '#glare', vignette: '#vignette', shade: '#screenShade', flare: '#flare', subs: '#subs' };
  OFF.forEach((k) => { if (OFF_SEL[k]) document.querySelector(OFF_SEL[k]).style.display = 'none'; });
  if (OFF.has('radius')) { el.screen.style.borderRadius = '0'; el.screen.style.boxShadow = 'none'; }

  const ready = (async () => {
    coldL1 = splitChars(el.coldTitle.querySelector('.l1'));
    coldL2 = splitChars(el.coldTitle.querySelector('.l2'));
    endChars = splitChars(el.endWord);
    buildColdEcg();
    buildSubs();
    drawBokeh();
    bakeGrain();
    await new Promise((res) => {
      if (el.site.contentDocument && el.site.contentDocument.readyState === 'complete' && el.site.contentWindow.FP) res();
      else el.site.addEventListener('load', res, { once: true });
    });
    siteWin = el.site.contentWindow;
    siteFP = siteWin.FP;
    siteVT = siteWin.__vt;
    if (!siteVT) throw new Error('virtual time is not injected into the site frame');
    await siteFP.ready;
    if (document.fonts) await document.fonts.ready;
    const top = (s) => siteFP.top(s);
    const h = (s) => { const r = siteFP.rect(s); return r ? r.height : 0; };
    A = {
      health: top('#health'), panel: top('.health__panel'), tracker: top('#tracker'), trackerH: h('#tracker'),
      app: top('#app'), appH: h('#app'), programs: top('#programs'), programsH: h('#programs'),
      features: top('#features'), numbers: top('.numbers'), mtext: top('.manifesto__text'), join: top('#join'),
    };
    buildScroll();
    draw(0, 0);
    return { frames: FRAMES, fps: FPS, anchors: A };
  })();

  window.director = { ready, renderFrame, cues: CUES, FRAMES, FPS, camera, get anchors() { return A; } };
})();
