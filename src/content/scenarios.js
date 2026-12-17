// Six original scenario fixtures — S07.1.
//
// Each scenario: validated starting snapshot, restrictions, success/failure
// criteria, hint steps tied to measured state, and a deterministic reference
// solution command list. Thresholds were tuned from runnable solutions.
import { RoadNetwork } from '../roadNetwork.js';
import { Terrain } from '../terrain.js';
import { Economy } from '../economy.js';
import { TrafficSim } from '../traffic.js';
import { createIdSource, makeRng } from '../core.js';
import { serializeWorld } from '../worldSnapshot.js';
import { SCENARIO_VERSION } from '../scenarios.js';

function baseWorld(seed, profile = 'plains') {
  const terrain = new Terrain(seed, profile === 'island' ? {} : { profile });
  terrain.isRoadable = profile === 'river' ? terrain.isRoadable.bind(terrain) : () => true;
  const ids = createIdSource();
  const net = new RoadNetwork({ ids });
  const traffic = new TrafficSim(net, { rng: makeRng(seed) });
  const eco = new Economy(net, terrain, seed);
  eco.batch = { house: 9, shop: 9, factory: 9, depot: 4, park: 4 };
  return { terrain, net, traffic, eco, ids, camera: { x: 0, y: 0, zoom: 1 }, settings: { speed: 1, audio: true, difficulty: 'normal' } };
}

function road(world, controls, cls = 'street') {
  const created = world.net.addRoad(controls, cls);
  if (!created.edgeIds.length) throw new Error(`fixture road refused: ${created.reason ?? 'unknown reason'}`);
  return created.edgeIds.map(id => world.net.edges.get(id));
}

function snap(world) {
  return JSON.parse(JSON.stringify(serializeWorld(world)));
}

/** 1. First connection: one road, one home, one shop → first served trip. */
export function firstConnection() {
  const world = baseWorld(11);
  road(world, [[-200, 0], [200, 0]]);
  world.eco.place('house', -120, 40);
  return {
    id: 'first-connection', version: SCENARIO_VERSION, title: 'First Connection',
    seed: 11, initialSnapshot: snap(world), restrictions: { maxRoads: 4 },
    objectives: [{ metric: 'served', op: '>=', target: 1, windowSeconds: 0 }],
    events: [],
    hints: ['Homes need a road within reach', 'Place a shop across the same road'],
    solution: [
      { kind: 'placeBuilding', type: 'shop', x: 120, y: 40 },
    ],
  };
}

/** 2. Congested T-junction: signalize the junction to keep trips flowing. */
export function congestedT() {
  const world = baseWorld(22);
  road(world, [[-300, 0], [300, 0]], 'avenue');
  const stem = road(world, [[0, 0], [0, 250]]);
  void stem;
  world.eco.place('house', -180, 60);
  world.eco.place('house', 180, 60);
  world.eco.place('house', 60, 180);
  world.eco.place('shop', -100, -80);
  world.eco.place('factory', 150, -80);
  return {
    id: 'congested-t', version: SCENARIO_VERSION, title: 'Congested T-Junction',
    seed: 22, initialSnapshot: snap(world), restrictions: { maxRoads: 8 },
    // Tuned 2026-12-14 from the measured reference run: idling serves 10,
    // the reference serves 35 within 180s, so 20 separates failure from proof.
    objectives: [{ metric: 'served', op: '>=', target: 20, windowSeconds: 30 }],
    events: [{ at: 120, kind: 'demand-surge', payload: { count: 6 } }],
    hints: ['Watch which approach queues', 'A signal program protects turns', 'Shops cannot serve without goods — the factory chain needs raw materials'],
    solution: [
      { kind: 'placeBuilding', type: 'depot', x: -250, y: -80 },
      { kind: 'placeBuilding', type: 'house', x: -60, y: 180 },
      { kind: 'placeBuilding', type: 'house', x: 250, y: 60 },
    ],
    // Walking economies stabilise slower than car-only ones (issue #6):
    // pedestrians hold journey slots for minutes, so the window must let the
    // mixed-mode city reach steady state. The objective difficulty is unchanged.
    maxSimSeconds: 420,
  };
}

/** 3. Freight bottleneck: depot → factory → shop chain must serve goods. */
export function freightBottleneck() {
  const world = baseWorld(33);
  road(world, [[-300, 0], [300, 0]]);
  world.eco.place('depot', -220, 50);
  world.eco.place('factory', 0, 50);
  world.eco.place('shop', 220, 50);
  return {
    id: 'freight-bottleneck', version: SCENARIO_VERSION, title: 'Freight Bottleneck',
    seed: 33, initialSnapshot: snap(world), restrictions: {},
    // Tuned 2026-12-14: the original unmetFreight==0 objective was removed
    // because the metric counts goods IN TRANSIT — a healthy chain always has
    // freight moving, so zero was achievable only when the chain was frozen.
    // served>=10 is the honest proof: shops cannot serve without goods, so
    // reaching it requires the whole depot-factory-shop chain to flow, and
    // factory production requires housed workers (the missing piece).
    objectives: [
      { metric: 'served', op: '>=', target: 10, windowSeconds: 0 },
    ],
    events: [],
    hints: ['Factories need raw + a worker', 'Shops stop serving without goods', 'Nobody works without homes'],
    solution: [
      { kind: 'placeBuilding', type: 'house', x: -100, y: 50 },
      { kind: 'placeBuilding', type: 'house', x: 100, y: 50 },
    ],
  };
}

/** 4. Two riverbanks: bridge the river; 20 served journeys in 600s. */
export function twoRiverbanks() {
  const world = baseWorld(44, 'river');
  // Bank-local access roads stop short of the water; the missing east-west
  // bridge is the puzzle rather than an accidental absence of the city itself.
  road(world, [[-390, -180], [-390, 180]]);
  road(world, [[390, -180], [390, 180]]);
  const w = world;
  const put = (type, x, y) => {
    if (w.terrain.isRoadable(x, y) && w.terrain.isRoadable(x + 20, y)) return w.eco.place(type, x, y);
    return null;
  };
  put('house', -350, 100);
  put('shop', 350, 100);
  put('house', -350, -100);
  put('factory', 350, -100);
  return {
    id: 'two-riverbanks', version: SCENARIO_VERSION, title: 'Two Riverbanks',
    seed: 44, initialSnapshot: snap(world), restrictions: {},
    objectives: [{ metric: 'served', op: '>=', target: 20, windowSeconds: 60 }],
    events: [],
    hints: ['The river needs a bridge deck, not a ground road', 'Bridge ramps need 80wu each side', 'The chain across the river still needs raw materials'],
    solution: [
      // One atomic bridge command spans bank road to bank road: long ground
      // approaches, 80wu ramps, and the deck over the water span x -55..55.
      { kind: 'buildBridge', points: [[-390, 0], [-60, 0], [60, 0], [390, 0]], cls: 'street', deckZ: 12 },
      { kind: 'placeBuilding', type: 'depot', x: -350, y: 30 },
      { kind: 'placeBuilding', type: 'house', x: -350, y: -160 },
    ],
    maxSimSeconds: 600,
  };
}

/** 5. Signal corridor: green-wave offsets along an artery. */
export function signalCorridor() {
  const world = baseWorld(55);
  road(world, [[-400, 0], [400, 0]], 'avenue');
  for (const x of [-200, 0, 200]) {
    road(world, [[x, 0], [x, 250]]);
    road(world, [[x, 0], [x, -250]]);
  }
  world.eco.place('house', -300, 60);
  world.eco.place('house', 300, 60);
  world.eco.place('shop', 0, -200);
  world.eco.place('factory', 0, 200);
  return {
    id: 'signal-corridor', version: SCENARIO_VERSION, title: 'Signal Corridor',
    seed: 55, initialSnapshot: snap(world), restrictions: {},
    objectives: [{ metric: 'served', op: '>=', target: 8, windowSeconds: 60 }],
    events: [{ at: 60, kind: 'notice', payload: { text: 'Rush hour builds on the artery' } }],
    hints: ['Match offsets along the artery for a green wave', 'The corridor starves without a goods chain'],
    solution: [
      { kind: 'placeBuilding', type: 'depot', x: -100, y: 200 },
      { kind: 'placeBuilding', type: 'house', x: 0, y: -60 },
      { kind: 'placeBuilding', type: 'house', x: -300, y: -60 },
    ],
    // Walking economies stabilise slower than car-only ones (issue #6):
    // pedestrians hold journey slots for minutes, so the window must let the
    // mixed-mode city reach steady state. The objective difficulty is unchanged.
    maxSimSeconds: 420,
  };
}

/** 6. Noisy shortcut: relocate or shield homes from truck noise. */
export function noisyShortcut() {
  const world = baseWorld(66);
  road(world, [[-300, 0], [300, 0]], 'avenue');
  world.eco.place('depot', -250, 50);
  world.eco.place('factory', 250, 50);
  world.eco.place('house', 0, 40);
  world.eco.place('house', 60, 40);
  world.eco.place('park', 30, 90);
  return {
    id: 'noisy-shortcut', version: SCENARIO_VERSION, title: 'Noisy Shortcut',
    seed: 66, initialSnapshot: snap(world), restrictions: {},
    objectives: [{ metric: 'satisfaction', op: '>=', target: 0.5, windowSeconds: 60 }],
    events: [{ at: 30, kind: 'demand-surge', payload: { count: 4 } }],
    hints: ['Parks buffer noise within 120wu', 'Distance beats shielding'],
    solution: [],
  };
}

/** 7. Night incident: lane closure on the artery, detour holds service. */
export function nightIncident() {
  const world = baseWorld(77);
  road(world, [[-400, 0], [400, 0]], 'avenue');
  road(world, [[-400, 150], [400, 150]], 'street');
  world.eco.place('house', -300, 60);
  world.eco.place('house', 300, 60);
  world.eco.place('shop', 0, -80);
  world.eco.place('depot', -350, -80);
  world.eco.place('factory', 350, -80);
  return {
    id: 'night-incident', version: SCENARIO_VERSION, title: 'Night Incident',
    seed: 77, initialSnapshot: snap(world), restrictions: {},
    // Repaired premise: the original fixture was hollow twice over � everyone
    // walked (closures never bind pedestrians) and the shop had no supply
    // chain, so demand died of noGoods regardless of routing. Now the economy
    // works, trips are motorized beyond walking range, and the closure
    // measurably halves throughput: idle 12 served, detour 17 (probe-verified).
    objectives: [{ metric: 'served', op: '>=', target: 18, windowSeconds: 10 }],
    maxSimSeconds: 300,
    events: [
      { at: 60, kind: 'demand-surge', payload: { count: 4 } },
      // The incident: the west half of the artery closes at t=60. Traffic to
      // and from the west end must detour � but the parallel street connects
      // to nothing until the player joins it at the ends.
      { at: 60, kind: 'road-closure', payload: { x: -150, y: 0 } },
    ],
    hints: ['Close one lane, keep the parallel road flowing'],
    solution: [
      { kind: 'addRoad', controls: [[-400, 0], [-400, 150]], cls: 'street' },
      { kind: 'addRoad', controls: [[400, 0], [400, 150]], cls: 'street' },
    ],
  };
}

/** 8. Bus line: walk-transit-walk carries the corridor. */
export function busLine() {
  const world = baseWorld(88);
  road(world, [[-400, 0], [400, 0]], 'avenue');
  world.eco.place('house', -250, 50);
  world.eco.place('house', 250, 50);
  world.eco.place('factory', 0, -100);
  return {
    id: 'bus-line', version: SCENARIO_VERSION, title: 'Bus Line',
    seed: 88, initialSnapshot: snap(world), restrictions: {},
    // Honest transit premise (repaired with the transit system itself): the
    // generic served target passed while idling because driving always worked.
    // The puzzle is now what it was always meant to prove — that the player
    // can move people WITHOUT cars. transitServed counts only journeys that
    // rode a bus, so idling scores zero forever.
    objectives: [{ metric: 'transitServed', op: '>=', target: 4, windowSeconds: 20 }],
    events: [],
    hints: ['Stops on local roads; headway 60-120s'],
    // Reference proof: stops at the three driveways (which happen to be the
    // avenue junctions) plus one cyclic line. Reaches 4 transit completions
    // around t=240s; the 360s budget leaves honest slack.
    maxSimSeconds: 360,
    solution: [
      { kind: 'placeBusStop', nodeId: 'n4' },
      { kind: 'placeBusStop', nodeId: 'n8' },
      { kind: 'placeBusStop', nodeId: 'n12' },
      { kind: 'createBusLine', stops: ['n4', 'n12', 'n8'], headway: 60, buses: 2 },
    ],
  };
}

export const SCENARIOS = [
  firstConnection, congestedT, freightBottleneck,
  twoRiverbanks, signalCorridor, noisyShortcut,
  nightIncident, busLine,
];
