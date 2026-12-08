// Economy — buildings, trips, city XP/levels, pollution.
// Design mirrors the genre brief: houses need shops & workplaces; factories
// need workers; shops need customers; completed trips grant XP; level-ups
// grant a batch of buildings to place.
import { dist, uid, clamp, makeRng } from './core.js';
import { findPath } from './pathfinding.js';
import { evaluateBuildingPlacement, ACCESS_MAX_DISTANCE } from './access.js';

export const BUILDING_DEFS = {
  house:   { residents: 4, jobs: 0, size: 22, label: 'House' },
  shop:    { residents: 0, jobs: 2, size: 26, label: 'Shop' },
  factory: { residents: 0, jobs: 6, size: 34, label: 'Factory' },
  // S06.2: external depot. Finite-rate raw source; connects to the network
  // like any building but is never a trip destination for commuters.
  depot:   { residents: 0, jobs: 0, size: 30, label: 'Depot' },
  // S06.3: park. Decorative noise buffer: at most +0.1 satisfaction within
  // 120wu, never a substitute for jobs or goods.
  park:    { residents: 0, jobs: 0, size: 18, label: 'Park' },
};

export { MILESTONES } from './rules.js';
import { levelForXp, grantFor, rulesFor } from './rules.js';

/** Legacy formula, kept for migrateXp reference only. New code uses MILESTONES. */
export const LEVEL_XP = (lvl) => 300 * lvl * lvl; // cumulative XP for level `lvl`

/** Seconds to wait before retrying a return whose spawn was blocked. */
export const RETURN_RETRY_SECONDS = 2;

export class Economy {
  constructor(net, terrain, seed = 12345) {
    this.net = net;
    this.terrain = terrain;
    this.rng = makeRng(seed);
    // Separate stream for cosmetic values (building orientation, future
    // variants/shading). Drawing appearance from the simulation stream would
    // shift every later tripTimer draw, silently retuning demand pacing.
    // CONTRACTS.md section 2 requires split simulation/cosmetic streams.
    this.cosmeticRng = makeRng((seed ^ 0x9e3779b9) >>> 0);
    this.buildings = new Map();
    this.xp = 0;
    this.level = 1;
    this.batch = { ...rulesFor('normal').startBatch }; // buildings available to place
    this.onLevelUp = null;
    this.onToast = null;
    this._tripTimer = 0;
    this.totalTrips = 0;
    /** Reason the most recent placement was refused, or null. */
    this.lastPlacementReason = null;
    // Return-trip lifecycle. Requests are queued with BUILDING ids and only
    // resolved to access nodes at dispatch time, because a building can be
    // deleted, moved or re-attached to a different road during the dwell.
    this._pendingReturns = [];
    this.cancelledReturns = 0;
    this.cancellationReasons = { deletedOrigin: 0, deletedDestination: 0, noAccessNode: 0 };
  }

  /** Number of returns still waiting to be dispatched. */
  get pendingReturnCount() { return this._pendingReturns.length; }

  _cancelReturn(request, reason) {
    this.cancelledReturns++;
    this.cancellationReasons[reason] = (this.cancellationReasons[reason] || 0) + 1;
    return reason;
  }

  canPlace(type) { return (this.batch[type] || 0) > 0; }

  /**
   * Building ID from the world ID source.
   *
   * Read live from `net.ids` rather than cached in the constructor: a world's
   * ID source is often attached to the network AFTER the economy is built
   * (notably in the save/load path), so caching here would silently fall back
   * to random IDs. Falls back to the legacy uid() only when a caller builds a
   * bare RoadNetwork with no ID source, which existing tests rely on.
   */
  _newBuildingId() {
    return this.net?.ids ? this.net.ids.next('b') : uid();
  }

  // Place a building; attaches driveway to nearest road. Returns building or null.
  //
  // Validation is delegated to `evaluateBuildingPlacement` so the UI can ask the
  // same question without mutating the world (EVIDENCE E16). The signature is
  // unchanged for existing callers; `lastPlacementReason` carries the reason for
  // callers that want to explain a refusal.
  // S06.1 capacity: houses hold residents, shops serve customers + jobs,
  // factories hold jobs. Assigned workers are conserved globally.
  _demandCaps(b) {
    if (b.type === 'house') return { residents: b.residents ?? 4 };
    if (b.type === 'shop') return { jobs: b.jobs ?? 2, customers: 4 };
    if (b.type === 'factory') return { jobs: b.jobs ?? 6 };
    return {};
  }

  place(type, x, y) {
    const verdict = evaluateBuildingPlacement(this._world(), { type, x, y });
    if (!verdict.ok) {
      this.lastPlacementReason = verdict.reason;
      return null;
    }

    const driveway = this.net.attachDriveway(null, x, y, ACCESS_MAX_DISTANCE);
    if (!driveway) {
      this.lastPlacementReason = 'could not attach access to a road';
      return null;
    }

    // The ID is allocated only once the world has accepted the placement, so a
    // refusal never consumes an identifier.
    const id = this._newBuildingId();
    this.net.claimDriveway(driveway, id);

    const b = {
      id, type, x, y,
      drivewayNode: driveway.id,
      residents: BUILDING_DEFS[type].residents,
      jobs: BUILDING_DEFS[type].jobs,
      // S06.1: capacity + assignment state, serializable and migrated.
      assignedWorkers: 0,
      serviceSlots: type === 'shop' ? 4 : 0,
      // S06.2 stock, serializable. Depot starts full of raw; factory and
      // shop start empty so the first deliveries are visible.
      stock: type === 'depot' ? { raw: 40, goods: 0 } : { raw: 0, goods: 0 },
      tripTimer: 8 + this.rng() * 30,
      // Cosmetic orientation from the separate cosmetic stream, so the
      // simulation draw sequence is completely unaffected. Drawn from a seeded
      // generator instead of Math.random so rendered output is reproducible
      // for a given seed, which golden-image checks depend on.
      rot: (this.cosmeticRng() - 0.5) * 0.5,
      reach: null,      // cached reachability {version, shopId, workId}
      happy: 1,
    };
    this.buildings.set(b.id, b);
    this.batch[type]--;
    this.net.version++;
    this.lastPlacementReason = null;
    return b;
  }

  /** The shape `evaluateBuildingPlacement` expects. */
  _world() {
    return { net: this.net, terrain: this.terrain, eco: this };
  }

  remove(id) {
    const b = this.buildings.get(id);
    if (!b) return;
    // Release only THIS building's claim. The access node survives while any
    // other building still uses it (EVIDENCE E15).
    this.net.detachDriveway(b.drivewayNode, b.id);
    this.buildings.delete(id);
    this.net.version++;
  }

  // Find a reachable destination building of a type from building b (cached).
  findDestination(b, type) {
    const v = this.net.version;
    if (b.reach && b.reach.v === v && b.reach[type] !== undefined) return b.reach[type];
    if (!b.reach || b.reach.v !== v) b.reach = { v };
    let found = null;
    for (const o of this.buildings.values()) {
      if (o.type !== type || o.id === b.id) continue;
      if (findPath(this.net, b.drivewayNode, o.drivewayNode)) { found = o.id; break; }
    }
    b.reach[type] = found;
    return found;
  }

  /**
   * S06.1 capacity-aware dispatch hook. The DemandManager (owned by main.js)
   * drives journey admission; the economy exposes capacity + assignment.
   * Assigns a worker from origin house to destination jobs when possible.
   */
  assignWorker(homeId, destId) {
    const home = this.buildings.get(homeId);
    const dest = this.buildings.get(destId);
    if (!home || !dest) return false;
    const used = this._workersAssigned();
    const pop = this.population();
    if (used >= pop) return false;
    if ((dest.assignedWorkers ?? 0) >= (dest.jobs ?? 0)) return false;
    home.assignedWorkers = (home.assignedWorkers ?? 0) + 1;
    dest.assignedWorkers = (dest.assignedWorkers ?? 0) + 1;
    return true;
  }

  _workersAssigned() {
    let n = 0;
    for (const b of this.buildings.values()) {
      if (b.type !== 'house') n += b.assignedWorkers ?? 0;
    }
    return n;
  }

  // Called by main loop. spawnCar: fn(fromNodeId, toNodeId) -> Car
  update(dt, traffic, spawnCar) {
    // tick houses' trip timers (cheap)
    for (const b of this.buildings.values()) {
      if (b.type !== 'house') continue;
      b.tripTimer -= dt;
      if (b.tripTimer <= 0) {
        b.tripTimer = 25 + this.rng() * 45;
        // choose destination: shop or factory
        const wantShop = this.rng() < 0.45;
        const destType = wantShop ? 'shop' : 'factory';
        const destId = this.findDestination(b, destType);
        if (!destId) {
          this._failTimer = (this._failTimer || 0) + dt;
          if (this._failTimer > 5) {
            this._failTimer = 0;
            this.onToast?.('Some homes can\'t reach a ' + (wantShop ? 'shop' : 'workplace') + '!', 'warn');
          }
          continue;
        }
        const destB = this.buildings.get(destId);
        const car = spawnCar(b.drivewayNode, destB.drivewayNode);
        if (car) {
          car.onArrive = (c) => {
            this._completeTrip(c, destId, b.id);
          };
          car.homeId = b.id;
          car.destId = destId;
        }
      }
    }
  }

  /**
   * S06.3 satisfaction hook. Set by main.js to an Environment instance.
   * work/shop access come from reachability; the environment supplies only
   * the env component. Null = legacy behavior (satisfaction 1).
   */
  updateSatisfaction(home, options = {}) {
    if (!this.environment) { home.satisfaction = 1; return 1; }
    const work = home.reach?.workId ? 1 : 0;
    const shop = home.reach?.shopId ? 1 : 0;
    const r = this.environment.satisfaction({ id: home.id, x: home.x, y: home.y, work, shop }, this._satDt ?? 1, options);
    home.satisfaction = r.value;
    home.satisfactionDetail = { work: r.work, shop: r.shop, env: r.env, air: r.air, noise: r.noise, park: r.park };
    return r.value;
  }

  _completeTrip(car, destId, homeId) {
    const dest = this.buildings.get(destId);
    const home = this.buildings.get(homeId);
    if (!dest || !home) return;
    // S06.3: XP is decoupled from the environment. Low satisfaction slows
    // city growth via checkLevelUp gating, it does not tax individual trips.
    // The legacy pollution discount is preserved as a comment, not a rule:
    // previously `gain = 10 * (1 - clamp(pollution * 0.15, 0, 0.6))`.
    const gain = 10;
    this.xp += gain;
    this.totalTrips++;
    // Queue the return leg. Only building ids are stored here; they are
    // resolved to current access nodes in processReturns().
    this._pendingReturns.push({ at: 8 + this.rng() * 15, from: destId, to: homeId, retryIn: 0 });
  }

  /**
   * Dispatch pending return trips.
   *
   * @param {number} dt simulation seconds
   * @param {(fromNodeId:string, toNodeId:string)=>object|null} spawnCar
   *        returns a car, or null when the spawn was blocked
   *
   * A request is only removed once a car actually exists for it. A blocked
   * spawn keeps the request and retries after RETURN_RETRY_SECONDS; a request
   * whose origin or destination no longer exists is cancelled exactly once
   * with a recorded reason.
   */
  processReturns(dt, spawnCar) {
    for (let i = this._pendingReturns.length - 1; i >= 0; i--) {
      const r = this._pendingReturns[i];

      if (r.retryIn > 0) {
        r.retryIn -= dt;
        if (r.retryIn > 0) continue;
      }

      r.at -= dt;
      if (r.at > 0) continue;

      // Resolve building ids to current access nodes AT DISPATCH TIME.
      const origin = this.buildings.get(r.from);
      const destination = this.buildings.get(r.to);
      if (!origin) { this._cancelReturn(r, 'deletedOrigin'); this._pendingReturns.splice(i, 1); continue; }
      if (!destination) { this._cancelReturn(r, 'deletedDestination'); this._pendingReturns.splice(i, 1); continue; }

      const fromNode = origin.drivewayNode;
      const toNode = destination.drivewayNode;
      if (!this.net.nodes.has(fromNode) || !this.net.nodes.has(toNode)) {
        this._cancelReturn(r, 'noAccessNode');
        this._pendingReturns.splice(i, 1);
        continue;
      }

      const car = spawnCar(fromNode, toNode);
      if (!car) {
        // Blocked (e.g. the access lane is occupied). Keep the request and
        // retry later rather than silently dropping the trip.
        r.retryIn = RETURN_RETRY_SECONDS;
        continue;
      }

      car.purpose = 'return';
      car.homeId = r.to;
      car.destId = r.from;
      this._pendingReturns.splice(i, 1);
    }
  }

  /** Mean home satisfaction (1 when no homes or no environment hooked). */
  meanSatisfaction() {
    let n = 0, sum = 0;
    for (const b of this.buildings.values()) {
      if (b.type !== 'house') continue;
      n++;
      sum += b.satisfaction ?? 1;
    }
    return n ? sum / n : 1;
  }

  checkLevelUp() {
    // S06.3: low happiness slows growth, never deletes population. Below
    // 0.4 mean satisfaction the city banks XP without levelling until
    // conditions improve.
    if (this.environment && this.meanSatisfaction() < 0.4) return;
    // S06.5: data-driven milestones. Grants come from the single source
    // grantFor() so the preview and the inventory can never disagree.
    const target = levelForXp(this.xp);
    while (this.level < Math.min(target, 50)) {
      this.level++;
      const g = grantFor(this.level);
      this.batch.house += g.house;
      this.batch.shop += g.shop;
      this.batch.factory += g.factory;
      this.batch.park = (this.batch.park ?? 0) + g.park;
      this._milestonesSeen = this._milestonesSeen ?? new Set();
      this._milestonesSeen.add(this.level);
      this.onLevelUp?.(this.level);
    }
  }

  // Pollution field: factories emit; decays with distance.
  pollutionAt(x, y) {
    let p = 0;
    for (const b of this.buildings.values()) {
      if (b.type !== 'factory') continue;
      const d = dist(x, y, b.x, b.y);
      p += Math.exp(-d / 260);
    }
    return p;
  }

  population() {
    let pop = 0;
    for (const b of this.buildings.values()) if (b.type === 'house') pop += b.residents;
    return pop;
  }

  stats() {
    let houses = 0, shops = 0, factories = 0, unhappy = 0;
    for (const b of this.buildings.values()) {
      if (b.type === 'house') houses++;
      else if (b.type === 'shop') shops++;
      else factories++;
    }
    return { houses, shops, factories };
  }

  toJSON() {
    return {
      buildings: [...this.buildings.values()],
      xp: this.xp,
      level: this.level,
      batch: this.batch,
      totalTrips: this.totalTrips,
    };
  }

  static fromJSON(net, terrain, data) {
    const eco = new Economy(net, terrain);
    for (const b of data.buildings) eco.buildings.set(b.id, b);
    // Reserve loaded IDs so a later placement cannot reuse one.
    if (net?.ids) for (const b of data.buildings) net.ids.reserve(b.id);

    // Rebuild access-node ownership from the BUILDING records rather than
    // trusting the saved field. The legacy singular `drivewayFor` could already
    // have been overwritten by the shared-node bug, so the buildings are the
    // only reliable source (EVIDENCE E15).
    if (net?.nodes) {
      for (const n of net.nodes.values()) { n.buildingIds = []; n.drivewayFor = null; }
      for (const b of eco.buildings.values()) {
        const node = net.nodes.get(b.drivewayNode);
        if (node) net.claimDriveway(node, b.id);
      }
    }

    eco.xp = data.xp || 0;
    eco.level = data.level || 1;
    eco.batch = data.batch || { house: 4, shop: 2, factory: 1 };
    eco.totalTrips = data.totalTrips || 0;
    return eco;
  }
}
