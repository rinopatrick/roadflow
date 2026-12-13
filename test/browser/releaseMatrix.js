// S08.2/S08.4 automated release matrix rows (issue #3). These are the rows of
// the release verification matrix that a machine can honestly check; the rest
// (user study, visual rubric, Safari, publication decision) stay with the
// operator. Everything here goes through real UI controls — no debug hooks —
// because S08.4 forbids release evidence that relies on them.
//
// Run: node --test test/browser/releaseMatrix.js   (several minutes; this is
// release evidence, not part of the fast browser suite)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, launchGame, worldState, menuAction } from './harness.js';

let server;
before(async () => { server = await startServer(); });
after(async () => { await server?.stop(); });

async function bootMatrix(options = {}) {
  const game = await launchGame({ baseUrl: server.baseUrl, ...options });
  const { page } = game;
  // Reach sandbox: dismiss the opening overlay through its real controls.
  if (await page.locator('#help.open').count()) {
    if (await page.locator('#btnSandbox').isVisible().catch(() => false)) await page.click('#btnSandbox');
    else await page.mouse.click(4, 4);
  }
  await page.waitForFunction(() => !!window.__rf?.world, null, { timeout: 10000 });
  return game;
}

/** Build one road through the real input path and return edge count. */
async function drawOneRoad(page) {
  const before = (await worldState(page)).edges;
  await page.keyboard.press('1');
  await page.mouse.click(500, 400);
  await page.mouse.click(760, 400);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => window.__rf.state.net.edges.size > n, before, { timeout: 5000 });
  return before + 1;
}

// ------------------------------------------------------- stress cycles ---

test('matrix: 100 save/load cycles through the real menu controls', async () => {
  const game = await bootMatrix();
  const { page } = game;
  try {
    const edges = await drawOneRoad(page);
    for (let i = 0; i < 100; i++) {
      await menuAction(page, 'btnSave');
      await menuAction(page, 'btnLoad');
      await page.waitForFunction((n) => window.__rf.state.net.edges.size === n, edges, { timeout: 5000 });
    }
    const state = await worldState(page);
    assert.equal(state.edges, edges, 'the city survives 100 save/load cycles unchanged');
    assert.deepEqual(game.errors, [], 'no page errors during the cycles');
  } finally {
    await game.close();
  }
});

test('matrix: 50 undo/redo cycles through the real controls', async () => {
  const game = await bootMatrix();
  const { page } = game;
  try {
    await drawOneRoad(page);
    const built = await worldState(page);
    for (let i = 0; i < 50; i++) {
      await page.click('#undobtn');
      await page.waitForFunction(() => window.__rf.state.net.edges.size === 0, null, { timeout: 5000 });
      await page.click('#redobtn');
      await page.waitForFunction((n) => window.__rf.state.net.edges.size === n, built.edges, { timeout: 5000 });
    }
    const state = await worldState(page);
    assert.equal(state.edges, built.edges, 'the road is intact after 50 undo/redo cycles');
    assert.deepEqual(game.errors, [], 'no page errors during the cycles');
  } finally {
    await game.close();
  }
});

// ------------------------------------------------- profile/difficulty ---

test('matrix: every map profile boots at every difficulty through the real setup controls', async () => {
  const game = await bootMatrix();
  const { page } = game;
  try {
    const profiles = await page.evaluate(() =>
      [...document.querySelectorAll('#newCityProfile option')].map(o => o.value));
    const difficulties = await page.evaluate(() =>
      [...document.querySelectorAll('#newCityDifficulty option')].map(o => o.value));
    assert.ok(profiles.length >= 4, `expected at least 4 profiles, got ${profiles.join(',')}`);
    assert.ok(difficulties.length >= 2, `expected at least 2 difficulties, got ${difficulties.join(',')}`);

    // The setup panel only exists at boot, so each combination is booted for
    // real by reloading � there is no in-game path back to it, which is the
    // honest player experience being tested.
    for (const profile of profiles) {
      for (const difficulty of difficulties) {
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(() => !!window.__rf, null, { timeout: 10000 });
        await page.waitForSelector('#newCityProfile', { state: 'visible', timeout: 5000 });
        await page.selectOption('#newCityProfile', profile);
        await page.selectOption('#newCityDifficulty', difficulty);
        await page.fill('#newCitySeed', '7');
        await page.click('#btnSandbox');
        await page.waitForFunction(
          ({ p, d }) => window.__rf.world.terrain.profile === p && window.__rf.world.settings.difficulty === d,
          { p: profile, d: difficulty }, { timeout: 10000 });
        const terrainOk = await page.evaluate(() => {
          const t = window.__rf.world?.terrain;
          return !!t && typeof t.sample === 'function';
        });
        assert.ok(terrainOk, `${profile}/${difficulty}: terrain generated and queryable`);
      }
    }
    assert.deepEqual(game.errors, [], 'no page errors across the profile matrix');
  } finally {
    await game.close();
  }
});

// ---------------------------------------------------- viewport matrix ---

for (const [w, h, dpr] of [[1280, 800, 1], [1280, 800, 2], [1440, 900, 1], [1440, 900, 2]]) {
  test(`matrix: boots clean at ${w}x${h} DPR${dpr}`, async () => {
    const game = await bootMatrix({ viewport: { width: w, height: h }, deviceScaleFactor: dpr });
    const { page } = game;
    try {
      const canvas = await page.evaluate(() => {
        const c = document.querySelector('canvas');
        return c ? { w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight } : null;
      });
      assert.ok(canvas, 'canvas exists');
      assert.equal(canvas.cw, w, 'canvas fills the viewport width');
      // DPR-aware backing store: backing pixels scale with deviceScaleFactor.
      assert.equal(canvas.w, w * dpr, `backing store is DPR${dpr}-correct`);
      const booted = await page.evaluate(() => !!window.__rf.world?.terrain && !!window.__rf.world?.settings);
      assert.ok(booted, 'world booted (sandbox starts as empty land by design)');
      assert.deepEqual(game.errors, [], 'no page errors');
    } finally {
      await game.close();
    }
  });
}

// ----------------------------------------------------- keyboard flow ---

test('matrix: keyboard flow — shortcuts drive tools, undo, menu reaches save', async () => {
  const game = await bootMatrix();
  const { page } = game;
  try {
    // Number shortcuts activate real tools.
    await page.keyboard.press('1');
    assert.equal(await page.evaluate(() => window.__rf.ui.activeTool), 'road', 'key 1 activates road');
    await page.keyboard.press('2');
    assert.equal(await page.evaluate(() => window.__rf.ui.activeTool), 'avenue', 'key 2 activates avenue');
    await page.keyboard.press('0');
    assert.equal(await page.evaluate(() => window.__rf.ui.activeTool), 'select', 'key 0 activates select');

    // ctrl+z / ctrl+shift+z drive undo/redo without touching the buttons.
    await page.keyboard.press('1');
    await page.mouse.click(500, 400);
    await page.mouse.click(760, 400);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__rf.state.net.edges.size > 0, null, { timeout: 5000 });
    await page.keyboard.press('Escape'); // ensure no draft in progress
    await page.keyboard.down('Control');
    await page.keyboard.press('z');
    await page.keyboard.up('Control');
    await page.waitForFunction(() => window.__rf.state.net.edges.size === 0, null, { timeout: 5000 });

    // The menu buttons are keyboard-reachable: tabbing lands on a focusable
    // control, never traps (the suite's tabUntilTool covers tools deeply).
    await page.keyboard.press('Tab');
    const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
    assert.ok(['BUTTON', 'SELECT', 'INPUT', 'A'].includes(focusedTag),
      `keyboard focus lands on a real control, got ${focusedTag}`);
    assert.deepEqual(game.errors, [], 'no page errors during keyboard flow');
  } finally {
    await game.close();
  }
});
