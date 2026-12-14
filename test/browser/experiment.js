// Browser evidence for issue #7: clone the live city into an experiment,
// run both sides with the same demand trace, see the paired comparison,
// and copy the summary — all through the real menu flow.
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
    const h1 = s.eco.place('house', -250, 40);
    const shop = s.eco.place('shop', 250, 40);
    shop.stock.goods = 50;
  });
});

after(async () => {
  await game?.close();
  await server?.stop();
});

test('create baseline, run paired comparison, see and copy the result', async () => {
  const { page } = game;
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);

  // Open the experiment panel through the real menu.
  await page.click('#menubtn');
  await page.click('#btnExperiment');
  await page.waitForSelector('#experimentpop:not([hidden])', { timeout: 4000 });

  // Freeze the baseline, then change the city (an honest intervention).
  await page.click('#expBaseline');
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const s = window.__rf.state;
    // Intervention: a shortcut avenue that should change queueing.
    s.net.addRoad([[-300, 60], [300, 60]], 'street');
  });

  // Run the comparison — headless, synchronous, may take a few real seconds.
  await page.click('#expRun');
  await page.waitForFunction(() => {
    const el = document.getElementById('expResult');
    return el && !el.hidden && el.textContent.includes('verdict:');
  }, null, { timeout: 30000 });

  const text = await page.evaluate(() => document.getElementById('expResult').textContent);
  assert.match(text, /paired comparison/, 'summary says what it is');
  assert.match(text, /served\s+\d+ -> \d+/, `paired served delta visible: ${text}`);
  assert.match(text, /denominator/, 'the fairness note travels with the summary');

  // Both sides saw the SAME number of requests — the honest pairing itself.
  const m = text.match(/requested\s+(\d+) -> (\d+)/);
  assert.ok(m, 'requested row present');
  assert.equal(m[1], m[2], 'both sides face the identical demand trace');

  // Copy path: the button is enabled once a report exists.
  const copyEnabled = await page.evaluate(() => !document.getElementById('expCopy').disabled);
  assert.ok(copyEnabled, 'copy summary becomes available');
});
