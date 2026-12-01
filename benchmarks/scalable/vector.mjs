import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { ZVecCreateAndOpen, ZVecOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType, ZVecMetricType } from '@zvec/zvec';

const defaults = { dataset: 'seeded', seed: 42, 'vector-count': 1000, dimensions: 384, 'query-count': 100, 'batch-size': 128, concurrency: 1, 'build-concurrency': 1, 'hnsw-m': 50, 'hnsw-ef-construction': 500, repetitions: 1, warmup: 5, timeout: 600000, 'output-dir': '.zvec/benchmark-scalable/vector', 'raw-dir': '.zvec/benchmark-scalable/vector-raw', 'ground-truth-size': 1000, 'ground-truth-queries': 10, 'top-k': 10, 'max-rss-mb': 0, 'max-disk-mb': 0 };
const config = { ...defaults };
for (let i = 2; i < process.argv.length; i += 2) {
    const name = process.argv[i]?.replace(/^--/, '');
    if (!process.argv[i]?.startsWith('--') || !Object.hasOwn(defaults, name) || process.argv[i + 1] === undefined) throw new Error(`Unknown or missing flag ${process.argv[i]}`);
    config[name] = typeof defaults[name] === 'number' ? Number(process.argv[i + 1]) : process.argv[i + 1];
}
for (const [name, value] of Object.entries(config)) {
    if (typeof defaults[name] === 'number' && (!Number.isSafeInteger(value) || value < (['seed', 'warmup', 'max-rss-mb', 'max-disk-mb'].includes(name) ? 0 : 1))) throw new Error(`Invalid --${name}`);
}
if (config.dataset !== 'seeded' || config.concurrency !== 1 || config['top-k'] > config['vector-count'] || config['top-k'] > config['ground-truth-size'] || config['ground-truth-size'] > config['vector-count'] || config['batch-size'] > 10000 || config['ground-truth-size'] > 10000) throw new Error('Unsupported combination: seeded dataset and concurrency 1 are required; top-k must fit both collections, ground-truth-size must fit the corpus, batch-size and ground-truth-size must be at most 10000');

if (config['hnsw-m'] < 2 || config['hnsw-ef-construction'] < config['hnsw-m']) {
    throw new Error('Expected 2 <= hnsw-m <= hnsw-ef-construction');
}
if (config['vector-count'] + config.warmup + Math.max(config['query-count'], config['ground-truth-queries']) >= 2 ** 32) {
    throw new Error('Corpus and query ranges exceed the seeded generator capacity');
}

// The supervisor enforces the deadline even while native synchronous calls are running.
if (!process.env.ZVEC_VECTOR_WORKER) {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-vector-bench-'));
    const child = spawn(process.execPath, process.argv.slice(1), {
        stdio: 'inherit', env: { ...process.env, ZVEC_VECTOR_WORKER: temp }
    });
    let timedOut = false;
    let interrupted = null;
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => { interrupted = signal; child.kill('SIGKILL'); });
    }
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, config.timeout);
    const outcome = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
    }).finally(() => clearTimeout(timer));
    await fs.rm(temp, { recursive: true, force: true });
    if (timedOut) {
        await fs.mkdir(config['output-dir'], { recursive: true });
        const report = path.join(config['output-dir'], `vector-timeout-${Date.now()}.json`);
        await fs.writeFile(report, `${JSON.stringify({ schemaVersion: 1, track: 'vector-engine', status: 'timeout', config, timeoutMs: config.timeout, generatedAt: new Date().toISOString() }, null, 2)}\n`);
        console.error(`Run exceeded its deadline; details in ${report}`);
    }
    process.exit(timedOut ? 1 : interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : (outcome.code ?? 1));
}

// A fresh generator per vector makes every corpus and query vector independently addressable.
function vector(seed, index, dimension, stream) {
    let state = (seed ^ Math.imul(index + 1, 0x9e3779b1) ^ stream) >>> 0;
    const result = new Float32Array(dimension);
    let length = 0;
    for (let i = 0; i < dimension; i++) {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        result[i] = (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
        length += result[i] * result[i];
    }
    length = Math.sqrt(length);
    for (let i = 0; i < dimension; i++) result[i] /= length;
    return result;
}
const corpusStream = 0x24adbeef;
const queryStream = 0x7f4a7c15;
const corpusVector = index => vector(config.seed, index, config.dimensions, corpusStream);
const queryVector = index => {
    // Invert the corpus seed multiplier modulo 2^32 to detect a shared RNG state.
    const mixed = Math.imul(index + 1, 0x9e3779b1) ^ queryStream ^ corpusStream;
    const corpusPosition = Math.imul(mixed, 0x0e8b2f51) >>> 0;
    if (corpusPosition > 0 && corpusPosition <= config['vector-count']) {
        return corpusVector(config['vector-count'] + index);
    }
    return vector(config.seed, index, config.dimensions, queryStream);
};
const schema = new ZVecCollectionSchema({ name: 'scalable_vector', vectors: [{ name: 'embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: config.dimensions, indexParams: { indexType: ZVecIndexType.HNSW, metricType: ZVecMetricType.COSINE, m: config['hnsw-m'], efConstruction: config['hnsw-ef-construction'] } }] });
const temp = await fs.realpath(process.env.ZVEC_VECTOR_WORKER);
const tempRoot = await fs.realpath(os.tmpdir());
if (path.dirname(temp) !== tempRoot || !path.basename(temp).startsWith('zvec-vector-bench-') || (await fs.readdir(temp)).length !== 0) {
    throw new Error('Worker requires an empty isolated temporary benchmark directory');
}
const dbPath = path.join(temp, 'db');
let collection;
let rawFile;
let rawPath;
const started = performance.now();
const initialCpu = process.cpuUsage();
const datasetHash = crypto.createHash('sha256');
const metrics = { generationMs: 0, upsertMs: 0, queryGenerationMs: 0, queryMs: [], errors: 0 };
const checkLimits = async () => {
    if (performance.now() - started > config.timeout) throw new Error('Time limit exceeded between operations');
    if (config['max-rss-mb'] && process.memoryUsage().rss > config['max-rss-mb'] * 1024 * 1024) throw new Error('RSS limit exceeded between operations');
    if (config['max-disk-mb'] && await directoryBytes(dbPath) > config['max-disk-mb'] * 1024 * 1024) throw new Error('Disk limit exceeded between operations');
};
async function directoryBytes(dir) {
    let size = 0;
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const name = path.join(dir, entry.name);
        if (entry.isDirectory()) size += await directoryBytes(name);
        else if (entry.isFile()) size += (await fs.stat(name)).size;
    }
    return size;
}
function percentile(values, p) {
    const ordered = [...values].sort((a, b) => a - b);
    return ordered[Math.ceil(ordered.length * p) - 1];
}
function checkedWrite(col, docs) {
    const statuses = col.upsertSync(docs);
    if (!Array.isArray(statuses) || statuses.length !== docs.length || statuses.some(status => !status.ok)) throw new Error(`Zvec upsert failed: ${JSON.stringify(statuses.find(status => !status.ok))}`);
}
function query(col, v) {
    return col.querySync({ fieldName: 'embedding', vector: v, topk: config['top-k'] });
}
try {
    const startup = performance.now();
    collection = ZVecCreateAndOpen(dbPath, schema);
    const createMs = performance.now() - startup;
    for (let start = 0; start < config['vector-count']; start += config['batch-size']) {
        await checkLimits();
        let clock = performance.now();
        const docs = [];
        for (let i = start; i < Math.min(start + config['batch-size'], config['vector-count']); i++) {
            const embedding = corpusVector(i);
            datasetHash.update(Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength));
            docs.push({ id: String(i), vectors: { embedding } });
        }
        metrics.generationMs += performance.now() - clock;
        clock = performance.now();
        checkedWrite(collection, docs);
        metrics.upsertMs += performance.now() - clock;
    }
    const statsAfterIngestion = collection.stats;
    if (statsAfterIngestion.docCount !== config['vector-count']) throw new Error(`Unexpected document count after ingestion: ${statsAfterIngestion.docCount}`);
    const optimizeStart = performance.now();
    collection.optimizeSync({ concurrency: config['build-concurrency'] });
    const optimizeMs = performance.now() - optimizeStart;
    await checkLimits();
    const statsAfterOptimize = collection.stats;
    if (statsAfterOptimize.indexCompleteness.embedding !== 1) throw new Error(`Index incomplete after optimization: ${JSON.stringify(statsAfterOptimize)}`);
    for (let i = 0; i < config.warmup; i++) query(collection, queryVector(i));
    await fs.mkdir(config['raw-dir'], { recursive: true });
    rawPath = path.join(config['raw-dir'], `vector-${config['vector-count']}-${Date.now()}-${process.pid}.jsonl`);
    rawFile = await fs.open(rawPath, 'wx');
    let rawLines = [];
    const queryWallStart = performance.now();
    for (let rep = 0; rep < config.repetitions; rep++) {
        for (let i = 0; i < config['query-count']; i++) {
            await checkLimits();
            let clock = performance.now();
            const v = queryVector(i + config.warmup);
            metrics.queryGenerationMs += performance.now() - clock;
            clock = performance.now();
            try { query(collection, v); } catch (error) { metrics.errors++; throw error; }
            const latencyMs = performance.now() - clock;
            metrics.queryMs.push(latencyMs);
            rawLines.push(JSON.stringify({ repetition: rep, queryIndex: i, latencyMs }));
            if (rawLines.length >= 256) {
                await rawFile.writeFile(`${rawLines.join('\n')}\n`);
                rawLines = [];
            }
        }
    }
    if (rawLines.length) await rawFile.writeFile(`${rawLines.join('\n')}\n`);
    await rawFile.close();
    rawFile = null;
    const queryWallMs = performance.now() - queryWallStart;
    collection.closeSync();
    const restart = performance.now();
    collection = ZVecOpen(dbPath);
    const restartMs = performance.now() - restart;
    const statsAfterRestart = collection.stats;
    if (statsAfterRestart.docCount !== config['vector-count']) throw new Error(`Unexpected document count after restart: ${statsAfterRestart.docCount}`);
    collection.closeSync();
    collection = null;
    const indexBytes = await directoryBytes(dbPath);
    // Ground truth is evaluated on a separate collection containing the first bounded subset.
    const subset = ZVecCreateAndOpen(path.join(temp, 'subset'), schema);
    let recallSum = 0;
    try {
        for (let start = 0; start < config['ground-truth-size']; start += config['batch-size']) {
            await checkLimits();
            const docs = [];
            for (let i = start; i < Math.min(start + config['batch-size'], config['ground-truth-size']); i++) docs.push({ id: String(i), vectors: { embedding: corpusVector(i) } });
            checkedWrite(subset, docs);
        }
        subset.optimizeSync({ concurrency: config['build-concurrency'] });
        const subsetStats = subset.stats;
        if (subsetStats.indexCompleteness.embedding !== 1) throw new Error(`Subset index incomplete: ${JSON.stringify(subsetStats)}`);
        for (let q = 0; q < config['ground-truth-queries']; q++) {
            await checkLimits();
            const v = queryVector(q + config.warmup);
            const best = [];
            for (let i = 0; i < config['ground-truth-size']; i++) {
                const candidate = corpusVector(i);
                let dot = 0;
                let a = 0;
                let b = 0;
                for (let d = 0; d < config.dimensions; d++) { dot += v[d] * candidate[d]; a += v[d] * v[d]; b += candidate[d] * candidate[d]; }
                best.push({ id: String(i), score: dot / Math.sqrt(a * b) });
            }
            best.sort((a, b) => b.score - a.score || Number(a.id) - Number(b.id));
            const exact = new Set(best.slice(0, config['top-k']).map(row => row.id));
            recallSum += query(subset, v).filter(row => exact.has(row.id)).length / config['top-k'];
        }
    } finally { subset.closeSync(); }
    const cpu = process.cpuUsage(initialCpu);
    const zvec = JSON.parse(await fs.readFile('node_modules/@zvec/zvec/package.json', 'utf8')).version;
    const result = { schemaVersion: 1, track: 'vector-engine', status: 'complete', rawLog: rawPath, datasetSha256: datasetHash.digest('hex'), generatedAt: new Date().toISOString(), config, environment: { node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length, memoryBytes: os.totalmem(), zvec, model: null, cache: 'Fresh temporary collection; warm queries; OS cache uncontrolled' }, results: { createMs, restartMs, statsAfterIngestion, optimizeMs, statsAfterOptimize, statsAfterRestart, generationMs: metrics.generationMs, upsertMs: metrics.upsertMs, ingestionVectorsPerSecond: config['vector-count'] / (metrics.upsertMs / 1000), indexBytes, queryGenerationMs: metrics.queryGenerationMs, queryWallMs, queryQps: metrics.queryMs.length / (queryWallMs / 1000), queryEngineQps: metrics.queryMs.length / (metrics.queryMs.reduce((a, b) => a + b, 0) / 1000), p50Ms: percentile(metrics.queryMs, .5), p95Ms: percentile(metrics.queryMs, .95), p99Ms: percentile(metrics.queryMs, .99), queryCount: metrics.queryMs.length, errors: metrics.errors, timeouts: 0, annRecallAtKOnSubset: recallSum / config['ground-truth-queries'], peakRssBytes: process.resourceUsage().maxRSS * 1024, cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000 } };
    await fs.mkdir(config['output-dir'], { recursive: true });
    const base = path.join(config['output-dir'], `vector-${config['vector-count']}-${Date.now()}`);
    await fs.writeFile(`${base}.json`, `${JSON.stringify(result, null, 2)}\n`);
    const columns = ['vectorCount', ...Object.keys(result.results).filter(key => typeof result.results[key] !== 'object')];
    await fs.writeFile(`${base}.csv`, `${columns.join(',')}\n${[config['vector-count'], ...columns.slice(1).map(key => result.results[key])].join(',')}\n`);
    await fs.writeFile(`${base}.md`, `# Vector-engine benchmark\n\nGenerated ${result.generatedAt}. See JSON for configuration and environment. Fresh collection, warm queries, uncontrolled OS cache.\n\n| Vectors | Dimensions | Queries | Ingestion vectors/s | HNSW build ms | p50 ms | p95 ms | p99 ms | QPS | Index bytes | ANN recall@${config['top-k']} on ${config['ground-truth-size']} vectors |\n| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n| ${config['vector-count']} | ${config.dimensions} | ${metrics.queryMs.length} | ${result.results.ingestionVectorsPerSecond.toFixed(1)} | ${optimizeMs.toFixed(1)} | ${result.results.p50Ms.toFixed(3)} | ${result.results.p95Ms.toFixed(3)} | ${result.results.p99Ms.toFixed(3)} | ${result.results.queryQps.toFixed(1)} | ${indexBytes} | ${result.results.annRecallAtKOnSubset.toFixed(3)} |\n`);
    console.log(`Wrote ${base}.{json,csv,md}`);
} catch (error) {
    await fs.mkdir(config['output-dir'], { recursive: true });
    const failure = { schemaVersion: 1, track: 'vector-engine', status: 'failed', generatedAt: new Date().toISOString(), config, error: String(error), elapsedMs: performance.now() - started, peakRssBytes: process.resourceUsage().maxRSS * 1024 };
    const output = path.join(config['output-dir'], `vector-failed-${Date.now()}.json`);
    await fs.writeFile(output, `${JSON.stringify(failure, null, 2)}\n`);
    console.error(`Run failed; details in ${output}`);
    throw error;
} finally {
    if (collection) collection.closeSync();
    if (rawFile) await rawFile.close();
}
