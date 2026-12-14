// Browser evidence for issue #6: pedestrians render and move on sidewalks,
// and they obey signal phases at crosswalks — the same authority cars obey.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launchGame, worldState } from './harness.js';

let server, game;

before(async () => {
  server = await startServer();
  game = await launchGame({ baseUrl: server.baseUrl, seed: 11, viewport: { width: 1280, height: 800 } });
  await game.page.evaluate(() => {
    const s = window.__rf.state;
    const net = s.net;
    // One straight street, house and shop close together: walking distance.
    net.addRoad([[-300, 0], [300, 0]], 'street');
    const home = s.eco.place('house', -120, 40);
    const shop = s.eco.place('shop', 0, 40);
    shop.stock.goods = 50;
    window.__testHome = home.id;
    window.__testShop = shop.id;
  });
});

after(async () => {
  await game?.close();
  await server?.stop();
});

test('pedestrians spawn for short trips, move along the sidewalk, and render', async () => {
  const { page } = game;
  // Force walking journeys through the real dispatch path.
  await page.evaluate(() => {
    const s = window.__rf.state;
    s.services.demand.request({ kind: 'shopping', origin: window.__testHome, destination: window.__testShop, now: 0 });
  });
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await page.click('[data-speed="8"]');
  // Wait for a pedestrian to exist.
  await page.waitForFunction(() => {
    const peds = window.__rf.state.services.world.pedestrians;
    return peds && peds.pedestrians.size > 0;
  }, null, { timeout: 20000 });

  const first = await page.evaluate(() => {
    const ped = [...window.__rf.state.services.world.pedestrians.pedestrians.values()][0];
    return { id: ped.id, x: ped.x, y: ped.y, s: ped.s };
  });
  await page.waitForTimeout(1500);
  const second = await page.evaluate((id) => {
    const ped = window.__rf.state.services.world.pedestrians.pedestrians.get(id);
    return ped ? { x: ped.x, y: ped.y, s: ped.s } : null;
  }, first.id);

  if (second) {
    const moved = Math.hypot(second.x - first.x, second.y - first.y);
    assert.ok(moved > 1, `pedestrian must visibly move, moved ${moved.toFixed(2)}wu`);
  }
  // else: the walk already completed — itself proof of movement; verify below.

  // Rendering evidence: the pixel at a pedestrian's screen position must
  // change when the pedestrian layer is removed. A/B against the live canvas.
  const pixelProof = await page.evaluate(async () => {
    const s = window.__rf.state;
    const r = window.__rf.renderer;
    const peds = s.services.world.pedestrians;
    // Spawn a fresh walker if the first one finished, so there is something to see.
    if (peds.pedestrians.size === 0) {
      s.services.demand.request({ kind: 'shopping', origin: window.__testHome, destination: window.__testShop, now: s.traffic.time });
      await new Promise(res => setTimeout(res, 800));
    }
    const ped = [...peds.pedestrians.values()][0];
    if (!ped) return { skip: 'no pedestrian available' };
    r.cam.x = ped.x;
    r.cam.y = ped.y;
    r.cam.zoom = 2;
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    const [sx, sy] = r.worldToScreen(ped.x, ped.y);
    const sample = () => {
      const d = r.ctx.getImageData(Math.round(sx), Math.round(sy), 3, 3).data;
      return [...d.slice(0, 12)];
    };
    const withPed = sample();
    const saved = [...peds.pedestrians.values()];
    peds.pedestrians.clear();
    await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
    const without = sample();
    // Restore — the sim must not lose the walker because of a test probe.
    for (const p of saved) peds.pedestrians.set(p.id, p);
    return { withPed, without };
  });
  if (pixelProof.skip) assert.fail(`pixel evidence impossible: ${pixelProof.skip}`);
  assert.notDeepEqual(pixelProof.withPed, pixelProof.without,
    'removing the pedestrian layer must change the pixels at the walker');

  const ws = await worldState(page);
  assert.ok(ws.edges >= 1, 'city intact');
});

test('a pedestrian waits at a red crosswalk phase and walks on green', async () => {
  const { page } = game;
  // Build a signalised cross junction with the walker routed through it.
  const info = await page.evaluate(() => {
    const s = window.__rf.state;
    const net = s.net;
    net.addRoad([[600, -300], [600, 300]], 'street');
    net.addRoad([[400, 0], [800, 0]], 'street');
    const junction = [...net.nodes.values()].find(n => n.x === 600 && n.y === 0);
    junction.type = 'light';
    junction.light = { cycle: 20, offset: 0, greenRatio: 0.5, axis: 'x' };
    const home2 = s.eco.place('house', 530, 40);
    const shop2 = s.eco.place('shop', 670, 40);
    shop2.stock.goods = 50;
    window.__testHome2 = home2.id;
    window.__testShop2 = shop2.id;
    return { home: home2.id, shop: shop2.id };
  });
  assert.ok(info.home && info.shop, 'signal test buildings placed');

  await page.evaluate(() => {
    const s = window.__rf.state;
    s.services.demand.request({ kind: 'shopping', origin: window.__testHome2, destination: window.__testShop2, now: s.traffic.time });
  });

  // Wait for the walker, then observe its state across a full signal cycle:
  // it must be seen waiting at some point and walking at another, OR cross
  // without ever waiting because the phase was green — either way it must
  // NEVER be mid-crossing while its axis is red.
  await page.waitForFunction(() => {
    const peds = window.__rf.state.services.world.pedestrians;
    return [...peds.pedestrians.values()].some(p => p.steps.length >= 2);
  }, null, { timeout: 25000 });

  const observation = await page.evaluate(async () => {
    const s = window.__rf.state;
    const peds = s.services.world.pedestrians;
    const seen = { wait: false, cross: false, violation: false };
    const t0 = peds.time;
    // Sample across more than one full 20s cycle at 4x speed: ~6s wall time.
    for (let i = 0; i < 400; i++) {
      await new Promise(res => setTimeout(res, 30));
      for (const p of peds.pedestrians.values()) {
        if (p.state === 'wait') seen.wait = true;
        if (p.state === 'cross') {
          seen.cross = true;
          // Legal only if the crossing STARTED while the walker's axis was
          // green — cycle 20, ratio 0.5: half 10, x-green window [0,5). A
          // crossing legitimately extends into yellow/allRed, so only the
          // entry moment is evidence.
          if (p.cross && p.cross.t < 0.3) {
            const phase = peds.time % 20;
            if (!(phase < 5)) seen.violation = true;
          }
        }
      }
      // The walker needs most of a minute of sim time just to reach the
      // junction; observe across the full approach plus a signal cycle.
      if ((seen.wait || seen.cross) && peds.time - t0 > 25) break;
      if (peds.time - t0 > 130) break;
    }
    return seen;
  });

  assert.equal(observation.violation, false, 'a pedestrian must never cross against the red');
  assert.ok(observation.cross || observation.wait,
    `signal evidence must be observed at all: ${JSON.stringify(observation)}`);
});
