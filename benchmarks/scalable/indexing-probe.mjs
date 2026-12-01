import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const corpus = new URL('../synthetic-v1/corpus/src/', import.meta.url);

async function measure() {
    const temp = await fs.mkdtemp(join(tmpdir(), 'zvec-indexing-probe-'));
    const root = join(temp, 'project');
    await fs.mkdir(root);
    try {
        for (const file of (await fs.readdir(corpus)).sort()) {
            const text = await fs.readFile(new URL(file, corpus), 'utf8');
            await fs.writeFile(join(root, file), (text + '\n').repeat(Math.ceil(7201 / (text.length + 1))).slice(0, 7201));
        }
        Object.assign(process.env, {
            PROJECT_ROOT: root, ZVEC_DB_FILE: join(temp, 'index', 'knowledge.db'), ZVEC_EXTENSIONS: '.js',
            ZVEC_EMBEDDING_MODEL: 'Xenova/all-MiniLM-L6-v2', ZVEC_EMBEDDING_DIMENSIONS: '384', ZVEC_MCP_SKIP_MAIN: '1'
        });
        const { ensureCollection, ensureKnowledgeReady } = await import('../../zvec-mcp-bridge.js');
        const startedAt = performance.now();
        const ready = await ensureKnowledgeReady({ waitForCompletion: true });
        const indexingMs = performance.now() - startedAt;
        if (!ready.ready) throw new Error(JSON.stringify(ready));
        const collection = ensureCollection();
        const docCount = collection.stats.docCount;
        collection.closeSync();
        if (docCount !== 180) throw new Error(`Expected 180 indexed chunks, got ${docCount}`);
        console.log(JSON.stringify({ indexingMs, docCount, peakRssBytes: process.resourceUsage().maxRSS * 1024 }));
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}

if (process.argv[2] === '--worker') {
    await measure();
} else {
    const measurements = { 1: [], 8: [] };
    for (let run = 0; run < 5; run++) {
        for (const size of run % 2 === 0 ? [1, 8] : [8, 1]) {
            const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
                env: { ...process.env, ZVEC_INDEX_EMBEDDING_BATCH_SIZE: String(size) }, encoding: 'utf8', timeout: 60000
            });
            if (result.status !== 0) throw new Error(result.stderr || result.error?.message || String(result.signal));
            measurements[size].push(JSON.parse(result.stdout));
        }
    }
    const median = values => values.sort((a, b) => a - b)[2];
    console.log(JSON.stringify({
        description: '18 synthetic-v1 files expanded to 7201 characters each; fresh collection and process, cached model',
        measurements,
        medianIndexingMs: Object.fromEntries(Object.entries(measurements).map(([size, rows]) => [size, median(rows.map(row => row.indexingMs))])),
        medianPeakRssBytes: Object.fromEntries(Object.entries(measurements).map(([size, rows]) => [size, median(rows.map(row => row.peakRssBytes))]))
    }, null, 2));
}
