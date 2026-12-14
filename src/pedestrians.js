// Pedestrian simulation — issue #6 / S07.6.
//
// A pedestrian is the walking leg of ONE real journey: exact ownership, exact
// conservation, no decorative crowds. The sim is deliberately cheap compared
// to vehicles — no collision, no lane model — but the rules that make walking
// honest are kept: sidewalk-viable edges only (walking.js), no teleporting,
// signal-aware junction crossings reusing the same phase authority vehicles
// obey, and full save/resume so ownership never strands mid-crossing.
import { pointAt } from './core.js';
import { findPath, pathToSteps } from './pathfinding.js';
import { sidewalkFor, WALK } from './walking.js';
import { roadDimensions } from './roadProfiles.js';
import { phaseForAxis } from './signals.js';

let pedSeq = 1;
export function resetPedSeq() { pedSeq = 1; }

/** Dominant geometric axis of an edge at a node — same rule vehicles use. */
function edgeAxis(net, edge, nodeId) {
  const otherId = edge.a === nodeId ? edge.b : edge.a;
  const node = net.nodes.get(nodeId);
  const other = net.nodes.get(otherId);
  if (!node || !other) return 'x';
  const dx = Math.abs(other.x - node.x), dy = Math.abs(other.y - node.y);
  return dx >= dy ? 'x' : 'y';
}

export class PedestrianSim {
  constructor(net, { rng = Math.random } = {}) {
    this.net = net;
    this.rng = rng;
    this.pedestrians = new Map();
    this.time = 0;
    this.onArrive = null; // (pedId) => void — wired to completeJourney by the services
    this.onCancel = null; // (pedId) => void — route destroyed mid-walk
    this.nextId = pedSeq;
  }

  /**
   * Spawn a pedestrian walking fromNode -> toNode for journey {id}.
   * Returns null when no sidewalk-viable walking path exists: the caller falls
   * back to a car instead of teleporting the person.
   */
  spawn(fromId, toId, journey) {
    const path = findPath(this.net, fromId, toId);
    if (!path || path.nodes.length < 2) return null;
    const steps = pathToSteps(this.net, path.nodes);
    if (!steps || !steps.length) return null;
    for (const st of steps) {
      const edge = this.net.edges.get(st.edgeId);
      if (!edge || !sidewalkFor(edge)) return null; // motorway/tunnel leg: no walking
    }
    const id = `p${this.nextId++}`;
    pedSeq = this.nextId;
    const ped = {
      id, journeyId: journey?.id ?? null,
      steps, stepIdx: 0, s: 0,
      state: 'walk',           // walk | wait | cross
      cross: null,
      x: 0, y: 0, heading: 0,
    };
    this._place(ped);
    this.pedestrians.set(id, ped);
    return ped;
  }

  /** Position on the sidewalk: edge centreline offset perpendicular, right of travel. */
  _place(ped) {
    const st = ped.steps[ped.stepIdx];
    const edge = this.net.edges.get(st.edgeId);
    if (!edge) return;
    const geometricS = st.dir === -1 ? edge.total - ped.s : ped.s;
    const clamped = Math.max(0, Math.min(edge.total, geometricS));
    const p = pointAt(edge.pts, edge.cum, clamped);
    // pointAt.dir is the centreline direction at s; travel against the edge
    // direction flips it. The sidewalk offset is perpendicular, right of travel.
    const dirSign = st.dir === -1 ? -1 : 1;
    const travelDir = p.dir + (dirSign === -1 ? Math.PI : 0);
    const half = (roadDimensions(edge).width ?? 8) / 2;
    const off = half + 1.2; // shoulder plus a margin — the pedestrian is off the pavement
    const nx = Math.cos(travelDir + Math.PI / 2);
    const ny = Math.sin(travelDir + Math.PI / 2);
    ped.x = p.x + nx * off;
    ped.y = p.y + ny * off;
    ped.heading = travelDir;
  }

  _nodeSignalBlocks(ped, node) {
    // Only legacy two-axis lights hold pedestrians; movement programs are
    // player-tuned for vehicles, and pedestrians cross beside them with care.
    // That boundary is deliberate, not an oversight: ped phases do not exist
    // in the program model yet.
    if (!node || node.type !== 'light' || !node.light) return false;
    const nextSt = ped.steps[ped.stepIdx + 1];
    if (!nextSt) return false;
    const nextEdge = this.net.edges.get(nextSt.edgeId);
    if (!nextEdge) return false;
    const axis = edgeAxis(this.net, nextEdge, node.id);
    const phase = phaseForAxis(node.light, this.time, axis);
    // Pedestrians cross parallel to flowing traffic: they walk while their
    // axis is green, wait while it is red — the same phase authority vehicles
    // obey, so the map can never show a pedestrian crossing against the flow.
    return !phase.go;
  }

  update(dt, now = null) {
    // Signal authority is the SHARED traffic clock, never a private one: a
    // pedestrian evaluating a phase from a different time base than the cars
    // (and the renderer) would cross against the flow after a load.
    this.time = Number.isFinite(now) ? now : this.time + dt;
    for (const ped of [...this.pedestrians.values()]) {
      if (ped.state === 'cross') {
        ped.cross.t += dt;
        const k = Math.min(1, ped.cross.t / ped.cross.dur);
        ped.x = ped.cross.fx + (ped.cross.tx - ped.cross.fx) * k;
        ped.y = ped.cross.fy + (ped.cross.ty - ped.cross.fy) * k;
        if (k >= 1) {
          ped.stepIdx++;
          ped.s = 0;
          ped.state = 'walk';
          ped.cross = null;
          if (ped.stepIdx >= ped.steps.length) this._arrive(ped);
          else this._place(ped);
        }
        continue;
      }
      if (ped.state === 'wait') {
        const st = ped.steps[ped.stepIdx];
        const node = this.net.nodes.get(st.to);
        if (!this._nodeSignalBlocks(ped, node)) ped.state = 'walk';
        else continue;
      }
      if (ped.state !== 'walk') continue;
      ped.s += WALK.speed * dt;
      const st = ped.steps[ped.stepIdx];
      const edge = this.net.edges.get(st.edgeId);
      if (!edge) { this._cancel(ped); continue; } // edge deleted mid-walk: never a phantom arrival
      if (ped.s >= edge.total - 0.5) {
        // End of the edge: either the destination or a junction crossing.
        if (ped.stepIdx >= ped.steps.length - 1) { this._arrive(ped); continue; }
        const node = this.net.nodes.get(st.to);
        if (this._nodeSignalBlocks(ped, node)) {
          ped.s = edge.total - 0.5;
          this._place(ped);
          ped.state = 'wait';
          continue;
        }
        this._beginCross(ped, node);
        continue;
      }
      this._place(ped);
    }
  }

  _beginCross(ped, node) {
    const nxt = ped.steps[ped.stepIdx + 1];
    const nextEdge = this.net.edges.get(nxt.edgeId);
    if (!node || !nextEdge) { this._cancel(ped); return; }
    // From the end of the current sidewalk to the start of the next one,
    // through the junction. The crossing distance is short, so the crossing
    // time stays honest at walking speed.
    this._place(ped);
    const fx = ped.x;
    const fy = ped.y;
    ped.stepIdx++;
    ped.s = 0;
    this._place(ped);
    const tx = ped.x;
    const ty = ped.y;
    ped.stepIdx--;
    const crossDist = Math.hypot(tx - fx, ty - fy);
    ped.cross = { fx, fy, tx, ty, t: 0, dur: Math.max(1.2, crossDist / WALK.speed) };
    ped.state = 'cross';
  }

  _arrive(ped) {
    if (!this.pedestrians.has(ped.id)) return; // idempotent: exactly-once
    this.pedestrians.delete(ped.id);
    this.onArrive?.(ped.id);
  }

  _cancel(ped) {
    if (!this.pedestrians.has(ped.id)) return;
    this.pedestrians.delete(ped.id);
    this.onCancel?.(ped.id);
  }

  toJSON() {
    return {
      nextId: this.nextId,
      time: this.time,
      pedestrians: [...this.pedestrians.values()].map(p => ({
        id: p.id, journeyId: p.journeyId,
        steps: p.steps.map(st => ({ edgeId: st.edgeId, from: st.from, to: st.to, dir: st.dir })),
        stepIdx: p.stepIdx, s: p.s, state: p.state,
        cross: p.cross ? { ...p.cross } : null,
      })),
    };
  }

  fromJSON(data = {}) {
    this.pedestrians.clear();
    this.time = Number.isFinite(data.time) ? data.time : 0;
    this.nextId = Number.isInteger(data.nextId) && data.nextId > 0 ? data.nextId : 1;
    pedSeq = this.nextId;
    for (const raw of Array.isArray(data.pedestrians) ? data.pedestrians : []) {
      if (!raw || typeof raw.id !== 'string' || !Array.isArray(raw.steps)) continue;
      // Drop pedestrians whose edges no longer exist — the journey itself is
      // cancelled independently by demand validation, so nobody is stranded.
      if (!raw.steps.every(st => this.net.edges.has(st.edgeId))) continue;
      const ped = {
        id: raw.id, journeyId: raw.journeyId ?? null,
        steps: raw.steps, stepIdx: raw.stepIdx ?? 0, s: raw.s ?? 0,
        state: ['walk', 'wait', 'cross'].includes(raw.state) ? raw.state : 'walk',
        cross: raw.cross ?? null,
        x: 0, y: 0, heading: 0,
      };
      if (ped.stepIdx < ped.steps.length) this._place(ped);
      this.pedestrians.set(ped.id, ped);
    }
  }
}
