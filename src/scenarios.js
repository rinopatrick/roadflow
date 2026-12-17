// Reproducible scenarios and objectives â€” S07.1.
//
// Data-only: {id,version,title,initialSnapshot,objectives,events,seed}.
// Objectives {metric,op,target,windowSeconds} use an allowlist of metrics
// and comparisons; no evaluated code. Events {at,kind,payload} use sim time;
// a Set ledger makes application idempotent. Completion rewards are cosmetic
// (stars) and persist once.
import { validateSnapshot, hydrateWorld } from './worldSnapshot.js';
import { createHistory } from './worldCommands.js';

import {
  SCENARIO_VERSION, ALLOWED_METRICS, ALLOWED_OPS, ALLOWED_EVENT_KINDS,
} from './scenarioSchema.js';

export { SCENARIO_VERSION, ALLOWED_METRICS, ALLOWED_OPS, ALLOWED_EVENT_KINDS };

const fail = (reason) => { throw new Error(reason); };

export function checkObjective(objective, state) {
  const { metric, op, target, windowSeconds = 0 } = objective ?? {};
  if (!ALLOWED_METRICS.includes(metric)) fail(`unknown metric: ${metric}`);
  if (!ALLOWED_OPS.includes(op)) fail(`unknown op: ${op}`);
  if (!Number.isFinite(target)) fail(`target must be finite, got ${target}`);
  const value = state[metric];
  if (!Number.isFinite(value)) return { ok: false, value, reason: `no reading for ${metric}` };
  let pass = false;
  switch (op) {
    case '>=': pass = value >= target; break;
    case '<=': pass = value <= target; break;
    case '==': pass = value === target; break;
    case '>': pass = value > target; break;
    case '<': pass = value < target; break;
  }
  if (!pass) return { ok: false, value, reason: `${metric} ${value} does not satisfy ${op} ${target}` };
  // Sustained window: state.since marks when the condition first held.
  if (windowSeconds > 0) {
    const held = (state.time ?? 0) - (state.since ?? state.time ?? 0);
    if (held < windowSeconds) return { ok: false, value, reason: `held ${held}s of ${windowSeconds}s` };
  }
  return { ok: true, value };
}

/**
 * Applies one event if due and not already in the ledger. Pure except ledger.
 * The optional interpreter executes the effect BEFORE the ledger commits, so a
 * refused effect remains retryable instead of being silently swallowed forever.
 */
export function applyEvent(event, simState, ledger, interpret = () => ({ ok: true })) {
  const { at, kind, payload = {} } = event ?? {};
  if (!Number.isFinite(at)) fail('event needs a finite at time');
  if (!ALLOWED_EVENT_KINDS.includes(kind)) fail(`unknown event kind: ${kind}`);
  const key = `${at}:${kind}:${JSON.stringify(payload)}`;
  if (ledger.has(key)) return { applied: false, key };
  if ((simState.time ?? 0) < at) return { applied: false, key, reason: 'not due' };
  const effect = { kind, payload };
  let outcome;
  try {
    outcome = interpret(effect);
  } catch (err) {
    return { applied: false, key, effect, reason: err.message };
  }
  if (outcome === false || outcome?.ok === false) {
    return { applied: false, key, effect, reason: outcome?.reason ?? 'effect refused' };
  }
  ledger.add(key);
  return { applied: true, key, effect, outcome };
}

/** Cosmetic completion rewards, granted once per scenario id. */
export function grantRewards(scenario, grantedIds) {
  const key = scenario?.id ?? 'unknown';
  if (grantedIds.has(key)) return { granted: false, rewards: {} };
  grantedIds.add(key);
  return { granted: true, rewards: { ...(scenario?.rewards ?? {}) } };
}

// solution: deterministic reference command list (played by tests/browser).
// maxSimSeconds: sim budget the reference solution is tuned against.
const SCENARIO_FIELDS = new Set(['id', 'version', 'title', 'seed', 'initialSnapshot', 'restrictions', 'objectives', 'events', 'rewards', 'hints', 'solution', 'maxSimSeconds']);

export function validateScenario(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'scenario must be an object' };
  for (const k of Object.keys(raw)) {
    if (!SCENARIO_FIELDS.has(k)) return { ok: false, reason: `unknown field: ${k}` };
  }
  if (typeof raw.id !== 'string' || !raw.id) return { ok: false, reason: 'scenario needs an id' };
  if (raw.version !== SCENARIO_VERSION) return { ok: false, reason: `unsupported version ${raw.version}` };
  if (typeof raw.title !== 'string' || !raw.title) return { ok: false, reason: 'scenario needs a title' };
  if (!Number.isInteger(raw.seed)) return { ok: false, reason: 'scenario needs an integer seed' };
  if (!raw.initialSnapshot || typeof raw.initialSnapshot !== 'object') return { ok: false, reason: 'scenario needs an initialSnapshot' };
  const snapshotVerdict = validateSnapshot(raw.initialSnapshot);
  if (!snapshotVerdict.ok) {
    return { ok: false, reason: `invalid initialSnapshot: ${(snapshotVerdict.errors ?? [snapshotVerdict.reason]).join('; ')}` };
  }
  if (!Array.isArray(raw.objectives) || !raw.objectives.length) return { ok: false, reason: 'scenario needs objectives' };
  try {
    for (const o of raw.objectives) checkObjective(o, { served: 0, unmetFreight: 0, trips: 0, level: 1, satisfaction: 1, cancelled: 0, time: 0 });
  } catch (e) {
    return { ok: false, reason: `bad objective: ${e.message}` };
  }
  if (raw.solution !== undefined && !Array.isArray(raw.solution)) return { ok: false, reason: 'solution must be an array' };
  if (raw.maxSimSeconds !== undefined && !Number.isFinite(raw.maxSimSeconds)) return { ok: false, reason: 'maxSimSeconds must be finite' };
  if (!Array.isArray(raw.events)) return { ok: false, reason: 'events must be an array' };
  for (const e of raw.events) {
    if (!ALLOWED_EVENT_KINDS.includes(e?.kind)) return { ok: false, reason: `bad event kind: ${e?.kind}` };
    if (!Number.isFinite(e?.at)) return { ok: false, reason: 'event needs finite at' };
  }
  return { ok: true };
}



/** Creates the live session record owned by a world while a scenario is active. */
export function createScenarioSession(scenario) {
  return {
    id: scenario.id,
    status: 'active',
    ledger: new Set(),
    granted: new Set(),
    since: scenario.objectives.map(() => null),
    objectives: scenario.objectives.map(o => ({ ...o })),
  };
}

/** Hydrates a validated scenario snapshot and attaches its live session state. */
export function loadScenarioWorld(scenario) {
  const valid = validateScenario(scenario);
  if (!valid.ok) throw new Error(`invalid scenario: ${valid.reason}`);
  const snapshot = validateSnapshot(JSON.parse(JSON.stringify(scenario.initialSnapshot)));
  if (!snapshot.ok) throw new Error(`invalid scenario snapshot: ${snapshot.errors.join('; ')}`);
  const world = hydrateWorld(snapshot.data);
  world.scenario = createScenarioSession(scenario);
  return world;
}

/**
 * Advances objective truth for the session owned by a live world. Completion is
 * a one-way state transition; callers can observe the returned edge exactly once.
 */
export function updateScenarioSession(world) {
  const session = world?.scenario;
  if (!session || session.status !== 'active') return null;
  const state = measureScenarioState(world);
  const results = session.objectives.map((objective, i) => {
    const holds = checkObjective({ ...objective, windowSeconds: 0 }, { ...state, since: state.time }).ok;
    session.since[i] = holds ? (session.since[i] ?? state.time) : null;
    return checkObjective(objective, { ...state, since: session.since[i] ?? state.time });
  });
  if (results.every(r => r.ok)) {
    session.status = 'completed';
    return { completed: true, objectives: results, state };
  }
  return { completed: false, objectives: results, state };
}

/** Metrics a scenario objective is allowed to read, measured from the live world. */
export function measureScenarioState(world) {
  const demand = world.services?.demand?.stats?.() ?? { completed: 0, cancelled: 0 };
  let unmetFreight = 0;
  for (const shipment of world.services?.logistics?.shipments?.values?.() ?? []) {
    if (shipment.state === 'active') unmetFreight += shipment.amount ?? 1;
  }
  return {
    served: demand.completed,
    transitServed: world.services?.demand?.completedByMode?.transit ?? 0,
    unmetFreight,
    trips: world.traffic?.stats?.trips ?? 0,
    level: world.eco?.level ?? 1,
    satisfaction: world.eco?.meanSatisfaction?.() ?? 1,
    cancelled: demand.cancelled,
    time: world.traffic?.time ?? 0,
  };
}

/**
 * Executes a deterministic reference command list against a validated scenario
 * snapshot, then advances the real traffic/services loop.
 *
 * This is evidence infrastructure, not scenario gameplay UI. Events that have
 * no runtime interpreter make the run fail explicitly instead of being treated
 * as decorative metadata.
 */
export function runScenarioReference(scenario, {
  commands = scenario?.solution ?? [],
  seconds = scenario?.maxSimSeconds ?? 180,
  step = 1 / 30,
} = {}) {
  const valid = validateScenario(scenario);
  if (!valid.ok) throw new Error(`invalid scenario: ${valid.reason}`);
  const snapshot = validateSnapshot(JSON.parse(JSON.stringify(scenario.initialSnapshot)));
  if (!snapshot.ok) throw new Error(`invalid scenario snapshot: ${snapshot.errors.join('; ')}`);
  let world = hydrateWorld(snapshot.data);
  const history = createHistory();
  const commandResults = [];
  for (const command of commands) {
    const result = history.execute(world, command);
    commandResults.push(result);
    if (!result.ok) break;
    world = result.world;
  }
  const allCommandsOk = commandResults.length === commands.length && commandResults.every(r => r.ok);

  const executableKinds = new Set(['notice', 'demand-surge', 'road-closure']);
  const unsupportedEvents = (scenario.events ?? [])
    .filter(e => !executableKinds.has(e.kind))
    .map(e => `${e.kind} at ${e.at}`);
  if (unsupportedEvents.length) {
    return {
      world, commandResults, allCommandsOk: false, appliedEvents: [], unsupportedEvents,
      objectives: scenario.objectives.map(() => ({ ok: false, reason: 'scenario event kind has no executable interpreter yet' })),
      state: measureScenarioState(world),
    };
  }

  const eventLedger = new Set();
  const appliedEvents = [];
  const runState = {};
  const interpretEventBound = (effect) => interpretEvent(effect, world, runState);


  const since = scenario.objectives.map(() => null);
  const steps = Math.max(0, Math.ceil(seconds / step));
  for (let i = 0; i < steps; i++) {
    world.traffic.update(step);
    world.services.update(step);
    for (const event of scenario.events ?? []) {
      const applied = applyEvent(event, { time: world.traffic.time }, eventLedger, interpretEventBound);
      if (applied.applied) appliedEvents.push({ key: applied.key, kind: event.kind, effect: applied.effect, outcome: applied.outcome });
    }
    if (world.eco.pendingReturnCount > 0) {
      world.eco.processReturns(step, (from, to) => world.traffic.spawn(from, to));
    }
    world.eco.checkLevelUp();
    const state = measureScenarioState(world);
    for (let k = 0; k < scenario.objectives.length; k++) {
      const objective = scenario.objectives[k];
      const holds = checkObjective({ ...objective, windowSeconds: 0 }, { ...state, since: state.time }).ok;
      since[k] = holds ? (since[k] ?? state.time) : null;
    }
  }
  const state = measureScenarioState(world);
  const objectives = scenario.objectives.map((objective, k) => checkObjective(objective, {
    ...state,
    since: since[k] ?? state.time,
  }));
  return { world, commandResults, allCommandsOk, objectives, state, appliedEvents, unsupportedEvents };
}

/** Executes one scenario event effect against a live world. Shared by the
 *  reference executor and any live session runner — an event kind with no
 *  interpreter fails explicitly rather than firing decoratively. */
export function interpretEvent(effect, world, runState = {}) {
  if (effect.kind === 'notice') return { ok: true };
  if (effect.kind === 'road-closure') {
    const net = world.net;
    if (!net) return { ok: false, reason: 'road-closure needs a road network' };
    let best = null, bestD = Infinity;
    for (const edge of net.edges.values()) {
      const a = net.nodes.get(edge.a), b = net.nodes.get(edge.b);
      if (!a || !b) continue;
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const d = Math.hypot(mx - (effect.payload?.x ?? 0), my - (effect.payload?.y ?? 0));
      if (d < bestD) { bestD = d; best = edge; }
    }
    if (!best) return { ok: false, reason: 'road-closure found no edge' };
    best.closed = true;
    return { ok: true };
  }
  if (effect.kind !== 'demand-surge') return { ok: false, reason: `unsupported event kind: ${effect.kind}` };
  const count = effect.payload.count ?? 1;
  if (!Number.isInteger(count) || count <= 0) return { ok: false, reason: 'demand-surge count must be a positive integer' };
  const homes = [...world.eco.buildings.values()].filter(b => b.type === 'house');
  if (!homes.length) return { ok: false, reason: 'demand-surge has no house origin' };
  let admitted = 0;
  for (let i = 0; i < count; i++) {
    const origin = effect.payload.origin ?? homes[((runState.surgeCursor ?? 0) + i) % homes.length].id;
    const kind = world.eco.rng() < 0.45 ? 'shopping' : 'work';
    const journey = world.services.demand.request({
      kind, origin, now: world.traffic.time,
    });
    if (journey) admitted++;
  }
  runState.surgeCursor = (runState.surgeCursor ?? 0) + count;
  return admitted > 0 ? { ok: true, admitted } : { ok: false, reason: 'no surge demand could be admitted' };
};
