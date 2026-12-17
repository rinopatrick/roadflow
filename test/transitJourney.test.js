// Multimodal transit journeys through the real demand lifecycle (issue #5):
// walk to stop -> wait -> ride -> walk to destination, exact ownership, and
// never a car. Mode choice prefers transit only when honestly competitive.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { Terrain } from '../src/terrain.js';
import { Economy } from '../src/economy.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';
import { createCityServices } from '../src/cityServices.js';
import { TransitService } from '../src/transitService.js';

function city() {
  const terrain = new Terrain(7);
  terrain.isRoadable = () => true;
  terrain.isBuildable = () => true;
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  const a = net._makeNode(-300, 0, 'plain');
  const b = net._makeNode(0, 0, 'plain');
  const c = net._makeNode(300, 0, 'plain');
  for (const [x, y] of [[a, b], [b, c]]) {
    const e = net._makeEdge(x.id, y.id, 'street', []);
    net.resampleEdge(e);
  }
  const traffic = new TrafficSim(net, { rng: makeRng(7) });
  const eco = new Economy(net, terrain, 7);
  eco.batch = { house: 10, shop: 10, factory: 10, depot: 4, park: 4 };
  return { terrain, net, traffic, eco, ids, a, b, c };
}

function runFrames(services, world, seconds) {
  const dt = 1 / 10;
  for (let t = 0; t < seconds; t += dt) {
    world.traffic.update(dt);
    services.update(dt);
  }
}

describe('transit journeys (issue #5)', () => {
  it('a journey near stops rides the bus: walk, wait, ride, walk — never a car', () => {
    const w = city();
    const home = w.eco.place('house', -280, 35);
    const shop = w.eco.place('shop', 280, 35);
    assert.ok(home && shop);
    shop.stock.goods = 30;
    const services = createCityServices(w);
    // Line serving nodes a-b-c: both buildings are a short walk from stops.
    services.transit.toggleStop(w.a.id);
        services.transit.toggleStop(w.b.id);
    services.transit.toggleStop(w.c.id);
const line = services.transit.createLine({ stops: [w.a.id, w.b.id, w.c.id], headway: 30, buses: 2 });
    assert.ok(line.ok, `line created: ${line.reason ?? ''}`);

    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    assert.ok(j);
    runFrames(services, w, 1);
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.mode, 'transit', 'stops on both ends make transit the honest mode');

    const stages = new Set();
    for (let t = 0; t < 600 && journey.state === 'active'; t += 0.5) {
      runFrames(services, w, 0.5);
      stages.add(journey.transit?.stage ?? 'none');
      if (w.traffic.cars.size > 0) {
        const kinds = [...w.traffic.cars.values()].map(v => v.kind);
        assert.ok(kinds.every(k => k === 'bus'), `only buses on the road, saw ${kinds}`);
      }
    }
    assert.equal(journey.state, 'completed', `transit journey completes; stages seen: ${[...stages]}`);
    assert.ok(stages.has('waiting') || stages.has('riding') || stages.has('toStop'),
      'the multimodal chain really happened');
  });

  it('a journey with no useful line still drives', () => {
    const w = city();
    const home = w.eco.place('house', -280, 35);
    const shop = w.eco.place('shop', 280, 35);
    const services = createCityServices(w);
    // No transit line at all.
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    runFrames(services, w, 1);
    assert.equal(services.demand.journeys.get(j.id).mode, 'drive');
  });

  it('cancelling a waiting transit journey removes them from the queue', () => {
    const w = city();
    const home = w.eco.place('house', -280, 35);
    const shop = w.eco.place('shop', 280, 35);
    shop.stock.goods = 30;
    const services = createCityServices(w);
    services.transit.toggleStop(w.a.id);
        services.transit.toggleStop(w.b.id);
    services.transit.toggleStop(w.c.id);
const line = services.transit.createLine({ stops: [w.a.id, w.b.id, w.c.id], headway: 60, buses: 1 });
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    runFrames(services, w, 1);
    // Walk the passenger to the stop.
    for (let t = 0; t < 400 && services.demand.journeys.get(j.id).transit?.stage !== 'waiting'; t++) {
      runFrames(services, w, 1);
    }
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.transit?.stage, 'waiting', 'passenger reached the queue');
    services.demand.cancel(j.id, 'testCancel');
    services.update(1 / 10);
    const queued = line.line.queueAt(w.a.id).includes(j.id);
    assert.equal(queued, false, 'cancelled passengers never haunt the queue');
  });

  it('a stop exactly at the driveway still rides — zero-length legs are real', () => {
    const w = city();
    // Buildings sit at y=35 near the road, but their driveways are junction
    // nodes — the same nodes the stops anchor to. The walking legs are
    // zero-length and must not break the chain (they did: spawn refused
    // degenerate paths and the journey silently drove).
    const home = w.eco.place('house', -280, 35);
    const shop = w.eco.place('shop', 280, 35);
    shop.stock.goods = 30;
    const services = createCityServices(w);
    const fromStop = w.net.nodes.get(home.drivewayNode) ? home.drivewayNode : null;
    const toStop = shop.drivewayNode;
    services.transit.toggleStop(fromStop);
    services.transit.toggleStop(w.b.id);
    services.transit.toggleStop(toStop);
    const line = services.transit.createLine({ stops: [fromStop, w.b.id, toStop], headway: 30, buses: 2 });
    assert.ok(line.ok, `line: ${line.reason ?? ''}`);
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    runFrames(services, w, 1);
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.mode, 'transit', 'zero-length access legs still choose transit');
    for (let t = 0; t < 600 && journey.state === 'active'; t += 1) runFrames(services, w, 1);
    assert.equal(journey.state, 'completed', `zero-leg transit journey completes, state=${journey.state} stage=${journey.transit?.stage} cancel=${journey.cancelReason ?? '-'}`);
  });
});
