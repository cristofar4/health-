#!/usr/bin/env node
/*
 * Renders the film frame by frame.
 *
 *   node film/render.js --out /tmp/frames [--from 0] [--to 5040] [--step 1] [--workers 3] [--quality 94]
 *
 * Each worker owns a contiguous slice of frames. It replays every earlier frame without
 * capturing (the site's virtual clock makes that replay exact), then captures its slice.
 * Writes <out>/f_00000.jpg … and <out>/cues.json (timeline for the audio mix).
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

const pad = (n) => String(n).padStart(5, '0');

async function worker(id, base, from, to, total) {
  const browser = await chromium.launch({ args: ['--force-color-profile=srgb', '--disable-lcd-text', '--font-render-hinting=none', '--hide-scrollbars'] });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: DPR });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`[${m.type()}] ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
  await page.addInitScript({ path: path.join(__dirname, 'vtime.js') });
  await page.goto(`${base}/film/director.html?render${args.query ? `&${args.query}` : ''}`, { waitUntil: 'load' });
  const info = await page.evaluate(() => window.director.ready);
  const cdp = await page.context().newCDPSession(page);

  // replay up to the slice without capturing
  const BATCH = 30;
  for (let f = 0; f < from; f += BATCH) {
    const n = Math.min(BATCH, from - f);
    await page.evaluate(([a, b]) => { for (let i = a; i < b; i++) window.director.renderFrame(i); }, [f, f + n]);
  }
  const t0 = Date.now();
  let shots = 0;
  for (let f = from; f < to; f++) {
    await page.evaluate((i) => window.director.renderFrame(i), f);
    if ((f - from) % STEP !== 0) continue;
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: QUALITY, fromSurface: true });
    fs.writeFileSync(path.join(OUT, `f_${pad(f)}.jpg`), Buffer.from(data, 'base64'));
    shots++;
    if (shots % 120 === 0) {
      const per = (Date.now() - t0) / shots;
      process.stdout.write(`[w${id}] ${f + 1}/${to}  ${per.toFixed(0)} ms/frame\n`);
    }
  }
  // the last slice has replayed every frame, so its telemetry covers the whole film
  const cues = to === total ? await page.evaluate(() => window.director.cues()) : null;
  await browser.close();
  return { id, errors, cues, info, shots, ms: Date.now() - t0 };
}

(async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  // probe the frame count
  const FRAMES = 84 * 60;
  const from = Math.max(0, +args.from || 0);
  const to = Math.min(FRAMES, +args.to || FRAMES);
  // later slices replay more frames first, so they get slightly fewer frames to capture
  const span = to - from;
  const weights = Array.from({ length: WORKERS }, (_, i) => 1 - i * 0.06);
  const wsum = weights.reduce((a, b) => a + b, 0);
  const slices = [];
  let cur = from;
  weights.forEach((w, i) => {
    const n = i === WORKERS - 1 ? to - cur : Math.round((span * w) / wsum);
    slices.push([cur, cur + n]);
    cur += n;
  });
  console.log('slices', JSON.stringify(slices));
  const t0 = Date.now();
  const results = await Promise.all(slices.map(([a, b], i) => worker(i, base, a, b, FRAMES)));
  server.close();
  const errors = results.flatMap((r) => r.errors);
  const cues = results.find((r) => r.cues);
  if (cues) fs.writeFileSync(path.join(OUT, 'cues.json'), JSON.stringify(cues.cues, null, 1));
  console.log('anchors', JSON.stringify(results[0].info.anchors));
  console.log(`done: ${results.reduce((s, r) => s + r.shots, 0)} frames in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  console.log('ERRORS:', errors.length ? `\n${[...new Set(errors)].join('\n')}` : 'none');
})();
