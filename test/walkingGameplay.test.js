// Walking gameplay integration — issue #6.
// Mode choice happens at the real dispatch seam: short reachable trips walk,
// long trips drive, and the choice is recorded on the journey for inspection.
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

function runFrames(services, world, seconds) {
  const dt = 1 / 10;
  for (let t = 0; t < seconds; t += dt) {
    world.traffic.update(dt);
    services.update(dt);
  }
}

describe('walking gameplay integration', () => {
  it('a short trip walks: pedestrian spawns, no car, mode recorded, journey completes', () => {
    const w = city();
    const home = w.eco.place('house', -120, 35);
    const shop = w.eco.place('shop', 0, 35);
    assert.ok(home && shop);
    shop.stock.goods = 20; // a shopping journey can only complete at a stocked shop
    const services = createCityServices(w);
    assert.ok(w.pedestrians, 'world owns a pedestrian sim');
    // Force a shopping journey through the real dispatch path.
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    assert.ok(j, 'journey requested');
    runFrames(services, w, 1);
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.mode, 'walk', 'short trip chooses walk');
    assert.equal(w.traffic.cars.size, 0, 'no car spawned for a walking journey');
    assert.equal(w.pedestrians.pedestrians.size, 1, 'one pedestrian walking');
    runFrames(services, w, 600);
    assert.equal(journey.state, 'completed', 'walking journey completes through the real lifecycle');
    assert.ok(services.demand.completed >= 1, 'demand counts the walking completion');
    assert.ok(shop.stock.goods < 20, 'the shop really served goods');
  });

  it('a long trip drives: car spawns and mode is drive', () => {
    const w = city();
    const home = w.eco.place('house', -300, 35);
    const shop = w.eco.place('shop', 300, 35);
    assert.ok(home && shop);
    const services = createCityServices(w);
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    assert.ok(j);
    runFrames(services, w, 1);
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.mode, 'drive', 'long trip chooses drive');
    assert.equal(w.pedestrians.pedestrians.size, 0, 'no pedestrian for a driving journey');
    assert.equal(w.traffic.cars.size, 1, 'car spawned');
  });

  it('destroying the walking route cancels the journey instead of completing it', () => {
    const w = city();
    const home = w.eco.place('house', -120, 35);
    const shop = w.eco.place('shop', 0, 35);
    assert.ok(home && shop);
    const services = createCityServices(w);
    const j = services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    runFrames(services, w, 1);
    const journey = services.demand.journeys.get(j.id);
    assert.equal(journey.mode, 'walk');
    // Demolish the edge the pedestrian is actually walking on, mid-trip.
    const ped = [...w.pedestrians.pedestrians.values()][0];
    assert.ok(ped, 'pedestrian walking before demolition');
    const edgeId = ped.steps[ped.stepIdx].edgeId;
    w.net.removeEdge(edgeId, true);
    const completedBefore = services.demand.completed;
    runFrames(services, w, 2);
    assert.equal(journey.state, 'cancelled', 'destroyed route cancels, never completes');
    assert.equal(journey.cancelReason, 'routeDestroyed');
    assert.equal(services.demand.completed, completedBefore, 'no phantom completion');
  });

  it('pedestrian state survives the services save/restore round-trip', () => {
    const w = city();
    const home = w.eco.place('house', -120, 35);
    const shop = w.eco.place('shop', 0, 35);
    assert.ok(home && shop);
    const services = createCityServices(w);
    services.demand.request({ kind: 'shopping', origin: home.id, destination: shop.id, now: 0 });
    runFrames(services, w, 5);
    assert.equal(w.pedestrians.pedestrians.size, 1);
    const json = services.toJSON();
    const posBefore = [...w.pedestrians.pedestrians.values()][0].s;
    services.restore(json);
    assert.equal(w.pedestrians.pedestrians.size, 1, 'pedestrian restored');
    const posAfter = [...w.pedestrians.pedestrians.values()][0].s;
    assert.ok(Math.abs(posAfter - posBefore) < 0.001, 'position preserved exactly');
  });
});
