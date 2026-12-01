import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '../..');
const limitMs = 1_000;
for (const fixture of ['examples/shop', 'test/fixtures/decisions-x4q']) {
    const times: number[] = [];
    for (let run = 0; run < 3; run++) {
        const start = performance.now();
        const result = Bun.spawnSync([process.execPath, 'dist/dt.js', '-r', fixture, 'check'], { cwd: root });
        const elapsed = performance.now() - start;
        if (result.exitCode !== 0) throw new Error(`dt check failed for ${fixture}: ${result.stderr.toString()}`);
        times.push(elapsed);
    }
    const median = times.toSorted((a, b) => a - b)[1];
    if (median > limitMs) throw new Error(`dt check median for ${fixture} was ${median.toFixed(0)} ms (limit ${limitMs} ms)`);
    console.log(`${fixture}: ${times.map((ms) => ms.toFixed(0)).join(', ')} ms (median ${median.toFixed(0)} ms)`);
}
