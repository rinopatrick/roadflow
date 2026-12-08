// Agent-facing prose must not reintroduce release claims the executable
// evidence cannot support. These are boundary checks over public artifacts,
// not tests of wording style.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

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
