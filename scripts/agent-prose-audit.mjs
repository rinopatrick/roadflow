// Inventory agent-facing prose and classify claims into executable-vs-judgment.
// This is a measurement tool, not a decision by itself: every classification is
// heuristic evidence for review before prose is deleted or converted.
import { readFileSync, statSync } from 'node:fs';
import { globSync } from 'node:fs';
import { writeFileSync, mkdirSync } from 'node:fs';

const files = [
  'AGENTS.md',
  ...globSync('docs/agents/*.md'),
  ...globSync('docs/roadmap/*.md'),
  ...globSync('docs/roadmap/stages/*.md'),
].filter((v, i, a) => a.indexOf(v) === i);

function classify(block) {
  const s = block.toLowerCase();
  if (/(npm test|npm run|node --test|test\/|lint|schema|invariant|exactly|must equal|byte-stable|deterministic|allowlist|reject|validate)/.test(s)) {
    return 'mechanically-enforceable-candidate';
  }
  if (/(src\/[a-z0-9_/.-]+\.js|`[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z0-9_$]+)?\()`/.test(block)) {
    return 'possibly-restates-code';
  }
  return 'judgment-candidate';
}

const inventory = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const blocks = text.split(/\n\s*\n/).map(b => b.trim()).filter(Boolean);
  const counts = {};
  for (const b of blocks) counts[classify(b)] = (counts[classify(b)] ?? 0) + 1;
  inventory.push({ file, bytes: statSync(file).size, blocks: blocks.length, counts });
}
mkdirSync('artifacts', { recursive: true });
writeFileSync('artifacts/agent-prose-inventory.json', JSON.stringify({
  generatedAt: new Date().toISOString(),
  files: inventory,
  totals: inventory.reduce((acc, f) => {
    acc.bytes += f.bytes; acc.blocks += f.blocks;
    for (const [k, v] of Object.entries(f.counts)) acc.counts[k] = (acc.counts[k] ?? 0) + v;
    return acc;
  }, { bytes: 0, blocks: 0, counts: {} }),
}, null, 2));
console.log(JSON.stringify(inventory, null, 2));
