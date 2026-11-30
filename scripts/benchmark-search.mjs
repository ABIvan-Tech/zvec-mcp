import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(process.env.PROJECT_ROOT || process.cwd());
const DEFAULT_QUERIES = path.join(PROJECT_ROOT, "benchmarks", "queries.jsonl");
const DEFAULT_OUTPUT = path.join(PROJECT_ROOT, ".zvec", "benchmark-report.json");
const DEFAULT_MODEL = process.env.ZVEC_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";

function getOption(name, fallback) {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : fallback;
}

function parseJsonLines(text, filePath) {
    return text.split(/\r?\n/).map((line, index) => ({ line: line.trim(), index }))
        .filter(({ line }) => line && !line.startsWith("#"))
        .map(({ line, index }) => {
            try {
                return JSON.parse(line);
            } catch (err) {
                throw new Error(`${filePath}:${index + 1}: ${err.message}`);
            }
        });
}

async function loadQueries(filePath) {
    const queries = parseJsonLines(await fs.readFile(filePath, "utf-8"), filePath);
    if (queries.length === 0) throw new Error(`No benchmark queries found in ${filePath}.`);
    const ids = new Set();
    for (const [index, item] of queries.entries()) {
        if (!item.id || typeof item.query !== "string" || !item.query.trim()) {
            throw new Error(`Query ${index + 1} must contain non-empty id and query fields.`);
        }
        if (ids.has(item.id)) throw new Error(`Duplicate query id '${item.id}'.`);
        ids.add(item.id);
        if (!item.relevant || typeof item.relevant !== "object" || Array.isArray(item.relevant) || Object.keys(item.relevant).length === 0) {
            throw new Error(`Query ${item.id} must contain a non-empty relevant map of file paths to grades.`);
        }
    }
    return queries;
}

function parseModels(value) {
    return value.split(",").map((raw) => raw.trim()).filter(Boolean).map((spec) => {
        const separator = spec.lastIndexOf("@");
        const name = separator < 0 ? spec : spec.slice(0, separator);
        const dimensions = Number.parseInt(separator < 0 ? "384" : spec.slice(separator + 1), 10);
        if (!name || !Number.isInteger(dimensions) || dimensions <= 0) {
            throw new Error(`Invalid model spec '${spec}'. Use model-name@dimensions.`);
        }
        return { name, dimensions };
    });
}

function normalizePath(filePath) {
    return filePath.split(path.sep).join("/").replace(/^\.\//, "");
}

function rankFilePaths(results, projectRoot) {
    const seen = new Set();
    const files = [];
    for (const result of results) {
        const absolutePath = result.fields?.file_path;
        if (!absolutePath) continue;
        const relativePath = normalizePath(path.relative(projectRoot, absolutePath));
        if (seen.has(relativePath)) continue;
        seen.add(relativePath);
        files.push(relativePath);
    }
    return files;
}

function dcg(grades) {
    return grades.reduce((sum, grade, index) => sum + ((2 ** grade - 1) / Math.log2(index + 2)), 0);
}

function evaluateQuery(query, rankedFiles, cutoffs) {
    const relevant = new Map(Object.entries(query.relevant).map(([filePath, grade]) => [normalizePath(filePath), Number(grade) || 1]));
    const firstRelevantRank = rankedFiles.findIndex((filePath) => relevant.has(filePath)) + 1;
    const at = {};
    for (const k of cutoffs) {
        const topFiles = rankedFiles.slice(0, k);
        const retrievedGrades = topFiles.map((filePath) => relevant.get(filePath) || 0);
        const idealGrades = [...relevant.values()].sort((a, b) => b - a).slice(0, k);
        const idealDcg = dcg(idealGrades);
        at[k] = {
            recall: retrievedGrades.filter((grade) => grade > 0).length / relevant.size,
            precision: retrievedGrades.filter((grade) => grade > 0).length / k,
            ndcg: idealDcg === 0 ? 0 : dcg(retrievedGrades) / idealDcg
        };
    }
    return {
        id: query.id,
        reciprocalRank: firstRelevantRank === 0 ? 0 : 1 / firstRelevantRank,
        rankedFiles,
        at
    };
}

function average(values) {
    return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function summarizeMetrics(perQuery, latencyValues, cutoffs) {
    const sortedLatencies = [...latencyValues].sort((a, b) => a - b);
    const p95Index = sortedLatencies.length === 0 ? 0 : Math.ceil(sortedLatencies.length * 0.95) - 1;
    const summary = {
        mrr: average(perQuery.map((item) => item.reciprocalRank)),
        meanLatencyMs: average(latencyValues),
        p95LatencyMs: sortedLatencies[p95Index] || 0,
        queryCount: perQuery.length
    };
    for (const k of cutoffs) {
        summary[`recall@${k}`] = average(perQuery.map((item) => item.at[k].recall));
        summary[`precision@${k}`] = average(perQuery.map((item) => item.at[k].precision));
        summary[`ndcg@${k}`] = average(perQuery.map((item) => item.at[k].ndcg));
    }
    return summary;
}

function tokenize(text) {
    return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
}

function buildBm25Index(documents) {
    const documentFrequency = new Map();
    const indexedDocuments = documents.map((document) => {
        const termFrequency = new Map();
        const tokens = tokenize(`${document.filePath}\n${document.content}`);
        for (const token of tokens) termFrequency.set(token, (termFrequency.get(token) || 0) + 1);
        for (const term of termFrequency.keys()) documentFrequency.set(term, (documentFrequency.get(term) || 0) + 1);
        return { filePath: document.filePath, termFrequency, length: tokens.length };
    });
    const averageLength = average(indexedDocuments.map((document) => document.length)) || 1;
    return { documents: indexedDocuments, documentFrequency, averageLength };
}

function searchBm25(index, query, limit = 20) {
    const terms = new Set(tokenize(query));
    const scored = [];
    const k1 = 1.2;
    const b = 0.75;
    for (const document of index.documents) {
        let score = 0;
        for (const term of terms) {
            const termFrequency = document.termFrequency.get(term) || 0;
            if (termFrequency === 0) continue;
            const documentFrequency = index.documentFrequency.get(term) || 0;
            const idf = Math.log(1 + ((index.documents.length - documentFrequency + 0.5) / (documentFrequency + 0.5)));
            const denominator = termFrequency + k1 * (1 - b + b * (document.length / index.averageLength));
            score += idf * ((termFrequency * (k1 + 1)) / denominator);
        }
        if (score > 0) scored.push({ filePath: document.filePath, score });
    }
    return scored.sort((a, b) => b.score - a.score || a.filePath.localeCompare(b.filePath))
        .slice(0, limit).map((result) => normalizePath(path.relative(PROJECT_ROOT, result.filePath)));
}

async function runWorker() {
    const queriesPath = path.resolve(getOption("--queries", DEFAULT_QUERIES));
    const outputPath = path.resolve(getOption("--worker-output", ""));
    const modelName = getOption("--model", DEFAULT_MODEL);
    const dimensions = Number.parseInt(getOption("--dimensions", "384"), 10);
    const dbPath = path.resolve(getOption("--db-file", ""));
    const kind = getOption("--kind", "embedding");
    const queries = await loadQueries(queriesPath);

    process.env.PROJECT_ROOT = PROJECT_ROOT;
    process.env.ZVEC_DB_FILE = dbPath;
    process.env.ZVEC_EMBEDDING_MODEL = modelName;
    process.env.ZVEC_EMBEDDING_DIMENSIONS = String(dimensions);
    process.env.ZVEC_MCP_SKIP_MAIN = "1";
    if (kind !== "bm25") await fs.mkdir(path.dirname(dbPath), { recursive: true });

    const bridgeUrl = pathToFileURL(path.join(SCRIPT_DIR, "..", "zvec-mcp-bridge.js")).href;
    const bridge = await import(bridgeUrl);
    const indexingStartedAt = performance.now();

    if (kind === "bm25") {
        const filePaths = await bridge.collectProjectFiles();
        const documents = [];
        for (const filePath of filePaths) {
            documents.push({
                filePath,
                content: await fs.readFile(filePath, "utf-8")
            });
        }
        const index = buildBm25Index(documents);
        const indexingDurationMs = performance.now() - indexingStartedAt;
        const predictions = queries.map((item) => {
            const startedAt = performance.now();
            const rankedFiles = searchBm25(index, item.query, 15);
            return { id: item.id, latencyMs: performance.now() - startedAt, rankedFiles };
        });
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.writeFile(outputPath, JSON.stringify({ indexingDurationMs, predictions }, null, 2));
        return;
    }

    const readiness = await bridge.ensureKnowledgeReady({ waitForCompletion: true });
    const indexingDurationMs = performance.now() - indexingStartedAt;
    if (!readiness.ready || readiness.status !== "ready") {
        throw new Error(readiness.message || "Project indexing failed.");
    }

    // Load the model outside measured query latency.
    await bridge.searchProjectKnowledge(queries[0].query, { topK: 10 });
    const predictions = [];
    for (const item of queries) {
        const startedAt = performance.now();
            const results = await bridge.searchProjectKnowledge(item.query, { topK: 15 });
        predictions.push({
            id: item.id,
            latencyMs: performance.now() - startedAt,
            rankedFiles: rankFilePaths(results, PROJECT_ROOT)
        });
    }

    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, JSON.stringify({ indexingDurationMs, predictions }, null, 2));
}

async function runBenchmark() {
    const queriesPath = path.resolve(getOption("--queries", DEFAULT_QUERIES));
    const outputPath = path.resolve(getOption("--output", DEFAULT_OUTPUT));
    const models = parseModels(getOption("--models", `${DEFAULT_MODEL}@${process.env.ZVEC_EMBEDDING_DIMENSIONS || 384}`));
    const includeBm25 = getOption("--baseline", "bm25") === "bm25";
    const queries = await loadQueries(queriesPath);
    const cutoffs = [1, 3, 5, 10];
    const modelResults = [];

    const variants = [
        ...(includeBm25 ? [{ name: "BM25", dimensions: null, kind: "bm25" }] : []),
        ...models.map((model) => ({ ...model, kind: "embedding" }))
    ];
    for (const variant of variants) {
        const modelKey = crypto.createHash("sha256").update(`${variant.name}@${variant.dimensions ?? ""}`).digest("hex").slice(0, 12);
        const modelDirectory = path.join(PROJECT_ROOT, ".zvec", "benchmark", modelKey);
        const workerOutput = path.join(modelDirectory, "predictions.json");
        const workerArgs = [
            fileURLToPath(import.meta.url),
            "--worker",
            "--queries", queriesPath,
            "--worker-output", workerOutput,
            "--kind", variant.kind
        ];
        if (variant.kind === "embedding") {
            workerArgs.push("--model", variant.name, "--dimensions", String(variant.dimensions), "--db-file", path.join(modelDirectory, "knowledge.db"));
        }
        const command = spawnSync(process.execPath, workerArgs, {
            cwd: PROJECT_ROOT,
            env: { ...process.env, PROJECT_ROOT },
            stdio: "inherit"
        });
        if (command.error) throw command.error;
        if (command.status !== 0) throw new Error(`Benchmark worker failed for ${variant.name} (exit ${command.status}).`);

        const workerResult = JSON.parse(await fs.readFile(workerOutput, "utf-8"));
        const byId = new Map(workerResult.predictions.map((prediction) => [prediction.id, prediction]));
        const perQuery = queries.map((query) => {
            const prediction = byId.get(query.id);
            if (!prediction) throw new Error(`Missing prediction for query ${query.id}.`);
            return evaluateQuery(query, prediction.rankedFiles, cutoffs);
        });
        modelResults.push({
            model: variant.name,
            dimensions: variant.dimensions,
            kind: variant.kind,
            indexingDurationMs: workerResult.indexingDurationMs,
            metrics: summarizeMetrics(perQuery, workerResult.predictions.map((item) => item.latencyMs), cutoffs),
            perQuery,
            predictionsFile: path.relative(PROJECT_ROOT, workerOutput)
        });
        const label = variant.dimensions ? `${variant.name}@${variant.dimensions}` : variant.name;
        console.log(`${label}: MRR=${modelResults.at(-1).metrics.mrr.toFixed(3)}, nDCG@5=${modelResults.at(-1).metrics["ndcg@5"].toFixed(3)}`);
    }

    const report = {
        version: 1,
        generatedAt: new Date().toISOString(),
        projectRoot: PROJECT_ROOT,
        queriesFile: path.relative(PROJECT_ROOT, queriesPath),
        queryCount: queries.length,
        cutoffs,
        models: modelResults
    };
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, JSON.stringify(report, null, 2));
    console.log(`Report written to ${outputPath}`);
}

if (process.argv.includes("--worker")) {
    runWorker().catch((err) => {
        console.error(`[Benchmark] ${err.message}`);
        process.exitCode = 1;
    });
} else {
    runBenchmark().catch((err) => {
        console.error(`[Benchmark] ${err.message}`);
        process.exitCode = 1;
    });
}
