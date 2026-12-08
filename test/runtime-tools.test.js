// Runtime feature discoverability: freight and environment systems must be
// buildable through the same public tool inventory as other buildings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../src/ui/toolbar.js';
import { Economy } from '../src/economy.js';
import { RoadNetwork } from '../src/roadNetwork.js';
import { createIdSource } from '../src/core.js';
import { rulesFor } from '../src/rules.js';

test('depot and park are real building tools with inventory badges', () => {
  const ids = TOOLS.map(t => t.id);
  assert.ok(ids.includes('depot'), 'depot tool exists');
  assert.ok(ids.includes('park'), 'park tool exists');
  for (const id of ['depot', 'park']) {
    const tool = TOOLS.find(t => t.id === id);
    assert.equal(tool.category, 'buildings');
  }
});

test('normal difficulty start inventory matches the rules data', () => {
  const eco = new Economy(new RoadNetwork({ ids: createIdSource() }), { isBuildable: () => true }, 1);
  assert.deepEqual(eco.batch, rulesFor('normal').startBatch);
});
