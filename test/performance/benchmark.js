// S08.1 benchmark: small/medium/large CPU fixtures with a representative
// vehicle mix (cars/trucks/buses). Measures sim tick median/p95/p99 after
// warmup, vehicle route query p95, walk-plan throughput for 1000 pedestrian
// journeys, and memory per fixture. Three repeated runs per size report
// median-of-medians and spread. Render and input-to-preview latency are
// measured separately in a real browser by benchRender.js — rasterisation
// cost does not exist in node, so a stub would measure the wrong thing.
// Run: node test/performance/benchmark.js  (BENCH_LARGE=1 includes large)
import { RoadNetwork } from '../../src/roadNetwork.js';
import { Terrain } from '../../src/terrain.js';
import { TrafficSim } from '../../src/traffic.js';
import { Economy } from '../../src/economy.js';
import { createIdSource, makeRng } from '../../src/core.js';
import { findVehicleRoute } from '../../src/pathfinding.js';
import { planWalk } from '../../src/walking.js';

function percentile(a, p) {
  const s = [...a].sort((x, y) => x - y);
  if (!s.length) return 0;
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
}

function build(size) {
  const terrain = new Terrain(7);
  terrain.isRoadable = () => true;
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  // Grid of arterials.
  const n = size === 'small' ? 4 : size === 'medium' ? 10 : 16;
  const step = 300;
  const nodes = [];
  for (let i = 0; i < n; i++) {
    nodes[i] = [];
    for (let j = 0; j < n; j++) {
      nodes[i][j] = net._makeNode((i - n / 2) * step, (j - n / 2) * step, 'plain');
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i + 1 < n) { const e = net._makeEdge(nodes[i][j].id, nodes[i + 1][j].id, 'avenue', []); net.resampleEdge(e); }
      if (j + 1 < n) { const e = net._makeEdge(nodes[i][j].id, nodes[i][j + 1].id, 'avenue', []); net.resampleEdge(e); }
    }
  }
  const traffic = new TrafficSim(net, { rng: makeRng(7) });
  const eco = new Economy(net, terrain, 7);
  const ends = [];
  for (let i = 0; i < n; i++) {
    ends.push(nodes[i][0].id, nodes[i][n - 1].id, nodes[0][i].id, nodes[n - 1][i].id);
  }
  const target = size === 'small' ? 100 : size === 'medium' ? 1000 : 2500;
  const rng = makeRng(99);
  let spawned = 0, guard = 0;
  const kinds = { car: 0, truck: 0, bus: 0 };
  while (spawned < target && guard++ < target * 4) {
    const a = ends[Math.floor(rng() * ends.length)];
    let b = ends[Math.floor(rng() * ends.length)];
    if (a === b) continue;
    // Representative mix: 85% car, 12% truck, 3% bus.
    const roll = rng();
    let car;
    if (roll < 0.03) car = traffic.spawnBus(a, b);
    else if (roll < 0.15) car = traffic.spawnFreight(a, b);
    else car = traffic.spawn(a, b);
    if (car) { spawned++; kinds[car.kind ?? 'car']++; }
    traffic.update(1 / 60);
  }
  return { net, traffic, eco, spawned, kinds, ends };
}

function measureOnce(size) {
  const mem0 = process.memoryUsage();
  const { net, traffic, kinds, ends } = build(size);
  const mem1 = process.memoryUsage();
  // Warmup 10s.
  for (let t = 0; t < 600; t++) traffic.update(1 / 60);
  const ticks = [];
  for (let t = 0; t < 3600; t++) {
    const t0 = performance.now();
    traffic.update(1 / 60);
    ticks.push(performance.now() - t0);
  }
  ticks.sort((a, b) => a - b);
  // Vehicle route query cost on the live network.
  const rng = makeRng(1234);
  const routes = [];
  for (let i = 0; i < 300; i++) {
    const a = ends[Math.floor(rng() * ends.length)];
    let b = ends[Math.floor(rng() * ends.length)];
    if (a === b) continue;
    const t0 = performance.now();
    findVehicleRoute(net, a, b);
    routes.push(performance.now() - t0);
  }
  return {
    med: percentile(ticks, 50),
    p95: percentile(ticks, 95),
    p99: percentile(ticks, 99),
    routeP95: percentile(routes, 95),
    edges: net.edges.size,
    cars: traffic.cars.size,
    trips: traffic.stats.trips,
    kinds,
    heapMB: (mem1.heapUsed - mem0.heapUsed) / 1048576,
    rssMB: mem1.rss / 1048576,
  };
}

function measure(label, size, repeats) {
  const runs = [];
  for (let r = 0; r < repeats; r++) runs.push(measureOnce(size));
  const medOf = (k) => percentile(runs.map(r => r[k]), 50);
  const spreadOf = (k) => Math.max(...runs.map(r => r[k])) - Math.min(...runs.map(r => r[k]));
  const last = runs[runs.length - 1];
  console.log(
    `${label}: edges=${last.edges} cars=${last.cars} mix=${JSON.stringify(last.kinds)} trips=${last.trips}
` +
    `  tick med=${medOf('med').toFixed(2)}ms p95=${medOf('p95').toFixed(2)}ms p99=${medOf('p99').toFixed(2)}ms` +
    ` (spread over ${repeats} runs: med ${spreadOf('med').toFixed(2)} p95 ${spreadOf('p95').toFixed(2)})
` +
    `  route query p95=${medOf('routeP95').toFixed(2)}ms heap+${last.heapMB.toFixed(0)}MB rss=${last.rssMB.toFixed(0)}MB`
  );
  return { label, med: medOf('med'), p95: medOf('p95'), p99: medOf('p99'), routeP95: medOf('routeP95'), heapMB: last.heapMB, rssMB: last.rssMB, spreadP95: spreadOf('p95') };
}

// 1000 pedestrian journeys: walk-planning throughput. Pedestrians are not
// agent-simulated in this design (walking trips are planned, not stepped),
// so the honest measurable cost is the plan query itself.
function measureWalkPlans() {
  const rng = makeRng(42);
  const t0 = performance.now();
  let walkable = 0;
  for (let i = 0; i < 1000; i++) {
    const plan = planWalk({ dist: 200 + rng() * 1800, transitDist: rng() * 3000, crossing: rng() < 0.5, barrier: rng() < 0.1 });
    if (plan) walkable++;
  }
  const ms = performance.now() - t0;
  console.log(`walk plans: 1000 journeys in ${ms.toFixed(1)}ms (${(ms / 1000).toFixed(3)}ms each, ${walkable} walkable)`);
  return { walkMs1000: ms };
}

import { cpus, platform, totalmem } from 'node:os';
const hw = {
  cpu: cpus()[0]?.model ?? 'unknown', cores: cpus().length,
  platform: platform(), memoryGB: Math.round(totalmem() / 1073741824),
  node: process.version,
};
console.log(`hardware: ${hw.cpu} (${hw.cores} cores), ${hw.platform}, ${hw.memoryGB}GB, node ${hw.node}`);

const REPEATS = 3;
const results = [measure('small', 'small', REPEATS), measure('medium', 'medium', REPEATS)];
if (process.env.BENCH_LARGE === '1') results.push(measure('large', 'large', REPEATS));
const walk = measureWalkPlans();
const med = results.find(r => r.label === 'medium');
if (med && med.p95 > 8) {
  console.log(`NOTE: medium tick p95 ${med.p95.toFixed(2)}ms exceeds the 8ms target on this machine — recorded, not waived.`);
} else if (med) {
  console.log('medium tick p95 within the 8ms target on this machine.');
}
if (process.env.BENCH_JSON) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(process.env.BENCH_JSON, JSON.stringify({ hardware: hw, results, walk, at: new Date().toISOString() }, null, 1));
}
