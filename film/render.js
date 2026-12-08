#!/usr/bin/env node
/*
 * Renders the film frame by frame, with real motion blur.
 *
 *   node film/render.js --out /tmp/frames [--from 0] [--to N] [--step 1] [--workers 3] [--dpr 2] [--blur 1]
 *
 * The director says how many sub-frame samples each frame needs (one when nothing moves, up to 16
 * on a whip pan). Every sample is captured; film/blur.py then averages them in linear light into
 * the final frame (a 180° shutter). Each worker owns a contiguous slice of frames: it replays every
 * earlier sample without capturing (the virtual clock makes that replay exact), then captures its
 * slice. Writes <out>/f_00000.jpg (or f_00000_00.jpg … per sample), samples.json and cues.json.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const OUT = path.resolve(args.out || path.join(ROOT, 'film', 'frames'));
const STEP = Math.max(1, +args.step || 1);
const WORKERS = Math.max(1, +args.workers || 1);
const QUALITY = +args.quality || 94;
const DPR = +args.dpr || 1;
const BLUR = args.blur === undefined ? true : args.blur !== '0';
fs.mkdirSync(OUT, { recursive: true });

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon' };
const serve = () => new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    const file = path.join(ROOT, url === '/' ? 'index.html' : url);
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    });
  });
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const pad = (n, w = 5) => String(n).padStart(w, '0');
// The last two flags matter for correctness: every capture waits until all tiles are rasterised
// and every image is decoded, so a frame can never show a half-painted (blank) page after a jump.
const LAUNCH = { args: ['--force-color-profile=srgb', '--disable-lcd-text', '--font-render-hinting=none', '--hide-scrollbars',
  ...(process.env.FILM_FAST_PAINT ? [] : ['--run-all-compositor-stages-before-draw', '--disable-checker-imaging'])] };

async function openDirector(base) {
  const browser = await chromium.launch(LAUNCH);
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: DPR });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  await page.addInitScript({ path: path.join(__dirname, 'vtime.js') });
  await page.goto(`${base}/film/director.html?render${args.query ? `&${args.query}` : ''}`, { waitUntil: 'load' });
  const info = await page.evaluate(() => window.director.ready);
  return { browser, page, errors, info };
}

async function worker(id, base, from, to, total) {
  const { browser, page, errors, info } = await openDirector(base);
  const cdp = await page.context().newCDPSession(page);
  // replay up to the slice without capturing
  const BATCH = 30;
  for (let f = 0; f < from; f += BATCH) {
    const n = Math.min(BATCH, from - f);
    await page.evaluate(([a, b]) => { for (let i = a; i < b; i++) window.director.renderFrame(i); }, [f, f + n]);
  }
  const t0 = Date.now();
  let shots = 0;
  const blurred = {};
  for (let f = from; f < to; f++) {
    const want = (f - from) % STEP === 0;
    const n = await page.evaluate((i) => window.director.samples(i), f);
    if (!want) { await page.evaluate((i) => window.director.renderFrame(i), f); continue; }
    const capN = BLUR ? n : 1;
    for (let k = 0; k < n; k++) {
      await page.evaluate(([i, j]) => window.director.renderSample(i, j), [f, k]);
      if (k >= capN) continue;
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: QUALITY, fromSurface: true });
      const name = capN === 1 ? `f_${pad(f)}.jpg` : `f_${pad(f)}_${pad(k, 2)}.jpg`;
      fs.writeFileSync(path.join(OUT, name), Buffer.from(data, 'base64'));
      shots++;
    }
    if (capN > 1) blurred[f] = capN;
    if ((f - from) % 120 === 0) {
      const per = (Date.now() - t0) / Math.max(1, shots);
      process.stdout.write(`[w${id}] ${f + 1}/${to}  ${shots} shots  ${per.toFixed(0)} ms/shot\n`);
    }
  }
  // the last slice has replayed every frame, so its telemetry covers the whole film
  const cues = to === total ? await page.evaluate(() => window.director.cues()) : null;
  await browser.close();
  return { id, errors, cues, info, shots, blurred, ms: Date.now() - t0 };
}

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  // plan: how many samples every frame needs
  const planner = await openDirector(base);
  const total = await planner.page.evaluate(() => window.director.FRAMES);
  const counts = await planner.page.evaluate((n) => Array.from({ length: n }, (_, f) => window.director.samples(f)), total);
  await planner.browser.close();
  const from = Math.max(0, +args.from || 0);
  const to = Math.min(total, +args.to || total);
  const cost = counts.map((n, f) => (f >= from && f < to && (f - from) % STEP === 0 ? (BLUR ? n : 1) : 0));
  const sumN = counts.slice(from, to).reduce((a, b) => a + b, 0);
  console.log(`frames ${from}..${to}: ${sumN} samples (${(sumN / Math.max(1, to - from)).toFixed(2)} per frame), max ${Math.max(...counts.slice(from, to))}`);
  // balance the slices: capture cost plus the replay every later worker pays first (about a tenth)
  const REPLAY = 0.1;
  const prefix = [0];
  for (let f = 0; f < total; f++) prefix.push(prefix[f] + counts[f]);
  const capPrefix = [0];
  for (let f = 0; f < total; f++) capPrefix.push(capPrefix[f] + cost[f]);
  const workCost = (a, b) => (capPrefix[b] - capPrefix[a]) + REPLAY * prefix[a];
  // smallest per-worker budget for which greedy slices cover the range
  const greedy = (budget) => {
    const s = [];
    let c = from;
    for (let i = 0; i < WORKERS && c < to; i++) {
      let e = to;
      if (i < WORKERS - 1) { e = c + 1; while (e < to && workCost(c, e) < budget) e++; }
      s.push([c, e]);
      c = e;
    }
    return s;
  };
  let lo = 0, hi = capPrefix[to] + REPLAY * prefix[to] + 1;
  for (let it = 0; it < 50; it++) {
    const mid = (lo + hi) / 2;
    const s = greedy(mid);
    const [a, b] = s[s.length - 1];
    if (workCost(a, b) <= mid) hi = mid; else lo = mid;
  }
  const slices = greedy(hi);
  console.log('slices', JSON.stringify(slices));
  const t0 = Date.now();
  const results = await Promise.all(slices.map(([a, b], i) => worker(i, base, a, b, total)));
  server.close();
  const errors = [...planner.errors, ...results.flatMap((r) => r.errors)];
  const cues = results.find((r) => r.cues);
  if (cues) fs.writeFileSync(path.join(OUT, 'cues.json'), JSON.stringify(cues.cues, null, 1));
  const blurred = Object.assign({}, ...results.map((r) => r.blurred));
  const prev = fs.existsSync(path.join(OUT, 'samples.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'samples.json'), 'utf8')) : {};
  fs.writeFileSync(path.join(OUT, 'samples.json'), JSON.stringify({ ...prev, ...blurred }));
  console.log('anchors', JSON.stringify(results[0].info.anchors));
  console.log(`done: ${results.reduce((s, r) => s + r.shots, 0)} shots in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log('ERRORS:', errors.length ? `\n${[...new Set(errors)].join('\n')}` : 'none');
})();
