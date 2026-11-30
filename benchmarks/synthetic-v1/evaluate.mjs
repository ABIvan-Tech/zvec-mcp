import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline, env } from '@huggingface/transformers';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const model = process.env.ZVEC_EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
const dimensions = Number(process.env.ZVEC_EMBEDDING_DIMENSIONS || 384);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-eval-'));
const root = path.join(temp, 'corpus');
const db = path.join(temp, 'db', 'knowledge.db');
const output = path.resolve(process.argv[2] || path.join(here, 'results.json'));
const reportFile = path.resolve(process.argv[3] || path.join(here, 'RESULTS.md'));
const version = async (name) => JSON.parse(await fs.readFile(path.join(repo, 'node_modules', name, 'package.json'), 'utf8')).version;
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function fileSha256(file) {
    const hash = crypto.createHash('sha256');
    try {
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return hash.digest('hex');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}
const tokens = (s) => s.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
async function directoryBytes(dir) {
    let total = 0;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const name = path.join(dir, entry.name);
        if (entry.isDirectory()) total += await directoryBytes(name);
        else if (entry.isFile()) total += (await fs.stat(name)).size;
    }
    return total;
}
function bm25(documents, query) {
    const terms = new Set(tokens(query));
    const avgLength = mean(documents.map(d => d.terms.length));
    return documents.map(d => {
        let score = 0;
        for (const term of terms) {
            const tf = d.terms.filter(t => t === term).length;
            const df = documents.filter(doc => doc.terms.includes(term)).length;
            if (tf) score += Math.log(1 + (documents.length - df + 0.5) / (df + 0.5)) * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * d.terms.length / avgLength));
        }
        return { file: d.file, score };
    }).filter(d => d.score > 0).sort((a, b) => b.score - a.score || a.file.localeCompare(b.file)).map(d => d.file);
}
function summarize(rows) {
    return {
        'recall@5': mean(rows.map(r => r.recall5)),
        'recall@10': mean(rows.map(r => r.recall10)),
        'mrr@10': mean(rows.map(r => r.rr10)),
        'latencyP50Ms': percentile(rows.map(r => r.latencyMs), 0.50),
        'latencyP95Ms': percentile(rows.map(r => r.latencyMs), 0.95)
    };
}
function measure(query, rankedFiles, latencyMs) {
    const relevant = new Set(query.relevant);
    const recall = k => rankedFiles.slice(0, k).filter(f => relevant.has(f)).length / relevant.size;
    const rank = rankedFiles.slice(0, 10).findIndex(f => relevant.has(f));
    return { id: query.id, latencyMs, rankedFiles, recall5: recall(5), recall10: recall(10), rr10: rank < 0 ? 0 : 1 / (rank + 1) };
}
function files(results) {
    return [...new Set(results.map(r => path.relative(root, r.fields.file_path).split(path.sep).join('/')))];
}
let collection;
try {
    await fs.cp(path.join(here, 'corpus'), root, { recursive: true });
    await fs.mkdir(path.dirname(db), { recursive: true });
    process.env.PROJECT_ROOT = root;
    process.env.ZVEC_DB_FILE = db;
    process.env.ZVEC_EMBEDDING_MODEL = model;
    process.env.ZVEC_EMBEDDING_DIMENSIONS = String(dimensions);
    process.env.ZVEC_MCP_SKIP_MAIN = '1';
    delete process.env.ZVEC_EXTENSIONS;
    delete process.env.ZVEC_IGNORE_DIRS;
    delete process.env.ZVEC_EXCLUDE_FILES;
    const bridge = await import(path.join(repo, 'zvec-mcp-bridge.js'));
    const queryText = await fs.readFile(path.join(here, 'queries.jsonl'), 'utf8');
    const querySha256 = crypto.createHash('sha256').update(queryText).digest('hex');
    const queries = queryText.trim().split('\n').map(JSON.parse);
    const paths = (await bridge.collectProjectFiles()).sort();
    const documents = await Promise.all(paths.map(async p => ({ file: path.relative(root, p).split(path.sep).join('/'), content: await fs.readFile(p, 'utf8') })));
    const names = new Set(documents.map(d => d.file));
    if (queries.length < 30 || queries.length > 50 || new Set(queries.map(q => q.id)).size !== queries.length || queries.some(q => !q.relevant.length || q.relevant.some(f => !names.has(f)))) throw new Error('Invalid query labels or duplicate IDs');
    const digest = crypto.createHash('sha256');
    for (const d of documents) digest.update(d.file).update('\0').update(d.content).update('\0');
    const modelCachePath = path.join(env.cacheDir, model);
    const modelCachePresent = await fs.access(path.join(modelCachePath, 'onnx', 'model.onnx')).then(() => true, () => false);
    const indexStart = performance.now();
    const ready = await bridge.ensureKnowledgeReady({ waitForCompletion: true });
    const indexingMs = performance.now() - indexStart;
    if (!ready.ready || ready.status !== 'ready') throw new Error(`Indexing failed: ${JSON.stringify(ready)}`);
    const extractor = await pipeline('feature-extraction', model);
    const embed = async text => Array.from((await extractor(text, { pooling: 'mean', normalize: true })).data);
    collection = bridge.ensureCollection();
    const candidates = async query => {
        const vector = await embed(query);
        if (vector.length !== dimensions) throw new Error(`Embedding dimension mismatch: ${vector.length}`);
        const response = await collection.query({ fieldName: 'code_embedding', vector, topk: 15 });
        const rows = Array.isArray(response) ? response : response?.rows || response?.results || response?.documents;
        if (!Array.isArray(rows)) throw new Error('Unknown Zvec response structure');
        return rows;
    };
    await candidates(queries[0].query);
    const lexicalDocs = documents.map(d => ({ ...d, terms: tokens(`${d.file}\n${d.content}`) }));
    const rows = { lexical: [], vector: [], reranked: [] };
    for (const q of queries) {
        let start = performance.now();
        const lexical = bm25(lexicalDocs, q.query);
        rows.lexical.push(measure(q, lexical, performance.now() - start));
        start = performance.now();
        const vector = await candidates(q.query);
        const vectorDuration = performance.now() - start;
        rows.vector.push(measure(q, files(vector), vectorDuration));
        start = performance.now();
        const reranked = bridge.rankSearchResults(q.query, vector);
        rows.reranked.push(measure(q, files(reranked), vectorDuration + performance.now() - start));
    }
    if (typeof collection.closeSync === 'function') collection.closeSync();
    collection = null;
    const indexBytes = await directoryBytes(path.dirname(db));
    const results = {
        schemaVersion: 1, corpusVersion: 'synthetic-v1', corpusSha256: digest.digest('hex'), querySha256, generatedAt: new Date().toISOString(),
        environment: { model, modelOnnxSha256: await fileSha256(path.join(modelCachePath, 'onnx', 'model.onnx')), dimensions, node: process.version, platform: os.platform(), arch: os.arch(), cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, memoryBytes: os.totalmem(), transformers: await version('@huggingface/transformers'), zvec: await version('@zvec/zvec'), cache: `Fresh temporary index; model.onnx ${modelCachePresent ? 'present' : 'absent'} in Transformers cache before indexing. One untimed vector query warm-up; OS cache uncontrolled.` },
        documentCount: documents.length, queryCount: queries.length, indexingMs, indexBytes,
        methods: Object.fromEntries(Object.entries(rows).map(([name, perQuery]) => [name, { summary: summarize(perQuery), perQuery }]))
    };
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, JSON.stringify(results, null, 2) + '\n');
    const f = n => n.toFixed(3);
    const table = Object.entries(results.methods).map(([name, {summary: s}]) => `| ${name} | ${f(s['recall@5'])} | ${f(s['recall@10'])} | ${s['mrr@10'].toFixed(4)} | ${f(s.latencyP50Ms)} | ${f(s.latencyP95Ms)} |`).join('\n');
    await fs.mkdir(path.dirname(reportFile), { recursive: true });
    await fs.writeFile(reportFile, `# Synthetic retrieval evaluation\n\nGenerated ${results.generatedAt}. Corpus ${results.corpusVersion} SHA-256 \`${results.corpusSha256}\`, ${documents.length} files and ${queries.length} queries. Query-set SHA-256 \`${querySha256}\`.\n\n| Method | Recall@5 | Recall@10 | MRR@10 | p50 ms | p95 ms |\n| --- | ---: | ---: | ---: | ---: | ---: |\n${table}\n\nInitial index time ${f(indexingMs)} ms, including first model load. Index plus manifest ${indexBytes} bytes. Model ${model} (${dimensions} dimensions), cached model.onnx SHA-256 \`${results.environment.modelOnnxSha256 || 'unavailable'}\`, Transformers ${results.environment.transformers}, Zvec ${results.environment.zvec}, Node ${process.version}. ${results.environment.cpu}, ${results.environment.logicalCpus} logical CPUs, ${results.environment.platform} ${results.environment.arch}, ${results.environment.memoryBytes} bytes RAM. ${results.environment.cache}\n\nSee [methodology](README.md) for definitions and limitations. Raw per-query ranks and timings are in results.json.\n`);
    console.log(`Wrote ${output} and ${reportFile}`);
} finally {
    if (collection && typeof collection.closeSync === 'function') collection.closeSync();
    await fs.rm(temp, { recursive: true, force: true });
}
