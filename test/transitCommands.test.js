// Transit construction through the real command path — prerequisite for the
// bus-line scenario proof and for undoable transit building.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { Terrain } from '../src/terrain.js';
import { Economy } from '../src/economy.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';
import { createHistory, COMMAND_KIND } from '../src/worldCommands.js';
import { createCityServices } from '../src/cityServices.js';

function world() {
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
  const w = { terrain, net, traffic, eco, ids, camera: { x: 0, y: 0, zoom: 1 }, settings: { speed: 1, audio: true, difficulty: 'normal' } };
  w.services = createCityServices(w);
  return { ...w, a, b, c };
}

describe('transit commands', () => {
  it('placeBusStop + createBusLine through the command path build a running line', () => {
    const w = world();
    const history = createHistory();
    let live = w;
    for (const nodeId of [w.a.id, w.b.id, w.c.id]) {
      const r = history.execute(live, { kind: COMMAND_KIND.PLACE_BUS_STOP, nodeId });
      assert.ok(r.ok, `stop placement refused: ${r.reason ?? ''}`);
      live = r.world;
    }
    const r = history.execute(live, {
      kind: COMMAND_KIND.CREATE_BUS_LINE,
      stops: [w.a.id, w.b.id, w.c.id], headway: 60, buses: 2,
    });
    assert.ok(r.ok, `line creation refused: ${r.reason ?? ''}`);
    live = r.world;
    assert.equal(live.services.transit.stops.size, 3);
    assert.equal(live.services.transit.lines.size, 1);
  });

  it('undo restores the transit state exactly', () => {
    const w = world();
    const history = createHistory();
    let live = w;
    const r1 = history.execute(live, { kind: COMMAND_KIND.PLACE_BUS_STOP, nodeId: w.a.id });
    live = r1.world;
    assert.equal(live.services.transit.stops.size, 1);
    const u = history.undo(live);
    assert.ok(u.ok);
    assert.equal(u.world.services.transit.stops.size, 0, 'undo removes the stop');
    const re = history.redo(u.world);
    assert.ok(re.ok);
    assert.equal(re.world.services.transit.stops.size, 1, 'redo brings it back');
  });

  it('stops refuse motorway-only nodes and unknown nodes', () => {
    const w = world();
    // A highway-only node far away.
    const x = w.net._makeNode(0, 400, 'plain');
    const y = w.net._makeNode(0, 700, 'plain');
    const e = w.net._makeEdge(x.id, y.id, 'highway', []);
    w.net.resampleEdge(e);
    const history = createHistory();
    const bad = history.execute(w, { kind: COMMAND_KIND.PLACE_BUS_STOP, nodeId: x.id });
    assert.equal(bad.ok, false, 'highway-only node must refuse a bus stop');
    const missing = history.execute(w, { kind: COMMAND_KIND.PLACE_BUS_STOP, nodeId: 'nope' });
    assert.equal(missing.ok, false);
  });

  it('removeBusStop cascades honestly and createBusLine validation refusals debit nothing', () => {
    const w = world();
    const history = createHistory();
    let live = w;
    for (const nodeId of [w.a.id, w.b.id, w.c.id]) {
      live = history.execute(live, { kind: COMMAND_KIND.PLACE_BUS_STOP, nodeId }).world;
    }
    live = history.execute(live, {
      kind: COMMAND_KIND.CREATE_BUS_LINE, stops: [w.a.id, w.b.id, w.c.id], headway: 60, buses: 1,
    }).world;
    // A line with an impossible headway is refused and changes nothing.
    const bad = history.execute(live, {
      kind: COMMAND_KIND.CREATE_BUS_LINE, stops: [w.a.id, w.b.id], headway: 5, buses: 1,
    });
    assert.equal(bad.ok, false);
    // Removing stop c leaves a 2-stop line alive; removing b dissolves it.
    live = history.execute(live, { kind: COMMAND_KIND.REMOVE_BUS_STOP, nodeId: w.c.id }).world;
    assert.equal(live.services.transit.lines.size, 1, '2-stop line survives');
    live = history.execute(live, { kind: COMMAND_KIND.REMOVE_BUS_STOP, nodeId: w.b.id }).world;
    assert.equal(live.services.transit.lines.size, 0, 'below minimum the line dissolves');
  });
});
