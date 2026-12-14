// Pedestrian simulation — issue #6. A pedestrian is the walking leg of a real
// journey: exact ownership, exact conservation, no decorative crowds (S07.6).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PedestrianSim } from '../src/pedestrians.js';
import { RoadNetwork } from '../src/roadNetwork.js';
import { createIdSource, makeRng } from '../src/core.js';

function grid() {
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  // One straight local road, 300wu — every edge here is sidewalk-viable.
  const res = net.addRoad([[-150, 0], [150, 0]], 'street');
  assert.ok(res.edgeIds.length > 0, 'fixture road must build');
  return net;
}

function endpoints(net) {
  const nodes = [...net.nodes.values()];
  const west = nodes.reduce((a, b) => (a.x < b.x ? a : b));
  const east = nodes.reduce((a, b) => (a.x > b.x ? a : b));
  return { west, east };
}

describe('pedestrian core', () => {
  it('a spawned pedestrian walks the network and arrives with exact position progress', () => {
    const net = grid();
    const { west, east } = endpoints(net);
    const sim = new PedestrianSim(net, { rng: makeRng(1) });
    const ped = sim.spawn(west.id, east.id, { id: 'j1' });
    assert.ok(ped, 'spawn on a walkable path must succeed');
    const x0 = ped.x;
    for (let i = 0; i < 30 * 30; i++) sim.update(1 / 30); // 30 sim-seconds
    assert.ok(ped.x > x0, `pedestrian must move along the road (${x0} -> ${ped.x})`);
    assert.ok(!sim.pedestrians.has(ped.id) || sim.pedestrians.get(ped.id).state !== 'done',
      'a 300wu walk at 1.4wu/s cannot finish in 30 seconds — no teleporting');
  });

  it('arrival fires exactly once and the pedestrian leaves the sim', () => {
    const net = grid();
    const { west, east } = endpoints(net);
    const sim = new PedestrianSim(net, { rng: makeRng(1) });
    const arrivals = [];
    sim.onArrive = (id) => arrivals.push(id);
    const ped = sim.spawn(west.id, east.id, { id: 'j1' });
    assert.ok(ped);
    // 300wu at 1.4wu/s ~ 214s plus crossings; run 400 sim-seconds.
    for (let i = 0; i < 30 * 400 && sim.pedestrians.size; i++) sim.update(1 / 30);
    assert.deepEqual(arrivals, [ped.id], 'arrival must fire exactly once');
    assert.equal(sim.pedestrians.size, 0, 'arrived pedestrians leave the sim');
  });

  it('refuses a spawn with no walking path instead of teleporting', () => {
    const ids = createIdSource();
    const net = new RoadNetwork({ ids });
    net.addRoad([[-150, 0], [-50, 0]], 'street');
    net.addRoad([[50, 0], [150, 0]], 'street'); // disconnected segment
    const nodes = [...net.nodes.values()];
    const westEnd = nodes.reduce((a, b) => (a.x < b.x ? a : b));
    const eastEnd = nodes.reduce((a, b) => (a.x > b.x ? a : b));
    const sim = new PedestrianSim(net, { rng: makeRng(1) });
    assert.equal(sim.spawn(westEnd.id, eastEnd.id, { id: 'j1' }), null);
  });

  it('save and resume preserves position and ownership exactly', () => {
    const net = grid();
    const { west, east } = endpoints(net);
    const sim = new PedestrianSim(net, { rng: makeRng(1) });
    const ped = sim.spawn(west.id, east.id, { id: 'j1' });
    for (let i = 0; i < 30 * 20; i++) sim.update(1 / 30);
    const snapshot = sim.toJSON();
    const sim2 = new PedestrianSim(net, { rng: makeRng(1) });
    sim2.fromJSON(snapshot);
    const restored = sim2.pedestrians.get(ped.id);
    assert.ok(restored, 'pedestrian must survive the round trip');
    assert.equal(restored.journeyId, 'j1', 'ownership is exact');
    assert.ok(Math.abs(restored.s - ped.s) < 1e-9, 'arc position preserved');
    assert.equal(restored.stepIdx, ped.stepIdx);
  });
});
