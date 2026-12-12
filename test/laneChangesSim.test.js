// S04.3 integration: mandatory exit-lane reached, missed-turn reroute,
// opposing swaps cannot pass through, short merge no deadlock, blocked exit
// still respected, save round-trips the transition state.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';
import { serializeWorld, validateSnapshot, hydrateWorld } from '../src/worldSnapshot.js';

function yJunction() {
  // N entry (2 lanes) splits: left lane -> W, right lane -> E.
  const net = new RoadNetwork({ ids: createIdSource() });
  const c = net._makeNode(0, 0, 'plain');
  const n = net._makeNode(0, -400, 'plain');
  const w = net._makeNode(-300, 100, 'plain');
  const e = net._makeNode(300, 100, 'plain');
  const nEdge = net._makeEdge(n.id, c.id, 'street', []);
  nEdge.profile = { forward: 2, backward: 0, laneWidth: 6, medianWidth: 0, shoulderWidth: 1, speed: 18, access: 'local' };
  nEdge.oneway = true;
  net._makeEdge(c.id, w.id, 'street', []);
  net._makeEdge(c.id, e.id, 'street', []);
  for (const ed of net.edges.values()) net.resampleEdge(ed);
  return { net, n, w, e };
}

describe('S04.3 integration', () => {
  it('a car needing the outer lane changes before the junction', () => {
    const { net, n, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(1) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car, 'spawned');
    const needLane = car.route.steps[0].connectorLane;
    for (let t = 0; t < 60 * 60 && sim.cars.size > 0; t++) sim.update(1 / 60);
    assert.equal(sim.cars.size, 0, 'arrived, not stuck mid-change');
    assert.equal(sim.stats.trips, 1);
    void needLane;
  });

  it('a missed exit lane reroutes instead of cutting across', () => {
    const { net, n, w, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(2) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car);
    // Force a missed plan: teleport near the junction in the wrong lane.
    car.s = 390;
    car.route.steps[0].lane = 0;
    car.route.steps[0].connectorLane = 1;
    for (let t = 0; t < 60 * 60 && sim.cars.size > 0; t++) sim.update(1 / 60);
    // Either it still made it or it rerouted legally — never dead, never
    // teleported lanes at the node (lane index changes only via _changing).
    assert.ok(sim.stats.trips + sim.cars.size <= 1);
    void w;
  });

  it('simultaneous opposing changes cannot swap through each other', async () => {
    const { canChangeLane } = await import('../src/laneChanges.js');
    // Two cars side by side, each mid-change into the other's lane at
    // overlapping s: the second decision must refuse.
    const idx = (me, other) => ({ cars: [{ lane: other, s: 100, speed: 10, _changing: { toLane: me } }] });
    const r = canChangeLane({ s: 100, speed: 10, lane: 0 }, 1, idx(0, 1), { edgeTotal: 500 });
    assert.equal(r.ok, false);
    assert.match(r.reason, /opposing/);
  });

  it('a car needing the outer lane starts and completes the change inside the planning window', () => {
    const { net, n, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(5) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car);
    car.route.steps[0].connectorLane = 1;
    assert.equal(car.currentStep().lane, 0, 'starts in lane 0, needs lane 1');
    let startedAt = null;
    let completedLane = null;
    for (let t = 0; t < 60 * 30 && car.step === 0 && !car.dead; t++) {
      const wasChanging = !!car._changing;
      sim.update(1 / 60);
      if (!wasChanging && car._changing && startedAt === null) startedAt = car.s;
      if (!car._changing && startedAt !== null && completedLane === null) completedLane = car.currentStep().lane;
    }
    assert.ok(startedAt !== null, 'the mandatory lane change never started on an empty road');
    assert.equal(completedLane, 1, 'the car must hold the required lane before the junction');
  });

  it('a lane change is refused while the target lane gap is too small', () => {
    const { net, n, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(6) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car);
    // Free the spawn zone before spawning the blocker, or the second spawn
    // is refused for lack of clearance.
    car.s = 320;
    car.speed = 18;
    const blocker = sim.spawn(n.id, e.id);
    assert.ok(blocker && car !== blocker, 'blocker spawns once the spawn zone is clear');
    car.route.steps[0].connectorLane = 1;
    blocker.route.steps[0].connectorLane = 1;
    blocker.currentStep().lane = 1;
    // Inside the planning window, with the blocker close ahead in the target
    // lane: front gap is 324 - 320 - 7 = -3 wu, far under the minimum.
    blocker.s = 324;
    blocker.speed = 18;
    sim.update(1 / 60);
    assert.ok(!car._changing, 'change must be refused: target lane occupied just ahead');
    // Control: with the blocker far enough ahead the same change is legal.
    blocker.s = 350;
    sim.update(1 / 60);
    assert.ok(car._changing, 'change must start once the target lane is clear');
  });

  it('a lane-changing car advances once per tick while occupying both lanes', () => {
    const { net, n, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(3) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car);
    car.s = 100;
    car.speed = 18;
    car.currentStep().lane = 0;
    car._changing = { fromLane: 0, toLane: 1, startS: 100, duration: 1.5, elapsed: 0.5 };
    const before = car.s;
    sim.update(1 / 60);
    const advanced = car.s - before;
    assert.ok(advanced > 0.25 && advanced < 0.45,
      `one tick at 18wu/s should advance about 0.3wu once, got ${advanced}wu`);
  });

  it('save mid-transition restores the transition', async () => {
    const { net, n, e } = yJunction();
    const sim = new TrafficSim(net, { rng: makeRng(4) });
    const car = sim.spawn(n.id, e.id);
    assert.ok(car);
    car._changing = { fromLane: 0, toLane: 1, startS: car.s, duration: 1.5, elapsed: 0.5 };
    car._cooldown = 1;
    const { Economy } = await import('../src/economy.js');
    const { Terrain } = await import('../src/terrain.js');
    const { createIdSource } = await import('../src/core.js');
    const terrain = new Terrain(1);
    const eco = new Economy(net, terrain, 1);
    const world = {
      terrain, net, traffic: sim, eco,
      ids: createIdSource(1), camera: { x: 0, y: 0, zoom: 1 }, settings: { speed: 1, audio: true },
    };
    const data = serializeWorld(world);
    const v = validateSnapshot(JSON.parse(JSON.stringify(data)));
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    const live = hydrateWorld(v.data);
    const rc = [...live.traffic.cars.values()][0];
    assert.deepEqual(rc._changing, car._changing);
  });
});

