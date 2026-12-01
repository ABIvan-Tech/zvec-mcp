import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const runner = path.resolve('benchmarks/scalable/vector.mjs');

test('vector runner writes a complete bounded ANN smoke report', async () => {
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-vector-test-'));
    try {
        await run(process.execPath, [runner, '--vector-count', '40', '--dimensions', '8', '--query-count', '3', '--ground-truth-size', '40', '--ground-truth-queries', '3', '--top-k', '5', '--raw-dir', path.join(output, 'raw'), '--output-dir', output]);
        const report = JSON.parse(await fs.readFile(path.join(output, (await fs.readdir(output)).find(name => name.endsWith('.json'))), 'utf8'));
        assert.equal(report.results.statsAfterOptimize.docCount, 40);
        assert.equal(report.results.statsAfterOptimize.indexCompleteness.embedding, 1);
        assert.equal(report.results.statsAfterRestart.docCount, 40);
        assert.equal(report.results.queryCount, 3);
        const rawRows = (await fs.readFile(report.rawLog, 'utf8')).trim().split('\n').map(JSON.parse);
        assert.equal(rawRows.length, 3);
        assert.deepEqual(rawRows.map(row => row.queryIndex), [0, 1, 2]);
        assert.ok(report.results.annRecallAtKOnSubset >= 0 && report.results.annRecallAtKOnSubset <= 1);
        await assert.rejects(run(process.execPath, [runner, '--concurrency', '2']), /Unsupported combination/);
    } finally {
        await fs.rm(output, { recursive: true, force: true });
    }
});

test('supervisor records timeouts and refuses an unsafe worker directory', async () => {
    const output = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-vector-test-'));
    try {
        await assert.rejects(run(process.execPath, [runner, '--timeout', '1', '--output-dir', output]));
        const timeoutFile = (await fs.readdir(output)).find(name => name.startsWith('vector-timeout-'));
        assert.equal(JSON.parse(await fs.readFile(path.join(output, timeoutFile), 'utf8')).status, 'timeout');
        const marker = path.join(output, 'keep');
        await fs.writeFile(marker, 'preserve');
        await assert.rejects(run(process.execPath, [runner], { env: { ...process.env, ZVEC_VECTOR_WORKER: output } }));
        assert.equal(await fs.readFile(marker, 'utf8'), 'preserve');
    } finally {
        await fs.rm(output, { recursive: true, force: true });
    }
});
