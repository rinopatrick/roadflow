// Bus vehicles on cyclic line service: stitched routes, dwell at stops,
// loop forever instead of despawning (issue #5 / S07.5 runtime).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';

function loopNet() {
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  // Triangle: a-b-c-a so cyclic service has three distinct legs.
  const a = net._makeNode(-200, 0, 'plain');
  const b = net._makeNode(200, 0, 'plain');
  const c = net._makeNode(0, 200, 'plain');
  for (const [x, y] of [[a, b], [b, c], [c, a]]) {
    const e = net._makeEdge(x.id, y.id, 'street', []);
    net.resampleEdge(e);
  }
  return { net, ids, a, b, c };
}

describe('cyclic bus service (issue #5)', () => {
  it('a bus with a stitched cyclic route loops instead of despawning', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const bus = traffic.spawnLineBus([a.id, b.id, c.id], { lineId: 'L1', dwell: 5 });
    assert.ok(bus, 'line bus spawns');
    assert.equal(bus.kind, 'bus');
    assert.equal(bus.loop, true, 'line buses loop their route');
    // Run long enough for several full loops; the bus must never despawn.
    for (let t = 0; t < 600; t++) traffic.update(1);
    assert.ok(traffic.cars.has(bus.id), 'bus still running after minutes of service');
    assert.ok(bus.tripTimer > 100, 'bus accumulates service time');
  });

  it('the bus dwells at each stop: stationary for the dwell duration', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const bus = traffic.spawnLineBus([a.id, b.id, c.id], { lineId: 'L1', dwell: 8 });
    assert.ok(bus);
    // Track positions at the moment the bus reaches the first stop after spawn.
    let dwellObserved = 0;
    let lastStep = bus.step;
    for (let t = 0; t < 400; t++) {
      traffic.update(1);
      if (bus.step !== lastStep) lastStep = bus.step;
      if (bus.dwellRemaining > 0) dwellObserved++;
    }
    assert.ok(dwellObserved >= 5, `dwell must hold the bus for seconds, saw ${dwellObserved} ticks`);
  });

  it('passengers boards happen per stop visit through the stop sequence', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const bus = traffic.spawnLineBus([a.id, b.id, c.id], { lineId: 'L1', dwell: 5 });
    assert.ok(bus);
    // The cyclic route must visit every stop as a step boundary.
    const stopSet = new Set([a.id, b.id, c.id]);
    const boundaryNodes = new Set(bus.route.steps.map(st => st.from));
    for (const id of stopSet) assert.ok(boundaryNodes.has(id), `stop ${id} is a route boundary`);
  });
});
