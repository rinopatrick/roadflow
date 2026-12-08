// Agent-facing prose must not reintroduce release claims the executable
// evidence cannot support. These are boundary checks over public artifacts,
// not tests of wording style.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

test('known limitations names the unshipped S07 systems truthfully', () => {
  const text = readFileSync('KNOWN-LIMITATIONS.md', 'utf8');
  assert.match(text, /Transit, walking, incidents, scenarios, experiments, budgets, and the local\s+scenario editor are not playable shipped systems/);
  assert.match(text, /reference solutions are mostly empty and unexecuted/);
  assert.doesNotMatch(text, /connector reservations release at edge transition/i);
});

test('README does not advertise dead scaffolding as shipped gameplay', () => {
  const text = readFileSync('README.md', 'utf8');
  assert.match(text, /Transit, walking, incidents, scenarios, experiments, budgets and the local editor are explicitly not shipped gameplay yet/);
  const features = text.slice(text.indexOf('## Features'), text.indexOf('## Controls'));
  assert.doesNotMatch(features, /\bbus(?:es)?\b|\bwalking\b|\bscenarios?\b/i);
});

test('release checklist keeps unproven scenario and performance gates open', () => {
  const text = readFileSync('RELEASE-CHECKLIST.md', 'utf8');
  assert.match(text, /- \[ \] 8 scenarios validate/);
  assert.match(text, /- \[ \] Performance evidence is stale\/incomplete/);
});

test('the prose inventory tool exists and classifies enforceable candidates', () => {
  assert.ok(existsSync('scripts/agent-prose-audit.mjs'), 'inventory tool must remain available');
  const source = readFileSync('scripts/agent-prose-audit.mjs', 'utf8');
  assert.match(source, /mechanically-enforceable-candidate/);
  assert.match(source, /judgment-candidate/);
});

test('roadmap ledger does not mark unshipped or unproven tasks done', () => {
  const status = JSON.parse(readFileSync('docs/roadmap/status.json', 'utf8'));
  const byId = new Map(status.tasks.map(t => [t.id, t]));
  const incomplete = [
    'S05.2', 'S05.3', 'S05.4',
    'S06.4', 'S06.5', 'S06.6',
    'S07.1', 'S07.2', 'S07.3', 'S07.4', 'S07.5', 'S07.6', 'S07.7',
    'S08.1', 'S08.2', 'S08.3', 'S08.4',
  ];
  for (const id of incomplete) {
    assert.notEqual(byId.get(id)?.status, 'done', `${id} is documented as incomplete or unproven`);
  }
});

test('prose inventory exposes claim-level blocks for enforcement triage', () => {
  execFileSync(process.execPath, ['scripts/agent-prose-audit.mjs'], { stdio: 'pipe' });
  const inventory = JSON.parse(readFileSync('artifacts/agent-prose-inventory.json', 'utf8'));
  assert.ok(Array.isArray(inventory.entries), 'entries must be claim-level, not only per-file counts');
  const mechanical = inventory.entries.filter(e => e.classification === 'mechanically-enforceable-candidate');
  assert.ok(mechanical.length > 0, 'mechanical candidates must be individually inspectable');
  for (const entry of mechanical.slice(0, 5)) {
    assert.ok(entry.file, 'entry needs a file');
    assert.ok(Number.isInteger(entry.line), 'entry needs a source line');
    assert.ok(entry.excerpt.length > 0, 'entry needs reviewable text');
  }
});
