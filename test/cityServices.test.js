// Runtime composition seam: the live game owns demand, freight and environment
// together, rather than leaving those systems as test-only scaffolding.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { Terrain } from '../src/terrain.js';
import { Economy } from '../src/economy.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';
import { createCityServices } from '../src/cityServices.js';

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
  return { terrain, net, traffic, eco, ids };
}

describe('city services runtime composition', () => {
  it('house timers request capacity-aware journeys instead of direct untracked car spawns', () => {
    const w = city();
    const home = w.eco.place('house', -300, 35);
    const shop = w.eco.place('shop', 300, 35);
    const factory = w.eco.place('factory', 0, 35);
    assert.ok(home && shop && factory);
    const services = createCityServices(w);
    home.tripTimer = 0;
    services.update(1 / 60);
    const stats = services.demand.stats();
    assert.ok(stats.pending + stats.active > 0, 'journey entered the demand lifecycle');
  });

  it('freight dispatch spawns a real truck linked to the shipment', () => {
    const w = city();
    const depot = w.eco.place('depot', -300, 35);
    const factory = w.eco.place('factory', 300, 35);
    assert.ok(depot && factory);
    factory.assignedWorkers = 1;
    const services = createCityServices(w);
    services.update(1 / 60);
    const truck = [...w.traffic.cars.values()].find(v => v.kind === 'truck');
    assert.ok(truck, 'truck exists in the live traffic simulation');
    assert.ok(truck.shipmentId, 'truck carries a shipment id');
  });

  it('the economy satisfaction hook is installed and reads live pollution', () => {
    const w = city();
    const factory = w.eco.place('factory', 0, 35);
    const home = w.eco.place('house', 80, 35);
    assert.ok(factory && home);
    factory.assignedWorkers = 1;
    factory.stock.raw = 10;
    const services = createCityServices(w);
    home.reach = { v: w.net.version, workId: factory.id, shopId: null };
    services.update(2.1);
    assert.ok(home.satisfaction < 1, `pollution lowers satisfaction, got ${home.satisfaction}`);
    assert.ok(home.satisfactionDetail, 'inspector-visible breakdown exists');
  });
});

describe('city services persistence', () => {
  it('save/load preserves pending demand and waiting freight ownership', async () => {
    const { serializeWorld, validateSnapshot, hydrateWorld } = await import('../src/worldSnapshot.js');
    const w = city();
    const home = w.eco.place('house', -300, 35);
    const shop = w.eco.place('shop', 300, 35);
    const depot = w.eco.place('depot', -300, -35);
    const factory = w.eco.place('factory', 300, -35);
    assert.ok(home && shop && depot && factory);
    const services = createCityServices(w);
    home.tripTimer = 0;
    services.update(1 / 60);
    services.demand.dispatch = () => null; // keep the journey pending through the save
    const world = {
      terrain: w.terrain, net: w.net, traffic: w.traffic, eco: w.eco, ids: w.ids,
      camera: { x: 0, y: 0, zoom: 1 }, settings: { speed: 1, audio: true }, services,
    };
    const data = serializeWorld(world);
    const validated = validateSnapshot(JSON.parse(JSON.stringify(data)));
    assert.equal(validated.ok, true, JSON.stringify(validated.errors));
    const live = hydrateWorld(validated.data);
    assert.ok(live.services, 'hydrated world owns runtime services');
    assert.equal(live.services.demand.stats().pending, services.demand.stats().pending);
    assert.equal(live.services.logistics.shipments.size, services.logistics.shipments.size);
  });
});

describe('city services difficulty rules', () => {
  it('hard demand consumes house timers faster than easy demand', () => {
    const make = (difficulty) => {
      const w = city();
      const home = w.eco.place('house', -300, 35);
      w.eco.place('shop', 300, 35);
      home.tripTimer = 1;
      const services = createCityServices({ ...w, settings: { difficulty } });
      services.update(0.5);
      return home.tripTimer;
    };
    assert.ok(make('hard') < make('easy'), 'hard demand rate must consume more timer per sim second');
  });

  it('service deadline comes from difficulty rules', () => {
    const w = city();
    const home = w.eco.place('house', -300, 35);
    w.eco.place('shop', 300, 35);
    const services = createCityServices({ ...w, settings: { difficulty: 'hard' } });
    const j = services.demand.request({ kind: 'shopping', origin: home.id, now: 0 });
    services.demand.dispatch = () => null;
    services.update(1);
    w.traffic.time = 241;
    services.update(1);
    assert.equal(services.demand.get(j.id).state, 'cancelled', 'hard deadline is 240s, not the normal 300s');
    assert.equal(services.demand.get(j.id).cancellationReason, 'expired');
  });
});
