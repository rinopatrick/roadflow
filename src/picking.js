// Height-aware target picking for graded roads (S05).
// The candidate record is the domain shape: which edge, where along it, how far
// the pointer is in XY, and what height the road has at exactly that arc point.
import { projectOnPolyline } from './core.js';
import { gradeHeightAt } from './grades.js';
import { roadDimensions } from './roadProfiles.js';

/**
 * All edge hits near a world-space point, ordered deterministically.
 *
 * @returns {{edge:object,s:number,d:number,z:number,kind:string}[]}
 */
/** Deterministic picking band for a continuous local height. */
export function pickLevelAt(z) {
  if (z >= 6) return 12;
  if (z <= -6) return -12;
  return 0;
}

export function edgeCandidatesAt(net, x, y, radiusWu) {
  const out = [];
  for (const edge of net?.edges?.values?.() ?? []) {
    if (!Array.isArray(edge.pts) || edge.pts.length < 2) continue;
    const { s, d } = projectOnPolyline(edge.pts, edge.cum, x, y);
    const limit = Math.max(radiusWu, roadDimensions(edge).width / 2 + 2);
    if (d > limit) continue;
    const t = edge.total > 0 ? s / edge.total : 0;
    const grade = edge.grade ?? { kind: 'ground', za: 0, zb: 0 };
    out.push({
      edge, s, d,
      z: gradeHeightAt(grade, t),
      level: pickLevelAt(gradeHeightAt(grade, t)),
      kind: grade.kind ?? 'ground',
    });
  }
  out.sort((a, b) => b.z - a.z || a.d - b.d || (a.edge.id < b.edge.id ? -1 : a.edge.id > b.edge.id ? 1 : 0));
  return out;
}

/**
 * Pick one edge for an active elevation layer.
 *
 * The first pick stays on the active layer. `cycleAcrossLayers` is the explicit
 * overlapping-target action: it rotates through every hit at the point, still
 * in deterministic order, rather than silently choosing the geometric nearest.
 */
export function pickEdgeAt(net, x, y, {
  z = 0, radius = 10, cycle = 0, cycleAcrossLayers = false,
} = {}) {
  const candidates = edgeCandidatesAt(net, x, y, radius);
  const compatible = candidates.filter(c => c.level === z);
  const pool = cycleAcrossLayers
    ? compatible.concat(candidates.filter(c => c.level !== z))
    : compatible;
  if (!pool.length) return null;
  return pool[Math.abs(cycle) % pool.length];
}
