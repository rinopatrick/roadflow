// Playable scenario seam: a live world owns session state, ordinary commands
// satisfy objectives, and save/load preserves the session boundary.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstConnection } from '../src/content/scenarios.js';
import { loadScenarioWorld, updateScenarioSession } from '../src/scenarios.js';
import { createHistory, COMMAND_KIND } from '../src/worldCommands.js';
import { serializeWorld, validateSnapshot, hydrateWorld } from '../src/worldSnapshot.js';

function advance(world, seconds) {
  let completed = null;
  for (let t = 0; t < seconds; t += 1 / 30) {
    world.traffic.update(1 / 30);
    world.services.update(1 / 30);
    const r = updateScenarioSession(world);
    if (r?.completed) completed = r;
  }
  return completed;
}

describe('playable first-connection scenario', () => {
  it('loads as an active persisted session and completes through ordinary building placement', () => {
    const scenario = firstConnection();
    let world = loadScenarioWorld(scenario);
    assert.equal(world.scenario.id, 'first-connection');
    assert.equal(world.scenario.status, 'active');
    assert.equal(world.eco.buildings.size, 1, 'the scenario starts with only the house');

    const history = createHistory();
    const placed = history.execute(world, { kind: COMMAND_KIND.PLACE_BUILDING, type: 'shop', x: 120, y: 40 });
    assert.equal(placed.ok, true, placed.reason);
    world = placed.world;
    assert.equal(world.scenario.status, 'active', 'command hydration preserves the active session');

    const completed = advance(world, 180);
    assert.ok(completed, 'ordinary play must complete the objective within the reference budget');
    assert.equal(world.scenario.status, 'completed');
  });

  it('serializes and restores active scenario state', () => {
    const world = loadScenarioWorld(firstConnection());
    world.scenario.ledger.add('60:demand-surge:{"count":2}');
    world.scenario.since[0] = 12.5;
    const data = serializeWorld(world);
    const valid = validateSnapshot(JSON.parse(JSON.stringify(data)));
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    const restored = hydrateWorld(valid.data);
    assert.equal(restored.scenario.id, 'first-connection');
    assert.equal(restored.scenario.status, 'active');
    assert.ok(restored.scenario.ledger.has('60:demand-surge:{"count":2}'));
    assert.equal(restored.scenario.since[0], 12.5);
  });
});

describe('scenario save boundary', () => {
  it('rejects imported scenario objectives outside the executable allowlist', () => {
    const world = loadScenarioWorld(firstConnection());
    const data = serializeWorld(world);
    data.extensions.scenario.objectives[0].metric = 'vibes';
    const valid = validateSnapshot(JSON.parse(JSON.stringify(data)));
    assert.equal(valid.ok, false, 'untrusted scenario state must not enter the game loop');
    assert.match(valid.errors.join(' '), /scenario objective/i);
  });
});
