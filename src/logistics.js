// Freight supply chain — S06.2.
//
// Depot (external source, finite rate) → factory (raw + workers → goods) →
// shop (goods consumed per served shopping request). All values are initial
// tuning defaults, not final economy claims.
//
// Mass conservation: dispatch reserves source cargo immediately; delivery
// commits the transfer; cancellation returns the reservation (or records an
// explicit loss with a reason). Inventory never goes negative or duplicates.
export const LOGISTICS_DEFAULTS = {
  depotRate: 2,       // raw units produced...
  depotPeriod: 10,    // ...per this many sim-seconds
  depotStorage: 40,
  factoryRate: 2,     // goods produced...
  factoryPeriod: 20,  // ...per this many sim-seconds, consuming 2 raw
  factoryRawStorage: 20,
  factoryGoodsStorage: 20,
  shopGoodsStorage: 20,
  dispatchThreshold: 0.25, // dispatch when destination stock below 25%
};

export const TRUCK = {
  capacity: 8,
  length: 12,
  width: 3.8,
  speedFactor: 0.8,
};

let shipmentSeq = 1;
export function resetShipmentSeq() { shipmentSeq = 1; }

export class Logistics {
  /** @param {Object<string,{id,type,stock,workers?}>} buildings */
  constructor(buildings) {
    this.buildings = new Map(Object.entries(buildings));
    this.shipments = new Map(); // id -> {id,item,amount,sourceId,destId,state}
    this.cancelled = 0;
    this.lost = 0;
    this.lostReasons = {};
    this.delivered = 0;
    this._depotAcc = new Map();
    this.nextShipment = 1;
  }

  _stock(id) { return this.buildings.get(id)?.stock; }

  stallReason(factoryId) {
    const f = this.buildings.get(factoryId);
    if (!f || f.type !== 'factory') return null;
    if ((f.workers ?? f.assignedWorkers ?? 0) < 1) return 'stalled: no assigned workers';
    if ((f.stock?.raw ?? 0) < LOGISTICS_DEFAULTS.factoryRate) return 'stalled: no raw material';
    return null;
  }

  update(dt) {
    // Depot production.
    for (const b of this.buildings.values()) {
      if (b.type !== 'depot') continue;
      const acc = (this._depotAcc.get(b.id) ?? 0) + dt;
      const periods = Math.floor(acc / LOGISTICS_DEFAULTS.depotPeriod);
      this._depotAcc.set(b.id, acc - periods * LOGISTICS_DEFAULTS.depotPeriod);
      if (periods > 0) {
        b.stock.raw = Math.min(
          LOGISTICS_DEFAULTS.depotStorage,
          Math.floor(b.stock.raw ?? 0) + periods * LOGISTICS_DEFAULTS.depotRate,
        );
      }
    }
    // Factory production.
    for (const b of this.buildings.values()) {
      if (b.type !== 'factory') continue;
      b._prodAcc = (b._prodAcc ?? 0) + dt;
      while (b._prodAcc >= LOGISTICS_DEFAULTS.factoryPeriod) {
        b._prodAcc -= LOGISTICS_DEFAULTS.factoryPeriod;
        if ((b.workers ?? b.assignedWorkers ?? 0) < 1) continue;
        if ((b.stock.raw ?? 0) < LOGISTICS_DEFAULTS.factoryRate) continue;
        if ((b.stock.goods ?? 0) + LOGISTICS_DEFAULTS.factoryRate > LOGISTICS_DEFAULTS.factoryGoodsStorage) continue;
        b.stock.raw -= LOGISTICS_DEFAULTS.factoryRate;
        b.stock.goods = (b.stock.goods ?? 0) + LOGISTICS_DEFAULTS.factoryRate;
      }
    }
  }

  /** Amount the destination wants (to fill up), capped by truck capacity. */
  _want(dest, item) {
    const cap = item === 'raw' ? LOGISTICS_DEFAULTS.factoryRawStorage : LOGISTICS_DEFAULTS.shopGoodsStorage;
    let inbound = 0;
    for (const s of this.shipments.values()) {
      if (s.state === 'active' && s.destId === dest.id && s.item === item) inbound += s.amount;
    }
    const have = (dest.stock?.[item] ?? 0) + inbound;
    if (have >= cap * LOGISTICS_DEFAULTS.dispatchThreshold) return 0;
    return Math.min(cap - have, TRUCK.capacity);
  }

  _outstanding(sourceId, destId, item) {
    for (const s of this.shipments.values()) {
      if (s.state === 'active' && s.sourceId === sourceId && s.destId === destId && s.item === item) return true;
    }
    return false;
  }

  /** Dispatch one shipment if any lane needs it. Returns shipment or null. */
  dispatch() {
    const depot = [...this.buildings.values()].find(b => b.type === 'depot');
    const factories = [...this.buildings.values()].filter(b => b.type === 'factory');
    const shops = [...this.buildings.values()].filter(b => b.type === 'shop');
    // Lane 1: depot raw -> factory.
    if (depot) {
      for (const f of factories.sort((a, b) => (a.id < b.id ? -1 : 1))) {
        if (this._outstanding(depot.id, f.id, 'raw')) continue;
        const amount = Math.min(this._want(f, 'raw'), Math.floor(depot.stock.raw ?? 0));
        if (amount <= 0) continue;
        return this._launch(depot.id, f.id, 'raw', amount);
      }
    }
    // Lane 2: factory goods -> shop. This lane is independent of whether a
    // depot exists; a city can already hold factory goods when the depot is gone.
    for (const f of factories.sort((a, b) => (a.id < b.id ? -1 : 1))) {
      for (const s of shops.sort((a, b) => (a.id < b.id ? -1 : 1))) {
        if (this._outstanding(f.id, s.id, 'goods')) continue;
        const amount = Math.min(this._want(s, 'goods'), Math.floor(f.stock.goods ?? 0));
        if (amount <= 0) continue;
        return this._launch(f.id, s.id, 'goods', amount);
      }
    }
    return null;
  }

  _launch(sourceId, destId, item, amount) {
    const src = this.buildings.get(sourceId);
    src.stock[item] -= amount; // reserve immediately
    const id = `sh${this.nextShipment++}`;
    const s = { id, item, amount, sourceId, destId, state: 'active' };
    this.shipments.set(id, s);
    return s;
  }

  deliver(shipmentId) {
    const s = this.shipments.get(shipmentId);
    if (!s || s.state !== 'active') return false;
    const dest = this.buildings.get(s.destId);
    if (!dest) { this.cancel(shipmentId, 'destroyedDestination'); return false; }
    const cap = s.item === 'raw' ? LOGISTICS_DEFAULTS.factoryRawStorage : LOGISTICS_DEFAULTS.shopGoodsStorage;
    dest.stock[s.item] = Math.min(cap, (dest.stock[s.item] ?? 0) + s.amount);
    s.state = 'delivered';
    this.delivered++;
    return true;
  }

  cancel(shipmentId, reason = 'cancelled') {
    const s = this.shipments.get(shipmentId);
    if (!s || s.state !== 'active') return false;
    const src = this.buildings.get(s.sourceId);
    if (src) {
      src.stock[s.item] = (src.stock[s.item] ?? 0) + s.amount; // reservation returns
    } else {
      this.lost += s.amount;
      this.lostReasons[reason] = (this.lostReasons[reason] || 0) + s.amount;
    }
    s.state = 'cancelled';
    s.cancelReason = reason;
    this.cancelled++;
    return true;
  }

  /** Shop serves one customer: consumes 1 good. Returns false when empty. */
  serveShop(shopId) {
    const s = this.buildings.get(shopId);
    if (!s || s.type !== 'shop') return false;
    if ((s.stock.goods ?? 0) < 1) return false;
    s.stock.goods -= 1;
    return true;
  }

  totalUnits() {
    let n = 0;
    for (const b of this.buildings.values()) n += (b.stock.raw ?? 0) + (b.stock.goods ?? 0);
    for (const s of this.shipments.values()) if (s.state === 'active') n += s.amount;
    return n;
  }

  toJSON() {
    return {
      nextShipment: this.nextShipment,
      shipments: [...this.shipments.values()].map(s => ({
        id: s.id, item: s.item, amount: s.amount, sourceId: s.sourceId, destId: s.destId,
        state: s.state, vehicleId: s.vehicleId ?? null, cancelReason: s.cancelReason ?? null,
      })),
      cancelled: this.cancelled,
      lost: this.lost,
      lostReasons: { ...this.lostReasons },
      delivered: this.delivered,
      depotAcc: Object.fromEntries(this._depotAcc),
    };
  }

  static fromJSON(buildings, data = {}) {
    const l = new Logistics(buildings);
    l.nextShipment = Number.isInteger(data.nextShipment) && data.nextShipment > 0 ? data.nextShipment : 1;
    for (const raw of Array.isArray(data.shipments) ? data.shipments : []) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      if (!l.buildings.has(raw.sourceId) && raw.state === 'active') continue;
      const s = {
        id: raw.id,
        item: raw.item === 'goods' ? 'goods' : 'raw',
        amount: Number.isInteger(raw.amount) && raw.amount > 0 ? raw.amount : 0,
        sourceId: raw.sourceId, destId: raw.destId,
        state: ['active', 'delivered', 'cancelled'].includes(raw.state) ? raw.state : 'cancelled',
        vehicleId: raw.vehicleId ?? null,
        cancelReason: raw.cancelReason ?? null,
      };
      if (s.amount > 0) l.shipments.set(s.id, s);
    }
    l.cancelled = Number.isInteger(data.cancelled) ? data.cancelled : 0;
    l.lost = Number.isInteger(data.lost) ? data.lost : 0;
    l.delivered = Number.isInteger(data.delivered) ? data.delivered : 0;
    if (data.lostReasons && typeof data.lostReasons === 'object') l.lostReasons = { ...data.lostReasons };
    if (data.depotAcc && typeof data.depotAcc === 'object') {
      for (const [id, acc] of Object.entries(data.depotAcc)) {
        if (Number.isFinite(acc) && acc >= 0) l._depotAcc.set(id, acc);
      }
    }
    return l;
  }

  stats() {
    return { delivered: this.delivered, cancelled: this.cancelled, lost: this.lost, reasons: { ...this.lostReasons } };
  }
}
