import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = await fs.mkdtemp(join(tmpdir(), 'zvec-path-probe-'));
try {
    process.env.PROJECT_ROOT = root;
    process.env.ZVEC_DB_FILE = join(root, '.zvec', 'knowledge.db');
    process.env.ZVEC_EMBEDDING_DIMENSIONS = '3';
    process.env.ZVEC_EXTENSIONS = '.js';
    process.env.ZVEC_MCP_SKIP_MAIN = '1';
    await fs.mkdir(join(root, '.zvec'));
    const { ensureCollection, resolveProjectSource } = await import('../../zvec-mcp-bridge.js');
    const distinct = await Promise.all(Array.from({ length: 15 }, async (_, i) => {
        const file = join(root, `source-${i}.js`);
        await fs.writeFile(file, 'export const value = 42;');
        return file;
    }));
    const workloads = { repeated: Array(15).fill(distinct[0]), distinct };
    const runs = 160;
    const methods = {
        original: paths => Promise.all(paths.map(file => resolveProjectSource(file))),
        deduplicated: paths => {
            const checks = new Map();
            return Promise.all(paths.map(file => {
                if (!checks.has(file)) checks.set(file, resolveProjectSource(file));
                return checks.get(file);
            }));
        }
    };
    const rows = {};
    for (const [workload, paths] of Object.entries(workloads)) {
        const names = Object.keys(methods);
        const measurements = Object.fromEntries(names.map(name => [name, []]));
        for (const name of names) await methods[name](paths);
        for (let i = 0; i < runs; i++) {
            for (const name of i % 2 ? [...names].reverse() : names) {
                const start = performance.now();
                const result = await methods[name](paths);
                measurements[name].push(performance.now() - start);
                if (result.some((file, index) => file !== paths[index])) throw new Error('Candidate paths changed');
            }
        }
        rows[workload] = Object.fromEntries(names.map(name => {
            const sorted = measurements[name].sort((a, b) => a - b);
            return [name, { p50Ms: sorted[Math.ceil(runs * 0.5) - 1], p95Ms: sorted[Math.ceil(runs * 0.95) - 1] }];
        }));
    }
    const collection = ensureCollection();
    try {
        const target = distinct.at(-1);
        const statuses = collection.upsertSync(distinct.map((file, i) => ({
            id: String(i),
            fields: { file_path: file, text_content: 'export const value = 42;', language: 'js' },
            vectors: { code_embedding: file === target ? [0, 1, 0] : [1, 0, 0] }
        })));
        if (statuses.some(status => !status.ok)) throw new Error('Failed to insert filter probe documents');
        const query = { fieldName: 'code_embedding', vector: [1, 0, 0], topk: 3 };
        const postfilterCount = collection.querySync(query).filter(row => row.fields.file_path === target).length;
        const prefilterCount = collection.querySync({ ...query, filter: `file_path = ${JSON.stringify(target)}` }).length;
        if (postfilterCount !== 0 || prefilterCount !== 1) throw new Error('Unexpected candidate filtering');
        console.log(JSON.stringify({ candidates: 15, runs, rows, exactFilterProbe: { candidatePool: 3, postfilterCount, prefilterCount } }, null, 2));
    } finally {
        collection.closeSync();
    }
} finally {
    await fs.rm(root, { recursive: true, force: true });
}
