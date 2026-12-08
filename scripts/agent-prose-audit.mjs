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

function proseBlocks(text) {
  const blocks = [];
  let start = 1;
  const lines = [];
  const flush = () => {
    const body = lines.join('\n').trim();
    if (body) blocks.push({ line: start, text: body });
    lines.length = 0;
  };
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) {
      flush();
      start = index + 2;
      continue;
    }
    if (!lines.length) start = index + 1;
    lines.push(line);
  }
  flush();
  return blocks;
}

const inventory = [];
const entries = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  const blocks = proseBlocks(text);
  const counts = {};
  for (const block of blocks) {
    const classification = classify(block.text);
    counts[classification] = (counts[classification] ?? 0) + 1;
    entries.push({
      file,
      line: block.line,
      classification,
      excerpt: block.text.replace(/\s+/g, ' ').slice(0, 180),
    });
  }
  inventory.push({ file, bytes: statSync(file).size, blocks: blocks.length, counts });
}
mkdirSync('artifacts', { recursive: true });
writeFileSync('artifacts/agent-prose-inventory.json', JSON.stringify({
  generatedAt: new Date().toISOString(),
  files: inventory,
  entries,
  totals: inventory.reduce((acc, file) => {
    acc.bytes += file.bytes;
    acc.blocks += file.blocks;
    for (const [kind, count] of Object.entries(file.counts)) {
      acc.counts[kind] = (acc.counts[kind] ?? 0) + count;
    }
    return acc;
  }, { bytes: 0, blocks: 0, counts: {} }),
}, null, 2));
console.log(JSON.stringify(inventory, null, 2));
