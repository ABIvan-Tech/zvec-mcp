import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const fixture = path.join(repo, 'benchmarks/synthetic-v1');
const rawDirectory = path.join(repo, '.zvec/benchmark-scalable/stdio-raw');
const bridgePath = path.join(repo, 'zvec-mcp-bridge.js');
const mockPath = path.join(repo, 'test-support/mock-transformers.mjs');
const resourceHook = path.join(repo, 'benchmarks/scalable/stdio-resource.mjs');

function options(argv) {
    const result = { queries: 1000, uniqueQueries: 40, concurrency: 1, warmup: 10, repetitions: 1, timeout: 30000, seed: 1, maxDurationMs: 0, outputDir: path.join(repo, '.zvec/benchmark-scalable/stdio'), mock: false };
    const flags = { '--queries': 'queries', '--unique-queries': 'uniqueQueries', '--concurrency': 'concurrency', '--warmup': 'warmup', '--repetitions': 'repetitions', '--timeout': 'timeout', '--seed': 'seed', '--max-duration-ms': 'maxDurationMs', '--output-dir': 'outputDir' };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--mock') { result.mock = true; continue; }
        const key = flags[argv[i]];
        if (!key || i + 1 >= argv.length) throw new Error(`Unknown or incomplete option: ${argv[i]}`);
        result[key] = key === 'outputDir' ? path.resolve(argv[++i]) : Number(argv[++i]);
    }
    for (const key of ['queries', 'uniqueQueries', 'concurrency', 'repetitions', 'timeout', 'seed']) {
        if (!Number.isSafeInteger(result[key]) || result[key] < 1) throw new Error(`${key} must be a positive integer`);
    }
    if (!Number.isSafeInteger(result.maxDurationMs) || result.maxDurationMs < 0) throw new Error('max-duration-ms must be a non-negative integer');
    if (!Number.isSafeInteger(result.warmup) || result.warmup < 0) throw new Error('warmup must be a non-negative integer');
    if (result.concurrency > 32 || result.uniqueQueries > 40 || result.uniqueQueries > result.queries) throw new Error('concurrency must be at most 32 and unique queries at most min(40, queries)');
    return result;
}

async function directoryBytes(directory) {
    let total = 0;
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
        const name = path.join(directory, entry.name);
        if (entry.isDirectory()) total += await directoryBytes(name);
        else if (entry.isFile()) total += (await fs.stat(name)).size;
    }
    return total;
}

async function fileHash(file) {
    try {
        const hash = crypto.createHash('sha256');
        for await (const chunk of createReadStream(file)) hash.update(chunk);
        return hash.digest('hex');
    } catch { return null; }
}

function percentile(values, p) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.ceil(sorted.length * p) - 1];
}

async function openBridge(root, config) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', resourceHook, ...(config.mock ? ['--import', mockPath] : []), bridgePath],
        env: { ...process.env, PROJECT_ROOT: root, ZVEC_DB_FILE: path.join(root, '.zvec', 'knowledge.db'), ZVEC_EXTENSIONS: '.js', ZVEC_EXCLUDE_FILES: '', ZVEC_MCP_SKIP_MAIN: '0', CHOKIDAR_USEPOLLING: '1', ZVEC_BENCHMARK_RESOURCE_FILE: path.join(root, '.resource-usage.json') },
        stderr: 'pipe'
    });
    let stderr = '';
    transport.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-20000); });
    const client = new Client({ name: 'zvec-stdio-benchmark', version: '1.0.0' });
    const start = performance.now();
    try { await client.connect(transport); } catch (error) { await client.close(); throw new Error(`Connect failed: ${error.message}\n${stderr}`); }
    const call = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: config.timeout });
    return { client, transport, call, connectedMs: performance.now() - start, logs: () => stderr };
}

async function waitReady(server, timeout) {
    const start = performance.now();
    while (performance.now() - start < timeout) {
        const response = await server.call('get_knowledge_status');
        if (response.isError) throw new Error(response.content[0]?.text);
        const status = JSON.parse(response.content[0].text);
        if (status.initializationState === 'failed' || status.initializationState === 'ready_with_errors') throw new Error(`Initialization failed: ${JSON.stringify(status)}`);
        if (status.initializationState === 'ready' && status.metrics.watcherActive) return status;
        await delay(50);
    }
    throw new Error(`Timed out waiting for ready: ${server.logs()}`);
}

async function search(server, query, includePaths = []) {
    const response = await server.call('search_project_knowledge', { query, include_paths: includePaths });
    if (response.isError) throw new Error(response.content?.[0]?.text || 'Search error');
    const text = response.content?.[0]?.text ?? '';
    if (/knowledge base is still initializing/i.test(text)) throw new Error(text);
    return text;
}

async function waitFor(check, timeout, description) {
    const start = performance.now();
    while (performance.now() - start < timeout) {
        if (await check()) return performance.now() - start;
        await delay(50);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

async function timedMutation(action, check, config, label) {
    const start = performance.now();
    await action();
    await waitFor(check, config.timeout, label);
    return performance.now() - start;
}

async function runLoad(server, queries, config, appendLog) {
    for (let i = 0; i < config.warmup; i++) await search(server, queries[i % queries.length].query);
    let next = 0;
    let active = 0;
    let peak = 0;
    let errors = 0;
    let timeouts = 0;
    let stopReason = null;
    const latency = [];
    const counts = new Map();
    const start = performance.now();
    async function worker() {
        while (!stopReason) {
            if (config.maxDurationMs && performance.now() - start >= config.maxDurationMs) { stopReason = 'duration limit'; break; }
            const index = next++;
            if (index >= config.queries) return;
            const query = queries[(index + config.seed - 1) % queries.length];
            counts.set(query.id, (counts.get(query.id) || 0) + 1);
            active++;
            peak = Math.max(peak, active);
            const began = performance.now();
            let error = null;
            try { await search(server, query.query); } catch (err) {
                error = err.message;
                errors++;
                if (/timed? out/i.test(error)) { timeouts++; stopReason = 'timeout'; }
            } finally { active--; }
            const durationMs = performance.now() - began;
            latency.push(durationMs);
            await appendLog(`${JSON.stringify({ index, queryId: query.id, durationMs, error })}\n`);
        }
    }
    await Promise.all(Array.from({ length: config.concurrency }, worker));
    const durationMs = performance.now() - start;
    return { requestedOperations: config.queries, operations: latency.length, stopReason, uniqueQueries: counts.size, repeatedOperations: latency.length - counts.size, warmupOperations: config.warmup, requestedConcurrency: config.concurrency, peakClientInFlight: peak, meanClientInFlight: latency.reduce((sum, value) => sum + value, 0) / durationMs, durationMs, qps: latency.length * 1000 / durationMs, p50Ms: percentile(latency, .5), p95Ms: percentile(latency, .95), p99Ms: percentile(latency, .99), errors, timeouts, cacheHits: null, cacheMisses: null, queueTimeMs: null };
}

async function resilience(server, root, config) {
    const result = {};
    const initialStatus = JSON.parse((await server.call('get_knowledge_status')).content[0].text);
    const count = async () => JSON.parse((await server.call('get_knowledge_status')).content[0].text).totalIndexedFiles;
    const file = path.join(root, 'lifecycle-benchmark.js');
    const renamed = path.join(root, 'lifecycle-renamed.js');
    result.createMs = await timedMutation(() => fs.writeFile(file, 'export const benchmarkCreateMarker = 1;'), async () => (await search(server, 'benchmarkCreateMarker', ['lifecycle-benchmark.js'])).includes('benchmarkCreateMarker'), config, 'creation');
    result.updateMs = await timedMutation(() => fs.writeFile(file, 'export const benchmarkUpdateMarker = 2;'), async () => (await search(server, 'benchmarkUpdateMarker', ['lifecycle-benchmark.js'])).includes('benchmarkUpdateMarker'), config, 'update');
    result.renameMs = await timedMutation(() => fs.rename(file, renamed), async () => (await search(server, 'benchmarkUpdateMarker', ['lifecycle-renamed.js'])).includes('benchmarkUpdateMarker') && !(await search(server, 'benchmarkUpdateMarker', ['lifecycle-benchmark.js'])).includes('benchmarkUpdateMarker'), config, 'rename');
    result.deleteMs = await timedMutation(() => fs.unlink(renamed), async () => await count() === initialStatus.totalIndexedFiles && !(await search(server, 'benchmarkUpdateMarker', ['lifecycle-renamed.js'])).includes('benchmarkUpdateMarker'), config, 'deletion');
    const rebuild = server.call('initialize_project_knowledge', { force_rebuild: true });
    let during;
    try { during = (await server.call('search_project_knowledge', { query: 'authentication' })).content?.[0]?.text ?? ''; } catch (error) { during = `error: ${error.message}`; }
    const rebuilt = await rebuild;
    result.searchDuringRebuild = { returned: during.slice(0, 250), rebuildError: Boolean(rebuilt.isError) };
    if (rebuilt.isError) throw new Error(`Rebuild failed: ${rebuilt.content?.[0]?.text}`);
    return result;
}

async function run() {
    const config = options(process.argv.slice(2));
    const raw = await fs.readFile(path.join(fixture, 'queries.jsonl'));
    const queries = raw.toString().trim().split(/\r?\n/).map(line => JSON.parse(line)).slice(0, config.uniqueQueries);
    const packageVersions = {};
    for (const name of ['@modelcontextprotocol/sdk', '@huggingface/transformers', '@zvec/zvec']) {
        packageVersions[name] = JSON.parse(await fs.readFile(path.join(repo, 'node_modules', name, 'package.json'), 'utf8')).version;
    }
    await fs.mkdir(config.outputDir, { recursive: true });
    await fs.mkdir(rawDirectory, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(rawDirectory, `stdio-${stamp}-${process.pid}.jsonl`);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-stdio-benchmark-'));
    let log;
    let server;
    const partial = { load: [] };
    let logQueue = Promise.resolve();
    const appendLog = line => { logQueue = logQueue.then(() => log.write(line)); return logQueue; };
    try {
        log = await fs.open(logPath, 'wx');
        await fs.cp(path.join(fixture, 'corpus'), root, { recursive: true });
        const modelName = process.env.ZVEC_EMBEDDING_MODEL || 'Xenova/all-MiniLM-L6-v2';
        const modelHash = config.mock ? null : await fileHash(path.join(os.homedir(), '.cache/huggingface/transformers', modelName, 'onnx/model.onnx'));
        const startup = performance.now();
        server = await openBridge(root, config);
        const status = await waitReady(server, config.timeout);
        const startupMs = performance.now() - startup;
        partial.startupMs = startupMs;
        const load = partial.load;
        for (let i = 0; i < config.repetitions; i++) {
            const repetition = await runLoad(server, queries, config, appendLog);
            load.push(repetition);
            console.error(`Repetition ${i + 1}/${config.repetitions}: ${repetition.operations}/${config.queries} operations, ${repetition.qps.toFixed(1)} requests/s, ${repetition.errors} errors`);
            if (repetition.stopReason === 'timeout') throw new Error('Load stopped after a request timeout; check the per-query log.');
        }
        const lifecycle = config.mock ? { skipped: 'Constant mock vectors make the postfiltered candidate pool unsuitable for file visibility checks.' } : await resilience(server, root, config);
        await server.client.close();
        server = null;
        const indexBytes = await directoryBytes(path.join(root, '.zvec'));
        const initialServerResourceUsage = await fs.readFile(path.join(root, '.resource-usage.json'), 'utf8').then(JSON.parse).catch(() => null);
        await fs.rm(path.join(root, '.resource-usage.json'), { force: true });
        await fs.writeFile(path.join(root, 'offline-recovery.js'), 'export const offlineRecoveryMarker = 7;');
        const restart = performance.now();
        server = await openBridge(root, config);
        await waitReady(server, config.timeout);
        lifecycle.restartMs = performance.now() - restart;
        lifecycle.offlineReconciled = config.mock ? null : (await search(server, 'offlineRecoveryMarker', ['offline-recovery.js'])).includes('offlineRecoveryMarker');
        if (lifecycle.offlineReconciled === false) throw new Error('Offline reconciliation failed');
        const interruptedRebuild = server.call('initialize_project_knowledge', { force_rebuild: true }).catch(() => null);
        const interruptedStatus = await server.call('get_knowledge_status');
        lifecycle.interruptionDuringRebuild = JSON.parse(interruptedStatus.content[0].text).initializationState === 'initializing';
        const pid = server.transport.pid;
        process.kill(pid, 'SIGKILL');
        await server.client.close().catch(() => {});
        await interruptedRebuild;
        server = null;
        await fs.writeFile(path.join(root, 'after-interruption.js'), 'export const interruptionRecoveryMarker = 8;');
        const recovery = performance.now();
        server = await openBridge(root, config);
        await waitReady(server, config.timeout);
        lifecycle.recoveryMs = performance.now() - recovery;
        lifecycle.interruptionReconciled = config.mock ? null : (await search(server, 'interruptionRecoveryMarker', ['after-interruption.js'])).includes('interruptionRecoveryMarker');
        if (lifecycle.interruptionReconciled === false) throw new Error('Interruption reconciliation failed');
        const report = { track: 'stdio', generatedAt: new Date().toISOString(), config, corpus: 'synthetic-v1, 18 short JavaScript files', querySha256: crypto.createHash('sha256').update(raw).digest('hex'), embeddingMode: config.mock ? 'mock constant vectors, offline integration only' : 'real configured model', modelName, modelOnnxSha256: modelHash, indexBytes, packageVersions, node: process.version, os: `${os.type()} ${os.release()} ${os.arch()}`, cpu: os.cpus()[0]?.model, totalMemoryBytes: os.totalmem(), startupMs, initialServerResourceUsage, clientResourceUsage: process.resourceUsage(), startupStatus: { docCount: status.docCount, indexedFiles: status.totalIndexedFiles }, load, lifecycle, caveats: ['Client in-flight count does not establish server-side parallel execution.', 'The SDK does not expose server queue time or per-request timing phases.', 'Cache hits and misses are unavailable. Queries repeat after uniqueQueries; warmup precedes every measured repetition.', 'Interruption is a SIGKILL after requesting a forced rebuild, followed by an offline change and restart. interruptionDuringRebuild records whether indexing was observed active.', 'Mutation timings include polling and search latency.', 'initialServerResourceUsage covers startup, load and lifecycle until first graceful close. maxRSS is in KiB and CPU time is in microseconds. The killed server has no exit-hook sample.'] };
        const output = path.join(config.outputDir, `stdio-${stamp}.json`);
        report.rawLog = path.relative(repo, logPath);
        await fs.writeFile(output, JSON.stringify(report, null, 2));
        console.log(JSON.stringify({ output, log: logPath, report }, null, 2));
    } catch (error) {
        await fs.writeFile(path.join(config.outputDir, `stdio-${stamp}-failed.json`), JSON.stringify({ track: 'stdio', generatedAt: new Date().toISOString(), config, partial, error: error.message, serverLogTail: server?.logs() }, null, 2));
        throw error;
    } finally {
        if (server) await server.client.close().catch(() => {});
        await log?.close();
        await fs.rm(root, { recursive: true, force: true });
    }
}

run().catch(error => { console.error(error.stack || error.message); process.exitCode = 1; });
