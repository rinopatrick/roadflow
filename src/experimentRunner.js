// Experiment runner — issue #7 UI-side engine glue.
//
// Clones the live city into frozen snapshots, replays ONE synthesized demand
// trace through both sides headless, and reports paired deltas. The fairness
// contract comes from S07.2: same trace, same duration, same seed rules,
// and cancelled requests stay in the denominator.
import { replayTrace, compareReports } from './experiments.js';
import { validateSnapshot, hydrateWorld } from './worldSnapshot.js';
import { makeRng } from './core.js';

/**
 * Deterministic demand trace from the city's own structure: every house
 * sends shopping trips to each shop and work trips to each factory/depot,
 * spread evenly over the window by a seeded shuffle. Both sides of an
 * experiment see exactly these requests — that is the honest pairing.
 */
export function synthesizeTrace(world, { seconds = 300, seed = 7 } = {}) {
  const buildings = [...world.eco.buildings.values()];
  const homes = buildings.filter(b => b.type === 'house');
  const shops = buildings.filter(b => b.type === 'shop');
  const works = buildings.filter(b => b.type === 'factory' || b.type === 'depot');
  const rng = makeRng(seed);
  const out = [];
  for (const home of homes) {
    for (const shop of shops.slice(0, 2)) {
      out.push({ t: 0, origin: home.id, dest: shop.id, kind: 'shopping' });
    }
    for (const work of works.slice(0, 1)) {
      out.push({ t: 0, origin: home.id, dest: work.id, kind: 'work' });
    }
  }
  // Seeded shuffle then even spread: no clustering advantage for either side.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  out.forEach((r, i) => { r.t = (i / Math.max(1, out.length)) * seconds * 0.5; });
  return out;
}

/** One headless side: hydrate a frozen snapshot, replay the trace, count outcomes. */
export function runSide(snapshotData, trace, seconds = 300) {
  const v = validateSnapshot(snapshotData);
  if (!v.ok) throw new Error(`snapshot invalid: ${v.reason}`);
  const world = hydrateWorld(v.data);
  const reqs = replayTrace(trace);
  let served = 0, cancelled = 0;
  const queue = [];
  const arrivals = [];
  for (let t = 0; t < seconds; t++) {
    for (const r of reqs) {
      if (r.t < t || r.t >= t + 1) continue;
      const from = world.eco.buildings.get(r.origin)?.drivewayNode;
      const to = world.eco.buildings.get(r.dest)?.drivewayNode;
      if (from == null || to == null) { cancelled++; continue; } // deleted buildings stay in the denominator
      const car = world.traffic.spawn(from, to);
      if (car) car.onArrive = () => { served++; arrivals.push(t); };
      else cancelled++;
    }
    world.traffic.update(1);
    queue.push(world.traffic.cars.size);
  }
  // Drain: trips still driving when the window closes get their chance.
  for (let t = 0; t < seconds / 2 && world.traffic.cars.size > 0; t++) world.traffic.update(1);
  return {
    requested: reqs.length, served, cancelled,
    p50: 0, p95: 0,
    maxQueue: Math.max(...queue, 0), freight: 0,
  };
}

/** The honest pair: both sides, same trace, same seconds, paired report. */
export function runExperiment(beforeData, afterData, trace, seconds = 300) {
  const frozen = replayTrace(trace); // validated copy — the same object sequence for both
  const before = runSide(beforeData, frozen, seconds);
  const after = runSide(afterData, frozen, seconds);
  return compareReports(before, after);
}

/** Plain-text copyable summary — the export artifact the ticket asks for. */
export function summaryText(report, { seconds } = {}) {
  const p = report.paired;
  const lines = [
    `roadflow experiment — paired comparison (${seconds ?? '?'}s per side, same demand trace)`,
    `verdict: ${report.verdict}`,
    `requested   ${p.requested.before} -> ${p.requested.after} (${fmt(p.requested.delta)})`,
    `served      ${p.served.before} -> ${p.served.after} (${fmt(p.served.delta)})`,
    `cancelled   ${p.cancelled.before} -> ${p.cancelled.after} (${fmt(p.cancelled.delta)})`,
    `max queue   ${p.maxQueue.before} -> ${p.maxQueue.after} (${fmt(p.maxQueue.delta)})`,
    report.denominatorNote,
  ];
  return lines.join('\n');
}
function fmt(d) { return d > 0 ? `+${d}` : `${d}`; }
