// Runtime composition for the capacity-aware city systems (S06+).
// main.js owns one instance per live world; tests use the same public seam.
import { DemandManager } from './demand.js';
import { Logistics } from './logistics.js';
import { Environment } from './environment.js';
import { rushMultiplier } from './events.js';
import { findPath, pathToSteps } from './pathfinding.js';
import { PedestrianSim } from './pedestrians.js';
import { sidewalkFor, WALK } from './walking.js';
import { rulesFor } from './rules.js';

export class CityServices {
  constructor(world) {
    this.world = world;
    const { eco } = world;
    this.demand = new DemandManager({
      buildings: eco.buildings,
      cost: {},
      costBetween: (from, to) => findPath(world.net, from, to)?.time ?? null,
    }, eco.rng);
    this.logistics = new Logistics({});
    this.environment = new Environment(() => this._environmentSources());
    this.waitingFreight = [];
    eco.environment = this.environment;
    this._syncLogisticsBuildings();
    // Pedestrians live on the world beside traffic (issue #6). Construction is
    // idempotent so both fresh games and hydration converge on one sim.
    if (!world.pedestrians) world.pedestrians = new PedestrianSim(world.net, { rng: eco.rng });
    this._bindPedestrians();
  }

  _bindPedestrians() {
    const peds = this.world.pedestrians;
    peds.onArrive = (pedId) => this.completeJourney(pedId);
    peds.onCancel = (pedId) => {
      const j = this.demand.journeyForVehicle(pedId);
      if (j) this.demand.cancel(j.id, 'routeDestroyed');
    };
  }

  restore(data = {}) {
    this.demand = DemandManager.fromJSON(this.demand.world, data.demand ?? {}, this.world.eco.rng);
    this.logistics = Logistics.fromJSON(Object.fromEntries(this.logistics.buildings), data.logistics ?? {});
    this._syncLogisticsBuildings();
    this.bindVehicles();
    if (!this.world.pedestrians) this.world.pedestrians = new PedestrianSim(this.world.net, { rng: this.world.eco.rng });
    this.world.pedestrians.fromJSON(data.pedestrians ?? {});
    this._bindPedestrians();
  }

  bindVehicles() {
    this.waitingFreight = [];
    for (const shipment of this.logistics.shipments.values()) {
      if (shipment.state === 'active' && shipment.vehicleId == null) this.waitingFreight.push(shipment);
    }
    for (const car of this.world.traffic.cars.values()) {
      if (car.shipmentId) {
        const shipment = this.logistics.shipments.get(car.shipmentId);
        if (shipment?.state === 'active') {
          car.onArrive = () => this.logistics.deliver(shipment.id);
          car.onCancel = () => this.logistics.cancel(shipment.id, 'routeDestroyed');
        }
        continue;
      }
      const journey = this.demand.journeyForVehicle(car.id);
      if (journey?.state === 'active') {
        car.onArrive = () => this.completeJourney(car.id);
        car.onCancel = () => this.demand.cancel(journey.id, 'routeDestroyed');
      }
    }
  }

  toJSON() {
    return {
      demand: this.demand.toJSON(),
      logistics: this.logistics.toJSON(),
      pedestrians: this.world.pedestrians?.toJSON() ?? null,
    };
  }

  _syncLogisticsBuildings() {
    const live = this.logistics.buildings;
    for (const b of this.world.eco.buildings.values()) {
      if (!['depot', 'factory', 'shop'].includes(b.type)) continue;
      b.workers = b.assignedWorkers ?? 0;
      if (!live.has(b.id)) live.set(b.id, b);
    }
    for (const id of [...live.keys()]) {
      if (!this.world.eco.buildings.has(id)) live.delete(id);
    }
  }

  _environmentSources() {
    const { eco, traffic } = this.world;
    return {
      factories: [...eco.buildings.values()]
        .filter(b => b.type === 'factory')
        .map(b => ({
          x: b.x, y: b.y,
          rate: (b.assignedWorkers ?? 0) > 0 && (b.stock?.raw ?? 0) > 0 ? 1 : 0,
        })),
      vehicles: [...traffic.cars.values()].map(v => ({ x: v.x, y: v.y, speed: v.speed, kind: v.kind })),
      parks: [...eco.buildings.values()].filter(b => b.type === 'park'),
      homes: [...eco.buildings.values()].filter(b => b.type === 'house'),
    };
  }

  rules() {
    return rulesFor(this.world.settings?.difficulty);
  }

  update(dt) {
    const { eco, traffic } = this.world;
    const rules = this.rules();
    this._syncLogisticsBuildings();
    this.environment.update(dt);
    this.logistics.update(dt);
    this._generateDemand(dt);
    this.world.pedestrians?.update(dt, traffic.time);
    this.demand.dispatchAll((from, to, journey) => this._spawnJourneyVehicle(from, to, journey), traffic.time);
    this.demand.expire(traffic.time, rules.serviceDeadline);
    this._dispatchFreight();
    eco._satDt = dt;
    for (const b of eco.buildings.values()) {
      if (b.type === 'house') {
        this._updateReach(b);
        eco.updateSatisfaction(b, { envWeight: rules.envWeight });
      }
    }
  }

  /** Cached reachability facts used by satisfaction and the inspector. */
  _updateReach(home) {
    const { net, eco } = this.world;
    if (home.reach?.v === net.version) return;
    const reach = { v: net.version, shopId: null, workId: null };
    for (const b of eco.buildings.values()) {
      if (b.id === home.id) continue;
      const isShop = b.type === 'shop';
      const isWork = (b.type === 'factory' || b.type === 'shop') && (b.jobs ?? 0) > 0;
      if (!isShop && !isWork) continue;
      if ((isShop && reach.shopId) && (isWork && reach.workId)) continue;
      const path = findPath(net, home.drivewayNode, b.drivewayNode);
      if (!path) continue;
      if (isShop && !reach.shopId) reach.shopId = b.id;
      if (isWork && !reach.workId) reach.workId = b.id;
      if (reach.shopId && reach.workId) break;
    }
    home.reach = reach;
  }

  _generateDemand(dt) {
    const { eco, traffic } = this.world;
    const rate = rushMultiplier(traffic.time) * this.rules().demandRate;
    for (const b of eco.buildings.values()) {
      if (b.type !== 'house') continue;
      b.tripTimer -= dt * rate;
      if (b.tripTimer > 0) continue;
      b.tripTimer = 25 + eco.rng() * 45;
      const kind = eco.rng() < 0.45 ? 'shopping' : 'work';
      const j = this.demand.request({ kind, origin: b.id, now: traffic.time });
      if (!j) {
        eco._failTimer = (eco._failTimer ?? 0) + dt;
        if (eco._failTimer > 5) {
          eco._failTimer = 0;
          eco.onToast?.(`Some homes can't reach a ${kind === 'shopping' ? 'shop' : 'workplace'} with capacity!`, 'warn');
        }
      }
    }
  }

  /**
   * Mode choice (issue #6): walk when a sidewalk-viable path exists AND the
   * walking time fits inside the service deadline with margin — a walker who
   * cannot arrive before their own patience runs out is a car trip honestly.
   * Falls back to a car whenever the pedestrian spawn refuses.
   */
  _chooseJourneyMode(from, to) {
    const path = findPath(this.world.net, from, to);
    if (!path) return 'drive';
    const steps = pathToSteps(this.world.net, path.nodes);
    if (!steps) return 'drive';
    let dist = 0;
    for (const st of steps) {
      const edge = this.world.net.edges.get(st.edgeId);
      if (!edge || !sidewalkFor(edge)) return 'drive';
      dist += edge.total;
    }
    const walkTime = dist / WALK.speed;
    // Half the deadline, not most of it: expiry measures from request time and
    // includes pending+retry delays, so a walker needs real margin. Walking is
    // for genuinely short trips — anything longer is honestly a car journey.
    return walkTime <= this.rules().serviceDeadline * 0.5 ? 'walk' : 'drive';
  }

  _spawnJourneyVehicle(from, to, journey) {
    if (this._chooseJourneyMode(from, to) === 'walk') {
      const ped = this.world.pedestrians.spawn(from, to, journey);
      if (ped) {
        journey.mode = 'walk';
        return ped;
      }
    }
    const car = this.world.traffic.spawn(from, to);
    if (!car) return null;
    journey.mode = 'drive';
    car.purpose = journey.kind;
    car.homeId = journey.origin;
    car.destId = journey.destination;
    car.onArrive = () => this.completeJourney(car.id);
    car.onCancel = () => this.demand.cancel(journey.id, 'routeDestroyed');
    return car;
  }

  completeJourney(vehicleId) {
    const j = this.demand.journeyForVehicle(vehicleId);
    if (!j || j.state !== 'active') return;
    const { eco, traffic } = this.world;
    if (j.kind === 'return') {
      this.demand.arrive(vehicleId);
      return;
    }
    if (j.kind === 'shopping' && !this.logistics.serveShop(j.destination)) {
      this.demand.cancel(j.id, 'noGoods');
      return;
    }
    if (j.kind === 'work' && !eco.assignWorker(j.origin, j.destination)) {
      this.demand.cancel(j.id, 'noJobs');
      return;
    }
    this.demand.arrive(vehicleId);
    eco.xp += 10;
    eco.totalTrips++;
    if (eco.buildings.has(j.origin) && eco.buildings.has(j.destination)) {
      this.demand.request({
        kind: 'return', origin: j.destination, destination: j.origin, now: traffic.time,
      });
    }
  }

  _dispatchFreight() {
    const { traffic, eco } = this.world;
    const pending = this.logistics.dispatch();
    if (pending) this.waitingFreight.push(pending);
    for (let i = this.waitingFreight.length - 1; i >= 0; i--) {
      const shipment = this.waitingFreight[i];
      const source = eco.buildings.get(shipment.sourceId);
      const dest = eco.buildings.get(shipment.destId);
      if (!source || !dest) {
        this.logistics.cancel(shipment.id, !source ? 'destroyedSource' : 'destroyedDestination');
        this.waitingFreight.splice(i, 1);
        continue;
      }
      const truck = traffic.spawnFreight(source.drivewayNode, dest.drivewayNode, { shipmentId: shipment.id });
      if (!truck) continue; // retry next tick; cargo remains reserved
      shipment.vehicleId = truck.id;
      truck.onArrive = () => this.logistics.deliver(shipment.id);
      truck.onCancel = () => this.logistics.cancel(shipment.id, 'routeDestroyed');
      this.waitingFreight.splice(i, 1);
    }
  }
}

export function createCityServices(world) {
  return new CityServices(world);
}
