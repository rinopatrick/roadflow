// Capacity-aware demand — S06.1.
//
// A journey is a data record, independent of the vehicle that serves it:
// {id, kind, origin, destination, state, vehicleId, retries, createdAt,
//  cancelReason}. States: pending → active → completed|cancelled. Dwell/return
// legs are separate journeys so the lifecycle is uniform.
//
// Bounded: at most 16 pending per origin, retry every 2 sim-seconds, expire
// at 300s with a counted reason. Capacity is reserved on admit and released
// on cancel/delete. Unmet demand appears in stats with a reason.
export const DEMAND_LIMITS = {
  maxPendingPerOrigin: 16,
  retrySeconds: 2,
  expireSeconds: 300,
};

const CUSTOMER_CAPACITY = 4; // concurrent shoppers a shop serves

let journeySeq = 1;
export function resetJourneySeq() { journeySeq = 1; }

export class DemandManager {
  /**
   * @param {{buildings:Map, cost:Object}} world cost[fromNode][toNode] or null
   * @param {function} [rng] deterministic tie-breaks
   */
  constructor(world, rng = Math.random) {
    this.world = world;
    this.rng = rng;
    this.journeys = new Map();
    // destinationId -> count of reserved slots (workers or customers)
    this.reservations = new Map();
    this.reservationKinds = new Map(); // destinationId -> Map(kind -> count)
    this.lastRefusal = null;
    this.cancelled = 0;
    this.reasons = {};
    this.completed = 0;
    this.completedByMode = { walk: 0, drive: 0, transit: 0 };
    this._arriveHandlers = new Map(); // vehicleId -> fn
    this._vehicleJourney = new Map(); // vehicleId -> journeyId
    this._settled = new Set(); // journeyIds already completed
    this.nextJourney = 1;
  }

  get(id) { return this.journeys.get(id); }
  reservedAt(destId, kind = null) {
    if (kind) return this.reservationKinds.get(destId)?.get(kind) ?? 0;
    return this.reservations.get(destId) ?? 0;
  }

  _reserve(destId, kind, delta) {
    this.reservations.set(destId, Math.max(0, this.reservedAt(destId) + delta));
    if (!this.reservationKinds.has(destId)) this.reservationKinds.set(destId, new Map());
    const byKind = this.reservationKinds.get(destId);
    byKind.set(kind, Math.max(0, (byKind.get(kind) ?? 0) + delta));
  }

  _capacityOf(b, kind = null) {
    if (!b) return 0;
    if (kind === 'shopping') return b.type === 'shop' ? (b.serviceSlots ?? CUSTOMER_CAPACITY) : 0;
    if (kind === 'work') return b.type === 'shop' || b.type === 'factory' ? (b.jobs ?? 0) : 0;
    if (b.type === 'shop') return CUSTOMER_CAPACITY;
    if (b.type === 'factory') return b.jobs ?? 6;
    return 0;
  }

  _pendingFor(origin) {
    let n = 0;
    for (const j of this.journeys.values()) {
      if (j.origin === origin && j.state === 'pending') n++;
    }
    return n;
  }

  /** Cheapest reachable destination with free capacity, stable ID ties. */
  _choose(kind, originId) {
    const { buildings, cost } = this.world;
    const origin = buildings.get(originId);
    if (!origin) { this.lastRefusal = 'unknown origin'; return null; }
    const wantTypes = kind === 'shopping' ? ['shop'] : kind === 'work' ? ['factory', 'shop'] : [];
    const from = origin.drivewayNode;
    let best = null;
    for (const b of buildings.values()) {
      if (!wantTypes.includes(b.type) || b.id === originId) continue;
      const c = this.world.costBetween
      ? this.world.costBetween(from, b.drivewayNode)
      : cost[from]?.[b.drivewayNode];
      if (c === undefined || c === null) continue; // no path
      if (this.reservedAt(b.id, kind) >= this._capacityOf(b, kind)) continue; // full
      if (!best || c < best.cost || (c === best.cost && b.id < best.b.id)) {
        best = { b, cost: c };
      }
    }
    return best?.b ?? null;
  }

  request({ kind, origin, destination = null, now = 0 }) {
    if (this._pendingFor(origin) >= DEMAND_LIMITS.maxPendingPerOrigin) {
      this.lastRefusal = `pending queue at cap (${DEMAND_LIMITS.maxPendingPerOrigin})`;
      return null;
    }
    const dest = destination ? this.world.buildings.get(destination) : this._choose(kind, origin);
    if (!dest) {
      this.lastRefusal = destination ? 'explicit destination does not exist' : 'no reachable destination with capacity';
      return null;
    }
    const id = `j${this.nextJourney++}`;
    const j = {
      id, kind,
      // Contract field names (CONTRACTS.md section 8). The short aliases are
      // retained for pre-contract callers and are updated together everywhere.
      originBuildingId: origin, destinationBuildingId: dest.id,
      origin, destination: dest.id,
      state: 'pending', vehicleId: null, retries: 0,
      createdAt: now, cancellationReason: null, cancelReason: null,
      nextRetryAt: 0,
    };
    this.journeys.set(id, j);
    this._reserve(dest.id, kind, 1);
    return j;
  }

  /** Admit pending journeys to vehicles. spawn(fromNode,toNode,journey)->vehicle|null */
  dispatchAll(spawn, now = 0) {
    const { buildings } = this.world;
    for (const j of this.journeys.values()) {
      if (j.state !== 'pending') continue;
      if (now < (j.nextRetryAt ?? 0)) continue;
      const o = buildings.get(j.origin);
      const d = buildings.get(j.destination);
      if (!o || !d) { this.cancel(j.id, !o ? 'deletedOrigin' : 'deletedDestination'); continue; }
      const v = this.dispatch ? this.dispatch(j) : spawn(o.drivewayNode, d.drivewayNode, j);
      if (!v) {
        j.retries++;
        j.nextRetryAt = now + DEMAND_LIMITS.retrySeconds;
        continue;
      }
      j.state = 'active';
      j.vehicleId = v.id;
      this._vehicleJourney.set(v.id, j.id);
    }
  }

  journeyForVehicle(vehicleId) {
    return this.journeys.get(this._vehicleJourney.get(vehicleId)) ?? null;
  }

  onArrive(vehicleId, fn) { this._arriveHandlers.set(vehicleId, fn); }

  arrive(vehicleId) {
    const jid = this._vehicleJourney.get(vehicleId);
    if (!jid || this._settled.has(jid)) return; // idempotent: no double XP
    const j = this.journeys.get(jid);
    if (!j || j.state !== 'active') return;
    j.state = 'completed';
    this._settled.add(jid);
    this.completed++;
    this.completedByMode[j.mode === 'walk' || j.mode === 'transit' ? j.mode : 'drive']++;
    this._reserve(j.destination, j.kind, -1);
    this._arriveHandlers.get(vehicleId)?.();
  }

  cancel(jid, reason = 'cancelled') {
    const j = this.journeys.get(jid);
    if (!j || j.state === 'completed' || j.state === 'cancelled') return false;
    j.state = 'cancelled';
    j.cancellationReason = reason;
    j.cancelReason = reason;
    this.cancelled++;
    this.reasons[reason] = (this.reasons[reason] || 0) + 1;
    this._reserve(j.destination, j.kind, -1);
    return true;
  }

  /** Expire journeys older than the limit. Returns expired count. */
  expire(now, expireSeconds = DEMAND_LIMITS.expireSeconds) {
    let n = 0;
    for (const j of this.journeys.values()) {
      if ((j.state === 'pending' || j.state === 'active')
        && now - j.createdAt > expireSeconds) {
        this.cancel(j.id, 'expired');
        n++;
      }
    }
    return n;
  }

  toJSON() {
    return {
      nextJourney: this.nextJourney,
      journeys: [...this.journeys.values()].map(j => ({
        id: j.id, kind: j.kind,
        originBuildingId: j.originBuildingId, destinationBuildingId: j.destinationBuildingId,
        state: j.state, vehicleId: j.vehicleId, retries: j.retries,
        createdAt: j.createdAt, cancellationReason: j.cancellationReason,
        nextRetryAt: j.nextRetryAt ?? 0,
        mode: j.mode ?? null,
        transit: j.transit ? { ...j.transit } : null,
      })),
      reservations: Object.fromEntries(this.reservations),
      cancelled: this.cancelled,
      reasons: { ...this.reasons },
      completed: this.completed,
      completedByMode: { ...this.completedByMode },
    };
  }

  static fromJSON(world, data = {}, rng = Math.random) {
    const d = new DemandManager(world, rng);
    d.nextJourney = Number.isInteger(data.nextJourney) && data.nextJourney > 0 ? data.nextJourney : 1;
    for (const raw of Array.isArray(data.journeys) ? data.journeys : []) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      const origin = raw.originBuildingId;
      const destination = raw.destinationBuildingId;
      if (!world.buildings.has(origin) || !world.buildings.has(destination)) continue;
      const j = {
        id: raw.id, kind: raw.kind,
        originBuildingId: origin, destinationBuildingId: destination,
        origin, destination,
        state: ['pending', 'active', 'completed', 'cancelled'].includes(raw.state) ? raw.state : 'cancelled',
        vehicleId: typeof raw.vehicleId === 'number' || typeof raw.vehicleId === 'string' ? raw.vehicleId : null,
        retries: Number.isInteger(raw.retries) ? raw.retries : 0,
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
        cancellationReason: raw.cancellationReason ?? null,
        cancelReason: raw.cancellationReason ?? null,
        nextRetryAt: Number.isFinite(raw.nextRetryAt) ? raw.nextRetryAt : 0,
        mode: raw.mode === 'walk' || raw.mode === 'drive' || raw.mode === 'transit' ? raw.mode : null,
        transit: raw.transit && typeof raw.transit === 'object' ? { ...raw.transit } : null,
      };
      d.journeys.set(j.id, j);
      if (j.state === 'active' && j.vehicleId != null) d._vehicleJourney.set(j.vehicleId, j.id);
      if (j.state === 'completed') d._settled.add(j.id);
    }
    if (data.reservations && typeof data.reservations === 'object') {
      for (const [id, n] of Object.entries(data.reservations)) {
        if (Number.isInteger(n) && n > 0) d.reservations.set(id, n);
      }
    }
    d.cancelled = Number.isInteger(data.cancelled) ? data.cancelled : 0;
    if (data.completedByMode && typeof data.completedByMode === 'object') {
      for (const k of ['walk', 'drive', 'transit']) {
        if (Number.isInteger(data.completedByMode[k]) && data.completedByMode[k] >= 0) d.completedByMode[k] = data.completedByMode[k];
      }
    }
    d.completed = Number.isInteger(data.completed) ? data.completed : 0;
    if (data.reasons && typeof data.reasons === 'object') d.reasons = { ...data.reasons };
    // Derived, never trusted from the payload: per-kind capacity accounting is
    // rebuilt only from non-settled journeys that actually reference live buildings.
    d.reservations.clear();
    d.reservationKinds.clear();
    for (const j of d.journeys.values()) {
      if (j.state === 'pending' || j.state === 'active') d._reserve(j.destination, j.kind, 1);
    }
    return d;
  }

  stats() {
    let pending = 0, active = 0;
    for (const j of this.journeys.values()) {
      if (j.state === 'pending') pending++;
      else if (j.state === 'active') active++;
    }
    return { pending, active, completed: this.completed, cancelled: this.cancelled, reasons: { ...this.reasons } };
  }
}
