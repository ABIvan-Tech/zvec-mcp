import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const runner = fileURLToPath(new URL('../benchmarks/scalable/stdio.mjs', import.meta.url));

test('stdio benchmark runs a bounded mock load in an isolated project', { timeout: 30000 }, async t => {
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-stdio-report-'));
    t.after(() => fs.rm(output, { recursive: true, force: true }));
    const result = await exec(process.execPath, [runner, '--mock', '--queries', '8', '--unique-queries', '4', '--concurrency', '4', '--warmup', '1', '--timeout', '10000', '--output-dir', output]);
    const report = JSON.parse(result.stdout).report;
    assert.equal(report.load[0].operations, 8);
    assert.equal(report.load[0].uniqueQueries, 4);
    assert.equal(report.load[0].repeatedOperations, 4);
    assert.equal(report.load[0].peakClientInFlight, 4);
    assert.equal(report.load[0].errors, 0);
    assert.ok(report.initialServerResourceUsage?.maxRSS > 0);
    assert.equal((await fs.readFile(JSON.parse(result.stdout).log, 'utf8')).trim().split('\n').length, 8);
});

test('stdio benchmark rejects unsupported concurrency', async () => {
    await assert.rejects(exec(process.execPath, [runner, '--concurrency', '33']), /concurrency must be at most 32/);
});
