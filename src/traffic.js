// Traffic simulation — cars with IDM-lite car following, intersection
// priorities (yield to the right), roundabouts and traffic lights.
import { lanesAvailable, profileFor } from './roadProfiles.js';
import { canChangeLane, planExitLane, changeProgress, LANE_CHANGE, VEHICLE_LENGTH } from './laneChanges.js';
import { TrafficMetrics } from './trafficMetrics.js';
import { pointAt, clamp, dist, makeRng } from './core.js';
import { findPath, findVehicleRoute, pathToSteps } from './pathfinding.js';
import { buildJunctionConnectors, connectorTrim } from './junctions.js';
import { phaseForAxis, getSignalState } from './signals.js';

/**
 * Time constant of the per-edge congestion EMA, in simulation seconds.
 * `alpha = 1 - exp(-dt / tau)` makes the smoothing timestep independent: after
 * simulated time T the value is `1 - exp(-T / tau)` however T was subdivided.
 */
export const CONGESTION_TAU = 5;

export const CAR_COLORS = ['#d94f4f', '#4f7bd9', '#4fae59', '#d9a44f', '#8f5bd9', '#4fb8c9', '#d94f8a', '#8a9299', '#3c4148', '#c9d14f'];

export const CAR_LEN = 7;
export const CAR_W = 3.6;
const MIN_GAP = 2.2;

const laneKey = (edgeId, dir, lane) => `${edgeId}:${dir}:${lane ?? 0}`;
const edgeDirKey = (edgeId, dir) => `${edgeId}:${dir}`;

/** Vehicle types (S06.2). Dimensions drive following, spawn clearance,
 *  connector sweep and rendering — every assumption reads these, not literals. */
export const VEHICLE_TYPES = {
  car: { length: 7, width: 3.6, speedFactor: 1 },
  truck: { length: 12, width: 3.8, speedFactor: 0.8 },
  // S07.5 bus: full-size envelope, never squeezed into car gaps.
  bus: { length: 18, width: 4, speedFactor: 0.8 },
};

let carSeq = 1;

/**
 * Current value of the vehicle ID counter, for persistence.
 * `carSeq` is module-level, so without this a reload would reissue IDs that an
 * existing save already contains.
 */
export function getCarIdCounter() { return carSeq; }

/**
 * Restores the vehicle ID counter after a load.
 * Only ever moves it forward, so a stale snapshot cannot cause reissued IDs.
 */
export function setCarIdCounter(value) {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`car id counter must be a positive integer, got ${value}`);
  }
  carSeq = Math.max(carSeq, value);
}

export class Car {
  constructor(route, colorIdx, kind = 'car') {
    this.id = carSeq++;    this.route = route;             // {steps:[{edgeId,from,to,dir}], nodes}
    this.step = 0;                  // index into route.steps
    this.s = 0;                     // arc pos along current edge (in travel direction)
    this.speed = 0;
    this.color = CAR_COLORS[colorIdx % CAR_COLORS.length];
    this.waiting = 0;               // seconds spent stopped
    this.dead = false;
    this.x = 0; this.y = 0; this.dir = 0;
    // S06.2 vehicle type: dimensions + speed factor come from the type
    // record, never from literals scattered through the sim.
    this.kind = kind;
    this.speedFactor = VEHICLE_TYPES[kind]?.speedFactor ?? 1;
    this.tripTimer = 0;
    this._updatePos();
  }

  get length() { return VEHICLE_TYPES[this.kind]?.length ?? CAR_LEN; }
  get width() { return VEHICLE_TYPES[this.kind]?.width ?? CAR_W; }

  currentStep() { return this.route.steps[this.step]; }

  _updatePos() {
    const net = this.net;
    if (!net) return;
    const step = this.currentStep();
    if (!step) return;
    const edge = net.edges.get(step.edgeId);
    if (!edge) { this.dead = true; return; }
    const avail = lanesAvailable(profileFor(edge), step.dir);
    const lane = Math.min(step.lane ?? 0, Math.max(avail - 1, 0));
    // S04.3 lateral transition: interpolate lane centres so the visual
    // movement is smooth instead of a teleport.
    let p;
    if (this._changing) {
      const t = changeProgress(this._changing.elapsed);
      const a = net.lanePoint(edge, step.dir, lane, this.s);
      const b = net.lanePoint(edge, step.dir, this._changing.toLane, this.s);
      p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, dir: a.dir };
    } else {
      p = net.lanePoint(edge, step.dir, lane, this.s);
    }
    this.x = p.x; this.y = p.y;
    this.dir = step.dir === 1 ? p.dir : p.dir + Math.PI;
  }
}

export class TrafficSim {
  // rng: optional seeded generator. Defaulting to a fixed seed keeps existing
  // callers working while making runs reproducible instead of Math.random.
  constructor(net, options = {}) {
    this.net = net;
    this.rng = options.rng ?? makeRng(options.seed ?? 1);
    this.cars = new Map();
    this.time = 0;
    this.bucket = 0;       // spawn bucket timer
    this.stats = { trips: 0, totalTripTime: 0, waiting: 0, cancelled: 0 };
    this.restrictions = null; // Set of blocked connector ids (inspector S04.2.6)
    this.reservations = new Map(); // connectorId -> carId (S04.2.5)
    this.waitReason = new Map(); // carId -> signal|downstreamBlocked|following|
    // connectorConflict|laneChangeWait|noRoute — set by controlling branch
    this.metrics = new TrafficMetrics();
    this._metricsAcc = 0;
  }

  /**
   * Ends a trip early and records WHY.
   *
   * Used when a live edit destroys a route (EVIDENCE E16). Previously such cars
   * were marked dead and dropped from the map with no counter and no reason, so a
   * failed trip was indistinguishable from a completed one in the stats.
   *
   * Deliberately does NOT touch `stats.trips` or award XP: an edit must not be
   * able to farm progress by deleting the road under a car.
   */
  cancelCar(car, reason = 'cancelled') {
    if (!car || car.dead) return false;
    this._releaseConnector(car);
    car.dead = true;
    car.cancelled = true;
    car.cancelReason = reason;
    this.stats.cancelled++;
    this.cars.delete(car.id);
    if (car.onCancel) car.onCancel(car, reason);
    return true;
  }

  // Spawn a car from nodeId to nodeId. Returns Car or null.
  // S04.2: lane-level route with connectorIds; legacy node path as fallback.

  /** Incident closure evasion: a vehicle that has not meaningfully entered a
   *  closed edge replans from the junction behind it. Returns false when the
   *  vehicle is stranded and dies honestly. */
  _evadeClosure(car, step) {
    if (car.loop) return false;
    const dest = car.route.steps[car.route.steps.length - 1].to;
    const laneRoute = findVehicleRoute(this.net, step.from, dest);
    let newSteps = laneRoute?.steps ?? null;
    if (!newSteps) {
      const path = findPath(this.net, step.from, dest);
      newSteps = path ? pathToSteps(this.net, path.nodes) : null;
      if (newSteps) for (const st of newSteps) st.lane = 0;
    }
    if (!newSteps || !newSteps.length) return false;
    car.route.steps = [...car.route.steps.slice(0, car.step), ...newSteps];
    car.s = 0;
    return true;
  }

  spawn(fromId, toId) {
    return this._spawnVehicle(fromId, toId, 'car', {}, { legacyFallback: true });
  }

  /**
   * S07.5: spawn a bus on a transit line. Same legal graph and signals;
   * options.lineId links the vehicle for load/queue accounting.
   */
  spawnBus(fromId, toId, options = {}) {
    return this._spawnVehicle(fromId, toId, 'bus', options);
  }

  /**
   * S06.2: spawn a truck for a freight shipment. Uses the same legal route
   * graph and signals; only the vehicle type differs. options.shipmentId
   * links the vehicle so delivery commits on arrival.
   */
  spawnFreight(fromId, toId, options = {}) {
    return this._spawnVehicle(fromId, toId, 'truck', options);
  }

  /**
   * Issue #5: spawn a bus on cyclic line service. The route is stitched from
   * consecutive stop-to-stop legs (including last->first) on the curb lane,
   * so the vehicle loops its line forever instead of despawning, and dwells
   * at each stop boundary for `dwell` seconds. Returns null when any leg is
   * unroutable — a broken line honestly cannot service.
   */
  spawnLineBus(stopIds, { lineId = null, dwell = 6 } = {}) {
    if (this.cars.size > 2600) return null;
    if (!Array.isArray(stopIds) || stopIds.length < 2) return null;
    const steps = [];
    for (let i = 0; i < stopIds.length; i++) {
      const from = stopIds[i];
      const to = stopIds[(i + 1) % stopIds.length];
      const path = findPath(this.net, from, to);
      if (!path || path.nodes.length < 2) return null;
      const leg = pathToSteps(this.net, path.nodes);
      if (!leg || !leg.length) return null;
      for (const st of leg) st.lane = 0; // buses hold the curb lane
      steps.push(...leg);
    }
    const nodes = steps.map(st => st.from).concat(steps.length ? [steps[steps.length - 1].to] : []);
    const vehicle = new Car({ nodes, steps }, Math.floor(this.rng() * CAR_COLORS.length), 'bus');
    vehicle.net = this.net;
    vehicle.originTime = this.time;
    vehicle.purpose = 'transit';
    vehicle.lineId = lineId;
    vehicle.loop = true;
    vehicle.dwell = dwell;
    vehicle.stopNodes = new Set(stopIds);
    vehicle.dwellRemaining = dwell; // service starts with the first stop visit
    if (this._blockedAtSpawn(vehicle)) return null;
    this.cars.set(vehicle.id, vehicle);
    return vehicle;
  }

  /** Shared legal-route spawn construction for every vehicle kind. */
  _spawnVehicle(fromId, toId, kind, options = {}, { legacyFallback = false } = {}) {
    if (this.cars.size > 2600) return null;
    const laneRoute = findVehicleRoute(this.net, fromId, toId, {
      restrictions: this.restrictions ?? null,
    });
    let steps, nodes;
    if (laneRoute) {
      steps = laneRoute.steps;
      nodes = steps.map(s => s.from).concat(steps.length ? [steps[steps.length - 1].to] : []);
    } else {
      if (!legacyFallback) return null;
      const path = findPath(this.net, fromId, toId);
      if (!path || path.nodes.length < 2) return null;
      steps = pathToSteps(this.net, path.nodes);
      if (!steps || steps.length === 0) return null;
      for (const st of steps) st.lane = 0;
      nodes = path.nodes;
    }
    const vehicle = new Car({ nodes, steps }, Math.floor(this.rng() * CAR_COLORS.length), kind);
    vehicle.net = this.net;
    vehicle.originTime = this.time;
    if (kind === 'bus') {
      vehicle.purpose = 'transit';
      vehicle.lineId = options.lineId ?? null;
    } else if (kind === 'truck') {
      vehicle.purpose = 'freight';
      vehicle.shipmentId = options.shipmentId ?? null;
    }
    if (this._blockedAtSpawn(vehicle)) return null;
    this.cars.set(vehicle.id, vehicle);
    return vehicle;
  }

  _blockedAtSpawn(car) {
    const step = car.currentStep();
    const edge = this.net.edges.get(step.edgeId);
    if (!edge) return true;
    // S08.1: same-lane lookup instead of a full scan (spawn is per-car).
    const sameLane = this._tickIndex?.byLane.get(laneKey(step.edgeId, step.dir, step.lane));
    const pool = sameLane ?? this.cars.values();
    for (const other of pool) {
      if (other.step >= car.route.steps.length) continue;
      const os = other.currentStep();
      if (sameLane) {
        if (Math.abs(other.s - car.s) < Math.max(other.length, car.length) + MIN_GAP) return true;
      } else if (os && os.edgeId === step.edgeId && os.dir === step.dir && Math.abs(other.s - car.s) < Math.max(other.length, car.length) + MIN_GAP) return true;
    }
    return false;
  }

  update(dt) {
    this.time += dt;
    const net = this.net;

    // reset per-edge congestion accumulation
    for (const e of net.edges.values()) e._congAcc = 0;

    // S08.1: one per-tick index consumed by following, spawn, conflicts
    // and metrics. No routine re-scans every car inside another car loop.
    this._indexTick();
    // 1. compute desired speeds / resolve intersections
    const intents = new Map(); // carId -> desired speed
    for (const car of this.cars.values()) {
      car.tripTimer += dt;
      const desired = this._desiredSpeed(car, dt);
      intents.set(car.id, desired);
    }

    // 1b. lane changes: mandatory exit-lane planning + voluntary cooldown.
    // A car in transition occupies BOTH lanes for collision checks.
    this._updateLaneChanges(dt);

    // 1c. hysteresis reroute check (S04.5.4): cheap per-car gate, no scan.
    for (const car of this.cars.values()) {
      if (car.dead || car._changing || car._heldConnector) continue;
      if (this.time - (car._lastReroute ?? -Infinity) < 10) continue;
      if (car._routeInvalid) this._maybeReroute(car);
    }

    // 2. car following per (edge, dir, lane). A lane-changing car occupies
    // both buckets for collision, but still moves exactly once.
    for (const list of this._tickIndex.byLane.values()) {
      list.sort((a, b) => a.s - b.s);
      for (let i = 0; i < list.length; i++) {
        const car = list[i];
        const next = list[i + 1]; // ahead in same lane
        if (!next) continue;
        const gap = next.s - car.s - next.length;
        const follow = this._followSpeed(car.speed, Math.max(gap, 0), next.speed);
        const desired = intents.get(car.id);
        if (follow < desired - 1e-9 && car.speed < 0.5) {
          // The controlling branch is the leader ahead, not a signal.
          // Only stamped when actually stopped: flowing cars are not queued.
          if (!this.waitReason.has(car.id)) this.waitReason.set(car.id, 'following');
        }
        if (follow < desired) intents.set(car.id, follow);
      }
    }
    for (const car of this.cars.values()) {
      if (car.dead) continue;
      if (car.dwellRemaining > 0) {
        // Line-service dwell (issue #5): the bus stands at the stop. No
        // advance, no acceleration — boarding time is real time.
        car.dwellRemaining -= dt;
        car.speed = 0;
        car.waiting += dt;
        continue;
      }
      const desired = intents.get(car.id);
      if (desired === undefined) continue;
      car.speed += clamp(desired - car.speed, -30 * dt, 8 * dt);
      car.speed = Math.max(0, car.speed);
      car.s += car.speed * dt;
      if (car.speed < 0.5) car.waiting += dt;
      const st = car.currentStep();
      if (!st) continue;
      const edge = net.edges.get(st.edgeId);
      if (edge) {
        edge._congAcc = (edge._congAcc || 0) + (car.speed < 2 ? 1 : 0);
        edge._cars = (edge._cars || 0) + 1;
      }
    }

    // 3. advance route for cars that passed their edge end.
    // Overshoot is carried into the next edge instead of being zeroed, so a
    // vehicle's total travelled distance matches its speed. The loop is bounded
    // by the route length, and a zero-length edge is treated as invalid rather
    // than spinning forever.
    for (const car of this.cars.values()) {
      if (car.dead) continue;
      const maxTransitions = car.route.steps.length + 1;
      let transitions = 0;

      // A closure that lands under a vehicle which has barely entered the
      // edge catches it before it commits: still effectively at the junction.
      if (!car.dead) {
        const st0 = car.currentStep();
        const e0 = st0 && net.edges.get(st0.edgeId);
        if (e0?.closed && car.s < (car.length ?? CAR_LEN) && !this._evadeClosure(car, st0)) car.dead = true;
      }
      while (!car.dead && transitions++ <= maxTransitions) {
        const st = car.currentStep();
        const edge = net.edges.get(st.edgeId);
        if (!edge || !(edge.total > 0)) { car.dead = true; break; }
        if (car.s < edge.total) break;   // still on this edge

        car.s -= edge.total;             // carry the residual distance
        car.step++;

        if (car.step >= car.route.steps.length) {
          if (car.loop) {
            // Cyclic line service: the end of the stitched route IS the
            // start, so wrapping is just another stop boundary.
            car.step = 0;
            const first = car.route.steps[0];
            if (first && car.stopNodes?.has(first.from)) car.dwellRemaining = car.dwell ?? 0;
            continue;
          }
          car.dead = true;
          car.arrived = true;
          this.stats.trips++;
          this.stats.totalTripTime += car.tripTimer;
          this.metrics.recordTrip(car.tripTimer);
          if (car.onArrive) car.onArrive(car);
          break;
        }
        // Incident closure: never enter a closed edge. Through-vehicles
        // replan from the junction just reached; when no open route exists
        // they are stranded honestly (same fate as a demolished road).
        // Cyclic line buses cannot replan a stitched loop, so a closure
        // across the line ends the run in service terms.
        const entered = car.route.steps[car.step];
        if (entered && net.edges.get(entered.edgeId)?.closed && !this._evadeClosure(car, entered)) { car.dead = true; break; }
        if (car.loop && entered && car.stopNodes?.has(entered.from)) {
          car.dwellRemaining = car.dwell ?? 0;
        }
      }

      // A route that could not be advanced (corrupt or zero-length) is dead.
      if (!car.dead && transitions > maxTransitions) car.dead = true;
      if (!car.dead) {
        car._updatePos();
        this._releaseConnectorIfRearClear(car);
      }
    }

    // S04.5 metrics: one sample per sim second into the bounded window, plus
    // per-edge queue/flow and trip-time records. Overlay reads never mutate.
    this._metricsTick(dt);
    this._congestionTick(dt, net);
    // cleanup dead
    for (const [id, car] of this.cars) if (car.dead) this.cars.delete(id);
  }

  /**
   * S04.5 sampling: accumulates wall dt into sim seconds; one metrics sample
   * per sim second. Trip completions record their trip time. Single pass over
   * cars — no nested re-scan per car.
   */
  _metricsTick(dt) {
    this._metricsAcc += dt;
    if (this._metricsAcc < 1) return;
    const whole = Math.floor(this._metricsAcc);
    this._metricsAcc -= whole;
    for (let k = 0; k < whole; k++) {
      const t = Math.floor(this.time);
      let queued = 0;
      for (const car of this.cars.values()) {
        if (!car.dead && car.speed < 0.5) queued++;
      }
      this.metrics.sample(t, {
        active: this.cars.size, queued,
        cancelled: this.stats.cancelled, throughput: this.stats.trips,
      });
      for (const e of this.net.edges.values()) {
        this.metrics.recordEdge(e.id, {
          queue: e._carCount && e._congestion > 0.5 ? Math.round(e._carCount * e._congestion) : 0,
          flow: e._carCount ?? 0,
        });
      }
    }
  }

  // 4. congestion per edge: the share of present vehicles that are stopped,
  //    smoothed with a timestep-independent EMA.
  _congestionTick(dt, net) {
    for (const e of net.edges.values()) {
      const frac = e._cars ? (e._congAcc / e._cars) : 0;
      const alpha = 1 - Math.exp(-dt / CONGESTION_TAU);
      const current = e._congestion ?? 0;
      e._congestion = clamp(current + (frac - current) * alpha, 0, 1);
      e._carCount = e._cars;
      e._cars = 0;
    }
  }

  // desired speed considering stop lines & intersection priority
  _desiredSpeed(car, dt) {
    const net = this.net;
    const st = car.currentStep();
    const edge = net.edges.get(st.edgeId);
    if (!edge) return 0;
    const { speed: limit } = profileFor(edge);
    const speed = limit * (car.speedFactor ?? 1);
    const distToEnd = edge.total - car.s;
    const nextNode = net.nodes.get(st.to);
    if (!nextNode) return speed;

    const nextStep = car.route.steps[car.step + 1] || null;

    // check if we must stop for this node
    const stopDist = this._mustYield(car, edge, nextNode, car.step === car.route.steps.length - 1, nextStep);
    if (stopDist !== null) {
      // decelerate to stop at the line
      const v = Math.sqrt(Math.max(0, 2 * 6 * Math.max(0, stopDist - 1.5)));
      return Math.min(speed, v);
    }
    // curve speed limit near nodes
    if (distToEnd < 25 && nextNode.edges.size > 2) return Math.min(speed, 8);
    return speed;
  }

  // S04.2.5 connector reservation: gather requests on pre-tick state, admit in
  // stable order (signal permission, existing holder, waiting-age, arrival,
  // vehicle id). A car may only enter when its connector and every conflicting
  // connector are free AND downstream has room. Release after the rear clears.
  /**
   * S08.1 per-tick index: laneKey -> cars, nodeId -> approaching cars.
   * Built once; yield/conflict readers use it instead of full scans. Lane
   * membership is updated incrementally when a lateral transition starts or
   * finishes, so following reuses this index instead of rebuilding it.
   */
  _indexTick() {
    const byLane = new Map();
    const byNode = new Map(); // to-nodeId -> cars approaching it
    const byEdgeDir = new Map();
    const junctions = new Map(); // nodeId -> close cars plus per-edge approach counts
    for (const car of this.cars.values()) {
      if (car.dead) continue;
      const st = car.currentStep();
      if (!st) continue;
      const edge = this.net.edges.get(st.edgeId);
      const distToEnd = edge ? edge.total - car.s : Infinity;

      const lk = laneKey(st.edgeId, st.dir, st.lane);
      let list = byLane.get(lk);
      if (!list) byLane.set(lk, list = []);
      list.push(car);
      if (car._changing && car._changing.toLane !== st.lane) {
        const ck = laneKey(st.edgeId, st.dir, car._changing.toLane);
        list = byLane.get(ck);
        if (!list) byLane.set(ck, list = []);
        list.push(car);
      }

      const edk = edgeDirKey(st.edgeId, st.dir);
      list = byEdgeDir.get(edk);
      if (!list) byEdgeDir.set(edk, list = []);
      list.push(car);

      list = byNode.get(st.to);
      if (!list) byNode.set(st.to, list = []);
      list.push(car);

      let junction = junctions.get(st.to);
      if (!junction) junctions.set(st.to, junction = { close: [], edges: new Map() });
      if (distToEnd < 10 && edge) {
        const node = this.net.nodes.get(st.to);
        junction.close.push({ car, axis: node ? this._edgeAxis(edge, node) : 'x' });
      }
      let counts = junction.edges.get(st.edgeId);
      if (!counts) junction.edges.set(st.edgeId, counts = { slow: 0, close: 0 });
      if (distToEnd < 10) counts.close++;
      if (distToEnd < 60 && car.speed < 3) counts.slow++;
    }
    this._tickIndex = { byLane, byNode, byEdgeDir, junctions };
  }

  _addLaneOccupancy(car, lane) {
    const st = car.currentStep();
    if (!st || !this._tickIndex) return;
    const key = laneKey(st.edgeId, st.dir, lane);
    const list = this._tickIndex.byLane.get(key);
    if (!list) {
      this._tickIndex.byLane.set(key, [car]);
    } else if (!list.includes(car)) {
      list.push(car);
    }
  }

  _removeLaneOccupancy(car, lane) {
    const st = car.currentStep();
    if (!st || !this._tickIndex) return;
    const list = this._tickIndex.byLane.get(laneKey(st.edgeId, st.dir, lane));
    const at = list?.indexOf(car) ?? -1;
    if (at >= 0) list.splice(at, 1);
  }

  _connectorGate(car, edge, node, nextStep) {
    const st = car.currentStep();
    const cid = st?.connectorId;
    if (!cid || !nextStep || nextStep.edgeId === undefined) return null;
    if (node.isRing || node.type === 'driveway') return null;
    const distToEnd = edge.total - car.s;
    if (distToEnd > 10) return null; // not yet requesting: only the car at the
    // stop line may hold a reservation, so a queue behind it never deadlocks
    // by holding conflicts for connectors it cannot yet enter (S04.2.5).
    const holder = this.reservations.get(cid);
    if (holder !== undefined && holder !== car.id) {
      this.waitReason.set(car.id, 'connectorConflict');
      return Math.min(distToEnd, 6);
    }
    // S08.1: cache connectors per node (+restrictions key, +net version).
    // Rebuilding swept geometry per car per tick dominated the profile.
    const rkey = this.restrictions === '*' ? '*' : this.restrictions instanceof Set ? [...this.restrictions].sort().join(',') : '';
    const ckey = `${node.id}|${rkey}|${this.net.version}`;
    let cached = this._connCache?.get(ckey);
    if (!cached) {
      const list = buildJunctionConnectors(this.net, node.id, {
        restrictions: this.restrictions ?? null,
      });
      cached = { byId: new Map(list.map(c => [c.id, c])) };
      if (!this._connCache || this._connCache.size > 500) this._connCache = new Map();
      this._connCache.set(ckey, cached);
    }
    const me = cached.byId.get(cid);
    if (!me) {
      this.waitReason.set(car.id, 'noRoute');
      return Math.min(distToEnd, 6);
    }
    for (const o of me.conflicts) {
      const h = this.reservations.get(o);
      if (h !== undefined && h !== car.id) {
        this.waitReason.set(car.id, 'connectorConflict');
        return Math.min(distToEnd, 6);
      }
    }
    // Downstream room: vehicle length + gap must fit at the exit lane start.
    // S08.1: lane-index lookup instead of a full scan.
    const nEdge = this.net.edges.get(nextStep.edgeId);
    if (nEdge) {
      const lanePool = this._tickIndex ? (this._tickIndex.byLane.get(laneKey(nEdge.id, nextStep.dir, nextStep.lane)) ?? []) : this.cars.values();
      for (const other of lanePool) {
        if (other === car || other.dead) continue;
        if (this._tickIndex) {
          if (other.s < other.length + MIN_GAP + 3 && other.speed < 1) {
            this.waitReason.set(car.id, 'downstreamBlocked');
            return Math.min(distToEnd, 6);
          }
          continue;
        }
        const os = other.currentStep();
        if (!os || os.edgeId !== nEdge.id || os.dir !== nextStep.dir || os.lane !== nextStep.lane) continue;
        if (other.s < other.length + MIN_GAP + 3 && other.speed < 1) {
          this.waitReason.set(car.id, 'downstreamBlocked');
          return Math.min(distToEnd, 6);
        }
      }
    }
    // Admit: hold the connector and its conflicts until the rear clears.
    this.reservations.set(cid, car.id);
    car._heldConnector = cid;
    car._heldConnectorStep = car.step;
    car._heldConflicts = [...me.conflicts];
    for (const o of me.conflicts) {
      if (!this.reservations.has(o)) this.reservations.set(o, car.id);
    }
    this.waitReason.delete(car.id);
    return null;
  }

  _releaseConnector(car) {
    const cid = car._heldConnector;
    if (!cid) return;
    if (this.reservations.get(cid) === car.id) this.reservations.delete(cid);
    for (const o of car._heldConflicts ?? []) {
      if (this.reservations.get(o) === car.id) this.reservations.delete(o);
    }
    car._heldConnector = null;
    car._heldConnectorStep = null;
    car._heldConflicts = null;
  }

  /**
   * Release only after the rear has passed the connector's trimmed exit point.
   * At the edge transition the front is merely at the node; the swept connector
   * continues for connectorTrim() into the exit edge, then the vehicle body must
   * clear that point. Releasing earlier admits a conflicting movement while the
   * rear is still inside the junction (CONTRACTS.md section 5).
   */
  _releaseConnectorIfRearClear(car) {
    if (!car._heldConnector) return;
    if (car.step === car._heldConnectorStep) return;
    if (car.s >= connectorTrim() + car.length) this._releaseConnector(car);
  }

  /**
   * S04.3 lane-change planner, run once per tick before car following.
   *
   * Mandatory: the next connector needs a specific exit lane. Planning starts
   * at max(60wu, speed*5s); if missed, the car continues legally and reroutes
   * at the next safe node instead of cutting across. Voluntary changes
   * (speed advantage) need cooldown + room and never happen near a stop line.
   */
  _updateLaneChanges(dt) {
    for (const car of this.cars.values()) {
      if (car.dead) continue;
      const st = car.currentStep();
      if (!st) continue;
      const edge = this.net.edges.get(st.edgeId);
      if (!edge || edge.ring) continue;
      // Advance an in-progress transition.
      if (car._changing) {
        car._changing.elapsed += dt;
        if (car._changing.elapsed >= LANE_CHANGE.duration) {
          const finished = car._changing;
          st.lane = finished.toLane;
          car._changing = null;
          car._cooldown = LANE_CHANGE.cooldown;
          this._removeLaneOccupancy(car, finished.fromLane);
        }
        continue;
      }
      if (car._cooldown > 0) car._cooldown -= dt;
      // The mandatory lane is the exit lane THIS edge must hold at its end
      // junction (the lane the next connector starts from), not the following
      // junction's need: lane-aware routing already chains lanes consistently,
      // so this only triggers when the car physically diverges from its route.
      const needLane = st.connectorLane ?? st.lane;
      if (needLane === st.lane) continue;
      // Mandatory exit-lane change only: voluntary speed changes arrive S04.5+.
      const plan = planExitLane(
        { lane: st.lane, s: car.s },
        { toLane: needLane, edgeTotal: edge.total, speed: Math.max(car.speed, 8) },
      );
      if (plan.missed) {
        this._rerouteFromNextNode(car);
        continue;
      }
      if (car.s < plan.startS) continue; // too early: hold lane
      const idx = this._laneIndex(edge, st.dir, car);
      const ok = canChangeLane(
        { s: car.s, speed: car.speed, lane: st.lane },
        needLane, idx, { edgeTotal: edge.total },
      );
      if (!ok.ok) {
        if (edge.total - car.s < LANE_CHANGE.noChangeNearJunction + 10) {
          this._rerouteFromNextNode(car);
        } else {
          this.waitReason.set(car.id, 'laneChangeWait');
        }
        continue;
      }
      car._changing = {
        fromLane: st.lane, toLane: needLane, startS: car.s,
        duration: LANE_CHANGE.duration, elapsed: 0,
      };
      this._addLaneOccupancy(car, needLane);
      this.waitReason.delete(car.id);
    }
  }

  /** Cars on the same edge+direction for gap checks (includes changers). */
  _laneIndex(edge, dir, self) {
    const pool = this._tickIndex?.byEdgeDir.get(edgeDirKey(edge.id, dir));
    const cars = [];
    for (const o of pool ?? this.cars.values()) {
      if (o === self || o.dead) continue;
      const os = o.currentStep();
      if (!os) continue;
      if (!pool && (os.edgeId !== edge.id || os.dir !== dir)) continue;
      cars.push({ lane: os.lane, s: o.s, speed: o.speed, _changing: o._changing });
      // A mid-transition car physically straddles both lanes, so it must
      // constrain gap checks in the target lane too, not just its source.
      if (o._changing && o._changing.toLane !== os.lane) {
        cars.push({ lane: o._changing.toLane, s: o.s, speed: o.speed, _changing: o._changing });
      }
    }
    return { cars };
  }

  /**
   * Reroute with hysteresis (S04.5.4): at most every 10 sim-seconds per car,
   * at a safe node (never inside a connector/lane change), only when the new
   * route improves estimated remaining cost by >= 15% or the current route is
   * invalid. Revision counter prevents oscillation.
   */
  _maybeReroute(car) {
    const st = car.currentStep();
    if (!st) return;
    if (car._changing || car._heldConnector) return; // never mid-transition
    if (this.time - (car._lastReroute ?? -Infinity) < 10) return;
    const edge = this.net.edges.get(st.edgeId);
    if (!edge) return;
    const nextNode = st.dir === 1 ? edge.b : edge.a;
    const dest = car.route.steps[car.route.steps.length - 1]?.to;
    if (!dest || nextNode === dest) return;
    const fresh = findVehicleRoute(this.net, nextNode, dest, {
      restrictions: this.restrictions ?? null,
    });
    if (!fresh || !fresh.steps.length) {
      this.waitReason.set(car.id, 'noRoute');
      return;
    }
    const remaining = this._remainingTime(car);
    if (!(fresh.time < remaining * 0.85) && !car._routeInvalid) return;
    // The splice keeps the CURRENT edge traversal at index 0: reset step,
    // otherwise the old index points past the end of the shorter array and
    // currentStep() returns undefined (S08.1 crash under reroute load).
    car.route.steps = [st, ...fresh.steps];
    car.route.nodes = car.route.nodes.slice(0, car.step + 1).concat(fresh.steps.map(s => s.to));
    car.step = 0;
    car._lastReroute = this.time;
    car._revision = (car._revision ?? 0) + 1;
    car._routeInvalid = false;
    this.waitReason.delete(car.id);
  }

  /** Estimated remaining travel time on the current route. */
  _remainingTime(car) {
    let t = 0;
    for (let i = car.step; i < car.route.steps.length; i++) {
      const s = car.route.steps[i];
      const e = this.net.edges.get(s.edgeId);
      if (!e) return Infinity;
      const done = i === car.step ? car.s : 0;
      t += Math.max(0, e.total - done) / 18;
    }
    return t;
  }

  /**
   * Missed the required exit lane: continue legally on the current lane and
   * replan from the next safe node. Never cut across at the last instant.
   */
  _rerouteFromNextNode(car) {
    // Missed exit lane: mark invalid so _maybeReroute takes it even without
    // the 15% improvement (the current lane cannot serve the connector).
    car._routeInvalid = true;
    this._maybeReroute(car);
    car._routeInvalid = false;
  }

  // Returns null if free (no stop needed), or stop distance.
  _mustYield(car, edge, node, isLastStep, nextStep) {
    const net = this.net;
    const distToEnd = edge.total - car.s;
    const lookahead = 60;

    // don't enter an intersection we can't exit (anti-gridlock): if the road
    // beyond the node is jammed at its start in our lane, hold at the line.
    // Applies on the ring too, so cars hold before a jammed exit instead of
    // parking inside the roundabout.
    if (nextStep && node.edges.size > 1 && distToEnd < 50) {
      const nEdge = net.edges.get(nextStep.edgeId);
      if (nEdge) {
        const pool2 = this._tickIndex ? (this._tickIndex.byLane.get(laneKey(nEdge.id, nextStep.dir, nextStep.lane)) ?? []) : this.cars.values();
        for (const other of pool2) {
          if (other === car || other.dead) continue;
          if (this._tickIndex) {
            if (other.s < other.length + MIN_GAP + 3 && other.speed < 1) return Math.min(distToEnd, 6);
            continue;
          }
          const os = other.currentStep();
          if (!os || os.edgeId !== nEdge.id || os.dir !== nextStep.dir || os.lane !== nextStep.lane) continue;
          if (other.s < other.length + MIN_GAP + 3 && other.speed < 1) return Math.min(distToEnd, 6);
        }
      }
    }

    // approaching a roundabout ring: yield to circulating traffic on the
    // segment we'd merge into, and to cars about to enter that segment
    if (node.isRing && nextStep) {
      if (edge.ring) return null; // circulating: ring traffic has priority
      const ringEdge = net.edges.get(nextStep.edgeId);
      if (ringEdge?.ring) {
        // S08.1: only cars heading for this node can conflict the merge.
        const ringPool = this._tickIndex ? (this._tickIndex.byNode.get(node.id) ?? []) : this.cars.values();
        for (const other of ringPool) {
          if (other === car || other.dead) continue;
          const os = other.currentStep();
          if (!os) continue;
          const oe = net.edges.get(os.edgeId);
          if (!oe?.ring) continue;
          if (os.edgeId === ringEdge.id) {
            // circulating toward/past our merge point (start of ring edge)
            if (other.s < 34 && other.speed > 0.3) return Math.min(distToEnd, 6);
          } else if (oe.b === node.id && os.to === node.id) {
            // one segment upstream, about to flow into our merge segment
            if (oe.total - other.s < 22 && other.speed > 0.3) return Math.min(distToEnd, 6);
          }
        }
      }
      return null;
    }

    if (node.type === 'light') {
      // Movement-based program wins when installed; legacy axis otherwise.
      // Renderer calls the same function, so the map cannot disagree.
      if (node.signalProgram) {
        const cid = car.currentStep()?.connectorId;
        const st = getSignalState(node.signalProgram, this.time);
        if (cid && st.allowedConnectorIds.includes(cid)) return null;
        // Committed car clears on yellow: a reservation holder keeps going.
        if (st.state === 'yellow' && (car._heldConnector || distToEnd <= 10)) return null;
        if (st.state === 'yellow' && distToEnd > 10) {
          this.waitReason.set(car.id, 'signal');
          return Math.min(distToEnd, 6);
        }
        this.waitReason.set(car.id, 'signal');
        return Math.min(distToEnd, 6);
      }
      // Shared phase authority (signals.js). The renderer calls the same
      // function, so the indicator on the map cannot disagree with this.
      this._lightAxisGreen(node); // resolve axis A once, before first use
      const phase = phaseForAxis(node.light, this.time, this._edgeAxis(edge, node));
      if (phase.go) return null;
      // Yellow: hold if there is still room to stop, otherwise clear.
      if (phase.yellow && distToEnd > 10) return Math.min(distToEnd, 6);
      if (phase.yellow) return null;
      // Red or all-red: hold at the line.
      return Math.min(distToEnd, 6);
    }

    // S04.2 connector gate runs before the legacy yield logic. A car already
    // holding its connector reservation skips legacy yield: the reservation
    // IS the protection, and double-holding (reservation + yield-to-right)
    // deadlocks two admitted cars against each other forever.
    if (nextStep?.connectorId !== undefined && car.currentStep()?.connectorId) {
      const gate = this._connectorGate(car, edge, node, nextStep);
      if (gate !== null) return gate;
      if (car._heldConnector) return null;
    }

    // plain intersection: yield to the right & to occupied zone.
    // A degree-2 node is a BEND, not an intersection: there is no cross traffic
    // to yield to. Applying the occupied-zone check there makes two opposing
    // cars on a two-way road wait for each other forever, because at a corner
    // the two edges have different axes so _crosses() is always true.
    if (node.edges.size <= 2) return null;
    // occupied intersection zone check (S08.1: node-indexed, not a full
    // scan; falls back to a full scan when no tick index exists, e.g. a
    // direct _mustYield call outside update()).
    let ourAxis = null;
    if (this._tickIndex) {
      const junction = this._tickIndex.junctions.get(node.id);
      for (const close of junction?.close ?? []) {
        if (close.car === car || close.car.dead) continue;
        ourAxis ??= this._edgeAxis(edge, node);
        if (this._crosses(ourAxis, close.axis)) return Math.min(distToEnd, 6);
      }
      for (const e2 of this._rightEdges(node, edge)) {
        const counts = junction?.edges.get(e2.id);
        if (counts && (counts.slow > 0 || counts.close > 0)) return Math.min(distToEnd, 6);
      }
      return null;
    }

    const nodePool = [...this.cars.values()];
    for (const other of nodePool) {
      if (other === car || other.dead) continue;
      const os = other.currentStep();
      if (!os || os.to !== node.id) continue;
      const oe = net.edges.get(os.edgeId);
      if (oe && oe.total - other.s < 10) {
        // other is crossing; yield unless we have priority (coming from its right)
        const theirAxis = this._edgeAxis(oe, node);
        ourAxis ??= this._edgeAxis(edge, node);
        if (this._crosses(ourAxis, theirAxis)) return Math.min(distToEnd, 6);
      }
    }
    // yield to the right: any car approaching on a edge to our right within lookahead
    for (const e2 of this._rightEdges(node, edge)) {
      for (const other of nodePool) {
        if (other === car || other.dead) continue;
        const os = other.currentStep();
        if (!os || os.edgeId !== e2.id || os.to !== node.id) continue;
        const od = e2.total - other.s;
        if (od < lookahead && other.speed < 3) return Math.min(distToEnd, 6);
        if (od < 10) return Math.min(distToEnd, 6);
      }
    }
    return null;
  }

  _rightEdges(node, edge) {
    if (this._rightCacheVersion !== this.net.version) {
      this._rightCache = new WeakMap();
      this._rightCacheVersion = this.net.version;
    }
    let byEdge = this._rightCache.get(node);
    if (!byEdge) this._rightCache.set(node, byEdge = new WeakMap());
    const cached = byEdge.get(edge);
    if (cached) return cached;
    const myDirIn = this._incomingAngle(edge, node);
    const out = [];
    for (const eid of node.edges) {
      if (eid === edge.id) continue;
      const e2 = this.net.edges.get(eid);
      if (!e2) continue;
      const theirDirIn = this._incomingAngle(e2, node);
      const rel = ((theirDirIn - myDirIn) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
      // a car coming from our right has rel ≈ 3π/2 (i.e., -π/2)
      if (Math.abs(rel - Math.PI * 1.5) < 0.5) out.push(e2);
    }
    byEdge.set(edge, out);
    return out;
  }

  _incomingAngle(edge, node) {
    const p = node;
    const other = net_node(this.net, edge.a === node.id ? edge.b : edge.a);
    if (!other) return 0;
    return Math.atan2(other.y - p.y, other.x - p.x);
  }

  _edgeAxis(edge, node) {
    const other = net_node(this.net, edge.a === node.id ? edge.b : edge.a);
    if (!other) return 'x';
    const dx = Math.abs(other.x - node.x), dy = Math.abs(other.y - node.y);
    return dx >= dy ? 'x' : 'y';
  }

  _lightAxisGreen(node) {
    // Axis A is the dominant axis of the first connected edge; it is green in
    // the first half of the cycle. Resolved once and stored on the light so the
    // renderer and the simulator read the same value.
    if (!node.light.axis) {
      const edges = [...node.edges].map(eid => this.net.edges.get(eid)).filter(Boolean);
      node.light.axis = edges.length >= 1 ? this._edgeAxis(edges[0], node) : 'x';
    }
    return node.light.axis;
  }

  _crosses(a, b) { return a !== b; }

  _followSpeed(v, gap, vLead) {
    // Safe following: speed that lets us brake to vLead within the gap.
    const b = 7; // comfortable braking m/s^2
    return Math.min(40, Math.sqrt(vLead * vLead + 2 * b * Math.max(gap - 1, 0)));
  }
}

function net_node(net, id) { return net.nodes.get(id); }
