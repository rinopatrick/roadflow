// Browser seam for the new-city setup: the same controls a player uses must
// drive terrain generation, difficulty rules and starting inventory.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launchGame, runDir } from './harness.js';

let server;
let game;
let shots;

before(async () => {
  shots = runDir();
  server = await startServer();
  game = await launchGame({ baseUrl: server.baseUrl, seed: 1 });
});

after(async () => {
  await game?.close();
  await server?.stop();
});

test('new-city setup drives profile, difficulty and starting inventory', async () => {
  const { page } = game;
  assert.equal(await page.locator('#newCityProfile').count(), 1, 'profile control exists');
  assert.equal(await page.locator('#newCitySeed').count(), 1, 'seed control exists');
  assert.equal(await page.locator('#newCityDifficulty').count(), 1, 'difficulty control exists');

  await page.selectOption('#newCityProfile', 'river');
  await page.fill('#newCitySeed', '42');
  await page.selectOption('#newCityDifficulty', 'hard');
  await page.waitForTimeout(100);
  const preview = await page.locator('#newCityPreview').innerText();
  assert.match(preview, /river/i);
  assert.match(preview, /42/);
  assert.match(preview, /hard/i);
  assert.match(preview, /starter/i);

  await page.click('#btnSandbox');
  await page.waitForFunction(() => window.__rf.world.terrain.profile === 'river'
    && window.__rf.world.settings.difficulty === 'hard', null, { timeout: 5000 });

  const state = await page.evaluate(() => ({
    profile: window.__rf.world.terrain.profile,
    difficulty: window.__rf.world.settings.difficulty,
    batch: { ...window.__rf.state.eco.batch },
  }));
  assert.equal(state.profile, 'river');
  assert.equal(state.difficulty, 'hard');
  assert.equal(state.batch.house, 4, 'hard starting batch is explicit rules data');
  assert.equal(state.batch.depot, 1);
  await page.screenshot({ path: `${shots}/start-options.png` });
});

test('first-connection scenario starts from the real menu and completes through ordinary play', async () => {
  const { page } = game;
  if (await page.locator('#help.open').count()) {
    if (await page.locator('#btnSandbox').isVisible().catch(() => false)) await page.click('#btnSandbox');
    else await page.mouse.click(4, 4);
  }
  await page.waitForFunction(() => !document.getElementById('help').classList.contains('open'), null, { timeout: 5000 });
  await page.click('#menubtn');
  await page.click('#btnScenario');
  // The menu opens the picker (issue #8); the scenario starts from its entry.
  await page.click('#scenariopop [data-scenario="first-connection"]');
  await page.waitForFunction(() => window.__rf.world.scenario?.id === 'first-connection'
    && window.__rf.world.scenario.status === 'active', null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => window.__rf.state.eco.buildings.size), 1,
    'scenario starts with only the stated house');

  await page.click('[data-speed="8"]');
  const placed = await page.evaluate(() => {
    const r = window.__rf.runCommand({ kind: 'placeBuilding', type: 'shop', x: 120, y: 40 });
    return { ok: !!r?.ok, reason: r?.reason ?? null };
  });
  assert.ok(placed?.ok, 'ordinary command placement succeeds');

  await page.waitForFunction(() => window.__rf.world.scenario?.status === 'completed', null, { timeout: 35000 });
  assert.match(await page.locator('#toasts').innerText(), /Scenario complete/i);
  await page.screenshot({ path: `${shots}/first-connection-complete.png` });
});
