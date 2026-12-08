// Untrusted save payloads must be parsed through explicit field allowlists.
// Broad object spreads let hand-edited saves smuggle implementation state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdSource } from '../src/core.js';
import { RoadNetwork } from '../src/roadNetwork.js';
import { Economy } from '../src/economy.js';
import { TrafficSim } from '../src/traffic.js';
import { serializeWorld, validateSnapshot, hydrateWorld } from '../src/worldSnapshot.js';

function fixture() {
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  net.addRoad([[-100, 0], [100, 0]], 'street');
  const terrain = { seed: 1, isBuildable: () => true, isRoadable: () => true, sample: () => 0 };
  const eco = new Economy(net, terrain, 1);
  eco.batch = { house: 1, shop: 1, factory: 0, depot: 0, park: 0 };
  const home = eco.place('house', -30, 35);
  const shop = eco.place('shop', 30, 35);
  const traffic = new TrafficSim(net);
  traffic.spawn(home.drivewayNode, shop.drivewayNode);
  return { terrain, net, eco, traffic, ids, camera: { x: 0, y: 0, zoom: 1 }, settings: {} };
}

test('validation strips unknown keys instead of spreading untrusted objects', () => {
  const data = serializeWorld(fixture());
  data.net.nodes[0].evilNode = { nested: true };
  data.net.edges[0].evilEdge = true;
  data.eco.buildings[0].evilBuilding = true;
  data.traffic.cars[0].evilCar = true;
  data.extensions = { evilExtension: { code: 'x' }, services: data.extensions.services };

  const verdict = validateSnapshot(JSON.parse(JSON.stringify(data)));
  assert.equal(verdict.ok, true);
  assert.equal(verdict.data.net.nodes[0].evilNode, undefined);
  assert.equal(verdict.data.net.edges[0].evilEdge, undefined);
  assert.equal(verdict.data.eco.buildings[0].evilBuilding, undefined);
  assert.equal(verdict.data.traffic.cars[0].evilCar, undefined);
  assert.equal(verdict.data.extensions.evilExtension, undefined);

  const world = hydrateWorld(verdict.data);
  assert.equal([...world.net.nodes.values()][0].evilNode, undefined);
  assert.equal([...world.eco.buildings.values()][0].evilBuilding, undefined);
});

test('active freight vehicle linkage survives save/load exactly', () => {
  const w = fixture();
  const car = [...w.traffic.cars.values()][0];
  car.kind = 'truck';
  car.shipmentId = 'sh1';
  const verdict = validateSnapshot(serializeWorld(w));
  assert.equal(verdict.ok, true);
  const out = hydrateWorld(verdict.data);
  const loaded = [...out.traffic.cars.values()][0];
  assert.equal(loaded.kind, 'truck');
  assert.equal(loaded.shipmentId, 'sh1');
});
