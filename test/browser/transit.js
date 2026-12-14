// Browser evidence for issue #5: the player places bus stops with the real
// tool, defines a line by clicking stops in order, buses spawn and run, and
// the transit panel shows line load and waiting counts.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launchGame } from './harness.js';

let server, game;

before(async () => {
  server = await startServer();
  game = await launchGame({ baseUrl: server.baseUrl, seed: 11, viewport: { width: 1280, height: 800 } });
  await game.page.evaluate(() => {
    const s = window.__rf.state;
    s.net.addRoad([[-300, 0], [0, 0]], 'street');
    s.net.addRoad([[0, 0], [300, 0]], 'street');
  });
});

after(async () => {
  await game?.close();
  await server?.stop();
});

test('stops are placed with the real tool, a line runs buses, panel shows load', async () => {
  const { page } = game;
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // Screen positions of the three junction nodes through the real camera.
  const pts = await page.evaluate(() => {
    const s = window.__rf.state;
    const r = window.__rf.renderer;
    const nodes = [...s.net.nodes.values()]
      .sort((a, b) => a.x - b.x)
      .map(n => r.worldToScreen(n.x, n.y));
    return nodes;
  });
  assert.ok(pts.length >= 3, `need 3 junction nodes, got ${pts.length}`);

  // Transit category -> Bus stop tool -> click all three nodes.
  await page.click('[data-category="transit"]');
  await page.click('[data-tool="busstop"]');
  for (const [sx, sy] of pts.slice(0, 3)) {
    await page.mouse.click(sx, sy);
    await page.waitForTimeout(120);
  }
  const stopCount = await page.evaluate(() => window.__rf.state.services.transit.stops.size);
  assert.equal(stopCount, 3, `three stops placed, got ${stopCount}`);

  // Bus line tool: click the same stops in order, Enter to start service.
  await page.click('[data-tool="busline"]');
  for (const [sx, sy] of pts.slice(0, 3)) {
    await page.mouse.click(sx, sy);
    await page.waitForTimeout(120);
  }
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  const lineCount = await page.evaluate(() => window.__rf.state.services.transit.lines.size);
  assert.equal(lineCount, 1, 'one line created through the real tool flow');

  // Buses spawn and run on the line.
  await page.click('[data-speed="8"]');
  await page.waitForFunction(() => {
    const cars = [...window.__rf.state.traffic.cars.values()];
    return cars.some(c => c.kind === 'bus');
  }, null, { timeout: 15000 });

  // Panel visibility: line load and waiting counts, in the DOM for the player.
  await page.waitForFunction(() => {
    const el = document.getElementById('transitPanel');
    return el && el.textContent.includes('riding') && el.textContent.includes('waiting');
  }, null, { timeout: 8000 });
  const panelText = await page.evaluate(() => document.getElementById('transitPanel').textContent);
  assert.match(panelText, /Line 1/, 'panel names the line');
  assert.match(panelText, /\d+ riding · \d+ waiting/, `panel shows load counts: ${panelText}`);

  // End-to-end passenger evidence: a journey near the stops rides the bus.
  await page.evaluate(() => {
    const s = window.__rf.state;
    const home = s.eco.place('house', -280, 40);
    const shop = s.eco.place('shop', 280, 40);
    if (!home || !shop) throw new Error('placement failed');
    shop.stock.goods = 30;
    window.__tHome = home.id; window.__tShop = shop.id;
    s.services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: s.traffic.time });
  });
  await page.waitForTimeout(1000);
  const mode = await page.evaluate(() => {
    const s = window.__rf.state;
    const j = [...s.services.demand.journeys.values()].find(j => j.origin === window.__tHome);
    return j?.mode ?? 'none';
  });
  assert.equal(mode, 'transit', `the journey chooses transit with stops at both ends, got ${mode}`);
  await page.screenshot({ path: 'artifacts/shots/transit-evidence.png' }).catch(() => {});
});
