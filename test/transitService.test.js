// TransitService runtime: lines own buses on schedule, passengers queue,
// board, ride and alight with exact ownership (issue #5).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RoadNetwork } from '../src/roadNetwork.js';
import { TrafficSim } from '../src/traffic.js';
import { createIdSource, makeRng } from '../src/core.js';
import { TransitService } from '../src/transitService.js';

function loopNet() {
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  const a = net._makeNode(-200, 0, 'plain');
  const b = net._makeNode(200, 0, 'plain');
  const c = net._makeNode(0, 200, 'plain');
  for (const [x, y] of [[a, b], [b, c], [c, a]]) {
    const e = net._makeEdge(x.id, y.id, 'street', []);
    net.resampleEdge(e);
  }
  return { net, ids, a, b, c };
}

describe('transit service runtime', () => {
  it('a valid line spawns buses that run the cyclic service', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const svc = new TransitService({ net, traffic });
    svc.toggleStop(a.id);
        svc.toggleStop(b.id);
    svc.toggleStop(c.id);
const line = svc.createLine({ stops: [a.id, b.id, c.id], headway: 60, buses: 2 });
    assert.ok(line.ok, `line creation must succeed: ${line.reason ?? ''}`);
    svc.update(1);
    assert.ok(traffic.cars.size >= 1, 'first bus spawned immediately');
    const bus = [...traffic.cars.values()][0];
    assert.equal(bus.lineId, line.line.id);
    for (let t = 0; t < 70; t++) { traffic.update(1); svc.update(1); }
    assert.ok(traffic.cars.size >= 2, 'second bus spawned after one headway');
  });

  it('refuses invalid lines with reasons instead of half-creating them', () => {
    const { net, a, b } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const svc = new TransitService({ net, traffic });
    svc.toggleStop(a.id);
    const oneStop = svc.createLine({ stops: [a.id], headway: 60 });
    assert.equal(oneStop.ok, false);
    assert.match(oneStop.reason, /at least/);
    svc.toggleStop(a.id);
        svc.toggleStop(b.id);
const badHeadway = svc.createLine({ stops: [a.id, b.id], headway: 5 });
    assert.equal(badHeadway.ok, false);
    assert.equal(svc.lines.size, 0, 'failed creations leave nothing behind');
  });

  it('a waiting passenger boards a dwelling bus and alights at their stop', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const svc = new TransitService({ net, traffic });
    svc.toggleStop(a.id);
        svc.toggleStop(b.id);
    svc.toggleStop(c.id);
const line = svc.createLine({ stops: [a.id, b.id, c.id], headway: 60, buses: 1 });
    assert.ok(line.ok);
    // Passenger wants a -> b.
    svc.enqueue('j1', a.id, b.id, line.line.id);
    assert.deepEqual(line.line.queueAt(a.id), ['j1']);
    // Run the service: bus spawns at the first stop and dwells there first.
    let boarded = false;
    let alightedAt = null;
    for (let t = 0; t < 900 && !alightedAt; t++) {
      traffic.update(1);
      svc.update(1);
      if (!boarded && svc.riding(line.line.id, 'j1')) boarded = true;
      const done = svc.alighted?.get('j1');
      if (done) alightedAt = done;
    }
    assert.ok(boarded, 'passenger boarded during a stop dwell');
    assert.equal(alightedAt, b.id, 'passenger alighted exactly at their destination stop');
  });

  it('lines survive serialization with queues and riding ownership', () => {
    const { net, a, b, c } = loopNet();
    const traffic = new TrafficSim(net, { rng: makeRng(7) });
    const svc = new TransitService({ net, traffic });
    svc.toggleStop(a.id);
        svc.toggleStop(b.id);
    svc.toggleStop(c.id);
const line = svc.createLine({ stops: [a.id, b.id, c.id], headway: 60, buses: 1 });
    svc.enqueue('j1', a.id, b.id, line.line.id);
    const json = svc.toJSON();
    const svc2 = new TransitService({ net, traffic });
    svc2.fromJSON(json);
    const restored = svc2.lines.get(line.line.id);
    assert.ok(restored, 'line restored');
    assert.deepEqual(restored.queueAt(a.id), ['j1'], 'queue ownership preserved');
    assert.equal(restored.passengerDest.get('j1'), b.id, 'destination ownership preserved');
  });
});
