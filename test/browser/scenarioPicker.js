// Issue #8 browser evidence: the scenario picker lists every validated
// scenario with its objective, excludes unproven fixtures, and starting one
// hydrates the scenario world through the real menu path.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launchGame, menuAction } from './harness.js';

describe('scenario picker', () => {
  let server, game;
  before(async () => {
    server = await startServer();
    game = await launchGame({ baseUrl: server.baseUrl });
    if (await game.page.locator('#btnSandbox').isVisible().catch(() => false)) {
      await game.page.click('#btnSandbox');
      await game.page.waitForFunction(() => !!window.__rf?.world, null, { timeout: 10000 });
    }
  });
  after(async () => {
    await game?.close();
    await server?.stop();
  });

  it('lists every proven scenario with title and objective, and hides unproven ones', async () => {
    const { page } = game;
    await menuAction(page, 'btnScenario');
    await page.waitForSelector('#scenariopop', { state: 'visible', timeout: 5000 });
    const entries = await page.evaluate(() =>
      [...document.querySelectorAll('#scenariopop [data-scenario]')].map(el => ({
        id: el.getAttribute('data-scenario'),
        text: el.textContent,
      })));
    const ids = entries.map(e => e.id);
    for (const expected of ['first-connection', 'congested-t', 'freight-bottleneck', 'two-riverbanks', 'signal-corridor', 'bus-line']) {
      assert.ok(ids.includes(expected), `picker must list proven scenario ${expected}, got ${ids.join(',')}`);
    }
    for (const excluded of ['noisy-shortcut', 'night-incident']) {
      assert.ok(!ids.includes(excluded), `unproven scenario ${excluded} must stay out of the picker`);
    }
    const first = entries.find(e => e.id === 'first-connection');
    assert.ok(/First Connection/.test(first.text), 'title must be visible');
    assert.ok(/journeys?/i.test(first.text) || /served/i.test(first.text),
      `objective must be summarised in player language, got: ${first.text}`);
  });

  it('starting a scenario from the picker hydrates its scenario session', async () => {
    const { page } = game;
    await menuAction(page, 'btnScenario');
    await page.waitForSelector('#scenariopop', { state: 'visible', timeout: 5000 });
    await page.click('#scenariopop [data-scenario="two-riverbanks"]');
    await page.waitForFunction(() => window.__rf?.world?.scenario?.id === 'two-riverbanks', null, { timeout: 10000 });
    const state = await page.evaluate(() => ({
      id: window.__rf.world.scenario.id,
      status: window.__rf.world.scenario.status,
      edges: window.__rf.world.net.edges.size,
    }));
    assert.equal(state.id, 'two-riverbanks');
    assert.equal(state.status, 'active');
    assert.ok(state.edges >= 2, 'the riverbank fixture roads must be present');
    assert.deepEqual(game.errors, [], 'no page errors');
  });
});
