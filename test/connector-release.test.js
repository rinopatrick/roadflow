// Connector reservations are observable safety state: a vehicle must keep its
// swept movement reserved until its rear has cleared the junction area.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';

function fourWay() {
  const net = new RoadNetwork({ ids: createIdSource() });
  const c = net._makeNode(0, 0, 'plain');
  const n = net._makeNode(0, -240, 'plain');
  const s = net._makeNode(0, 240, 'plain');
  const e = net._makeNode(240, 0, 'plain');
  const w = net._makeNode(-240, 0, 'plain');
  for (const [a, b] of [[n, c], [c, s], [w, c], [c, e]]) net._makeEdge(a.id, b.id, 'avenue', []);
  for (const edge of net.edges.values()) net.resampleEdge(edge);
  return { net, n, s };
}

describe('connector rear-clear release', () => {
  it('keeps the reservation while the vehicle rear is still inside the junction', () => {
    const { net, n, s } = fourWay();
    const sim = new TrafficSim(net, { rng: makeRng(7) });
    const car = sim.spawn(n.id, s.id);
    assert.ok(car, 'fixture route spawns');

    let sawReservation = false;
    for (let tick = 0; tick < 60 * 60 && !car.arrived; tick++) {
      sim.update(1 / 60);
      const held = [...sim.reservations.values()].includes(car.id);
      sawReservation ||= held;
      if (car.step > 0 && car.s < car.length && !car.arrived) {
        assert.equal(held, true,
          `front entered next edge at s=${car.s.toFixed(2)} but rear length ${car.length} is still in the junction`);
      }
    }
    assert.equal(sawReservation, true, 'fixture must exercise a connector reservation');
  });
});

describe('connector reservation persistence', () => {
  it('save/load restores the held connector and conflict reservations exactly', async () => {
    const { serializeWorld, validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const { Terrain } = await import('../src/terrain.js');
    const { Economy } = await import('../src/economy.js');
    const { net, n, s } = fourWay();
    const sim = new TrafficSim(net, { rng: makeRng(7) });
    const car = sim.spawn(n.id, s.id);
    assert.ok(car, 'fixture route spawns');
    for (let tick = 0; tick < 60 * 60 && ![...sim.reservations.values()].includes(car.id); tick++) {
      sim.update(1 / 60);
    }
    assert.ok([...sim.reservations.values()].includes(car.id), 'fixture reaches a held connector');

    const terrain = new Terrain(7);
    const eco = new Economy(net, terrain, 7);
    const ids = createIdSource();
    const world = {
      terrain, net, traffic: sim, eco, ids,
      camera: { x: 0, y: 0, zoom: 1 },
      settings: { speed: 1, audio: true },
    };
    const validated = validateSnapshot(JSON.parse(JSON.stringify(serializeWorld(world))));
    assert.equal(validated.ok, true, JSON.stringify(validated.errors));
    const live = hydrateWorld(validated.data);
    const restored = live.traffic.cars.get(car.id);
    assert.equal(restored._heldConnector, car._heldConnector);
    assert.equal(restored._heldConnectorStep, car._heldConnectorStep);
    assert.deepEqual(restored._heldConflicts, car._heldConflicts);
    assert.deepEqual([...live.traffic.reservations.entries()].sort(), [...sim.reservations.entries()].sort());
  });
});
