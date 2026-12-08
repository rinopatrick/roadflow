# KNOWN-LIMITATIONS.md — Roadflow R4

Honest limits. Nothing here is a P0/P1 (no crash, data-loss, security, or
collision bug open); lower-severity items carry reproduction + workaround.

## Simulation

- Ramp rendering is only partly height-aware. Picking now evaluates the height
  at the clicked arc position, and tunnel decks no longer draw in the normal
  elevated pass, but ramp casing/fill ordering is still not split into exact
  monotonic height samples.
- Transit, walking, incidents, scenarios, experiments, budgets, and the local
  scenario editor are not playable shipped systems in this candidate. Their
  engines or fixtures are partial scaffolding and must not be advertised as
  completed gameplay.
- No bicycles or rail.
- Offline PWA deferred: local server support ships first (`OFFLINE_STATUS`).

## Platform

- Safari/WebKit untested in this environment (Chromium + Firefox matrix only).
  Unsupported browsers are stated, not silently supported.
- Performance measured on Ryzen AI Max+ desktop; laptop/mobile budgets may
  differ. Budgets are recorded, not waived: medium p95 5.35ms vs 8ms target.

## Content

- Scenario fixtures exist, but reference solutions are mostly empty and unexecuted; no scenario set is release-grade.
- Difficulty numbers are tuning defaults with fixture evidence, not final
  balance claims; S06.5 pacing targets 3–5 min first level-up for a competent
  tutorial city, operator-approved from play, not traces alone.

## Compatibility

- Saves v1–v6 migrate forward; a newer save version is refused, never
  overwritten. Terrain v1 (`island`) frozen byte-identical for old saves.
