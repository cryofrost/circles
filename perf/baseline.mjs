// perf/baseline.mjs — repeatable baseline for the circles app (render loop + pupil pipeline).
//
// Usage:
//   npm run build
//   npx vite preview --port 4173 --host 127.0.0.1 &        # https via basicSsl
//   node perf/baseline.mjs --video perf/face.mjpeg --scenario full --runs 3
//
// Scenarios:
//   render  protocol NOT started   -> animation cost floor (no camera, no detection)
//   full    protocol started       -> animation + detectForVideo + getImageData scans
//   stress  full, 1920x1080 viewport, 4x CPU throttle
//
// No app source changes needed: hooks are injected with evaluateOnNewDocument.
import puppeteer from 'puppeteer';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const URL_ = arg('url', 'https://192.168.1.100:7777/');
const VIDEO = arg('video', '');                 // .mjpeg or .y4m with a face, looped by Chrome
const SCENARIO = arg('scenario', 'full');
const RUNS = Number(arg('runs', 3));
const DURATION_MS = Number(arg('seconds', 30)) * 1000;
const WARMUP_MS = 3000;
const THROTTLE = SCENARIO === 'stress' ? 4 : Number(arg('throttle', 1));
const VIEWPORT = SCENARIO === 'stress' ? { width: 1920, height: 1080 } : { width: 1280, height: 720 };
const HEADLESS = arg('headless', 'false') === 'true';   // keep false: real GPU matters for MediaPipe + WebGL

// ---- injected into the page before any app code runs ----
const hooks = () => {
  const S = (window.__perf = {
    frameIntervals: [], loopCost: [], getImageData: [], drawImage: [], longTasks: [],
    pupilTrace: [], recording: false,
  });
  const rec = (arr, v) => { if (S.recording) arr.push(v); };

  // Main-thread cost per frame. The app registers several rAF loops (render, stage overlay,
  // feedback), so callbacks sharing one timestamp are summed into a single frame.
  const origRAF = window.requestAnimationFrame.bind(window);
  let last = 0, cost = 0;
  window.requestAnimationFrame = cb => origRAF(t => {
    if (t !== last) {
      if (last) { rec(S.frameIntervals, t - last); rec(S.loopCost, cost); }
      last = t; cost = 0;
    }
    const s = performance.now();
    const r = cb(t);
    cost += performance.now() - s;
    return r;
  });

  // Pupil hot path: canvas readbacks and the full-frame video copy.
  const P = CanvasRenderingContext2D.prototype;
  const wrap = (name, bucket) => {
    const orig = P[name];
    P[name] = function (...a) {
      const s = performance.now();
      const r = orig.apply(this, a);
      rec(S[bucket], performance.now() - s);
      return r;
    };
  };
  wrap('getImageData', 'getImageData');
  wrap('drawImage', 'drawImage');

  new PerformanceObserver(l => {
    for (const e of l.getEntries()) rec(S.longTasks, e.duration);
  }).observe({ type: 'longtask', buffered: true });

  // Output-equivalence check: observe what the overlay shows (left/right pupil px sizes).
  window.addEventListener('DOMContentLoaded', () => {
    const el = document.getElementById('stageOverlay');
    new MutationObserver(() => {
      const m = el.textContent.match(/Pupils: .*/);
      if (S.recording && m) S.pupilTrace.push(m[0]);
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });
};

const stats = a => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const q = p => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  return { n: s.length, mean: +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(2),
           p50: +q(.5).toFixed(2), p95: +q(.95).toFixed(2), p99: +q(.99).toFixed(2), max: +s.at(-1).toFixed(2) };
};

async function runOnce(i) {
  const args = ['--ignore-certificate-errors', '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows'];
  if (VIDEO) args.push(`--use-file-for-fake-video-capture=${VIDEO}`);
  const browser = await puppeteer.launch({ headless: HEADLESS, args, defaultViewport: VIEWPORT });
  try {
    const page = await browser.newPage();
    await page.evaluateOnNewDocument(hooks);
    const cdp = await page.createCDPSession();
    if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
    await page.goto(URL_, { waitUntil: 'networkidle0' });

    if (SCENARIO !== 'render') {
      // Panel is hidden by default; click straight through the DOM.
      await page.evaluate(() => document.getElementById('protocolButton').click());
    }
    await new Promise(r => setTimeout(r, WARMUP_MS));      // model download + GPU warm-up

    await page.evaluate(() => { window.__perf.recording = true; });
    const heapBefore = (await page.metrics()).JSHeapUsedSize;
    await new Promise(r => setTimeout(r, DURATION_MS));
    const heapAfter = (await page.metrics()).JSHeapUsedSize;
    const m = await page.evaluate(() => { window.__perf.recording = false; return window.__perf; });

    const dropped = m.frameIntervals.filter(v => v > 25).length;   // >1.5 frames at 60Hz
    return {
      run: i,
      fpsMean: +(1000 / (m.frameIntervals.reduce((a, b) => a + b, 0) / m.frameIntervals.length)).toFixed(1),
      frameInterval: stats(m.frameIntervals),
      droppedFramePct: +((100 * dropped) / m.frameIntervals.length).toFixed(2),
      rafCallbackCost: stats(m.loopCost),
      getImageData: { ...stats(m.getImageData), perFrame: +(m.getImageData.length / m.frameIntervals.length).toFixed(2) },
      drawImage: stats(m.drawImage),
      longTasks: { count: m.longTasks.length, ...(stats(m.longTasks) || {}) },
      heapGrowthMB: +((heapAfter - heapBefore) / 1048576).toFixed(2),
      pupilTraceSamples: m.pupilTrace.length,
      pupilTraceHead: m.pupilTrace.slice(0, 5),
    };
  } finally { await browser.close(); }
}

const results = [];
for (let i = 1; i <= RUNS; i++) { results.push(await runOnce(i)); console.log(`run ${i} done`); }

const out = {
  scenario: SCENARIO, seconds: DURATION_MS / 1000, throttle: THROTTLE, viewport: VIEWPORT,
  headless: HEADLESS, video: VIDEO || 'chrome-default-fake-pattern',
  commit: (() => { try { return execSync('git rev-parse --short HEAD').toString().trim(); } catch { return 'n/a'; } })(),
  date: new Date().toISOString(), results,
};
fs.mkdirSync('perf/results', { recursive: true });
const file = `perf/results/${SCENARIO}-${out.commit}-${Date.now()}.json`;
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.table(results.map(r => ({ run: r.run, fps: r.fpsMean, 'interval p95': r.frameInterval?.p95,
  'dropped %': r.droppedFramePct, 'raf cost p95': r.rafCallbackCost?.p95, 'getImageData/frame': r.getImageData.perFrame,
  'longtasks': r.longTasks.count, 'heap MB': r.heapGrowthMB })));
console.log('saved', file);
