import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pipeline, env } from '@huggingface/transformers';
import { buildBm25Index, searchBm25, reciprocalRankFusion, measure, validateQueries } from './semantic-lib.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const allowed = new Set(['--dataset', '--split', '--query-count', '--candidate-pool', '--top-k', '--repetitions', '--warmup', '--timeout', '--output-dir']);
const options = {};
for (let i = 0; i < args.length; i += 2) {
    if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--') || options[args[i]]) throw new Error(`Unknown, repeated, or incomplete option: ${args[i]}`);
    options[args[i]] = args[i + 1];
}
const integer = (name, fallback, min) => {
    const value = Number(options[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be an integer >= ${min}.`);
    return value;
};
const queryCount = integer('--query-count', 0, 0);
const pool = integer('--candidate-pool', 15, 10);
const topK = integer('--top-k', 10, 10);
const repetitions = integer('--repetitions', 1, 1);
const warmup = integer('--warmup', 1, 0);
const timeout = integer('--timeout', 60000, 1);
if (pool < topK) throw new Error('Candidate pool must be at least top-k.');
const output = path.resolve(options['--output-dir'] || path.join(repo, '.zvec/benchmark-scalable/semantic'));
const datasetArg = options['--dataset'] || 'synthetic-v1';
const fixture = datasetArg === 'synthetic-v1';
const manifestPath = fixture ? null : path.resolve(datasetArg);
const manifest = fixture ? {
    name: 'synthetic-v1', corpus: path.join(repo, 'benchmarks/synthetic-v1/corpus'),
    queries: path.join(repo, 'benchmarks/synthetic-v1/queries.jsonl'),
    provenance: { kind: 'synthetic regression fixture', reviewed: false, note: 'Queries authored with corpus. Not an independent real-code quality set.' }
} : JSON.parse(await fs.readFile(manifestPath, 'utf8'));
if (!fixture && (!manifest.name || !manifest.corpus || !manifest.queries || !manifest.provenance || typeof manifest.provenance !== 'object')) throw new Error('Dataset manifest needs name, corpus, queries and provenance.');
const base = fixture ? repo : path.dirname(manifestPath);
const corpus = path.resolve(base, manifest.corpus);
const queriesPath = path.resolve(base, manifest.queries);
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-semantic-'));
const root = path.join(temp, 'corpus');
const db = path.join(temp, 'db', 'knowledge.db');
const model = process.env.ZVEC_EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
const dimensions = Number(process.env.ZVEC_EMBEDDING_DIMENSIONS || 384);
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const average = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const percentile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1] : null;
async function fileHash(file) {
    const hash = crypto.createHash('sha256');
    try { for await (const chunk of createReadStream(file)) hash.update(chunk); return hash.digest('hex'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function deadline(promise, name) {
    // Neither the native collection API nor the embedding pipeline exposes
    // cancellation here. Terminate this isolated benchmark process on timeout.
    const timer = setTimeout(() => {
        console.error(`${name} timed out after ${timeout} ms. Temporary project retained at ${temp}.`);
        process.exit(1);
    }, timeout);
    try { return await promise; }
    finally { clearTimeout(timer); }
}
let collection;
let stream;
try {
    await fs.cp(corpus, root, { recursive: true, dereference: false, filter: source => !['.git', '.zvec', 'node_modules'].includes(path.basename(source)) });
    await fs.mkdir(path.dirname(db), { recursive: true });
    process.env.PROJECT_ROOT = root;
    process.env.ZVEC_DB_FILE = db;
    process.env.ZVEC_MCP_SKIP_MAIN = '1';
    delete process.env.ZVEC_EXTENSIONS;
    delete process.env.ZVEC_IGNORE_DIRS;
    delete process.env.ZVEC_EXCLUDE_FILES;
    const bridge = await import(path.join(repo, 'zvec-mcp-bridge.js'));
    const paths = (await bridge.collectProjectFiles()).sort();
    const documents = [];
    const corpusHash = crypto.createHash('sha256');
    for (const file of paths) {
        const name = path.relative(root, file).split(path.sep).join('/');
        const content = await fs.readFile(file, 'utf8');
        if (!content.trim()) continue;
        documents.push({ file: name, content });
        corpusHash.update(name).update('\0').update(content).update('\0');
    }
    const queryText = await fs.readFile(queriesPath, 'utf8');
    const allQueries = queryText.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#')).map(line => JSON.parse(line));
    validateQueries(allQueries, new Set(documents.map(d => d.file)));
    const split = options['--split'];
    if (!fixture && !split) throw new Error('External dataset requires --split to select held-out or tuning labels.');
    let queries = split ? allQueries.filter(q => q.split === split) : allQueries;
    if (queryCount > queries.length) throw new Error(`Requested ${queryCount} distinct queries, dataset has ${queries.length} in selected split.`);
    if (queryCount) queries = queries.slice(0, queryCount);
    if (!queries.length) throw new Error('Selected split has no queries.');
    const startBuild = performance.now();
    const lexical = buildBm25Index(documents);
    const lexicalBuildMs = performance.now() - startBuild;
    const indexStart = performance.now();
    const readiness = await deadline(bridge.ensureKnowledgeReady({ waitForCompletion: true }), 'Index initialization');
    const denseBuildMs = performance.now() - indexStart;
    if (!readiness.ready || readiness.status !== 'ready') throw new Error(`Index initialization failed: ${JSON.stringify(readiness)}`);
    const extractor = await deadline(pipeline('feature-extraction', model), 'Model load');
    collection = bridge.ensureCollection();
    const run = async q => {
        let started = performance.now();
        const bm25 = searchBm25(lexical, q.query, pool);
        const lexicalMs = performance.now() - started;
        started = performance.now();
        const embedding = Array.from((await deadline(extractor(q.query, { pooling: 'mean', normalize: true }), 'Embedding')).data);
        const embeddingMs = performance.now() - started;
        if (embedding.length !== dimensions) throw new Error(`Embedding returned ${embedding.length} dimensions, expected ${dimensions}.`);
        started = performance.now();
        const response = await deadline(collection.query({ fieldName: 'code_embedding', vector: embedding, topk: pool }), 'Vector query');
        const dbMs = performance.now() - started;
        const vector = Array.isArray(response) ? response : response?.rows || response?.results || response?.documents;
        if (!Array.isArray(vector)) throw new Error('Unknown Zvec query response.');
        const files = rows => [...new Set(rows.map(r => path.relative(root, r.fields.file_path).split(path.sep).join('/')))];
        const dense = files(vector);
        started = performance.now();
        const reranked = files(bridge.rankSearchResults(q.query, vector));
        const rerankMs = performance.now() - started;
        started = performance.now();
        const hybrid = reciprocalRankFusion([bm25, dense], pool);
        const fusionMs = performance.now() - started;
        return { bm25: { files: bm25, ms: lexicalMs }, dense: { files: dense, ms: embeddingMs + dbMs }, reranked: { files: reranked, ms: embeddingMs + dbMs + rerankMs }, hybrid: { files: hybrid, ms: lexicalMs + embeddingMs + dbMs + fusionMs }, stages: { lexicalMs, embeddingMs, dbMs, rerankMs, fusionMs } };
    };
    for (let i = 0; i < warmup; i++) await run(queries[i % queries.length]);
    await fs.mkdir(output, { recursive: true });
    const rawDir = path.join(repo, '.zvec/benchmark-scalable/semantic-raw');
    await fs.mkdir(rawDir, { recursive: true });
    const rawPath = path.join(rawDir, `${Date.now()}-${process.pid}.jsonl`);
    stream = createWriteStream(rawPath, { flags: 'wx' });
    const observations = Object.fromEntries(['bm25', 'dense', 'reranked', 'hybrid'].map(key => [key, []]));
    const stages = [];
    const workloadStart = performance.now();
    const cpuStart = process.cpuUsage();
    for (let r = 0; r < repetitions; r++) {
        for (const q of queries) {
            const result = await run(q);
            stages.push(result.stages);
            for (const name of Object.keys(observations)) observations[name].push({ ...measure(q, result[name].files.slice(0, topK)), ms: result[name].ms });
            if (!stream.write(JSON.stringify({ repetition: r, id: q.id, ...result }) + '\n')) await once(stream, 'drain');
        }
    }
    const workloadMs = performance.now() - workloadStart;
    const cpu = process.cpuUsage(cpuStart);
    stream.end();
    await once(stream, 'finish');
    stream = null;
    const summaries = Object.fromEntries(Object.entries(observations).map(([name, rows]) => {
        const answered = rows.filter(row => row.recall5 !== undefined);
        const noAnswer = rows.filter(row => row.noAnswerFalsePositive !== undefined);
        return [name, { recall5: average(answered.map(x => x.recall5)), recall10: average(answered.map(x => x.recall10)), mrr10: average(answered.map(x => x.mrr10)), ndcg10: average(answered.map(x => x.ndcg10)), noAnswerFalsePositiveRate: average(noAnswer.map(x => x.noAnswerFalsePositive)), answerQueries: answered.length, noAnswerQueries: noAnswer.length, p50Ms: percentile(rows.map(x => x.ms), .5), p95Ms: percentile(rows.map(x => x.ms), .95), p99Ms: percentile(rows.map(x => x.ms), .99) }];
    }));
    const report = { schemaVersion: 1, generatedAt: new Date().toISOString(), dataset: manifest.name, provenance: manifest.provenance, split: split || 'all', corpusSha256: corpusHash.digest('hex'), queriesSha256: sha(queryText), eligibleFileCount: paths.length, documentCount: documents.length, distinctQueries: queries.length, operations: queries.length * repetitions, candidatePoolChunks: pool, returnedTopKFiles: topK, repetitions, warmup, lexicalBuildMs, denseBuildMs, workloadMs, operationsPerSecond: queries.length * repetitions * 1000 / workloadMs, cpuMicros: cpu, peakRssKiB: process.resourceUsage().maxRSS, stagesMeanMs: Object.fromEntries(Object.keys(stages[0]).map(k => [k, average(stages.map(x => x[k]) )])), summaries, environment: { node: process.version, os: `${os.platform()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, memoryBytes: os.totalmem(), model, dimensions, transformers: JSON.parse(await fs.readFile(path.join(repo, 'node_modules/@huggingface/transformers/package.json'), 'utf8')).version, zvec: JSON.parse(await fs.readFile(path.join(repo, 'node_modules/@zvec/zvec/package.json'), 'utf8')).version, modelOnnxSha256: await fileHash(path.join(env.cacheDir, model, 'onnx/model.onnx')), cache: 'Fresh temporary collection; model and OS cache uncontrolled; warmup as configured.' }, rawPath: path.relative(repo, rawPath).split(path.sep).join('/') };
    await fs.writeFile(path.join(output, 'semantic.json'), JSON.stringify(report, null, 2) + '\n');
    const fields = ['method', 'recall5', 'recall10', 'mrr10', 'ndcg10', 'noAnswerFalsePositiveRate', 'p50Ms', 'p95Ms', 'p99Ms'];
    const csvRows = Object.entries(summaries).map(([name, values]) => [name, ...fields.slice(1).map(key => values[key] ?? '')]);
    await fs.writeFile(path.join(output, 'semantic.csv'), [fields, ...csvRows].map(row => row.join(',')).join('\n') + '\n');
    await fs.writeFile(path.join(output, 'semantic.md'), `# Semantic retrieval results\n\nDataset ${manifest.name}, split ${report.split}, ${documents.length} files, ${queries.length} distinct queries, ${repetitions} repetitions. Generated ${report.generatedAt}. See semantic.json for provenance, hashes, environment and cache details.\n\n| ${fields.join(' | ')} |\n| ${fields.map(() => '---').join(' | ')} |\n${csvRows.map(row => `| ${row.map(value => typeof value === 'number' ? value.toFixed(4) : value).join(' | ')} |`).join('\n')}\n`);
    console.log(`Semantic report written to ${output}; raw observations in ${rawPath}`);
} finally {
    if (stream) stream.destroy();
    if (collection && typeof collection.closeSync === 'function') collection.closeSync();
    await fs.rm(temp, { recursive: true, force: true });
}
