// Edge closure (incident) mechanics: pathfinding exclusion, mid-route
// replan-or-die honesty, serialization round-trip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { TrafficSim } from '../src/traffic.js';
import { Terrain } from '../src/terrain.js';
import { Economy } from '../src/economy.js';
import { createIdSource, makeRng } from '../src/core.js';
import { findPath } from '../src/pathfinding.js';
import { serializeWorld, validateSnapshot, hydrateWorld } from '../src/worldSnapshot.js';

function world() {
  const terrain = new Terrain(1, { profile: 'plains' });
  terrain.isRoadable = () => true;
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  const traffic = new TrafficSim(net, { rng: makeRng(1) });
  const eco = new Economy(net, terrain, 1);
  return { terrain, net, traffic, eco, ids, camera: { x: 0, y: 0, zoom: 1 }, settings: { speed: 1, audio: true, difficulty: 'normal' } };
}

// Two parallel east-west roads joined at the ends: a rectangle.
function rectangle(net) {
  net.addRoad([[-200, 0], [200, 0]], 'avenue');      // south (the artery)
  net.addRoad([[-200, 100], [200, 100]], 'street');  // north (the detour)
  net.addRoad([[-200, 0], [-200, 100]], 'street');
  net.addRoad([[200, 0], [200, 100]], 'street');
}

test('findPath reroutes around a closed edge', () => {
  const { net } = world();
  rectangle(net);
  const west = [...net.nodes.values()].find(n => n.x === -200 && n.y === 0);
  const east = [...net.nodes.values()].find(n => n.x === 200 && n.y === 0);
  const direct = findPath(net, west.id, east.id);
  assert.ok(direct, 'path exists before closure');
  const directEdges = direct.nodes.slice(0, -1).map((n, i) => net.edgeBetween(n, direct.nodes[i + 1]).id);
  // close the artery edge(s) — every edge with both endpoints at y=0
  const arteryEdge = [...net.edges.values()].find(e => {
    const a = net.nodes.get(e.a), b = net.nodes.get(e.b);
    return a.y === 0 && b.y === 0 && a.x !== b.x && Math.abs(a.x) !== 200 && Math.abs(b.x) !== 200;
  }) ?? [...net.edges.values()].find(e => {
    const a = net.nodes.get(e.a), b = net.nodes.get(e.b);
    return a.y === 0 && b.y === 0 && a.x !== b.x;
  });
  arteryEdge.closed = true;
  const detour = findPath(net, west.id, east.id);
  assert.ok(detour, 'path exists after closure');
  const detourEdges = detour.nodes.slice(0, -1).map((n, i) => net.edgeBetween(n, detour.nodes[i + 1]).id);
  assert.ok(!detourEdges.includes(arteryEdge.id), 'detour avoids the closed edge');
});

test('closed edge survives serialize/hydrate round-trip', () => {
  const w = world();
  rectangle(w.net);
  const edge = [...w.net.edges.values()][0];
  edge.closed = true;
  const snap = validateSnapshot(JSON.parse(JSON.stringify(serializeWorld(w))));
  const restored = hydrateWorld(snap.data);
  const rEdge = [...restored.net.edges.values()].find(e => e.id === edge.id);
  assert.equal(rEdge.closed, true, 'closure persisted');
});

test('vehicle never enters a closed edge: replans or dies honestly', () => {
  const { net, traffic } = world();
  rectangle(net);
  const west = [...net.nodes.values()].find(n => n.x === -200 && n.y === 0);
  const east = [...net.nodes.values()].find(n => n.x === 200 && n.y === 0);
  const car = traffic.spawn(west.id, east.id);
  assert.ok(car, 'car spawned');
  // close every long y=0 artery edge before driving
  for (const e of net.edges.values()) {
    const a = net.nodes.get(e.a), b = net.nodes.get(e.b);
    if (a.y === 0 && b.y === 0 && a.x !== b.x && Math.abs(b.x - a.x) > 50) e.closed = true;
  }
  let entered = false;
  for (let t = 0; t < 6000 && !car.dead; t++) {
    traffic.update(0.1);
    const st = car.currentStep();
    if (st && net.edges.get(st.edgeId)?.closed && car.s > 0.5) entered = true;
  }
  assert.equal(entered, false, 'car never drove onto a closed edge');
  if (!car.dead) {
    // still driving the detour is fine — but it must be on open edges
    const st = car.currentStep();
    assert.ok(!st || !net.edges.get(st.edgeId)?.closed, 'current edge is open');
  }
});

test('scenario road-closure event interpreter closes the nearest edge', async () => {
  const { interpretEvent } = await import('../src/scenarios.js');
  assert.equal(typeof interpretEvent, 'function', 'interpretEvent exported');
  const { net } = world();
  rectangle(net);
  const result = interpretEvent({ kind: 'road-closure', payload: { x: 0, y: 0 } }, { net });
  assert.equal(result.ok, true, `interpreter accepts: ${result.reason ?? ''}`);
  const closedEdges = [...net.edges.values()].filter(e => e.closed);
  assert.ok(closedEdges.length >= 1, 'an edge got closed');
  const e = closedEdges[0];
  const a = net.nodes.get(e.a), b = net.nodes.get(e.b);
  assert.ok(Math.min(Math.abs(a.x) + Math.abs(a.y), Math.abs(b.x) + Math.abs(b.y)) < 250, 'closed edge is near the requested point');
});
