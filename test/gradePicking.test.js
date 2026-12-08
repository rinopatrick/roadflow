// S05 picking seam: candidates carry the height at the exact picked arc point.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { edgeCandidatesAt, pickEdgeAt } from '../src/picking.js';

function edge(id, pts, grade) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) {
    cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  return { id, pts, cum, total: cum[cum.length - 1], grade };
}

function netWith(...edges) {
  return { edges: new Map(edges.map(e => [e.id, e])) };
}

const crossing = netWith(
  edge('ground-east-west', [[-50, 0], [50, 0]], { kind: 'ground', za: 0, zb: 0 }),
  edge('bridge-north-south', [[0, -50], [0, 50]], { kind: 'bridge', za: 12, zb: 12 }),
);

describe('grade-aware edge picking', () => {
  it('reports local ramp height rather than classifying the entire edge', () => {
    const net = netWith(edge('ramp', [[0, 0], [100, 0]], { kind: 'ramp', za: 0, zb: 12 }));
    const [hit] = edgeCandidatesAt(net, 50, 0, 2);
    assert.equal(hit.edge.id, 'ramp');
    assert.equal(hit.z, 6);
  });

  it('selects the overlapping road compatible with the active elevation layer', () => {
    assert.equal(pickEdgeAt(crossing, 0, 0, { z: 0, radius: 2 })?.edge.id, 'ground-east-west');
    assert.equal(pickEdgeAt(crossing, 0, 0, { z: 12, radius: 2 })?.edge.id, 'bridge-north-south');
  });

  it('cycles overlapping targets without teleporting across layers on the first pick', () => {
    const first = pickEdgeAt(crossing, 0, 0, { z: 0, radius: 2, cycle: 0 });
    const second = pickEdgeAt(crossing, 0, 0, { z: 0, radius: 2, cycle: 1, cycleAcrossLayers: true });
    assert.equal(first.edge.id, 'ground-east-west');
    assert.equal(second.edge.id, 'bridge-north-south');
  });


  it('maps continuous ramp height to the nearest signed picking band instead of rejecting mid-ramp clicks', () => {
    const up = netWith(edge('up-ramp', [[0, 0], [100, 0]], { kind: 'ramp', za: 0, zb: 12 }));
    const down = netWith(edge('down-ramp', [[0, 0], [100, 0]], { kind: 'ramp', za: 0, zb: -12 }));
    assert.equal(pickEdgeAt(up, 50, 0, { z: 12, radius: 2 })?.edge.id, 'up-ramp');
    assert.equal(pickEdgeAt(down, 50, 0, { z: -12, radius: 2 })?.edge.id, 'down-ramp');
  });

  it('uses visible height before geometric distance when candidates overlap', () => {
    const net = netWith(
      edge('low-close', [[-50, 0], [50, 0]], { kind: 'ground', za: 0, zb: 0 }),
      edge('high-farther', [[0, -50], [0, 50]], { kind: 'bridge', za: 12, zb: 12 }),
    );
    const [first] = edgeCandidatesAt(net, 0.5, 0, 3);
    assert.equal(first.edge.id, 'high-farther');
  });

  it('keeps active-layer candidates ahead of other layers while cycling', () => {
    const hit = pickEdgeAt(crossing, 0, 0, { z: 0, radius: 2, cycle: 1, cycleAcrossLayers: true });
    assert.equal(hit.edge.id, 'bridge-north-south');
    const wrapped = pickEdgeAt(crossing, 0, 0, { z: 0, radius: 2, cycle: 2, cycleAcrossLayers: true });
    assert.equal(wrapped.edge.id, 'ground-east-west');
  });

  it('uses the actual paved width as a floor for hit tolerance', () => {
    const wide = edge('wide', [[-50, 0], [50, 0]], { kind: 'ground', za: 0, zb: 0 });
    wide.cls = 'highway';
    const net = netWith(wide);
    assert.equal(pickEdgeAt(net, 0, 13, { z: 0, radius: 1 })?.edge.id, 'wide');
  });

  it('returns null when no candidate is compatible with the active layer', () => {
    assert.equal(pickEdgeAt(crossing, 0, 0, { z: -12, radius: 2 }), null);
  });
});

describe('render grade buckets', () => {
  it('keeps tunnel decks out of the normal elevated road pass', async () => {
    const { renderGradeBucket } = await import('../src/render.js');
    assert.equal(renderGradeBucket({ grade: { kind: 'tunnel', za: -12, zb: -12 } }), 'underground');
    assert.equal(renderGradeBucket({ grade: { kind: 'bridge', za: 12, zb: 12 } }), 'elevated');
    assert.equal(renderGradeBucket({ grade: { kind: 'ground', za: 0, zb: 0 } }), 'ground');
  });
});

describe('grade-aware render order', () => {
  it('classifies a vehicle by its local height and direction of travel', async () => {
    const { carRenderLayer } = await import('../src/render.js');
    const ramp = edge('ramp', [[0, 0], [100, 0]], { kind: 'ramp', za: 0, zb: 12 });
    const net = netWith(ramp);
    const forward = { s: 25, currentStep: () => ({ edgeId: 'ramp', dir: 1 }) };
    const reverse = { s: 25, currentStep: () => ({ edgeId: 'ramp', dir: -1 }) };
    assert.equal(carRenderLayer(forward, net), 'ground', 'forward at arc 25 is still low');
    assert.equal(carRenderLayer(reverse, net), 'elevated', 'reverse travel at s25 is physically at arc 75');
  });

  it('draws a visible selection outline for a selected edge', async () => {
    const { Renderer } = await import('../src/render.js');
    const calls = [];
    const ctx = {
      beginPath: () => calls.push(['begin']),
      moveTo: (...a) => calls.push(['move', ...a]),
      lineTo: (...a) => calls.push(['line', ...a]),
      stroke: () => calls.push(['stroke']),
      arc: () => calls.push(['arc']),
      setLineDash: () => {},
    };
    const fake = {
      worldToScreen: (x, y) => [x, y],
      _pathPolyline: Renderer.prototype._pathPolyline,
    };
    const selectedEdge = edge('hidden-road', [[0, 0], [100, 0]], { kind: 'ground', za: 0, zb: 0 });
    Renderer.prototype._drawSelection.call(fake, ctx, { kind: 'edge', id: 'hidden-road' }, 1, netWith(selectedEdge), { buildings: new Map() });
    assert.ok(calls.some(c => c[0] === 'stroke'), 'the selected road must be visibly outlined');
    assert.ok(calls.some(c => c[0] === 'line'), 'the outline follows the road polyline rather than only a node circle');
  });
});
