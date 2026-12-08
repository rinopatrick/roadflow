# RELEASE-CHECKLIST.md â€” Roadflow R4 browser release candidate

Status: **not release-ready**. Evidence repair is in progress; do not publish. No push/deploy/store
publication without a new explicit operator instruction.

## Gates (all green at commit)

- [x] Clean install from lockfile (`npm ci` in CI)
- [x] Full unit suite: 800+ tests, 0 fail (`npm test`)
- [x] Lint gate (`npm run lint`, node --check over src/test/scripts)
- [x] Browser suites: smoke + UI (`npm run test:browser`, Playwright; 70 pass, 0 fail) — rerun required after current integration fixes
- [ ] 8 scenarios validate; reference solutions run — FALSE in prior evidence: most solutions are empty and none are executed
- [x] Save migrations v1â†’v6 (`test/save.test.js`, `release.test.js`)
- [x] 100 save/load cycles byte-stable; 50 undo/redo exact
- [x] Corrupt import rejected, city untouched
- [ ] Performance evidence is stale/incomplete for S08: no large-city run, no buses/trucks/pedestrians, no render/memory/spread data
- [x] Packaged dist builds from allowlist (66 files, 616 KiB)
- [x] Traversal/sibling/encoding blocked; malformed URLs 400/404, no crash

## Implementation blockers (open)

- [ ] Transit/walking/scenario/incident/experiment systems fully wired into playable UI and game loop
- [ ] Grade-aware picking and ramp-local rendering classification audited/fixed
- [ ] Scenario reference solutions authored and executed

## Manual / operator sign-off (open)

- [ ] 45-min real-time soak at 1x and 3x with console/memory trends
- [ ] 5-player new-user study (first road + home/shop < 5 min unaided)
- [ ] Visual rubric re-run (R1) before/after comparison
- [ ] Firefox + Edge/manual Windows matrix; Safari/WebKit untested (waiver)
- [ ] Human review of four map profiles

## Rollback

Distribution artifact is `dist/` only. Old manual saves and the last-good
version are retained; autosave never overwrites a manual slot; a newer save
version is refused, never overwritten.
