// TransitService — the runtime that makes lines playable (issue #5).
//
// transit.js owns the data model (line, queues, capacity); this service owns
// time: bus spawning on headway, stop-visit detection, selective boarding and
// alighting with exact per-passenger destination ownership. A passenger's
// destination is part of their identity — nobody is ever dropped at the
// wrong stop, and nobody rides past their stop around the loop.
import { TransitLine, validateLine, BUS, TRANSIT_LIMITS } from './transit.js';
import { findPath } from './pathfinding.js';

let lineSeq = 1;

export class TransitService {
  constructor({ net, traffic }) {
    this.net = net;
    this.traffic = traffic;
    this.lines = new Map();
    // Player-placed stop infrastructure: node ids. A line may only serve
    // registered stops — stops are the buildable asset, lines the service.
    this.stops = new Set();   // lineId -> TransitLine (augmented: busesSpawned, nextBusAt, passengerDest)
    this.alighted = new Map(); // journeyId -> stopId, consumed by the journey layer
    this._nextId = lineSeq;
  }

  _hasRoute(a, b) {
    return !!findPath(this.net, a, b);
  }

  /**
   * Stop placement rule (S07.5): stops anchor to local/arterial lanes only —
   * a node qualifies when at least one incident edge is a street or avenue.
   * Highway ramps and motorways never take passengers.
   */
  stopAllowed(nodeId) {
    const node = this.net.nodes.get(nodeId);
    if (!node) return { ok: false, reason: 'no road node there' };
    const edges = [...(node.edges ?? [])].map(id => this.net.edges.get(id)).filter(Boolean);
    const ok = edges.some(e => e.cls === 'street' || e.cls === 'avenue');
    return ok ? { ok: true } : { ok: false, reason: 'bus stops need a local road (street or avenue)' };
  }

  addStop(nodeId) {
    if (this.stops.has(nodeId)) return { ok: false, reason: 'already a bus stop' };
    const allowed = this.stopAllowed(nodeId);
    if (!allowed.ok) return allowed;
    this.stops.add(nodeId);
    return { ok: true };
  }

  removeStop(nodeId) {
    if (!this.stops.has(nodeId)) return { ok: false, reason: 'no bus stop there' };
    this.stops.delete(nodeId);
    // Lines that lose a stop keep serving the rest; a line that drops below
    // the minimum dissolves honestly rather than haunting the network.
    for (const line of [...this.lines.values()]) {
      if (!line.stops.includes(nodeId)) continue;
      line.stops = line.stops.filter(id => id !== nodeId);
      line.queues.delete(nodeId);
      if (line.stops.length < TRANSIT_LIMITS.minStops) this.removeLine(line.id);
    }
    return { ok: true };
  }

  /** Place or remove a stop at a node. Returns true when a stop exists there after the call. */
  toggleStop(nodeId) {
    if (this.stops.has(nodeId)) { this.removeStop(nodeId); return false; }
    if (this.addStop(nodeId).ok) return true;
    return false;
  }

  removeLine(lineId) {
    const line = this.lines.get(lineId);
    if (!line) return false;
    this.lines.delete(lineId);
    this._lastSpawn.delete(lineId);
    return true;
  }

  createLine({ stops, headway, buses = 2 }) {
    for (const id of stops) {
      if (!this.stops.has(id)) return { ok: false, reason: 'every line stop needs a placed bus stop first' };
    }
    const line = { stops, headway, buses };
    const valid = validateLine(line, (a, b) => this._hasRoute(a, b));
    if (!valid.ok) return { ok: false, reason: valid.reason };
    const id = `L${this._nextId++}`;
    lineSeq = this._nextId;
    const live = new TransitLine({ id, stops, headway, buses });
    live.passengerDest = new Map(); // journeyId -> destination stop
    live.busesSpawned = 0;
    live.nextBusAt = this.traffic.time; // first bus immediately
    this.lines.set(id, live);
    return { ok: true, line: live };
  }

  removeLine(lineId) {
    const line = this.lines.get(lineId);
    if (!line) return false;
    // Buses in service finish their current loop as plain vehicles: ownership
    // transfers honestly rather than vanshing passengers mid-ride.
    for (const car of this.traffic.cars.values()) {
      if (car.lineId === lineId) { car.loop = false; car.lineId = null; }
    }
    this.lines.delete(lineId);
    return true;
  }

  /** Put a passenger in the queue at fromStop, destined for toStop. */
  enqueue(journeyId, fromStop, toStop, lineId) {
    const line = this.lines.get(lineId);
    if (!line) return false;
    if (!line.queueAt(fromStop)) return false;
    if (!line.enqueue(fromStop, journeyId)) return false;
    line.passengerDest.set(journeyId, toStop);
    return true;
  }

  riding(lineId, journeyId) {
    const line = this.lines.get(lineId);
    if (!line) return false;
    for (const ids of line.onboard.values()) if (ids.includes(journeyId)) return true;
    return false;
  }

  /** Stop ids of a line in visit order, for the inspector and mode choice. */
  lineStops(lineId) {
    return this.lines.get(lineId)?.stops ?? [];
  }

  /** Lines serving BOTH stops — the transferless modeship question. */
  linesServing(stopA, stopB) {
    const out = [];
    for (const line of this.lines.values()) {
      if (line.stops.includes(stopA) && line.stops.includes(stopB)) out.push(line);
    }
    return out;
  }

  update(dt) {
    void dt;
    const now = this.traffic.time;
    for (const line of this.lines.values()) {
      // Bus schedule: top up the fleet one headway at a time.
      while (line.busesSpawned < (line.buses ?? 1) && now >= line.nextBusAt) {
        const bus = this.traffic.spawnLineBus(line.stops, {
          lineId: line.id,
          dwell: TRANSIT_LIMITS.dwellBase,
        });
        if (!bus) { line.nextBusAt = now + 5; break; } // spawn blocked: retry soon
        bus.onArrive = null; // cyclic service never "arrives"
        line.busesSpawned++;
        line.nextBusAt = now + line.headway;
      }
      // Stop visits: serve each dwell exactly once.
      for (const car of this.traffic.cars.values()) {
        if (car.lineId !== line.id || car.dead) continue;
        if (car.dwellRemaining > 0 && !car._dwellServed) {
          car._dwellServed = true;
          const st = car.currentStep();
          const stopId = st?.from;
          if (stopId && line.stops.includes(stopId)) this._serveStop(line, car, stopId);
        } else if (car.dwellRemaining <= 0) {
          car._dwellServed = false;
        }
      }
    }
  }

  _serveStop(line, bus, stopId) {
    // Alight first — exactly the passengers whose destination this is.
    const onboard = line.onboard.get(bus.id) ?? [];
    const staying = [];
    for (const jid of onboard) {
      if (line.passengerDest.get(jid) === stopId) {
        line.passengerDest.delete(jid);
        this.alighted.set(jid, stopId);
      } else {
        staying.push(jid);
      }
    }
    line.onboard.set(bus.id, staying);
    // Then board up to capacity, everyone waiting here whose destination is
    // a LATER stop on this cyclic line (never the stop they are standing at).
    const queue = line.queueAt(stopId);
    const room = BUS.capacity - staying.length;
    const boarded = [];
    const remaining = [];
    for (const jid of queue) {
      const dest = line.passengerDest.get(jid);
      if (boarded.length < room && dest && dest !== stopId) boarded.push(jid);
      else remaining.push(jid);
    }
    line.queues.set(stopId, remaining);
    if (boarded.length) line.onboard.set(bus.id, [...staying, ...boarded]);
  }

  /** Remove a passenger from every queue/onboard — cancellation hygiene. */
  removePassenger(journeyId) {
    for (const line of this.lines.values()) {
      for (const [stop, q] of line.queues) {
        const i = q.indexOf(journeyId);
        if (i >= 0) line.queues.set(stop, q.filter(x => x !== journeyId));
      }
      for (const [busId, ids] of line.onboard) {
        if (ids.includes(journeyId)) line.onboard.set(busId, ids.filter(x => x !== journeyId));
      }
      line.passengerDest?.delete(journeyId);
    }
  }

  toJSON() {
    return {
      nextId: this._nextId,
      stops: [...this.stops],
      lines: [...this.lines.values()].map(line => ({
        id: line.id, stops: [...line.stops], headway: line.headway,
        buses: line.buses, busesSpawned: line.busesSpawned, nextBusAt: line.nextBusAt,
        queues: Object.fromEntries([...line.queues.entries()].map(([k, v]) => [k, [...v]])),
        onboard: Object.fromEntries([...line.onboard.entries()].map(([k, v]) => [k, [...v]])),
        passengerDest: Object.fromEntries(line.passengerDest ?? []),
      })),
    };
  }

  fromJSON(data = {}) {
    this.lines.clear();
    this.stops = new Set((data.stops ?? []).filter(id => typeof id === 'string'));
    this._nextId = Number.isInteger(data.nextId) && data.nextId > 0 ? data.nextId : 1;
    lineSeq = this._nextId;
    for (const raw of Array.isArray(data.lines) ? data.lines : []) {
      if (!raw || typeof raw.id !== 'string' || !Array.isArray(raw.stops)) continue;
      // Lines whose stops no longer exist cannot service — drop honestly.
      if (!raw.stops.every(id => this.net.nodes.has(id))) continue;
      const line = new TransitLine({ id: raw.id, stops: raw.stops, headway: raw.headway, buses: raw.buses ?? 1 });
      line.passengerDest = new Map(Object.entries(raw.passengerDest ?? {}));
      line.busesSpawned = Number.isInteger(raw.busesSpawned) ? raw.busesSpawned : 0;
      line.nextBusAt = Number.isFinite(raw.nextBusAt) ? raw.nextBusAt : 0;
      for (const [stop, q] of Object.entries(raw.queues ?? {})) {
        if (line.queues.has(stop) && Array.isArray(q)) line.queues.set(stop, [...q]);
      }
      for (const [busId, ids] of Object.entries(raw.onboard ?? {})) {
        if (Array.isArray(ids)) line.onboard.set(busId, [...ids]);
      }
      this.lines.set(line.id, line);
    }
  }
}
