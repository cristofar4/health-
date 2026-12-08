/*
 * Virtual time for deterministic frame-by-frame capture.
 * Injected into every frame before page scripts run. Real time no longer moves anything:
 * rAF, timers, performance.now(), Date.now() and every CSS/Web animation follow __vt.advance(ms).
 */
(() => {
  if (window.__vt) return;
  let now = 0;
  const EPOCH = 1765000000000;

  const nativeRaf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  let rafQ = new Map();
  let rafId = 1;
  window.requestAnimationFrame = (cb) => { const id = rafId++; rafQ.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { rafQ.delete(id); };

  const timers = new Map();
  let timerId = 1;
  window.setTimeout = (fn, ms = 0, ...args) => {
    const id = timerId++;
    timers.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args, every: 0 });
    return id;
  };
  window.setInterval = (fn, ms = 0, ...args) => {
    const id = timerId++;
    const every = Math.max(1, Number(ms) || 0);
    timers.set(id, { at: now + every, fn, args, every });
    return id;
  };
  window.clearTimeout = window.clearInterval = (id) => { timers.delete(id); };
  window.requestIdleCallback = (cb) => window.setTimeout(() => cb({ didTimeout: false, timeRemaining: () => 8 }), 1);
  window.cancelIdleCallback = window.clearTimeout;

  performance.now = () => now;
  Date.now = () => EPOCH + now;

  const born = new WeakMap();
  const syncAnimations = () => {
    let list;
    try { list = document.getAnimations(); } catch (e) { return; }
    for (const a of list) {
      let start = born.get(a);
      if (start === undefined) { start = now; born.set(a, start); }
      if (a.playState === 'finished') continue;
      const local = (now - start) * (a.playbackRate || 1);
      let end = Infinity;
      try { end = a.effect ? a.effect.getComputedTiming().endTime : Infinity; } catch (e) { /* ignore */ }
      try {
        if (Number.isFinite(end) && local >= end) a.finish();
        else { a.pause(); a.currentTime = local; }
      } catch (e) { /* ignore */ }
    }
  };

  // A CSS transition started by a style change (a class added at boot, say) runs on the real
  // clock until the next sync. Sync on every real frame as well, so nothing can play ahead (or
  // finish) before virtual time first moves: each animation is caught within one real frame,
  // pinned to the virtual instant it was born, and from then on follows advance() only.
  const guard = () => { syncAnimations(); nativeRaf(guard); };
  if (nativeRaf) nativeRaf(guard);

  window.__vt = {
    get now() { return now; },
    advance(ms) {
      const target = now + ms;
      for (let guard = 0; guard < 10000; guard++) {
        let pick = null;
        for (const [id, t] of timers) if (t.at <= target && (!pick || t.at < pick[1].at)) pick = [id, t];
        if (!pick) break;
        const [id, t] = pick;
        now = Math.max(now, t.at);
        if (t.every) t.at += t.every; else timers.delete(id);
        try { if (typeof t.fn === 'function') t.fn(...t.args); } catch (e) { console.error(e); }
      }
      now = target;
      const q = rafQ;
      rafQ = new Map();
      q.forEach((cb) => { try { cb(now); } catch (e) { console.error(e); } });
      syncAnimations();
    },
    sync: syncAnimations,
  };
})();
