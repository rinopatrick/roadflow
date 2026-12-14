// S08.1 render + input-latency benchmark. Runs in a real browser via the
// browser harness because rasterisation cost does not exist in node.
// CAVEAT: headless chromium rasterises in software (no GPU), so frame times
// are an upper bound, not representative of GPU-backed user hardware — they
// are still useful as a regression signal for the JS/driver side.
// Run: node test/performance/benchRender.js
import { startServer, launchGame, dismissHelp } from '../browser/harness.js';

function percentile(a, p) {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

const server = await startServer();
const game = await launchGame({ baseUrl: server.baseUrl, seed: 5 });
const { page } = game;

// The boot help overlay covers the canvas and eats pointer events — dismiss it
// first or every mouse measurement below silently hits the wrong target.
await dismissHelp(page);

try {
  const ctx = await page.evaluate(() => ({
    ua: navigator.userAgent, dpr: window.devicePixelRatio,
    viewport: { w: window.innerWidth, h: window.innerHeight },
  }));
  console.log(`browser: ${ctx.ua.match(/HeadlessChrome\/[\d.]+/)?.[0] ?? 'unknown'} dpr=${ctx.dpr} viewport=${ctx.viewport.w}x${ctx.viewport.h} (headless, software raster)`);

  // Frame timing while panning with real input: 300 frames.
  const framesPromise = page.evaluate(() => new Promise((resolve) => {
    const times = [];
    let last = performance.now();
    let count = 0;
    function tick(now) {
      times.push(now - last);
      last = now;
      if (++count < 300) requestAnimationFrame(tick);
      else resolve(times.slice(1));
    }
    requestAnimationFrame(tick);
  }));
  const box = await page.locator('canvas').boundingBox();
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down({ button: 'middle' });
  for (let i = 0; i < 30; i++) await page.mouse.move(cx + i * 8, cy + i * 4, { steps: 1 });
  await page.mouse.up({ button: 'middle' });
  const frames = await framesPromise;
  console.log(`render frame (software raster): med=${percentile(frames, 50).toFixed(2)}ms p95=${percentile(frames, 95).toFixed(2)}ms p99=${percentile(frames, 99).toFixed(2)}ms over ${frames.length} frames`);

  // Input-to-preview latency, game side: time from the pointerdown event
  // (stamped in the page) until the road draft exists. Excludes OS/browser
  // input delivery, which is not game code.
  await page.keyboard.press('1'); // road tool
  const latencyPromise = page.evaluate(() => new Promise((resolve) => {
    const c = document.querySelector('canvas');
    let t0 = null;
    c.addEventListener('pointerdown', () => { t0 = performance.now(); }, { once: true });
    function check() {
      if (t0 !== null && window.__rf.draftLength > 0) return resolve(performance.now() - t0);
      if (t0 !== null && performance.now() - t0 > 2000) return resolve(-1);
      requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  }));
  await page.mouse.move(box.x + box.width / 3, box.y + box.height / 3);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 3 + 120, box.y + box.height / 3 + 40, { steps: 3 });
  const inputMs = await latencyPromise;
  await page.mouse.up();
  if (inputMs === -1) console.log('input-to-preview: no draft within 2s — measurement failed, investigate');
  else console.log(`input-to-draft latency: ${inputMs.toFixed(1)}ms (game-side, target < 50ms per S08.1)`);

  if (game.errors.length) console.log('page errors during bench:', game.errors.slice(0, 3));
  else console.log('no page errors during bench');
} finally {
  await game.close();
  await server.stop();
}
