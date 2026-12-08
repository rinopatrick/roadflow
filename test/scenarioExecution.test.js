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
