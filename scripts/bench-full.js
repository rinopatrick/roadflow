// Full S08.1 benchmark pass: CPU fixtures incl. large, walk plans, then the
// browser render/input bench. Writes artifacts/benchmark.json + .log so the
// release evidence is durable. Run: npm run test:bench:full
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';

mkdirSync('artifacts', { recursive: true });
const env = { ...process.env, BENCH_LARGE: '1', BENCH_JSON: 'artifacts/benchmark.json' };
const cpu = spawnSync(process.execPath, ['test/performance/benchmark.js'], { env, encoding: 'utf-8' });
process.stdout.write(cpu.stdout);
process.stderr.write(cpu.stderr);
const render = spawnSync(process.execPath, ['test/performance/benchRender.js'], { encoding: 'utf-8' });
process.stdout.write(render.stdout);
writeFileSync('artifacts/benchmark-render.log', render.stdout + render.stderr);
console.log('artifacts: artifacts/benchmark.json + artifacts/benchmark-render.log');
