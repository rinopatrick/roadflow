// Versioned world snapshots: serialize, validate, hydrate.
//
// Why this module exists
// ----------------------
// The v1 save was `localStorage.setItem('roadflow.save', JSON.stringify(...))`
// with no schema version, no validation, and no error handling around the read.
// Consequences (EVIDENCE E13, E18):
//
//  - active vehicles, pending return trips, clocks, RNG state and ID counters
//    were NOT saved, so a reload silently lost trips and could reissue IDs
//  - a corrupt or hand-edited payload produced a half-built world, or fell back
//    to a brand-new city behind a "City loaded." toast
//  - a failed load destroyed the player's current city with no warning
//
// This module separates three responsibilities so each can be tested alone:
//
//   serializeWorld(world)   -> plain JSON data (no functions, no Maps/Sets)
//   validateSnapshot(raw)   -> {ok:true, data, warnings} | {ok:false, errors}
//   hydrateWorld(data)      -> a live world, with callbacks REBOUND
//
// Hydration rebuilds behaviour that cannot be serialized: `onArrive`/`onCancel`
// closures, `car.net` back-references, and reachability caches. Those are
// derived state, so they are discarded on save and reconstructed on load.

import { Terrain } from './terrain.js';
import { RoadNetwork } from './roadNetwork.js';
import { Economy } from './economy.js';
import { TrafficSim, Car, getCarIdCounter, setCarIdCounter } from './traffic.js';
import { createIdSource, makeRng } from './core.js';
import { createCityServices } from './cityServices.js';
import { validateGrade, JUNCTION_Z_TOL } from './grades.js';
import { validObjectiveShape } from './scenarioSchema.js';

/** Current snapshot schema version. v6 carries scenario state (S07.1). */
export const SNAPSHOT_VERSION = 6;

/** Oldest version this build can migrate from. */
export const MIN_SUPPORTED_VERSION = 1;

/** Hard input caps. Safety limits, not performance promises. */
export const LIMITS = {
  bytes: 10 * 1024 * 1024,
  nodes: 20000,
  edges: 30000,
  buildings: 10000,
  cars: 5000,
  coordinate: 20000,
  zoomMin: 0.12,
  zoomMax: 5,
};

/** Vehicle fields that are data and therefore saved. */
const CAR_DATA_FIELDS = [
  'id', 'route', 'step', 's', 'speed', 'color', 'waiting',
  'speedFactor', 'tripTimer', 'purpose', 'homeId', 'destId', 'originTime', 'kind', 'shipmentId',
  // S04.3 lane-change state: a save mid-transition resumes the transition.
  '_changing', '_cooldown', '_rerouted',
  // S04.2 connector ownership is live safety state, not a derived cache.
  '_heldConnector', '_heldConnectorStep', '_heldConflicts',
];

/** Settings fields that are saved. */
const SETTING_FIELDS = ['speed', 'audio'];

// ------------------------------------------------------------- serialize ---

/**
 * Converts a live world into a plain JSON-compatible snapshot.
 *
 * Deliberately contains no functions, Maps, Sets or transient caches. Anything
 * derived (reachability, terrain tiles, island data) is rebuilt on load.
 *
 * @param {{terrain:object, net:object, traffic:object, eco:object,
 *          ids:object, camera:object, settings:object}} world
 */
export function serializeWorld(world) {
  const { terrain, net, traffic, eco, ids, camera, settings } = world;
  const servicesJson = world.services?.toJSON?.();
  const servicesMeaningful = servicesJson && (
    (servicesJson.demand?.journeys?.length ?? 0) > 0
    || (servicesJson.logistics?.shipments?.length ?? 0) > 0
    || (servicesJson.demand?.nextJourney ?? 1) !== 1
    || (servicesJson.logistics?.nextShipment ?? 1) !== 1
    || Object.keys(servicesJson.demand?.reservations ?? {}).length > 0
    || Object.keys(servicesJson.logistics?.depotAcc ?? {}).length > 0
    // Transit infrastructure is meaningful the moment one stop exists —
    // before this, a city with stops but no active journeys silently lost
    // its entire transit network on every save/undo snapshot.
    || (servicesJson.transit?.stops?.length ?? 0) > 0
    || (servicesJson.transit?.lines?.length ?? 0) > 0
    || (servicesJson.pedestrians?.pedestrians?.length ?? 0) > 0
  );

  const data = {
    v: SNAPSHOT_VERSION,
    savedAt: Date.now(),
    map: {
      seed: terrain.seed,
      generatorVersion: terrain.generatorVersion ?? 1,
      profile: terrain.profile ?? 'island',
    },
    net: net.toJSON(),
    eco: {
      ...eco.toJSON(),
      // Lifecycle state the v1 serializer omitted entirely (EVIDENCE E13).
      pendingReturns: (eco._pendingReturns ?? []).map(r => ({
        at: r.at, retryIn: r.retryIn ?? 0, from: r.from, to: r.to,
      })),
      cancelledReturns: eco.cancelledReturns ?? 0,
      cancellationReasons: { ...(eco.cancellationReasons ?? {}) },
      rngState: eco.rng.getState(),
      cosmeticRngState: eco.cosmeticRng.getState(),
    },
    traffic: {
      time: traffic.time,
      stats: { ...traffic.stats },
      rngState: traffic.rng.getState(),
      nextCarId: getCarIdCounter(),
      reservations: Object.fromEntries([...traffic.reservations.entries()].sort()),
      cars: [...traffic.cars.values()].map(car => {
        const out = {};
        for (const f of CAR_DATA_FIELDS) out[f] = car[f];
        return out;
      }),
    },
    ids: { next: ids.getState() },
    camera: { x: camera.x, y: camera.y, zoom: camera.zoom },
    // S07.4 budget rides settings: opt-in credits, default unlimited sandbox.
    settings: {
      speed: settings?.speed ?? 1,
      audio: settings?.audio ?? true,
      difficulty: settings?.difficulty ?? 'normal',
      budget: settings?.budget ?? { unlimited: true, credits: 0 },
      // S08.2: validated a11y fields; garbage falls back to defaults.
      master: Number.isFinite(settings?.master) ? Math.max(0, Math.min(1, settings.master)) : 1,
      sfx: Number.isFinite(settings?.sfx) ? Math.max(0, Math.min(1, settings.sfx)) : 1,
      uiScale: Number.isFinite(settings?.uiScale) ? Math.max(0.9, Math.min(1.5, settings.uiScale)) : 1,
      reducedMotion: !!settings?.reducedMotion,
    },
    // S07.1 scenario state rides extensions: active scenario id, applied
    // event ledger (array form), granted reward ids. v6; older saves
    // default to no active scenario.
    extensions: {
      scenario: world.scenario ? {
        id: world.scenario.id,
        ledger: [...(world.scenario.ledger ?? [])],
        granted: [...(world.scenario.granted ?? [])],
        status: world.scenario.status ?? 'active',
        since: [...(world.scenario.since ?? [])],
        objectives: (world.scenario.objectives ?? []).map(o => ({ ...o })),
      } : undefined,
      // S07.5 transit lines ride extensions: id, stops, headway, buses,
      // queues per stop. Riders are journeys; ownership via line + stop.
      transit: world.transit ? {
        lines: (world.transit.lines ?? []).map(l => ({
          id: l.id, stops: [...l.stops], headway: l.headway, buses: l.buses ?? 1,
          queues: Object.fromEntries((l.queues instanceof Map ? [...l.queues.entries()] : Object.entries(l.queues ?? {})).map(([s, q]) => [s, [...q]])),
        })),
      } : undefined,
      services: servicesMeaningful ? servicesJson : undefined,
    },
  };

  return data;
}

// -------------------------------------------------------------- validate ---

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** Copy only explicit keys. `undefined` means "absent", as in JSON data. */
function pick(src, keys) {
  const out = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(src, key)) out[key] = src[key];
  }
  return out;
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = cloneJsonValue(v);
    }
    return out;
  }
  return value;
}

const NODE_KEYS = ['id', 'x', 'y', 'z', 'type', 'light', 'signalProgram', 'buildingIds', 'drivewayFor', 'isRing'];
const EDGE_KEYS = ['id', 'a', 'b', 'cls', 'profile', 'grade', 'controls', 'pts', 'driveways', 'ring', 'oneway', 'closed'];
const PROFILE_KEYS = ['forward', 'backward', 'laneWidth', 'medianWidth', 'shoulderWidth', 'speed', 'access'];
const GRADE_KEYS = ['kind', 'za', 'zb'];
const BUILDING_KEYS = [
  'id', 'type', 'x', 'y', 'drivewayNode', 'residents', 'jobs', 'assignedWorkers',
  'serviceSlots', 'stock', 'tripTimer', 'rot', 'reach', 'happy', 'satisfaction',
  'satisfactionDetail', 'workers', '_prodAcc',
];
const ROUTE_STEP_KEYS = ['edgeId', 'from', 'to', 'dir', 'lane', 'length', 'connectorId', 'connectorLane'];
const EXTENSION_KEYS = ['scenario', 'transit', 'services'];

function sanitizeNode(n) {
  const out = pick(n, NODE_KEYS);
  if (isObject(out.signalProgram)) out.signalProgram = cloneJsonValue(out.signalProgram);
  if (Array.isArray(out.buildingIds)) out.buildingIds = out.buildingIds.filter(id => typeof id === 'string');
  return out;
}

function sanitizeEdge(e) {
  const out = pick(e, EDGE_KEYS);
  if (isObject(out.profile)) out.profile = pick(out.profile, PROFILE_KEYS);
  if (isObject(out.grade)) out.grade = pick(out.grade, GRADE_KEYS);
  if (Array.isArray(out.controls)) out.controls = out.controls.map(pt => Array.isArray(pt) ? pt.slice(0, 2) : pt);
  if (Array.isArray(out.pts)) out.pts = out.pts.map(pt => Array.isArray(pt) ? pt.slice(0, 2) : pt);
  if (Array.isArray(out.driveways)) out.driveways = out.driveways.filter(id => typeof id === 'string');
  return out;
}

function sanitizeBuilding(b) {
  const out = pick(b, BUILDING_KEYS);
  if (isObject(out.stock)) out.stock = pick(out.stock, ['raw', 'goods']);
  if (isObject(out.reach)) out.reach = pick(out.reach, ['v', 'shop', 'work', 'shopId', 'workId']);
  if (isObject(out.satisfactionDetail)) {
    out.satisfactionDetail = pick(out.satisfactionDetail, ['work', 'shop', 'env', 'air', 'noise', 'park']);
  }
  return out;
}

function sanitizeCar(car) {
  const out = pick(car, CAR_DATA_FIELDS);
  if (Array.isArray(out._heldConflicts)) out._heldConflicts = out._heldConflicts.filter(id => typeof id === 'string');
  if (isObject(car.route)) {
    out.route = {
      nodes: Array.isArray(car.route.nodes) ? car.route.nodes.filter(id => typeof id === 'string') : [],
      steps: Array.isArray(car.route.steps) ? car.route.steps.map(st => pick(st, ROUTE_STEP_KEYS)) : [],
    };
  }
  return out;
}

function polylineLength(pts) {
  let total = 0;
  for (let i = 1; i < (pts?.length ?? 0); i++) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return total;
}

/**
 * Validates a raw snapshot without mutating anything.
 *
 * Returns a structured result rather than throwing, so the caller can show the
 * player what was wrong and keep the current world intact.
 *
 * @returns {{ok:true, data:object, warnings:string[]} | {ok:false, errors:string[]}}
 */
export function validateSnapshot(raw) {
  const errors = [];
  const warnings = [];
  const fail = (msg) => { errors.push(msg); return { ok: false, errors }; };

  // Accept either a parsed object or raw JSON text.
  let data = raw;
  if (typeof raw === 'string') {
    if (raw.length > LIMITS.bytes) return fail(`save is too large (${raw.length} bytes)`);
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return fail(`save is not valid JSON: ${e.message}`);
    }
  }
  if (!isObject(data)) return fail('save is not an object');

  const version = data.v;
  if (!Number.isInteger(version)) return fail('save has no version number');
  if (version > SNAPSHOT_VERSION) {
    return fail(`save was made by a newer version (v${version}); this build reads up to v${SNAPSHOT_VERSION}`);
  }
  if (version < MIN_SUPPORTED_VERSION) {
    return fail(`save version v${version} is not supported`);
  }
  if (version < SNAPSHOT_VERSION) warnings.push(`migrated from v${version}`);

  // --- map / terrain ---
  const seed = version === 1 ? data.seed : data.map?.seed;
  if (!Number.isFinite(seed)) return fail('save has no usable map seed');

  // --- network ---
  const net = data.net;
  if (!isObject(net)) return fail('save has no network');
  if (!Array.isArray(net.nodes)) return fail('network has no node list');
  if (!Array.isArray(net.edges)) return fail('network has no edge list');
  if (net.nodes.length > LIMITS.nodes) return fail(`too many nodes (${net.nodes.length})`);
  if (net.edges.length > LIMITS.edges) return fail(`too many edges (${net.edges.length})`);

  const nodeIds = new Set();
  for (const n of net.nodes) {
    if (!isObject(n) || typeof n.id !== 'string' || n.id.length === 0) {
      return fail('a node is missing its id');
    }
    if (nodeIds.has(n.id)) return fail(`duplicate node id ${n.id}`);
    nodeIds.add(n.id);
    if (!isFiniteNumber(n.x) || !isFiniteNumber(n.y)) {
      return fail(`node ${n.id} has non-finite coordinates`);
    }
    if (Math.abs(n.x) > LIMITS.coordinate || Math.abs(n.y) > LIMITS.coordinate) {
      return fail(`node ${n.id} is outside the supported map area`);
    }
  }

  const edgeIds = new Set();
  for (const e of net.edges) {
    if (!isObject(e) || typeof e.id !== 'string' || e.id.length === 0) {
      return fail('an edge is missing its id');
    }
    if (edgeIds.has(e.id)) return fail(`duplicate edge id ${e.id}`);
    edgeIds.add(e.id);
    if (!nodeIds.has(e.a)) return fail(`edge ${e.id} references missing node ${e.a}`);
    if (!nodeIds.has(e.b)) return fail(`edge ${e.id} references missing node ${e.b}`);
    if (!Array.isArray(e.controls) || e.controls.length < 2) {
      return fail(`edge ${e.id} has no usable geometry`);
    }
    if (e.pts !== undefined && (!Array.isArray(e.pts) || e.pts.length < 2)) {
      return fail(`edge ${e.id} has malformed sampled geometry`);
    }
    if (e.grade !== undefined) {
      if (!isObject(e.grade)) return fail(`edge ${e.id} has malformed grade`);
      const length = polylineLength(Array.isArray(e.pts) ? e.pts : e.controls);
      const verdict = validateGrade(e.grade, length);
      if (!verdict.ok) return fail(`edge ${e.id} has invalid grade: ${verdict.reason}`);
      const za = Number.isFinite(e.grade.za) ? e.grade.za : 0;
      const zb = Number.isFinite(e.grade.zb) ? e.grade.zb : 0;
      const nodeA = net.nodes.find(n => n.id === e.a);
      const nodeB = net.nodes.find(n => n.id === e.b);
      const nodeZa = Number.isFinite(nodeA?.z) ? nodeA.z : 0;
      const nodeZb = Number.isFinite(nodeB?.z) ? nodeB.z : 0;
      if (Math.abs(za - nodeZa) > JUNCTION_Z_TOL || Math.abs(zb - nodeZb) > JUNCTION_Z_TOL) {
        return fail(`edge ${e.id} grade endpoints do not agree with node heights`);
      }
    }
  }

  // --- economy ---
  const eco = data.eco;
  if (!isObject(eco)) return fail('save has no economy');
  if (!Array.isArray(eco.buildings)) return fail('economy has no building list');
  if (eco.buildings.length > LIMITS.buildings) {
    return fail(`too many buildings (${eco.buildings.length})`);
  }
  const buildingIds = new Set();
  for (const b of eco.buildings) {
    if (!isObject(b) || typeof b.id !== 'string' || b.id.length === 0) {
      return fail('a building is missing its id');
    }
    if (buildingIds.has(b.id)) return fail(`duplicate building id ${b.id}`);
    buildingIds.add(b.id);
    if (!isFiniteNumber(b.x) || !isFiniteNumber(b.y)) {
      return fail(`building ${b.id} has non-finite coordinates`);
    }
    if (typeof b.drivewayNode !== 'string' || !nodeIds.has(b.drivewayNode)) {
      // Not fatal: the building is loaded but flagged as disconnected, so the
      // player can see and fix it instead of losing the whole city.
      warnings.push(`building ${b.id} lost its road access`);
    }
  }
  if (eco.xp !== undefined && !isFiniteNumber(eco.xp)) return fail('economy XP is not a number');
  if (eco.batch !== undefined && !isObject(eco.batch)) return fail('economy batch is malformed');

  // --- traffic ---
  const traffic = data.traffic ?? {};
  if (traffic.cars !== undefined) {
    if (!Array.isArray(traffic.cars)) return fail('traffic car list is malformed');
    if (traffic.cars.length > LIMITS.cars) return fail(`too many vehicles (${traffic.cars.length})`);
  }
  if (traffic.time !== undefined && !isFiniteNumber(traffic.time)) {
    return fail('traffic clock is not a number');
  }
  for (const car of traffic.cars ?? []) {
    if (!isObject(car) || !Array.isArray(car.route?.steps)) {
      return fail('a vehicle has no usable route');
    }
    if (!isFiniteNumber(car.s) || !isFiniteNumber(car.speed)) {
      return fail('a vehicle has non-finite state');
    }
    // A route referencing a deleted edge cannot be resumed; drop it with a
    // warning rather than refusing the whole save.
    if (car.route.steps.some(st => !edgeIds.has(st.edgeId))) {
      warnings.push('a vehicle route referenced a missing road and was dropped');
    }
  }

  // --- camera ---
  if (data.camera !== undefined) {
    const c = data.camera;
    if (!isObject(c) || !isFiniteNumber(c.x) || !isFiniteNumber(c.y) || !isFiniteNumber(c.zoom)) {
      return fail('camera state is malformed');
    }
    if (c.zoom < LIMITS.zoomMin || c.zoom > LIMITS.zoomMax) {
      return fail(`camera zoom ${c.zoom} is out of range`);
    }
  }

  const scenario = data.extensions?.scenario;
  if (scenario !== undefined) {
    if (!isObject(scenario) || typeof scenario.id !== 'string' || !scenario.id) {
      return fail('scenario state is malformed');
    }
    if (!['active', 'completed'].includes(scenario.status ?? 'active')) {
      return fail('scenario status is malformed');
    }
    for (const key of ['ledger', 'granted']) {
      if (scenario[key] !== undefined && (!Array.isArray(scenario[key]) || scenario[key].some(v => typeof v !== 'string'))) {
        return fail(`scenario ${key} is malformed`);
      }
    }
    if (scenario.since !== undefined && (!Array.isArray(scenario.since) || scenario.since.some(v => v !== null && !Number.isFinite(v)))) {
      return fail('scenario objective timing is malformed');
    }
    if (scenario.objectives !== undefined
      && (!Array.isArray(scenario.objectives) || scenario.objectives.some(o => !validObjectiveShape(o)))) {
      return fail('scenario objective state is malformed');
    }
  }

  return { ok: true, data: normalise(data, version, seed, warnings), warnings };
}

/**
 * Fills in defaults for anything a v1 save lacks, so hydration only ever sees
 * one shape.
 */
function normalise(data, version, seed, warnings) {
  // v3 migration: edges gain a profile. v1/v2 saves carry cls (+ring/oneway)
  // only; the profile is derived deterministically so old cities load with
  // unchanged topology and widths. Unknown legacy classes fall back to street.
  // v4 migration: nodes gain z (default 0), edges gain grade (default
  // ground). All older saves are flat, so topology and widths are unchanged.
  const nodeZ = new Map(data.net.nodes.map((n) => [n.id, Number.isFinite(n.z) ? n.z : 0]));
  const net = {
    nodes: data.net.nodes.map((n) => ({ ...sanitizeNode(n), z: Number.isFinite(n.z) ? n.z : 0 })),
    edges: data.net.edges.map((e) => migrateEdgeV3(sanitizeEdge(e), nodeZ)),
  };
  if (version < 3) warnings.push('migrated road profiles to v3');
  if (version < 4) warnings.push('migrated grades to v4 (all ground)');
  // v5 migration: buildings gain assignedWorkers/serviceSlots. Old saves get
  // defaults (0/0, shops get 4 slots); warn only when a capacity was inferred.
  const ecoBuildings = (data.eco.buildings ?? []).map((rawBuilding) => {
    const b = sanitizeBuilding(rawBuilding);
    return {
    ...b,
    assignedWorkers: Number.isInteger(b.assignedWorkers) ? b.assignedWorkers : 0,
    serviceSlots: Number.isInteger(b.serviceSlots)
      ? b.serviceSlots
      : b.type === 'shop' ? 4 : 0,
    // S06.2 stock: depot starts full, others empty. Validated shape only;
    // negative or non-finite stock is clamped to 0, never trusted.
    stock: {
      raw: Math.max(0, Number.isFinite(b.stock?.raw) ? b.stock.raw
        : b.type === 'depot' ? 40 : 0),
      goods: Math.max(0, Number.isFinite(b.stock?.goods) ? b.stock.goods : 0),
    },
  };
  });
  if (version < 5) warnings.push('migrated building capacity to v5 (defaults)');
  const out = {
    v: SNAPSHOT_VERSION,
    savedAt: data.savedAt ?? Date.now(),
    // S06.4: v2 profiles ride the snapshot; v1 island has no profile field.
    // generatorVersion selects the generator, profile its parameters.
    map: { seed, generatorVersion: data.map?.generatorVersion ?? 1, profile: data.map?.profile ?? 'island' },
    net,
    eco: {
      buildings: ecoBuildings,
      xp: isFiniteNumber(data.eco.xp) ? data.eco.xp : 0,
      level: Number.isInteger(data.eco.level) ? data.eco.level : 1,
      // S06.2 migrated cities get one available depot plus a notice, so old
      // saves never deadlock waiting for freight that cannot be built.
      batch: (() => {
        const rawBatch = isObject(data.eco.batch) ? data.eco.batch : {};
        const b = {};
        for (const key of ['house', 'shop', 'factory', 'depot', 'park']) {
          if (Number.isInteger(rawBatch[key]) && rawBatch[key] >= 0) b[key] = rawBatch[key];
        }
        if (!Object.keys(b).length) Object.assign(b, { house: 4, shop: 2, factory: 1 });
        if (version < 5 && !(b.depot >= 1)) {
          b.depot = (b.depot ?? 0) + 1;
          warnings.push('granted one depot: freight needs a raw source');
        }
        return b;
      })(),
      totalTrips: Number.isInteger(data.eco.totalTrips) ? data.eco.totalTrips : 0,
      pendingReturns: Array.isArray(data.eco.pendingReturns) ? data.eco.pendingReturns.map(r => pick(r, ['at', 'retryIn', 'from', 'to'])) : [],
      cancelledReturns: Number.isInteger(data.eco.cancelledReturns) ? data.eco.cancelledReturns : 0,
      cancellationReasons: isObject(data.eco.cancellationReasons) ? Object.fromEntries(Object.entries(data.eco.cancellationReasons).filter(([, v]) => Number.isInteger(v))) : {},
      rngState: Number.isInteger(data.eco.rngState) ? data.eco.rngState : undefined,
      cosmeticRngState: Number.isInteger(data.eco.cosmeticRngState) ? data.eco.cosmeticRngState : undefined,
    },
    traffic: {
      time: isFiniteNumber(data.traffic?.time) ? data.traffic.time : (isFiniteNumber(data.simTime) ? data.simTime : 0),
      stats: isObject(data.traffic?.stats) ? data.traffic.stats : { trips: 0, totalTripTime: 0, waiting: 0, cancelled: 0 },
      rngState: Number.isInteger(data.traffic?.rngState) ? data.traffic.rngState : undefined,
      nextCarId: Number.isInteger(data.traffic?.nextCarId) ? data.traffic.nextCarId : 1,
      reservations: isObject(data.traffic?.reservations)
        ? Object.fromEntries(Object.entries(data.traffic.reservations).filter(([cid, carId]) => typeof cid === 'string' && Number.isInteger(carId)))
        : {},
      cars: (data.traffic?.cars ?? []).map(sanitizeCar).filter(
        car => car.route.steps.every(st => data.net.edges.some(e => e.id === st.edgeId))),
    },
    ids: { next: Number.isInteger(data.ids?.next) ? data.ids.next : 1 },
    camera: data.camera ? { x: data.camera.x, y: data.camera.y, zoom: data.camera.zoom } : { x: 0, y: 0, zoom: 1 },
    settings: {
      speed: SETTING_FIELDS.includes('speed') && isFiniteNumber(data.settings?.speed) ? data.settings.speed : 1,
      audio: typeof data.settings?.audio === 'boolean' ? data.settings.audio : true,
      // S06.5: unknown difficulty values fall back to normal explicitly.
      difficulty: ['easy', 'normal', 'hard'].includes(data.settings?.difficulty) ? data.settings.difficulty : 'normal',
      // S07.4: budget shape validated; garbage falls back to unlimited.
      budget: data.settings?.budget && typeof data.settings.budget === 'object'
        ? {
          unlimited: data.settings.budget.unlimited !== false,
          credits: Number.isInteger(data.settings.budget.credits) && data.settings.budget.credits >= 0 ? data.settings.budget.credits : 0,
        }
        : { unlimited: true, credits: 0 },
      // S08.2: validated a11y fields; garbage falls back to defaults.
      master: Number.isFinite(data.settings?.master) ? Math.max(0, Math.min(1, data.settings.master)) : 1,
      sfx: Number.isFinite(data.settings?.sfx) ? Math.max(0, Math.min(1, data.settings.sfx)) : 1,
      uiScale: Number.isFinite(data.settings?.uiScale) ? Math.max(0.9, Math.min(1.5, data.settings.uiScale)) : 1,
      reducedMotion: !!data.settings?.reducedMotion,
    },
    extensions: isObject(data.extensions) ? pick(data.extensions, EXTENSION_KEYS) : {},
  };
  return out;
}

/**
 * Migrates one serialised edge to v3: attaches an explicit profile derived
 * from cls + ring/oneway flags. Edges that already carry a profile keep it;
 * motorway edges with legacy driveways keep access with a warning upstream.
 */
function migrateEdgeV3(e, nodeZ = null) {
  // v4 grade alongside the v3 profile: explicit grade wins, otherwise infer
  // from endpoint z (flat legacy data infers ground).
  const za = nodeZ?.get(e.a) ?? 0;
  const zb = nodeZ?.get(e.b) ?? 0;
  const grade = e.grade ? { ...e.grade }
    : za === 0 && zb === 0 ? { kind: 'ground', za: 0, zb: 0 }
    : za === zb ? { kind: za > 0 ? 'bridge' : 'tunnel', za, zb }
    : { kind: 'ramp', za, zb };
  const cls = ['street', 'avenue', 'highway'].includes(e.cls) ? e.cls : 'street';
  const PRESETS = {
    street: { forward: 1, backward: 1, laneWidth: 6.5, medianWidth: 1.2, shoulderWidth: 1, speed: 14, access: 'local' },
    avenue: { forward: 2, backward: 2, laneWidth: 6, medianWidth: 1.2, shoulderWidth: 1, speed: 18, access: 'arterial' },
    highway: { forward: 3, backward: 3, laneWidth: 6, medianWidth: 1.2, shoulderWidth: 1, speed: 30, access: 'motorway' },
  };
  const preset = PRESETS[cls];
  const oneWay = !!(e.oneway || e.ring);
  if (e.profile) return { ...e, cls, profile: { ...e.profile }, grade };
  return {
    ...e,
    cls,
    profile: oneWay
      ? { ...preset, forward: Math.max(preset.forward, 1), backward: 0, medianWidth: 0 }
      : { ...preset },
    grade,
  };
}

// --------------------------------------------------------------- hydrate ---

/**
 * Rebuilds a live world from a validated snapshot.
 *
 * @param {object} data result of `validateSnapshot(...).data`
 * @param {{onArrival?:Function, onToast?:Function, onLevelUp?:Function}} [hooks]
 * @returns {{terrain, net, traffic, eco, ids, camera, settings}}
 */
export function hydrateWorld(data, hooks = {}) {
  // S06.4: profile rides the snapshot; island default keeps v1 exact.
  const terrain = new Terrain(data.map.seed, { profile: data.map.profile ?? 'island' });

  // Reserve every loaded ID so new construction cannot reissue one.
  const ids = createIdSource(data.ids.next);
  for (const n of data.net.nodes) ids.reserve(n.id);
  for (const e of data.net.edges) ids.reserve(e.id);
  for (const b of data.eco.buildings) ids.reserve(b.id);

  const net = RoadNetwork.fromJSON(data.net, { ids });

  const eco = Economy.fromJSON(net, terrain, data.eco);
  // Lifecycle state the v1 serializer never stored.
  eco._pendingReturns = data.eco.pendingReturns.map(r => ({ ...r }));
  eco.cancelledReturns = data.eco.cancelledReturns;
  eco.cancellationReasons = { ...data.eco.cancellationReasons };
  if (data.eco.rngState !== undefined) eco.rng.setState(data.eco.rngState);
  if (data.eco.cosmeticRngState !== undefined) eco.cosmeticRng.setState(data.eco.cosmeticRngState);

  const traffic = new TrafficSim(net, { rng: makeRng(1) });
  if (data.traffic.rngState !== undefined) traffic.rng.setState(data.traffic.rngState);
  traffic.time = data.traffic.time;
  traffic.stats = { ...data.traffic.stats };

  // Rebuild vehicles. Closures are NOT serialized: arrival behaviour is rebound
  // here, exactly once per car.
  for (const carData of data.traffic.cars) {
    const live = makeCarFromData(carData);
    live.net = net;
    live._updatePos();
    if (hooks.onArrival) live.onArrive = (c) => hooks.onArrival(c);
    traffic.cars.set(live.id, live);
  }
  setCarIdCounter(data.traffic.nextCarId);
  for (const [cid, carId] of Object.entries(data.traffic.reservations ?? {})) {
    if (traffic.cars.has(carId)) traffic.reservations.set(cid, carId);
  }

  const services = createCityServices({ terrain, net, traffic, eco, ids, settings: data.settings });
  if (data.extensions?.services) services.restore(data.extensions.services);
  services.bindVehicles();

  const rawScenario = data.extensions?.scenario;
  const scenario = rawScenario && typeof rawScenario.id === 'string' ? {
    id: rawScenario.id,
    status: rawScenario.status === 'completed' ? 'completed' : 'active',
    ledger: new Set(Array.isArray(rawScenario.ledger) ? rawScenario.ledger.filter(v => typeof v === 'string') : []),
    granted: new Set(Array.isArray(rawScenario.granted) ? rawScenario.granted.filter(v => typeof v === 'string') : []),
    since: Array.isArray(rawScenario.since) ? rawScenario.since.map(v => Number.isFinite(v) ? v : null) : [],
    objectives: Array.isArray(rawScenario.objectives) ? rawScenario.objectives.map(o => ({ ...o })) : [],
  } : null;
  const liveScenario = scenario?.objectives?.length ? scenario : null;

  return {
    terrain,
    net,
    traffic,
    eco,
    ids,
    services,
    ...(liveScenario ? { scenario: liveScenario } : {}),
    camera: { ...data.camera },
    settings: { ...data.settings },
  };
}

/**
 * Reconstructs a Car instance from serialized data without going through
 * `TrafficSim.spawn` (which would re-plan the route from scratch and lose the
 * car's exact position and progress).
 */
function makeCarFromData(carData) {
  const car = Object.create(Car.prototype);
  const clean = sanitizeCar(carData);
  for (const [key, value] of Object.entries(clean)) {
    if (key !== 'route') car[key] = value;
  }
  car.route = {
    nodes: Array.isArray(clean.route?.nodes) ? [...clean.route.nodes] : [],
    steps: (clean.route?.steps ?? []).map(st => ({ ...st })),
  };
  car.dead = false;
  car.arrived = false;
  return car;
}
