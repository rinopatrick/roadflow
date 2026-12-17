// S07.1 executable reference seam: a scenario is not evidence until its
// deterministic command list passes through the real command and traffic path.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { firstConnection } from '../src/content/scenarios.js';
import { validateScenario, runScenarioReference } from '../src/scenarios.js';

describe('executable scenario reference', () => {
  it('first-connection starts unserved, idling fails, and the reference solution passes', () => {
    const scenario = firstConnection();
    const valid = validateScenario(scenario);
    assert.equal(valid.ok, true, valid.reason);

    const buildingTypes = scenario.initialSnapshot.eco.buildings.map(b => b.type).sort();
    assert.deepEqual(buildingTypes, ['house'], 'the scenario must require the player/reference to create the first connection');

    const idle = runScenarioReference(scenario, { commands: [], seconds: 180 });
    assert.equal(idle.objectives[0].ok, false, `doing nothing must not pass: ${idle.objectives[0].reason ?? 'passed'}`);

    const solved = runScenarioReference(scenario, { seconds: 180 });
    assert.equal(solved.allCommandsOk, true, `reference command failed: ${solved.commandResults.map(r => r.reason).filter(Boolean).join('; ')}`);
    assert.equal(solved.objectives[0].ok, true, `reference solution did not pass: ${solved.objectives[0].reason ?? 'unknown'}`);
  });
});

describe('scenario fixture topology', () => {
  it('congested-t connects its visual crossing as one navigable junction', async () => {
    const { congestedT } = await import('../src/content/scenarios.js');
    const { validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const { findPath } = await import('../src/pathfinding.js');
    const scenario = congestedT();
    const valid = validateSnapshot(scenario.initialSnapshot);
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    const world = hydrateWorld(valid.data);
    const buildings = [...world.eco.buildings.values()];
    const stemHouse = buildings.find(b => b.type === 'house' && b.x === 60 && b.y === 180);
    const shop = buildings.find(b => b.type === 'shop');
    assert.ok(stemHouse && shop, 'fixture must contain its stated stem home and shop');
    assert.ok(findPath(world.net, stemHouse.drivewayNode, shop.drivewayNode),
      'the T crossing must be navigable, not merely two overlapping polylines');
  });
});

describe('two-riverbanks fixture coherence', () => {
  it('starts with real buildings and bank-local roads, while cross-bank service remains impossible', async () => {
    const { twoRiverbanks } = await import('../src/content/scenarios.js');
    const { validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const { findPath } = await import('../src/pathfinding.js');
    const scenario = twoRiverbanks();
    const valid = validateSnapshot(scenario.initialSnapshot);
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    const world = hydrateWorld(valid.data);
    assert.ok(world.net.edges.size >= 2, 'each bank needs a real access road');
    assert.equal(world.eco.buildings.size, 4, 'all four stated buildings must exist');
    const westHouse = [...world.eco.buildings.values()].find(b => b.type === 'house' && b.x < 0 && b.y > 0);
    const eastShop = [...world.eco.buildings.values()].find(b => b.type === 'shop' && b.x > 0 && b.y > 0);
    assert.ok(westHouse && eastShop, 'fixture must contain the stated buildings');
    assert.equal(findPath(world.net, westHouse.drivewayNode, eastShop.drivewayNode), null,
      'the river crossing must still be missing before the player builds a bridge');
  });
});

describe('scenario event execution', () => {
  it('demand-surge events inject executable demand instead of decorative metadata', async () => {
    const { congestedT } = await import('../src/content/scenarios.js');
    const result = runScenarioReference(congestedT(), { commands: [], seconds: 150 });
    assert.equal(result.unsupportedEvents.length, 0, result.unsupportedEvents.join('; '));
    assert.equal(result.appliedEvents.length, 1, 'the timed surge must execute once');
    assert.ok(result.appliedEvents[0].outcome.admitted >= 1, 'the surge itself must admit demand');
    const journeys = result.world.services.demand.stats();
    const total = journeys.pending + journeys.active + journeys.completed + journeys.cancelled;
    assert.ok(total >= 6, `surge must create measurable demand, got ${total}`);
  });
});

describe('bus-line fixture coherence', () => {
  it('contains the factory its corridor premise states', async () => {
    const { busLine } = await import('../src/content/scenarios.js');
    const { validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const scenario = busLine();
    const valid = validateSnapshot(scenario.initialSnapshot);
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    const world = hydrateWorld(valid.data);
    assert.ok([...world.eco.buildings.values()].some(b => b.type === 'factory'),
      'the workplace stated by the fixture must actually be placed');
  });
});

describe('signal-corridor fixture coherence', () => {
  it('contains the shop and factory its corridor premise states', async () => {
    const { signalCorridor } = await import('../src/content/scenarios.js');
    const { validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const scenario = signalCorridor();
    const valid = validateSnapshot(scenario.initialSnapshot);
    assert.equal(valid.ok, true, JSON.stringify(valid.errors));
    const world = hydrateWorld(valid.data);
    const types = [...world.eco.buildings.values()].map(b => b.type);
    assert.ok(types.includes('shop'), 'the stated shop must actually be placed');
    assert.ok(types.includes('factory'), 'the stated factory must actually be placed');
  });
});

describe('shipped scenario reference solutions (issue #8)', () => {
  // Every scenario the picker may show must prove beatability through the real
  // command path, and — where the premise is intervention — idling must fail.
  // Scenarios with empty solutions are excluded from the picker until proven.
  const shipped = [
    { factory: 'congestedT', id: 'congested-t', idleMustFail: true, seconds: 180 },
    { factory: 'freightBottleneck', id: 'freight-bottleneck', idleMustFail: true, seconds: 300 },
    { factory: 'twoRiverbanks', id: 'two-riverbanks', idleMustFail: true, seconds: 600 },
    { factory: 'signalCorridor', id: 'signal-corridor', idleMustFail: true, seconds: 180 },
    { factory: 'busLine', id: 'bus-line', idleMustFail: true, seconds: 360 },
    { factory: 'nightIncident', id: 'night-incident', idleMustFail: true, seconds: 300 },
  ];
  for (const { factory, id, idleMustFail, seconds } of shipped) {
    it(`${id} has a passing reference solution${idleMustFail ? ' and a failing idle' : ''}`, async () => {
      const content = await import('../src/content/scenarios.js');
      const scenario = content[factory]();
      assert.equal(validateScenario(scenario).ok, true, 'fixture must validate');
      assert.ok(scenario.solution.length > 0, `${id} ships in the picker, so its solution must be non-empty`);
      // The fixture owns its difficulty window (maxSimSeconds); the table's
      // seconds are only a fallback for fixtures that do not declare one.
      const simSeconds = scenario.maxSimSeconds ?? seconds ?? 180;
      if (idleMustFail) {
        const idle = runScenarioReference(scenario, { commands: [], seconds: simSeconds });
        const idlePassed = idle.objectives.every(o => o.ok);
        assert.equal(idlePassed, false, `idling must not beat ${id}: the premise is player intervention`);
      }
      const solved = runScenarioReference(scenario, { seconds: simSeconds });
      assert.equal(solved.allCommandsOk, true,
        `reference command refused: ${solved.commandResults.map(r => r.reason).filter(Boolean).join('; ')}`);
        for (let k = 0; k < solved.objectives.length; k++) {
        assert.equal(solved.objectives[k].ok, true,
          `${id} objective ${scenario.objectives[k].metric} failed: ${solved.objectives[k].reason ?? 'unknown'}`);
      }
    });
  }

  it('unproven scenarios stay empty-solution and therefore out of the picker', async () => {
    // Honest exclusion ledger: each entry names why the fixture cannot be
    // proven yet. When the missing system lands, delete the entry and prove
    // the scenario instead.
    const excluded = {
      // Evidence (probe-verified): traffic at scenario scale is too sparse for
      // noise to bind � 0-3 vehicles at any instant, noise pulses with a 58%
      // duty cycle, and the env term is only 0.2 weight x 0.4 noise share of
      // satisfaction, so even perfect rerouting/moving shifts satisfaction by
      // ~0.014-0.028, far inside measurement noise. Worse, most traffic near
      // homes is the residents' own, which no bypass can reroute. Making the
      // premise real requires gameplay-level rebalance (demand density,
      // dynamic congestion routing, or a stronger env weight), not scenario work.
      noisyShortcut: 'noise impact on satisfaction is structurally too weak at scenario traffic densities (probe: 0.014-0.028 max shift); premise needs demand-density/env-weight rebalance, a gameplay decision',
    };
    const content = await import('../src/content/scenarios.js');
    for (const [factory, reason] of Object.entries(excluded)) {
      const scenario = content[factory]();
      assert.equal(scenario.solution.length, 0,
        `${scenario.id} is excluded (${reason}) — prove it or keep it out of the picker`);
    }
  });
});
