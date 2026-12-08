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
