/*!
 * FitPulse — motion & interaction engine
 * Zero dependencies. One ticker drives everything, so every animation shares one clock and one heartbeat.
 */
(() => {
  'use strict';

  /* ===================================================================
     UTILITIES
     =================================================================== */
  const doc = document;
  const root = doc.documentElement;
  const qs = (s, el = doc) => el.querySelector(s);
  const qsa = (s, el = doc) => Array.from(el.querySelectorAll(s));
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const damp = (a, b, lambda, dt) => lerp(a, b, 1 - Math.exp(-lambda * dt));
  const map = (v, a, b, c, d) => c + (d - c) * clamp((v - a) / (b - a), 0, 1);
  const ease = {
    outCubic: (t) => 1 - Math.pow(1 - t, 3),
    outQuart: (t) => 1 - Math.pow(1 - t, 4),
    outExpo: (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
    inOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  };
  const SVGNS = 'http://www.w3.org/2000/svg';
  const pad = (n, l = 2) => String(n).padStart(l, '0');

  // seeded PRNG so motion is reproducible (and identical between sessions / film renders)
  const rng = (() => {
    let a = 0x9e3779b9;
    return () => {
      a |= 0; a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  })();

  const params = new URLSearchParams(location.search);
  const FILM = params.has('film');
  const mqReduce = matchMedia('(prefers-reduced-motion: reduce)');
  const reduceMotion = mqReduce.matches && !FILM;
  const finePointer = matchMedia('(hover: hover) and (pointer: fine)').matches;
  const isPinned = () => View.w >= 900;

  if (FILM) {
    root.classList.add('film');
    qsa('img[loading="lazy"]').forEach((img) => { img.loading = 'eager'; });
  }

  const safe = (name, fn) => {
    try { return fn(); } catch (err) { console.error(`[FitPulse] ${name} failed`, err); return undefined; }
  };

  /* ===================================================================
     TICKER — the single clock
     =================================================================== */
  const Ticker = {
    subs: [],
    timers: [],
    t: 0,
    last: null,
    add(fn, name = 'anon') {
      const sub = { fn, name, dead: false };
      this.subs.push(sub);
      return () => { sub.dead = true; };
    },
    after(ms, fn) { this.timers.push({ at: this.t + ms, fn }); },
    frame(now) {
      const dt = this.last === null ? 1000 / 60 : clamp(now - this.last, 0, 64);
      this.last = now;
      this.t += dt;
      const s = dt / 1000;
      if (this.timers.length) {
        const due = this.timers.filter((tm) => tm.at <= this.t);
        if (due.length) {
          this.timers = this.timers.filter((tm) => tm.at > this.t);
          due.forEach((tm) => safe('timer', tm.fn));
        }
      }
      for (let i = 0; i < this.subs.length; i++) {
        const sub = this.subs[i];
        if (sub.dead) continue;
        try { sub.fn(this.t, s); } catch (err) {
          sub.dead = true;
          console.error(`[FitPulse] ${sub.name} stopped`, err);
        }
      }
      if (this.subs.some((x) => x.dead)) this.subs = this.subs.filter((x) => !x.dead);
      requestAnimationFrame(this.frame);
    },
    start() {
      this.frame = this.frame.bind(this);
      requestAnimationFrame(this.frame);
    },
  };

  /* ===================================================================
     VIEW STATE
     =================================================================== */
  const View = { w: innerWidth, h: innerHeight, y: scrollY, vy: 0, maxY: 0, scrolled: false };
  const measureView = () => {
    View.w = innerWidth;
    View.h = innerHeight;
    View.maxY = Math.max(0, root.scrollHeight - View.h);
  };
  const updateView = (t, dt) => {
    const y = window.scrollY;
    const raw = (y - View.y) / Math.max(dt, 1e-3);
    View.vy = damp(View.vy, raw, 12, dt);
    if (Math.abs(View.vy) < 0.5) View.vy = 0;
    View.scrolled = y !== View.y;
    View.y = y;
    View.maxY = Math.max(0, root.scrollHeight - View.h);
  };

  /* ===================================================================
     HEART — global heartbeat, reacts to scroll velocity
     =================================================================== */
  const Heart = {
    bpm: 72,
    target: 72,
    phase: 0,
    beat: 1,
    cycles: 0,
    update(t, dt) {
      this.target = 70 + clamp(Math.abs(View.vy) / 26, 0, 96);
      this.bpm = damp(this.bpm, this.target, this.target > this.bpm ? 2.6 : 0.7, dt);
      const inc = (dt * this.bpm) / 60;
      this.phase += inc;
      this.cycles += inc;
      if (this.phase >= 1) this.phase %= 1;
      this.beat = Math.exp(-this.phase * 6.5);
    },
  };

  const gauss = (x, mu, s) => Math.exp(-((x - mu) * (x - mu)) / (2 * s * s));
  const ecgWave = (u) =>
    0.12 * gauss(u, 0.14, 0.03) - 0.15 * gauss(u, 0.255, 0.012) + 1 * gauss(u, 0.29, 0.016)
    - 0.32 * gauss(u, 0.325, 0.014) + 0.26 * gauss(u, 0.52, 0.045);
  // scrolling ECG strip: `cycles` beats across the width, moving left as `offset` grows
  const ecgStrip = (w, h, cycles, offset, step = 0.5) => {
    let d = '';
    const mid = h * 0.66;
    for (let x = 0; x <= w + 0.001; x += step) {
      let u = (x / w) * cycles + offset;
      u -= Math.floor(u);
      d += `${x === 0 ? 'M' : 'L'}${x.toFixed(1)} ${(mid - ecgWave(u) * h * 0.62).toFixed(2)}`;
    }
    return d;
  };

  /* ===================================================================
     SMOOTH SCROLL (wheel inertia on desktop, eased tweens for anchors)
     =================================================================== */
  const Smooth = {
    enabled: false,
    lock: false,
    current: 0,
    target: 0,
    animating: false,
    tween: null,
    init() {
      this.current = this.target = window.scrollY;
      if (reduceMotion || !finePointer || FILM) return;
      this.enabled = true;
      addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
      addEventListener('scroll', () => this.onScroll(), { passive: true });
    },
    onWheel(e) {
      if (this.lock || e.ctrlKey || e.defaultPrevented) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const scroller = e.target.closest && e.target.closest('[data-native-scroll]');
      if (scroller) return;
      e.preventDefault();
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 36;
      else if (e.deltaMode === 2) dy *= View.h;
      if (this.tween) { this.tween = null; this.target = this.current; }
      if (!this.animating) this.current = this.target = window.scrollY;
      this.target = clamp(this.target + dy, 0, View.maxY);
      this.animating = true;
    },
    onScroll() {
      // keyboard, scrollbar drag, find-in-page… resync with the real position
      if (!this.animating) { this.current = this.target = window.scrollY; return; }
      if (Math.abs(window.scrollY - this.current) > 4) {
        this.animating = false;
        this.tween = null;
        this.current = this.target = window.scrollY;
      }
    },
    tick(t, dt) {
      if (!this.animating) return;
      if (this.tween) {
        const tw = this.tween;
        const k = clamp((t - tw.start) / tw.dur, 0, 1);
        this.current = lerp(tw.from, tw.to, ease.inOutCubic(k));
        if (k >= 1) { this.tween = null; this.target = this.current; this.animating = false; }
      } else {
        this.current = damp(this.current, this.target, 8.5, dt);
        if (Math.abs(this.target - this.current) < 0.4) { this.current = this.target; this.animating = false; }
      }
      window.scrollTo(0, this.current);
    },
    scrollTo(y, immediate = false) {
      y = clamp(y, 0, Math.max(0, root.scrollHeight - innerHeight));
      if (immediate) {
        this.tween = null; this.animating = false;
        this.current = this.target = y;
        window.scrollTo(0, y);
        return;
      }
      // film mode keeps the eased tween: it runs on the ticker, so it stays frame-exact
      if (!this.enabled && !FILM) {
        window.scrollTo({ top: y, behavior: reduceMotion ? 'auto' : 'smooth' });
        return;
      }
      const from = window.scrollY;
      const dist = Math.abs(y - from);
      this.tween = { from, to: y, start: Ticker.t, dur: clamp(700 + dist * 0.22, 800, 2200) };
      this.current = from;
      this.animating = true;
    },
    sync() { this.current = this.target = window.scrollY; this.animating = false; this.tween = null; },
  };

  let lockCount = 0;
  const lockScroll = () => {
    if (lockCount++ === 0) { root.classList.add('is-locked'); Smooth.lock = true; }
    Ticker.after(30, () => Hover.enabled && Hover.update());
  };
  const unlockScroll = () => {
    if (lockCount === 0) return;
    if (--lockCount === 0) { root.classList.remove('is-locked'); Smooth.lock = false; Smooth.sync(); }
    Ticker.after(30, () => Hover.enabled && Hover.update());
  };

  const scrollToEl = (el) => {
    const y = el.id === 'home' ? 0 : el.getBoundingClientRect().top + window.scrollY;
    Smooth.scrollTo(y);
    if (el.hasAttribute('tabindex')) el.focus({ preventScroll: true });
  };

  /* ===================================================================
     TEXT SPLITTING
     =================================================================== */
  const splitText = (el, mode) => {
    const label = el.textContent.replace(/\s+/g, ' ').trim();
    el.setAttribute('aria-label', label);
    let ci = 0;
    let wi = 0;
    const walk = (node) => {
      Array.from(node.childNodes).forEach((child) => {
        if (child.nodeType === 3) {
          const frag = doc.createDocumentFragment();
          child.textContent.split(/(\s+)/).forEach((part) => {
            if (!part) return;
            if (/^\s+$/.test(part)) { frag.appendChild(doc.createTextNode(' ')); return; }
            const w = doc.createElement('span');
            w.className = 'w';
            w.setAttribute('aria-hidden', 'true');
            w.style.setProperty('--wi', wi++);
            if (mode === 'chars') {
              for (const ch of part) {
                const c = doc.createElement('span');
                c.className = 'c';
                c.textContent = ch;
                c.style.setProperty('--i', ci++);
                w.appendChild(c);
              }
            } else {
              w.textContent = part;
            }
            frag.appendChild(w);
          });
          node.replaceChild(frag, child);
        } else if (child.nodeType === 1) {
          walk(child);
        }
      });
    };
    walk(el);
  };

  /* ===================================================================
     REVEAL ON SCROLL
     =================================================================== */
  const Reveal = {
    items: [],
    started: false,
    init() {
      qsa('[data-split]').forEach((el) => splitText(el, 'chars'));
      qsa('[data-words]').forEach((el) => splitText(el, 'words'));
      qsa('[data-stagger]').forEach((group) => {
        qsa('[data-reveal]', group).forEach((el, i) => el.style.setProperty('--d', `${i * 110}ms`));
      });
      qsa('.footer__word span, .hero__word span').forEach((s, i, arr) => s.style.setProperty('--i', i % (arr.length / 2)));
      const heroTitle = qs('.hero__title');
      if (heroTitle) heroTitle.style.setProperty('--d', '320ms');
      this.items = qsa('[data-reveal], [data-split], .footer__word').map((el) => ({ el, done: false }));
    },
    start() { this.started = true; },
    tick() {
      if (!this.started) return;
      let pending = 0;
      for (const item of this.items) {
        if (item.done) continue;
        pending++;
        const r = item.el.getBoundingClientRect();
        if ((r.top < View.h * 0.9 && r.bottom > 0) || r.bottom <= 0) {
          item.el.classList.add('is-in');
          item.done = true;
        }
      }
      if (!pending) this.items = [];
    },
    revealAll() { this.items.forEach((i) => { i.el.classList.add('is-in'); i.done = true; }); },
  };

  /* ===================================================================
     CURSOR + HOVER MANAGER (works with real and synthetic pointer events)
     =================================================================== */
  const Cursor = {
    el: null,
    active: false,
    x: -200, y: -200, rx: -200, ry: -200,
    init() {
      this.el = qs('.cursor');
      if (!this.el || !(finePointer || FILM)) { this.el = null; return; }
      this.dot = qs('.cursor__dot', this.el);
      this.ring = qs('.cursor__ring', this.el);
      this.label = qs('.cursor__label', this.el);
      addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'mouse' || (FILM && e.isTrusted)) return;
        this.el.classList.add('is-down');
        this.ripple(e.clientX, e.clientY);
      });
      addEventListener('pointerup', () => this.el && this.el.classList.remove('is-down'));
    },
    move(x, y) {
      if (!this.el) return;
      if (!this.active) { this.active = true; root.classList.add('has-cursor'); this.rx = x; this.ry = y; }
      this.el.style.opacity = '';
      this.x = x; this.y = y;
    },
    hide() { if (this.el) this.el.style.opacity = '0'; },
    setState(hover, label) {
      if (!this.el) return;
      this.el.classList.toggle('is-hover', hover);
      if (label) { this.label.textContent = label; this.el.classList.add('has-label'); }
      else this.el.classList.remove('has-label');
    },
    ripple(x, y) {
      if (!this.el) return;
      const r = doc.createElement('span');
      r.className = 'cursor__ripple';
      r.style.setProperty('--t', `translate3d(${x}px, ${y}px, 0)`);
      this.el.appendChild(r);
      Ticker.after(760, () => r.remove());
    },
    tick(t, dt) {
      if (!this.el || !this.active) return;
      this.rx = damp(this.rx, this.x, 15, dt);
      this.ry = damp(this.ry, this.y, 15, dt);
      this.dot.style.transform = `translate3d(${this.x.toFixed(1)}px, ${this.y.toFixed(1)}px, 0)`;
      this.ring.style.transform = `translate3d(${this.rx.toFixed(2)}px, ${this.ry.toFixed(2)}px, 0)`;
    },
  };

  const Hover = {
    x: -1, y: -1, nx: 0, ny: 0,
    set: new Set(),
    enabled: false,
    init() {
      this.enabled = finePointer || FILM;
      if (!this.enabled) return;
      addEventListener('pointermove', (e) => {
        if (e.pointerType && e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
        if (FILM && e.isTrusted) return;
        this.x = e.clientX; this.y = e.clientY;
        this.update();
        Cursor.move(e.clientX, e.clientY);
      }, { passive: true });
      root.addEventListener('mouseleave', (e) => {
        if (FILM && e.isTrusted) return;
        this.x = this.y = -1; this.update(); Cursor.hide();
      });
    },
    update() {
      const el = this.x < 0 ? null : doc.elementFromPoint(this.x, this.y);
      const next = new Set();
      let label = null;
      let first = true;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (n.hasAttribute('data-hover')) {
          next.add(n);
          if (first) { label = n.getAttribute('data-cursor'); first = false; }
        }
      }
      this.set.forEach((n) => { if (!next.has(n)) n.classList.remove('is-hover'); });
      next.forEach((n) => { if (!this.set.has(n)) n.classList.add('is-hover'); });
      this.set = next;
      Cursor.setState(next.size > 0, label);
      if (Menu.isOpen) Menu.onHover(next);
    },
    tick(t, dt) {
      if (!this.enabled) return;
      if (View.scrolled && this.x >= 0) this.update();
      const tx = this.x >= 0 ? (this.x / View.w - 0.5) * 2 : 0;
      const ty = this.y >= 0 ? (this.y / View.h - 0.5) * 2 : 0;
      this.nx = damp(this.nx, tx, 3, dt);
      this.ny = damp(this.ny, ty, 3, dt);
    },
  };

  /* magnetic elements (uses the independent `translate` property) */
  const Magnetic = {
    items: [],
    init() {
      if (!(finePointer || FILM)) return;
      this.items = qsa('[data-magnetic]').map((el) => ({ el, x: 0, y: 0 }));
    },
    tick(t, dt) {
      for (const it of this.items) {
        let tx = 0;
        let ty = 0;
        if (it.el.classList.contains('is-hover')) {
          const r = it.el.getBoundingClientRect();
          const cx = r.left + r.width / 2 - it.x;
          const cy = r.top + r.height / 2 - it.y;
          tx = (Hover.x - cx) * 0.3;
          ty = (Hover.y - cy) * 0.36;
        }
        const nx = damp(it.x, tx, 9, dt);
        const ny = damp(it.y, ty, 9, dt);
        if (Math.abs(nx - it.x) > 0.01 || Math.abs(ny - it.y) > 0.01) {
          it.x = nx; it.y = ny;
          it.el.style.translate = `${nx.toFixed(2)}px ${ny.toFixed(2)}px`;
        } else if (it.x !== 0 && tx === 0 && Math.abs(nx) < 0.05) {
          it.x = it.y = 0;
          it.el.style.translate = '';
        }
      }
    },
  };

  /* 3D tilt with glare */
  const Tilt = {
    items: [],
    init() {
      if (!(finePointer || FILM)) return;
      this.items = qsa('[data-tilt]').map((el) => ({ el, rx: 0, ry: 0, go: 0 }));
    },
    tick(t, dt) {
      for (const it of this.items) {
        const on = it.el.classList.contains('is-hover');
        let trx = 0;
        let tryy = 0;
        if (on) {
          const r = it.el.getBoundingClientRect();
          const px = clamp((Hover.x - r.left) / r.width, 0, 1);
          const py = clamp((Hover.y - r.top) / r.height, 0, 1);
          trx = (0.5 - py) * 9;
          tryy = (px - 0.5) * 11;
          it.el.style.setProperty('--gx', `${(px * 100).toFixed(1)}%`);
          it.el.style.setProperty('--gy', `${(py * 100).toFixed(1)}%`);
        }
        it.rx = damp(it.rx, trx, 8, dt);
        it.ry = damp(it.ry, tryy, 8, dt);
        it.go = damp(it.go, on ? 1 : 0, 8, dt);
        if (Math.abs(it.rx) + Math.abs(it.ry) > 0.01 || on) {
          it.el.style.transform = `perspective(1100px) rotateX(${it.rx.toFixed(2)}deg) rotateY(${it.ry.toFixed(2)}deg)`;
          it.el.style.setProperty('--go', it.go.toFixed(3));
          it.clean = false;
        } else if (!it.clean) {
          it.el.style.transform = '';
          it.el.style.setProperty('--go', '0');
          it.clean = true;
        }
      }
    },
  };

  /* ripple on primary buttons */
  const initRipples = () => {
    doc.addEventListener('pointerdown', (e) => {
      const btn = e.target.closest('.btn-signup, .btn-ghost, .island__cta, .program__start');
      if (!btn) return;
      const r = btn.getBoundingClientRect();
      const size = Math.max(r.width, r.height) * 2.2;
      const s = doc.createElement('span');
      s.className = 'btn-ripple';
      s.style.width = s.style.height = `${size}px`;
      s.style.left = `${e.clientX - r.left - size / 2}px`;
      s.style.top = `${e.clientY - r.top - size / 2}px`;
      btn.appendChild(s);
      Ticker.after(820, () => s.remove());
    });
  };

  /* ===================================================================
     SPRING helper
     =================================================================== */
  const spring = (s, target, dt, k = 320, c = 28) => {
    const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const a = (target - s.x) * k - s.v * c;
      s.v += a * h;
      s.x += s.v * h;
    }
  };

  /* ===================================================================
     PULSE ISLAND — dynamic-island navbar with a living ECG border
     =================================================================== */
  const Island = {
    el: null,
    init() {
      this.el = qs('#island');
      if (!this.el) return;
      const $ = (s) => qs(s, this.el);
      this.shell = $('.island__shell');
      this.full = $('.island__full');
      this.compact = $('.island__compact');
      this.nav = $('.island__nav');
      this.ul = $('.island__nav ul');
      this.links = qsa('[data-nav]', this.el);
      this.blob = $('.island__blob');
      this.ecgSvg = $('.island__ecg');
      this.ecgLine = $('.island__ecg-line');
      this.ecgGlow = $('.island__ecg-glow');
      this.grad = qs('#ecgGrad');
      this.stops = [qs('.ecg-s1'), qs('.ecg-s2'), qs('.ecg-s3')];
      this.mini = $('.island__mini path');
      this.bpmEls = qsa('.island__bpm', this.el);
      this.heart = $('.island__heart');
      this.ringBar = $('.island__ring-bar');
      this.sectionText = $('.island__section-text');
      this.burger = $('.island__burger');
      this.state = 'full';
      this.w = { x: 0, v: 0 };
      this.h = { x: 64, v: 0 };
      this.bx = { x: 0, v: 0 };
      this.bw = { x: 70, v: 0 };
      this.spike = { x: 0, v: 0 };
      this.blobO = 0;
      this.hoverT = -1e9;
      this.pinUntil = 0;
      this.focus = false;
      this.activeId = 'home';
      this.lastBpm = -1;
      this.lastRing = -1;
      this.sectionToken = 0;
      this.grad.setAttribute('gradientUnits', 'userSpaceOnUse');
      this.grad.setAttribute('x1', '0');
      this.grad.setAttribute('y1', '0');
      this.grad.setAttribute('y2', '0');

      this.shell.addEventListener('focusin', () => { this.focus = true; });
      this.shell.addEventListener('focusout', (e) => { if (!this.shell.contains(e.relatedTarget)) this.focus = false; });
      this.shell.addEventListener('click', (e) => {
        // compact island tapped (touch / no hover): open it for a moment
        if (this.state === 'compact' && !e.target.closest('a')) {
          if (!this.fits) { Menu.open(); return; }
          this.pinUntil = Ticker.t + 3200;
        }
      });
      this.burger.addEventListener('click', () => Menu.toggle());
      this.measure();
      this.w.x = this.targetW();
      this.spike.x = this.linkCenter(0);
    },
    measure() {
      if (!this.el) return;
      this.fullW = Math.ceil(this.full.offsetWidth);
      this.compactW = Math.ceil(this.compact.offsetWidth);
      this.fits = this.fullW <= View.w - 40 && View.w >= 900;
      this.el.classList.toggle('is-narrow', !this.fits);
      this.navLeft = this.nav.offsetLeft;
      this.ulLeft = this.ul.offsetLeft;
      this.linkPos = this.links.map((a) => ({ left: this.ulLeft + a.offsetLeft, width: a.offsetWidth }));
    },
    targetW() { return this.state === 'full' ? this.fullW : this.compactW; },
    linkCenter(i) {
      const lp = this.linkPos[i];
      if (!lp) return 0;
      return this.navLeft + lp.left + lp.width / 2;
    },
    setSection(name, id) {
      if (!this.el) return;
      this.activeId = id;
      this.links.forEach((a) => a.classList.toggle('is-active', a.dataset.nav === id));
      if (this.sectionName === name) return;
      const el = this.sectionText;
      if (!this.sectionName) { this.sectionName = name; el.textContent = name; return; }
      this.sectionName = name;
      const token = ++this.sectionToken;
      if (this.outAnim) this.outAnim.cancel();
      if (this.inAnim) this.inAnim.cancel();
      this.outAnim = el.animate(
        [{ transform: 'translateY(0)', opacity: 1 }, { transform: 'translateY(-110%)', opacity: 0 }],
        { duration: 170, easing: 'cubic-bezier(.55,0,1,.45)', fill: 'forwards' },
      );
      Ticker.after(170, () => {
        if (token !== this.sectionToken) return;
        el.textContent = name;
        if (this.outAnim) { this.outAnim.cancel(); this.outAnim = null; }
        this.inAnim = el.animate(
          [{ transform: 'translateY(110%)', opacity: 0 }, { transform: 'translateY(0)', opacity: 1 }],
          { duration: 460, easing: 'cubic-bezier(.22,1,.36,1)' },
        );
      });
    },
    tick(t, dt) {
      if (!this.el) return;
      const hovering = this.shell.classList.contains('is-hover');
      if (hovering) this.hoverT = t;
      const wantFull = this.fits && !Menu.isOpen
        && (View.y < 90 || t - this.hoverT < 420 || this.focus || t < this.pinUntil);
      const next = wantFull ? 'full' : 'compact';
      if (next !== this.state) {
        this.state = next;
        this.el.dataset.state = next;
      }
      const burgerOn = this.state === 'compact' || !this.fits;
      if (burgerOn !== this.burgerOn) {
        this.burgerOn = burgerOn;
        this.burger.tabIndex = burgerOn ? 0 : -1;
        this.burger.setAttribute('aria-hidden', String(!burgerOn));
      }

      // morph — springy width / height like a dynamic island
      spring(this.w, this.targetW(), dt, 300, 25);
      spring(this.h, this.state === 'full' ? 64 : 48, dt, 300, 25);
      const w = Math.max(48, this.w.x);
      const h = Math.max(36, this.h.x);
      if (Math.abs(w - (this.lw || 0)) > 0.04) { this.shell.style.width = `${w.toFixed(2)}px`; this.lw = w; }
      if (Math.abs(h - (this.lh || 0)) > 0.04) { this.shell.style.height = `${h.toFixed(2)}px`; this.lh = h; }

      // heartbeat readouts
      const bpm = Math.round(Heart.bpm);
      if (bpm !== this.lastBpm) { this.bpmEls.forEach((b) => { b.textContent = bpm; }); this.lastBpm = bpm; }
      if (this.heart) this.heart.style.transform = `scale(${(1 + Heart.beat * 0.28).toFixed(3)})`;
      this.el.classList.toggle('is-beat', Heart.beat > 0.55);
      const ring = View.maxY > 0 ? Math.round((View.y / View.maxY) * 1000) / 10 : 0;
      if (ring !== this.lastRing) { this.ringBar.style.strokeDashoffset = (100 - ring).toFixed(1); this.lastRing = ring; }

      if (this.state === 'compact') {
        this.mini.setAttribute('d', ecgStrip(50, 18, 1.6, Heart.cycles * 0.8, 0.4));
      }

      // blob + spike target: hovered link, else active link
      let idx = this.links.findIndex((a) => a.classList.contains('is-hover'));
      const hoveredLink = idx >= 0;
      if (idx < 0) idx = this.links.findIndex((a) => a.dataset.nav === this.activeId);
      const lp = idx >= 0 ? this.linkPos[idx] : null;
      if (lp) {
        spring(this.bx, lp.left, dt, 260, 24);
        spring(this.bw, lp.width, dt, 260, 24);
      }
      this.blobO = damp(this.blobO, lp ? 1 : 0, 10, dt);
      this.blob.style.transform = `translate3d(${this.bx.x.toFixed(2)}px, 0, 0)`;
      this.blob.style.width = `${Math.max(10, this.bw.x).toFixed(2)}px`;
      this.blob.style.opacity = this.blobO.toFixed(3);

      // living ECG border
      const svgW = Math.max(10, w - 48);
      const offset = (w - this.fullW) / 2 - 24;
      const target = idx >= 0 ? offset + this.linkCenter(idx) : svgW / 2;
      spring(this.spike, target, dt, 200, 22);
      const amp = clamp(0.22 + Heart.beat * 0.78 + (hoveredLink ? 0.12 : 0), 0, 1.1);
      const d = this.spikePath(svgW, 20, this.spike.x, amp);
      this.ecgLine.setAttribute('d', d);
      this.ecgGlow.setAttribute('d', d);
      this.grad.setAttribute('x2', svgW.toFixed(1));
      const c = clamp(this.spike.x / svgW, 0.12, 0.88);
      this.stops[0].setAttribute('offset', (c - 0.12).toFixed(3));
      this.stops[1].setAttribute('offset', c.toFixed(3));
      this.stops[2].setAttribute('offset', (c + 0.12).toFixed(3));
    },
    spikePath(w, base, cx, a) {
      cx = clamp(cx, 36, w - 36);
      const P = (x, y) => `${x.toFixed(1)} ${y.toFixed(2)}`;
      return `M0 ${base}L${P(cx - 30, base)}Q${P(cx - 23, base - 4 * a)} ${P(cx - 16, base)}`
        + `L${P(cx - 9, base)}L${P(cx - 6, base + 2.6 * a)}L${P(cx - 2, base - 17 * a)}L${P(cx + 3, base + 5 * a)}`
        + `L${P(cx + 7, base)}L${P(cx + 13, base)}Q${P(cx + 21, base - 5 * a)} ${P(cx + 29, base)}L${P(w, base)}`;
    },
  };

  /* ===================================================================
     SECTIONS — which one is on screen
     =================================================================== */
  const Sections = {
    list: [],
    idx: -1,
    init() {
      this.list = qsa('[data-section]');
      this.list.forEach((s) => { if (!s.hasAttribute('tabindex')) s.setAttribute('tabindex', '-1'); });
    },
    tick() {
      const line = View.h * 0.42;
      let idx = 0;
      for (let i = 0; i < this.list.length; i++) {
        if (this.list[i].getBoundingClientRect().top <= line) idx = i;
      }
      if (idx !== this.idx) {
        this.idx = idx;
        const s = this.list[idx];
        Island.setSection(s.dataset.section, s.id);
      }
    },
  };

  /* ===================================================================
     MENU (fullscreen)
     =================================================================== */
  const Menu = {
    isOpen: false,
    el: null,
    init() {
      this.el = qs('#menu');
      if (!this.el) return;
      this.links = qsa('.menu__nav a', this.el);
      this.links.forEach((a, i) => {
        a.style.setProperty('--i', i);
        a.addEventListener('focus', () => this.preview(+a.dataset.preview));
        a.addEventListener('pointerenter', () => this.preview(+a.dataset.preview));
      });
      this.imgs = qsa('.menu__preview img', this.el);
      this.closeBtn = qs('.menu__close', this.el);
      this.closeBtn.addEventListener('click', () => this.close());
      this.burger = qs('.island__burger');
      this.el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); this.close(); }
        if (e.key === 'Tab') trapFocus(e, this.el);
      });
    },
    preview(i) {
      if (!this.imgs || Number.isNaN(i)) return;
      this.imgs.forEach((img, k) => img.classList.toggle('is-current', k === i));
    },
    onHover(set) {
      for (const n of set) if (n.dataset && n.dataset.preview !== undefined) { this.preview(+n.dataset.preview); break; }
    },
    toggle() { if (this.isOpen) this.close(); else this.open(); },
    open() {
      if (!this.el || this.isOpen) return;
      this.isOpen = true;
      this.lastFocus = doc.activeElement;
      const r = this.burger.getBoundingClientRect();
      this.el.style.setProperty('--ox', `${r.left + r.width / 2}px`);
      this.el.style.setProperty('--oy', `${r.top + r.height / 2}px`);
      this.el.hidden = false;
      this.preview(Math.max(0, Sections.idx));
      lockScroll();
      void this.el.offsetWidth;
      this.el.classList.add('is-open');
      this.burger.setAttribute('aria-expanded', 'true');
      this.burger.setAttribute('aria-label', 'Close menu');
      Ticker.after(60, () => this.closeBtn.focus({ preventScroll: true }));
    },
    close(restoreFocus = true) {
      if (!this.el || !this.isOpen) return;
      this.isOpen = false;
      this.el.classList.remove('is-open');
      this.burger.setAttribute('aria-expanded', 'false');
      this.burger.setAttribute('aria-label', 'Open menu');
      unlockScroll();
      const token = (this.token = (this.token || 0) + 1);
      Ticker.after(900, () => { if (token === this.token && !this.isOpen) this.el.hidden = true; });
      if (restoreFocus && this.lastFocus && this.lastFocus.focus) this.lastFocus.focus({ preventScroll: true });
    },
  };

  const trapFocus = (e, container) => {
    const f = qsa('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])', container)
      .filter((el) => el.offsetParent !== null || el === doc.activeElement);
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && doc.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && doc.activeElement === last) { e.preventDefault(); first.focus(); }
  };

  /* ===================================================================
     HERO — athlete parallax, motion trail ghosts, energy canvas
     =================================================================== */
  const Hero = {
    el: null,
    init() {
      this.el = qs('.hero');
      if (!this.el) return;
      this.inner = qs('.hero__athlete-inner', this.el);
      this.ghosts = qsa('.hero__ghost', this.el).reverse(); // ghost--1 first
      this.g = this.ghosts.map(() => ({ x: 0, y: 0 }));
      this.copy = qs('.hero__copy', this.el);
      this.word = qsa('.hero__word span', this.el);
      this.chips = qsa('.chip', this.el).map((el) => ({ el, depth: parseFloat(el.dataset.depth) || 1 }));
      this.glow = qs('.hero__glow', this.el);
      this.chipEcg = qs('.chip__ecg path', this.el);
      this.bpmEl = qs('.js-hero-bpm', this.el);
      this.canvas = qs('.hero__canvas', this.el);
      this.ctx = this.canvas.getContext('2d');
      this.parts = [];
      this.dust = [];
      this.resizeCanvas();
      for (let i = 0; i < 64; i++) this.parts.push(this.spawn(true));
      for (let i = 0; i < 46; i++) {
        this.dust.push({ x: rng(), y: rng(), r: 0.5 + rng() * 1.4, s: 6 + rng() * 18, ph: rng() * 6.28 });
      }
    },
    resizeCanvas() {
      if (!this.canvas) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      this.cw = this.canvas.clientWidth || View.w;
      this.ch = this.canvas.clientHeight || View.h;
      this.canvas.width = Math.round(this.cw * dpr);
      this.canvas.height = Math.round(this.ch * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    spawn(initial) {
      const band = rng();
      return {
        x: initial ? rng() * this.cw : this.cw + rng() * this.cw * 0.35,
        y: this.ch * (0.12 + Math.pow(band, 0.9) * 0.78),
        len: 40 + rng() * 190,
        sp: 140 + rng() * 520,
        a: 0.06 + rng() * 0.32,
        w: rng() < 0.18 ? 2 : 1,
      };
    },
    tick(t, dt) {
      if (!this.el) return;
      const r = this.el.getBoundingClientRect();
      if (r.bottom <= 0) return;
      const p = clamp(-r.top / r.height, 0, 1);
      const sec = t / 1000;

      // athlete + motion-trail ghosts
      const float = Math.sin(sec * 1.15) * 9;
      const ax = Hover.nx * 16;
      const ay = Hover.ny * 9 + float - p * 110;
      this.inner.style.transform = `translate3d(${ax.toFixed(2)}px, ${ay.toFixed(2)}px, 0) scale(${(1 + p * 0.09).toFixed(4)})`;
      const lam = [7, 4.2, 2.6];
      const base = [-20, -44, -72];
      this.ghosts.forEach((gEl, i) => {
        const g = this.g[i];
        g.x = damp(g.x, ax, lam[i], dt);
        g.y = damp(g.y, ay, lam[i], dt);
        const stretch = 1 + Heart.beat * 0.22 + Math.min(Math.abs(View.vy) / 2600, 0.6);
        const gx = (g.x - ax) * 1.6 + base[i] * stretch + Math.sin(sec * 0.9 + i) * 3;
        const gy = (g.y - ay) * 1.6;
        gEl.style.transform = `translate3d(${gx.toFixed(2)}px, ${gy.toFixed(2)}px, 0)`;
      });

      if (this.glow) {
        this.glow.style.transform = `scale(${(1 + Heart.beat * 0.07 + p * 0.2).toFixed(4)})`;
        this.glow.style.opacity = (0.82 + Heart.beat * 0.18 - p * 0.4).toFixed(3);
      }
      if (this.copy) {
        this.copy.style.transform = `translate3d(0, ${(-p * 150).toFixed(1)}px, 0)`;
        this.copy.style.opacity = clamp(1 - p * 1.5, 0, 1).toFixed(3);
      }
      const n = this.word.length;
      this.word.forEach((s, i) => {
        s.style.transform = `translate3d(${((i - (n - 1) / 2) * p * 38).toFixed(1)}px, ${(-p * 70).toFixed(1)}px, 0)`;
      });
      this.chips.forEach((c) => {
        const x = -Hover.nx * 22 * c.depth;
        const y = -Hover.ny * 14 * c.depth - p * 240 * c.depth + Math.sin(sec * 1.3 + c.depth * 4) * 5;
        c.el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
      });
      if (this.chipEcg) this.chipEcg.setAttribute('d', ecgStrip(90, 28, 1.7, Heart.cycles * 0.6, 0.45));
      if (this.bpmEl) {
        const v = Math.round(124 + Math.sin(sec * 0.6) * 3 + (Heart.bpm - 72) * 0.35);
        if (v !== this.lastBpm) { this.bpmEl.textContent = v; this.lastBpm = v; }
      }
      this.draw(dt, sec);
    },
    draw(dt, sec) {
      const ctx = this.ctx;
      const { cw, ch } = this;
      ctx.clearRect(0, 0, cw, ch);
      ctx.globalCompositeOperation = 'lighter';
      const boost = 1 + Heart.beat * 0.55 + Math.min(Math.abs(View.vy) / 1500, 1.5);
      for (let i = 0; i < this.parts.length; i++) {
        const q = this.parts[i];
        q.x -= q.sp * boost * dt;
        if (q.x + q.len < -20) { this.parts[i] = this.spawn(false); continue; }
        const g = ctx.createLinearGradient(q.x, 0, q.x + q.len, 0);
        g.addColorStop(0, `rgba(205, 222, 255, ${q.a})`);
        g.addColorStop(1, 'rgba(90, 130, 255, 0)');
        ctx.strokeStyle = g;
        ctx.lineWidth = q.w;
        ctx.beginPath();
        ctx.moveTo(q.x, q.y);
        ctx.lineTo(q.x + q.len, q.y);
        ctx.stroke();
      }
      for (const d of this.dust) {
        const y = ((d.y * ch - sec * d.s) % ch + ch) % ch;
        const a = 0.18 + 0.22 * Math.sin(sec * 1.4 + d.ph);
        ctx.fillStyle = `rgba(170, 200, 255, ${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(d.x * cw, y, d.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
    },
  };

  /* ===================================================================
     MARQUEE — velocity coupled, flips with scroll direction
     =================================================================== */
  const Marquee = {
    el: null,
    init() {
      this.el = qs('.marquee');
      if (!this.el) return;
      this.track = qs('.marquee__track', this.el);
      const html = this.track.innerHTML;
      this.track.innerHTML = html + html + html;
      this.x = 0;
      this.dir = -1;
      this.skew = 0;
      this.measure();
    },
    measure() { if (this.track) this.unit = this.track.scrollWidth / 3; },
    tick(t, dt) {
      if (!this.el) return;
      const r = this.el.getBoundingClientRect();
      if (r.bottom < -50 || r.top > View.h + 50) return;
      if (View.vy > 2) this.dir = -1;
      else if (View.vy < -2) this.dir = 1;
      const speed = 70 + Math.min(Math.abs(View.vy) * 0.4, 1100);
      this.x += this.dir * speed * dt;
      if (this.unit > 0) {
        while (this.x <= -this.unit) this.x += this.unit;
        while (this.x > 0) this.x -= this.unit;
      }
      this.skew = damp(this.skew, clamp(-View.vy * 0.005, -9, 9), 8, dt);
      this.track.style.transform = `translate3d(${this.x.toFixed(2)}px, 0, 0) skewX(${this.skew.toFixed(2)}deg)`;
    },
  };

  /* ===================================================================
     APP PANELS — perspective entrance + photo parallax
     =================================================================== */
  const Panels = {
    items: [],
    init() {
      this.health = qs('[data-panel]');
      this.items = qsa('.app-panel').map((el) => ({ el, photo: qs('.app-panel__photo', el) }));
    },
    tick() {
      for (const it of this.items) {
        const r = it.el.getBoundingClientRect();
        if (r.bottom < -100 || r.top > View.h + 100) continue;
        if (it.photo) {
          const k = (r.top + r.height / 2 - View.h / 2) / View.h;
          it.photo.style.transform = `translate3d(0, ${(k * -46).toFixed(2)}px, 0)`;
        }
        if (it.el === this.health) {
          const e = ease.outCubic(clamp((View.h - r.top) / (View.h * 0.85), 0, 1));
          it.el.style.transform = `perspective(1800px) rotateX(${((1 - e) * 16).toFixed(3)}deg) scale(${(0.9 + e * 0.1).toFixed(4)})`;
        }
      }
    },
  };

  /* ===================================================================
     GAUGE + TRACKER
     =================================================================== */
  const buildGauge = (g) => {
    const group = qs('.gauge__ticks', g);
    const dot = qs('.gauge__dot', g);
    const N = 55;
    const cx = 120;
    const cy = 108;
    const a0 = 200;
    const a1 = -20;
    const ticks = [];
    for (let i = 0; i < N; i++) {
      const a = ((a0 + ((a1 - a0) * i) / (N - 1)) * Math.PI) / 180;
      const major = i % 6 === 0;
      const r1 = 92;
      const r2 = major ? 74 : 79;
      const line = doc.createElementNS(SVGNS, 'line');
      line.setAttribute('x1', (cx + r1 * Math.cos(a)).toFixed(2));
      line.setAttribute('y1', (cy - r1 * Math.sin(a)).toFixed(2));
      line.setAttribute('x2', (cx + r2 * Math.cos(a)).toFixed(2));
      line.setAttribute('y2', (cy - r2 * Math.sin(a)).toFixed(2));
      if (major) line.classList.add('is-major');
      group.appendChild(line);
      ticks.push(line);
    }
    const api = {
      k: -1,
      set(p) {
        p = clamp(p, 0, 1);
        const k = Math.round(p * (N - 1));
        if (k !== this.k) {
          ticks.forEach((tk, i) => tk.classList.toggle('on', i <= k && p > 0.001));
          this.k = k;
        }
        const a = ((a0 + (a1 - a0) * p) * Math.PI) / 180;
        dot.setAttribute('cx', (cx + 66 * Math.cos(a)).toFixed(2));
        dot.setAttribute('cy', (cy - 66 * Math.sin(a)).toFixed(2));
      },
    };
    api.set(g.dataset.static ? parseFloat(g.dataset.static) : 0);
    return api;
  };

  const fmtTime = (sec) => `${pad(Math.floor(sec / 60))}:${pad(Math.floor(sec % 60))}`;

  const Tracker = {
    sec: null,
    init() {
      qsa('[data-gauge][data-static]').forEach((g) => buildGauge(g));
      this.sec = qs('.tracker');
      if (!this.sec) return;
      this.panel = qs('.tracker__panel', this.sec);
      this.run = qs('.tracker .run');
      this.gauge = buildGauge(qs('.tracker [data-gauge]'));
      this.els = {
        val: qs('.js-gauge-val', this.sec),
        rd: qs('.js-r-duration', this.sec),
        rk: qs('.js-r-distance', this.sec),
        td: qs('.js-t-duration', this.sec),
        tk: qs('.js-t-distance', this.sec),
        tp: qs('.js-t-pace', this.sec),
      };
      this.prog = 0;
      this.smart = true;
      this.mStart = null;
      this.last = '';
      const toggle = qs('[data-toggle-smart]', this.sec);
      if (toggle) {
        toggle.addEventListener('click', () => {
          this.smart = !this.smart;
          toggle.classList.toggle('is-on', this.smart);
          toggle.setAttribute('aria-checked', String(this.smart));
          qs('.toggle__txt', toggle).textContent = this.smart ? 'On' : 'Off';
          this.run.classList.toggle('is-paused', !this.smart);
          Toast.show(this.smart ? 'Smart tracking on · auto mode resumed' : 'Smart tracking paused');
        });
      }
    },
    tick(t, dt) {
      if (!this.sec) return;
      let p;
      if (isPinned()) {
        const r = this.sec.getBoundingClientRect();
        if (r.bottom < -200 || r.top > View.h + 200) return;
        p = map(-r.top / Math.max(1, r.height - View.h), 0.04, 0.72, 0, 1);
      } else {
        const r = this.panel.getBoundingClientRect();
        if (this.mStart === null && r.top < View.h * 0.7) this.mStart = t;
        p = this.mStart === null ? 0 : ease.outCubic(clamp((t - this.mStart) / 2800, 0, 1));
      }
      if (this.smart) {
        this.prog = damp(this.prog, p, 7, dt);
        if (Math.abs(this.prog - p) < 0.0008) this.prog = p;
      }
      const q = this.prog;
      this.gauge.set(q * 0.5);
      const secs = q * 2756;
      const km = q * 4.2;
      const pace = km > 0.05 ? secs / km : 0;
      const sig = `${Math.round(q * 50)}|${Math.floor(secs)}|${km.toFixed(1)}`;
      if (sig !== this.last) {
        this.last = sig;
        this.els.val.textContent = Math.round(q * 50);
        this.els.rd.textContent = this.els.td.textContent = fmtTime(secs);
        this.els.rk.textContent = this.els.tk.textContent = km.toFixed(1);
        this.els.tp.textContent = `${Math.floor(pace / 60)}'${pad(Math.floor(pace % 60))}"`;
      }
    },
  };

  /* ===================================================================
     PHONES — 3D choreography
     =================================================================== */
  const Phones = {
    sec: null,
    init() {
      this.sec = qs('.showcase');
      if (!this.sec) return;
      this.stage = qs('.phones', this.sec);
      this.phones = qsa('.phone', this.sec);
      this.applied = false;
      this.F = [
        { x: -1, y: 0.1, z: -90, ry: 15, rz: -1.5 },
        { x: 0, y: -0.07, z: 70, ry: 0, rz: 0 },
        { x: 1, y: 0.04, z: -90, ry: -15, rz: 1.5 },
      ];
      this.delay = [0.07, 0, 0.14];
    },
    tick(t, dt) {
      if (!this.sec) return;
      if (!isPinned()) {
        if (this.applied) { this.phones.forEach((ph) => { ph.style.transform = ''; ph.style.removeProperty('--sheen'); }); this.applied = false; }
        return;
      }
      const r = this.sec.getBoundingClientRect();
      if (r.bottom < -100 || r.top > View.h + 100) return;
      this.applied = true;
      const p = clamp(-r.top / Math.max(1, r.height - View.h), 0, 1);
      const stageH = this.stage.clientHeight || View.h * 0.7;
      const s = clamp(stageH / 830, 0.5, 1.05);
      const spread = Math.min(350, (View.w - 300 * s) / 2.7) * (s > 0.8 ? 1 : 0.92);
      const sec = t / 1000;
      const orbit = ease.inOutCubic(clamp((p - 0.45) / 0.55, 0, 1));
      this.phones.forEach((ph, i) => {
        const f = this.F[i];
        const e = ease.outQuart(clamp((p - this.delay[i]) / 0.4, 0, 1));
        const x = lerp(0, f.x * spread, e);
        const y = lerp(stageH * 1.05, f.y * stageH - stageH * 0.04, e) + Math.sin(sec * 1.2 + i * 1.7) * 6 * e;
        const z = lerp(-380, f.z, e);
        const rx = lerp(58, 0, e) - Hover.ny * 3 * e;
        const ry = lerp((i - 1) * -10, f.ry, e) + Hover.nx * 6 * e + (orbit - 0.5) * -18 * e;
        const rz = lerp((i - 1) * 14, f.rz, e);
        const sc = s * lerp(0.82, 1, e);
        ph.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, ${z.toFixed(1)}px) rotateX(${rx.toFixed(3)}deg) rotateY(${ry.toFixed(3)}deg) rotateZ(${rz.toFixed(3)}deg) scale(${sc.toFixed(4)})`;
        ph.style.setProperty('--sheen', `${(100 - clamp((p - 0.42 - i * 0.04) / 0.4, 0, 1) * 100).toFixed(1)}%`);
        ph.style.setProperty('--cap', map(p, 0.48, 0.62, 0, 1).toFixed(3));
      });
    },
  };

  /* ===================================================================
     PROGRAMS — vertical scroll drives a horizontal track
     =================================================================== */
  const Programs = {
    sec: null,
    init() {
      this.sec = qs('.programs');
      if (!this.sec) return;
      this.track = qs('.programs__track', this.sec);
      this.bar = qs('.programs__progress', this.sec);
      this.cards = qsa('.program', this.sec).map((el) => ({ el, img: qs('img', el), s: 1 }));
      this.measure();
    },
    measure() {
      if (!this.sec) return;
      if (isPinned()) {
        this.track.style.width = 'max-content';
        this.dist = Math.max(0, this.track.offsetWidth - View.w);
        this.sec.style.height = `${Math.round(this.dist + View.h)}px`;
      } else {
        this.track.style.width = '';
        this.track.style.transform = '';
        this.sec.style.height = '';
        this.dist = 0;
      }
    },
    tick(t, dt) {
      if (!this.sec || !isPinned()) return;
      const r = this.sec.getBoundingClientRect();
      if (r.bottom < -100 || r.top > View.h + 100) return;
      const p = clamp(-r.top / Math.max(1, r.height - View.h), 0, 1);
      this.track.style.transform = `translate3d(${(-p * this.dist).toFixed(2)}px, 0, 0)`;
      if (this.bar) this.bar.style.setProperty('--p', p.toFixed(4));
      for (const c of this.cards) {
        const cr = c.el.getBoundingClientRect();
        const k = (cr.left + cr.width / 2 - View.w / 2) / View.w;
        c.s = damp(c.s, c.el.classList.contains('is-hover') ? 1.07 : 1, 5, dt);
        c.img.style.setProperty('--px', `${(k * -70).toFixed(2)}px`);
        c.img.style.setProperty('--ps', c.s.toFixed(4));
      }
    },
  };

  /* ===================================================================
     MANIFESTO — words light up with scroll
     =================================================================== */
  const Manifesto = {
    words: [],
    init() {
      this.el = qs('.manifesto__text');
      if (!this.el) return;
      this.words = qsa('.w', this.el).map((el) => ({ el, o: -1 }));
    },
    tick() {
      if (!this.words.length) return;
      const r = this.el.getBoundingClientRect();
      if (r.bottom < -200 || r.top > View.h + 200) return;
      const p = clamp((View.h * 0.82 - r.top) / (r.height + View.h * 0.38), 0, 1);
      const n = this.words.length;
      this.words.forEach((w, i) => {
        const o = 0.14 + 0.86 * clamp(p * (n + 3) - i, 0, 1);
        if (Math.abs(o - w.o) > 0.005) { w.el.style.setProperty('--o', o.toFixed(3)); w.o = o; }
      });
    },
  };

  /* ===================================================================
     COUNTERS + LIVE NUMBERS
     =================================================================== */
  const Counters = {
    items: [],
    init() {
      this.items = qsa('[data-count]').map((el) => ({ el, to: parseFloat(el.dataset.count) || 0, start: null, done: false }));
      this.featBpm = qs('.js-feat-bpm');
    },
    tick(t) {
      if (!Reveal.started) return;
      for (const c of this.items) {
        if (c.done) continue;
        if (c.start === null) {
          const r = c.el.getBoundingClientRect();
          if (r.top < View.h * 0.88 && r.bottom > 0) c.start = t;
          else continue;
        }
        const k = clamp((t - c.start) / 1900, 0, 1);
        c.el.textContent = Math.round(c.to * ease.outExpo(k));
        if (k >= 1) c.done = true;
      }
      if (this.featBpm) {
        const v = Math.round(126 + Math.sin(t / 900) * 4 + (Heart.bpm - 72) * 0.3);
        if (v !== this.lastFeat) { this.featBpm.textContent = v; this.lastFeat = v; }
      }
    },
  };

  /* ===================================================================
     TOAST
     =================================================================== */
  const Toast = {
    token: 0,
    show(msg) {
      const el = qs('.toast');
      if (!el) return;
      el.textContent = msg;
      el.classList.add('is-show');
      const token = ++this.token;
      Ticker.after(2800, () => { if (token === this.token) el.classList.remove('is-show'); });
    },
  };

  /* ===================================================================
     DASHBOARD INTERACTIONS
     =================================================================== */
  const Dashboard = {
    init() {
      const readouts = {
        Steps: ['Steps this week', '38,420'],
        Time: ['Active time', '6h 12m'],
        Calories: ['Calories burned', '3,284 kcal'],
        Achievements: ['Badges earned', '14'],
      };
      const group = qs('.health .ws__icons');
      const label = qs('.ws__readout-label');
      const value = qs('.ws__readout-value');
      if (group && label && value) {
        group.addEventListener('click', (e) => {
          const b = e.target.closest('.icon-circle');
          if (!b) return;
          qsa('.icon-circle', group).forEach((x) => {
            const on = x === b;
            x.classList.toggle('is-active', on);
            x.setAttribute('aria-pressed', String(on));
          });
          const [l, v] = readouts[b.getAttribute('aria-label')] || ['', ''];
          label.textContent = l;
          value.textContent = v;
          value.animate([{ opacity: 0, transform: 'translateY(8px)' }, { opacity: 1, transform: 'none' }], { duration: 450, easing: 'cubic-bezier(.22,1,.36,1)' });
        });
      }

      let total = 20;
      const names = ['Evening run · 3 km', 'Boxing rounds · 4 × 3 min', 'Mobility flow · 15 min', 'Interval sprints · 8 × 200 m'];
      let ni = 0;
      const ratio = qs('.js-task-ratio');
      const add = qs('[data-add-task]');
      if (add && ratio) {
        add.addEventListener('click', () => {
          if (total >= 30) { Toast.show('Today’s plan is full · great ambition!'); return; }
          total++;
          ratio.textContent = `12/${total}`;
          Toast.show(`New task added · ${names[ni++ % names.length]}`);
        });
      }

      const viewAll = qs('[data-view-all]');
      const list = qs('.prev__list');
      if (viewAll && list) {
        viewAll.setAttribute('aria-expanded', 'false');
        viewAll.addEventListener('click', () => {
          const open = list.hidden;
          list.hidden = !open;
          qsa('li', list).forEach((li, i) => li.style.setProperty('--i', i));
          viewAll.textContent = open ? 'Hide' : 'View All';
          viewAll.setAttribute('aria-expanded', String(open));
        });
      }

      const top = qs('[data-to-top]');
      if (top) top.addEventListener('click', () => Smooth.scrollTo(0));
    },
  };

  /* ===================================================================
     AUTH MODAL
     =================================================================== */
  const Modal = {
    el: null,
    isOpen: false,
    init() {
      this.el = qs('#auth');
      if (!this.el) return;
      this.form = qs('.modal__form', this.el);
      this.success = qs('.modal__success', this.el);
      this.title = qs('#authTitle', this.el);
      this.sub = qs('.modal__form .modal__sub', this.el);
      this.error = qs('.modal__error', this.el);
      this.submitLabel = qs('.modal__form .btn-signup__label', this.el);
      this.pill = qs('.modal__tab-pill', this.el);
      this.tabs = qsa('[data-tab]', this.el);
      this.nameOut = qs('.js-auth-name', this.el);

      doc.addEventListener('click', (e) => {
        const b = e.target.closest('[data-auth]');
        if (b) { e.preventDefault(); this.open(b.dataset.auth, b.dataset.program); }
      });
      qsa('[data-close]', this.el).forEach((b) => b.addEventListener('click', () => this.close()));
      this.tabs.forEach((tb) => tb.addEventListener('click', () => this.setMode(tb.dataset.tab)));
      this.el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') { e.preventDefault(); this.close(); }
        if (e.key === 'Tab') trapFocus(e, qs('.modal__card', this.el));
        if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && e.target.matches('[role="tab"]')) {
          e.preventDefault();
          const next = this.mode === 'signup' ? 'login' : 'signup';
          this.setMode(next);
          qs(`[data-tab="${next}"]`, this.el).focus();
        }
      });
      this.form.addEventListener('submit', (e) => this.submit(e));
      qsa('input', this.form).forEach((inp) => inp.addEventListener('input', () => {
        inp.removeAttribute('aria-invalid');
        this.error.textContent = '';
      }));
    },
    setMode(mode, program) {
      this.mode = mode === 'login' ? 'login' : 'signup';
      this.el.dataset.mode = this.mode;
      this.tabs.forEach((tb) => {
        const on = tb.dataset.tab === this.mode;
        tb.setAttribute('aria-selected', String(on));
        tb.tabIndex = on ? 0 : -1;
      });
      this.pill.style.transform = this.mode === 'login' ? 'translateX(100%)' : 'none';
      const pw = qs('input[name="password"]', this.form);
      pw.setAttribute('autocomplete', this.mode === 'login' ? 'current-password' : 'new-password');
      if (this.mode === 'login') {
        this.title.textContent = 'Welcome back';
        this.sub.textContent = 'Log in to pick up right where you left off.';
        this.submitLabel.textContent = 'Log in';
      } else {
        this.title.textContent = program ? `Start ${program}` : 'Create your account';
        this.sub.textContent = program ? 'Create a free account to begin this program.' : 'Fuel your fitness journey in under a minute.';
        this.submitLabel.textContent = 'Create account';
      }
      this.error.textContent = '';
    },
    open(mode, program) {
      if (!this.el || this.isOpen) return;
      if (Menu.isOpen) Menu.close(false);
      this.isOpen = true;
      this.lastFocus = doc.activeElement;
      this.form.reset();
      qsa('input', this.form).forEach((i) => i.removeAttribute('aria-invalid'));
      this.form.hidden = false;
      this.success.hidden = true;
      qsa('.modal__tabs', this.el).forEach((tb) => { tb.hidden = false; });
      this.setMode(mode, program);
      this.el.hidden = false;
      lockScroll();
      void this.el.offsetWidth;
      this.el.classList.add('is-open');
      Ticker.after(80, () => {
        const first = qs(this.mode === 'login' ? 'input[name="email"]' : 'input[name="name"]', this.form);
        if (first) first.focus({ preventScroll: true });
      });
    },
    close() {
      if (!this.el || !this.isOpen) return;
      this.isOpen = false;
      this.el.classList.remove('is-open');
      unlockScroll();
      const token = (this.token = (this.token || 0) + 1);
      Ticker.after(500, () => { if (token === this.token && !this.isOpen) this.el.hidden = true; });
      if (this.lastFocus && this.lastFocus.focus) this.lastFocus.focus({ preventScroll: true });
    },
    submit(e) {
      e.preventDefault();
      const email = qs('input[name="email"]', this.form);
      const pw = qs('input[name="password"]', this.form);
      const name = qs('input[name="name"]', this.form);
      let msg = '';
      let bad = null;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.value.trim())) { msg = 'Please enter a valid email address.'; bad = email; }
      else if (pw.value.length < 8) { msg = 'Your password needs at least 8 characters.'; bad = pw; }
      if (bad) {
        bad.setAttribute('aria-invalid', 'true');
        this.error.textContent = msg;
        bad.focus();
        qs('.modal__card', this.el).animate(
          [{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(0)' }],
          { duration: 380, easing: 'ease-out' },
        );
        return;
      }
      const display = (this.mode === 'signup' && name.value.trim()) ? name.value.trim().split(/\s+/)[0] : email.value.trim().split('@')[0];
      this.nameOut.textContent = display || 'athlete';
      this.form.reset();
      this.form.hidden = true;
      qsa('.modal__tabs', this.el).forEach((tb) => { tb.hidden = true; });
      this.success.hidden = false;
      const cont = qs('.modal__success [data-close]', this.el);
      if (cont) Ticker.after(60, () => cont.focus({ preventScroll: true }));
    },
  };

  /* ===================================================================
     ANCHORS
     =================================================================== */
  const initAnchors = () => {
    doc.addEventListener('click', (e) => {
      const a = e.target.closest('a[href^="#"]');
      if (!a) return;
      const id = a.getAttribute('href');
      if (id.length < 2) return;
      const target = doc.getElementById(id.slice(1));
      if (!target) return;
      e.preventDefault();
      if (Menu.isOpen) Menu.close(false);
      if (id === '#main') { target.setAttribute('tabindex', '-1'); target.focus(); return; }
      scrollToEl(target);
    });
  };

  /* ===================================================================
     PRELOADER → INTRO
     =================================================================== */
  let introDone = false;
  let resolveIntro;
  const introPromise = new Promise((r) => { resolveIntro = r; });
  const Intro = {
    start() {
      if (introDone) return;
      introDone = true;
      root.classList.add('is-ready');
      Reveal.start();
      resolveIntro();
    },
  };

  const Loader = {
    el: null,
    init() {
      this.el = qs('#loader');
      if (!this.el || reduceMotion || params.has('nointro')) {
        if (this.el) this.el.remove();
        this.el = null;
        Intro.start();
        return;
      }
      lockScroll();
      this.line = qs('.loader__ecg-line', this.el);
      this.svg = qs('.loader__ecg', this.el);
      this.count = qs('.loader__count b', this.el);
      this.inner = qs('.loader__inner', this.el);
      this.rings = qsa('.loader__rings i', this.el);
      this.real = 0;
      this.phase = 'load';
      this.t0 = null;
      this.lastCount = -1;
      const imgs = qsa('.hero img');
      const total = imgs.length + 1;
      let loaded = 0;
      const inc = () => { loaded = Math.min(total, loaded + 1); this.real = loaded / total; };
      imgs.forEach((img) => {
        if (img.complete) inc();
        else {
          img.addEventListener('load', inc, { once: true });
          img.addEventListener('error', inc, { once: true });
        }
      });
      if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(inc, inc); else inc();
      this.unsub = Ticker.add((t, dt) => this.tick(t, dt), 'loader');
    },
    tick(t) {
      if (this.t0 === null) this.t0 = t;
      const el = t - this.t0;
      if (this.phase === 'load') {
        if (el > 8000) this.real = 1; // never get stuck
        const shown = Math.min(ease.inOutCubic(clamp(el / 2700, 0, 1)), this.real);
        this.line.style.setProperty('--draw', (1 - shown).toFixed(4));
        const c = Math.round(shown * 100);
        if (c !== this.lastCount) { this.count.textContent = pad(c, 3); this.lastCount = c; }
        if (shown >= 1) {
          this.phase = 'reveal';
          this.tr0 = t;
          const r = this.svg.getBoundingClientRect();
          this.mx = r.left + (252 / 600) * r.width;
          this.my = r.top + (6 / 120) * r.height;
          this.maxR = Math.hypot(Math.max(this.mx, View.w - this.mx), Math.max(this.my, View.h - this.my)) + 40;
          this.el.style.setProperty('--mx', `${this.mx.toFixed(1)}px`);
          this.el.style.setProperty('--my', `${this.my.toFixed(1)}px`);
        }
      } else if (this.phase === 'reveal') {
        const k = clamp((t - this.tr0) / 1400, 0, 1);
        this.inner.style.opacity = (1 - clamp(k / 0.3, 0, 1)).toFixed(3);
        this.inner.style.transform = `scale(${(1 + ease.outCubic(k) * 0.08).toFixed(4)})`;
        const rk = ease.inOutCubic(clamp((k - 0.1) / 0.9, 0, 1));
        this.el.style.setProperty('--mr', `${(rk * this.maxR).toFixed(1)}px`);
        this.rings.forEach((ring, i) => {
          const q = clamp((k - i * 0.09) / 0.75, 0, 1);
          ring.style.transform = `scale(${(0.15 + ease.outCubic(q) * 9).toFixed(4)})`;
          ring.style.opacity = (q > 0 ? (1 - q) * 0.9 : 0).toFixed(3);
        });
        if (k >= 0.18) Intro.start();
        if (k >= 1) {
          this.unsub();
          this.el.remove();
          this.el = null;
          unlockScroll();
        }
      }
    },
  };

  /* ===================================================================
     RESIZE
     =================================================================== */
  const onResize = () => {
    measureView();
    safe('island.measure', () => Island.measure());
    safe('programs.measure', () => Programs.measure());
    safe('hero.canvas', () => Hero.resizeCanvas());
    safe('marquee.measure', () => Marquee.measure());
  };

  /* ===================================================================
     BOOT
     =================================================================== */
  const boot = () => {
    measureView();
    safe('smooth', () => Smooth.init());
    safe('reveal', () => Reveal.init());
    safe('cursor', () => Cursor.init());
    safe('hover', () => Hover.init());
    safe('magnetic', () => Magnetic.init());
    safe('tilt', () => Tilt.init());
    safe('ripples', () => initRipples());
    safe('island', () => Island.init());
    safe('sections', () => Sections.init());
    safe('menu', () => Menu.init());
    safe('hero', () => Hero.init());
    safe('marquee', () => Marquee.init());
    safe('panels', () => Panels.init());
    safe('tracker', () => Tracker.init());
    safe('phones', () => Phones.init());
    safe('programs', () => Programs.init());
    safe('manifesto', () => Manifesto.init());
    safe('counters', () => Counters.init());
    safe('dashboard', () => Dashboard.init());
    safe('modal', () => Modal.init());
    safe('anchors', () => initAnchors());

    // order matters: scroll first, then read it, then the heart, then everything else
    Ticker.add((t, dt) => Smooth.tick(t, dt), 'smooth');
    Ticker.add(updateView, 'view');
    Ticker.add((t, dt) => Heart.update(t, dt), 'heart');
    Ticker.add((t, dt) => Hover.tick(t, dt), 'hover');
    Ticker.add(() => Sections.tick(), 'sections');
    Ticker.add((t, dt) => Island.tick(t, dt), 'island');
    Ticker.add(() => Reveal.tick(), 'reveal');
    Ticker.add((t, dt) => Hero.tick(t, dt), 'hero');
    Ticker.add((t, dt) => Marquee.tick(t, dt), 'marquee');
    Ticker.add(() => Panels.tick(), 'panels');
    Ticker.add((t, dt) => Tracker.tick(t, dt), 'tracker');
    Ticker.add((t, dt) => Phones.tick(t, dt), 'phones');
    Ticker.add((t, dt) => Programs.tick(t, dt), 'programs');
    Ticker.add(() => Manifesto.tick(), 'manifesto');
    Ticker.add((t) => Counters.tick(t), 'counters');
    Ticker.add((t, dt) => Magnetic.tick(t, dt), 'magnetic');
    Ticker.add((t, dt) => Tilt.tick(t, dt), 'tilt');
    Ticker.add((t, dt) => Cursor.tick(t, dt), 'cursor');

    safe('loader', () => Loader.init());

    let rT = 0;
    addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(onResize, 140); });
    addEventListener('load', onResize);
    if (doc.fonts && doc.fonts.ready) doc.fonts.ready.then(onResize, () => {});

    Ticker.start();
  };

  /* ===================================================================
     PUBLIC API — used by the film director and handy for debugging
     =================================================================== */
  const allImagesReady = () => Promise.all(
    qsa('img').map((img) => (img.complete && img.naturalWidth ? img.decode().catch(() => {}) : new Promise((res) => {
      img.addEventListener('load', () => img.decode().then(res, res), { once: true });
      img.addEventListener('error', res, { once: true });
    }))),
  );
  const pointerAt = (type, x, y) => {
    const target = doc.elementFromPoint(x, y) || doc.body;
    const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
    target.dispatchEvent(new Ctor(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: x, clientY: y, pointerType: 'mouse', isPrimary: true, pointerId: 1,
      button: 0, buttons: type === 'pointerdown' || type === 'mousedown' ? 1 : 0,
    }));
    return target;
  };

  window.FP = {
    ready: Promise.all([doc.fonts ? doc.fonts.ready : Promise.resolve(), allImagesReady()]).then(() => true),
    intro: introPromise,
    get introDone() { return introDone; },
    heart: Heart,
    view: View,
    scrollTo: (y, immediate = false) => Smooth.scrollTo(y, immediate),
    // a hard cut: move the page without registering scroll velocity (no heart-rate spike)
    jump: (y) => { Smooth.scrollTo(y, true); View.y = window.scrollY; View.vy = 0; },
    top: (sel) => { const el = qs(sel); return el ? el.getBoundingClientRect().top + window.scrollY : 0; },
    rect: (sel) => { const el = qs(sel); return el ? el.getBoundingClientRect().toJSON() : null; },
    pointer: (x, y) => pointerAt('pointermove', x, y),
    press: (x, y) => { pointerAt('pointerdown', x, y); },
    release: (x, y) => { pointerAt('pointerup', x, y); return pointerAt('click', x, y); },
    openMenu: () => Menu.open(),
    closeMenu: () => Menu.close(),
    toast: (m) => Toast.show(m),
  };

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
