// Shared data-only scenario boundary vocabulary. Kept free of worldSnapshot
// imports so both the scenario engine and save validator can trust one shape.
export const SCENARIO_VERSION = 1;

export const ALLOWED_METRICS = [
  'served',
  'unmetFreight',
  'trips',
  'level',
  'satisfaction',
  'cancelled',
  'transitServed',
];

export const ALLOWED_OPS = ['>=', '<=', '==', '>', '<'];

export const ALLOWED_EVENT_KINDS = [
  'demand-surge',
  'road-closure',
  'notice',
];

export function validObjectiveShape(objective) {
  if (!objective || typeof objective !== 'object' || Array.isArray(objective)) return false;
  return ALLOWED_METRICS.includes(objective.metric)
    && ALLOWED_OPS.includes(objective.op)
    && Number.isFinite(objective.target)
    && (objective.windowSeconds === undefined
      || (Number.isFinite(objective.windowSeconds) && objective.windowSeconds >= 0));
}
