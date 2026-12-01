import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ListResourcesRequestSchema,
    ListResourceTemplatesRequestSchema,
    ReadResourceRequestSchema,
    ListPromptsRequestSchema,
    GetPromptRequestSchema,
    CompleteRequestSchema,
    SetLevelRequestSchema,
    SubscribeRequestSchema,
    UnsubscribeRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import crypto from "crypto";
import {
    ZVecCreateAndOpen,
    ZVecOpen,
    ZVecCollectionSchema,
    ZVecDataType,
    ZVecIndexType,
    ZVecMetricType
} from "@zvec/zvec";

import chokidar from "chokidar";
import fs from "fs";
import path from "path";
import { pipeline, env } from '@huggingface/transformers';
import { execSync } from "child_process";

// Fully disable logs and progress bars in stdout/stderr for MCP safety
if (env.backends && env.backends.onnx) {
    env.backends.onnx.logLevel = 'error';
}

// ─── CONFIGURATION ──────────────────────────────────────────────────────────

const PROJECT_ROOT = path.resolve(process.env.PROJECT_ROOT || process.cwd());
const DB_FILE = path.resolve(process.env.ZVEC_DB_FILE || path.join(PROJECT_ROOT, ".zvec", "knowledge.db"));
const INDEX_MANIFEST_FILE = path.join(path.dirname(DB_FILE), "index-manifest.json");
const INDEX_MANIFEST_VERSION = 1;
const CHUNK_SIZE = 1000;
const CHUNK_OVERLAP = 200;

const HOME_DIR = process.env.HOME || process.env.USERPROFILE;
const MODELS_CACHE = path.join(HOME_DIR, ".cache", "huggingface", "transformers");
env.localModelPath = MODELS_CACHE;
env.cacheDir = MODELS_CACHE;
env.allowRemoteModels = true;

const EMBEDDING_MODEL = process.env.ZVEC_EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
const INDEX_EMBEDDING_BATCH_SIZE = Number(process.env.ZVEC_INDEX_EMBEDDING_BATCH_SIZE ?? 1);
if (!Number.isInteger(INDEX_EMBEDDING_BATCH_SIZE) || INDEX_EMBEDDING_BATCH_SIZE < 1 || INDEX_EMBEDDING_BATCH_SIZE > 16) {
    throw new Error("ZVEC_INDEX_EMBEDDING_BATCH_SIZE must be an integer from 1 to 16.");
}
const EMBEDDING_DIMENSIONS = Number.parseInt(process.env.ZVEC_EMBEDDING_DIMENSIONS || "384", 10);
if (!Number.isInteger(EMBEDDING_DIMENSIONS) || EMBEDDING_DIMENSIONS <= 0) {
    throw new Error("ZVEC_EMBEDDING_DIMENSIONS must be a positive integer.");
}

// --- Auto-detect project type and configure extensions ---

const EXTENSION_PRESETS = {
    js:    [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs"],
    python: [".py", ".pyi", ".pyx"],
    go:    [".go"],
    rust:  [".rs"],
    java:  [".java", ".kt", ".kts"],
    ruby:  [".rb", ".rake", ".erb"],
    php:   [".php"],
    c:     [".c", ".h", ".cpp", ".hpp", ".cc", ".cxx"],
    swift: [".swift"],
    scala: [".scala", ".sc"],
    erlang: [".erl", ".hrl"],
    dotnet: [".cs", ".fs", ".vb"],
};

const DEFAULT_IGNORED_DIRS = [
    "node_modules", ".git", ".zvec", "dist", "build", ".gradle",
    ".cache", ".next", ".turbo", ".vscode", ".idea", "__pycache__",
    ".venv", "venv", "target", "vendor", ".dart_tool", "Pods"
];

const DEFAULT_EXCLUDED_FILE_NAMES = new Set([
    "package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock",
    "tsconfig.json", "tsconfig.app.json", "tsconfig.node.json",
    "eslint.config.js", "eslint.config.cjs", "eslint.config.mjs",
    "vite.config.js", "vite.config.ts", "vitest.config.js", "vitest.config.ts",
    "babel.config.js", "next.config.js", "tailwind.config.js",
    "postcss.config.js", "jest.config.js", "init-options.json",
    "Cargo.toml", "Cargo.lock", "go.mod", "go.sum",
    "pom.xml", "build.gradle", "build.gradle.kts",
    "Gemfile", "Gemfile.lock", "composer.json", "composer.lock",
    "requirements.txt", "pyproject.toml", "setup.py", "setup.cfg",
    "Makefile", "CMakeLists.txt", "Dockerfile", "docker-compose.yml",
    ".env", ".env.local", ".env.example"
]);

function detectProjectExtensions(root) {
    const detectors = [
        { file: "package.json",    exts: EXTENSION_PRESETS.js },
        { file: "pyproject.toml",  exts: EXTENSION_PRESETS.python },
        { file: "setup.py",        exts: EXTENSION_PRESETS.python },
        { file: "go.mod",          exts: EXTENSION_PRESETS.go },
        { file: "Cargo.toml",      exts: EXTENSION_PRESETS.rust },
        { file: "pom.xml",         exts: EXTENSION_PRESETS.java },
        { file: "build.gradle",    exts: EXTENSION_PRESETS.java },
        { file: "Gemfile",         exts: EXTENSION_PRESETS.ruby },
        { file: "composer.json",   exts: EXTENSION_PRESETS.php },
        { file: "Package.swift",   exts: EXTENSION_PRESETS.swift },
        { file: "build.sbt",       exts: EXTENSION_PRESETS.scala },
    ];

    for (const { file, exts } of detectors) {
        if (fs.existsSync(path.join(root, file))) return exts;
    }

    try {
        const entries = fs.readdirSync(root, { withFileTypes: true });
        const extCounts = {};
        for (const e of entries) {
            if (!e.isFile()) continue;
            const ext = path.extname(e.name).toLowerCase();
            if (ext) extCounts[ext] = (extCounts[ext] || 0) + 1;
        }
        const sorted = Object.entries(extCounts).sort((a, b) => b[1] - a[1]);
        if (sorted.length > 0 && sorted[0][1] >= 2) return Object.values(EXTENSION_PRESETS).flat();
    } catch {}

    return Object.values(EXTENSION_PRESETS).flat();
}

function parseEnvList(value, fallback) {
    if (!value || typeof value !== "string") return fallback;
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : fallback;
    } catch {
        return value.split(",").map(s => s.trim()).filter(Boolean);
    }
}

const ALLOWED_EXTENSIONS = (() => {
    const envVal = process.env.ZVEC_EXTENSIONS;
    if (envVal) return parseEnvList(envVal, []);
    return detectProjectExtensions(PROJECT_ROOT);
})();

const IGNORED_DIRS = (() => {
    const envVal = process.env.ZVEC_IGNORE_DIRS;
    if (envVal) return parseEnvList(envVal, DEFAULT_IGNORED_DIRS);
    return DEFAULT_IGNORED_DIRS;
})();

const EXCLUDED_FILE_NAMES = (() => {
    const envVal = process.env.ZVEC_EXCLUDE_FILES;
    if (envVal) return new Set(parseEnvList(envVal, [...DEFAULT_EXCLUDED_FILE_NAMES]).map(name => name.toLowerCase()));
    return DEFAULT_EXCLUDED_FILE_NAMES;
})();

const schema = new ZVecCollectionSchema({
    name: "project_code",
    fields: [
        { name: "text_content", dataType: ZVecDataType.STRING },
        { name: "file_path", dataType: ZVecDataType.STRING },
        { name: "language", dataType: ZVecDataType.STRING }
    ],
    vectors: [
        {
            name: "code_embedding",
            dataType: ZVecDataType.VECTOR_FP32,
            dimension: EMBEDDING_DIMENSIONS,
            indexParams: {
                indexType: ZVecIndexType.HNSW,
                metricType: ZVecMetricType.COSINE
            }
        }
    ]
});

let collection = null;
let initializationPromise = null;
let initializationStarted = false;
let initializationState = "idle";
let initializationMessage = "Knowledge base is not initialized yet.";
let processHandlersRegistered = false;
let totalIndexedFiles = 0;
let serverTransport = null;
let watcherReady = false;
let fileWatcher = null;
let watcherError = null;
let shuttingDown = false;
const searchMetrics = {
    count: 0,
    emptyCount: 0,
    errorCount: 0,
    totalDurationMs: 0,
    maxDurationMs: 0
};
const indexMetrics = {
    filesUpdated: 0,
    filesRemoved: 0,
    filesFailed: 0,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastError: null
};
let indexManifest = null;
let indexQueue = Promise.resolve();
const pendingFileTimers = new Map();
let indexNeedsRebuild = false;

function registerProcessHandlers() {
    if (processHandlersRegistered) return;
    processHandlersRegistered = true;

    process.on('uncaughtException', (err) => {
        console.error("[Zvec Critical Error]", err);
        process.exit(1);
    });

    process.on('unhandledRejection', (reason) => {
        console.error("[Zvec Critical Rejection]", reason);
        process.exit(1);
    });
}

function beginInitialization(initializer) {
    initializationStarted = true;
    initializationState = "initializing";
    initializationMessage = "Knowledge base is still initializing. Please retry shortly.";
    initializationPromise = Promise.resolve()
        .then(() => initializer())
        .then((result) => {
            initializationState = result?.ok === false ? "ready_with_errors" : "ready";
            initializationMessage = result?.ok === false
                ? `Knowledge base reconciliation needs attention${result.filesFailed > 0 ? ` (${result.filesFailed} file error(s))` : ""}.`
                : "Knowledge base ready.";
            return result;
        })
        .catch((err) => {
            initializationState = "failed";
            initializationMessage = `Knowledge base initialization failed: ${err.message}`;
            initializationStarted = false;
            initializationPromise = null;
            throw err;
        });

    return initializationPromise;
}

async function runInitializationOnce(initializer) {
    if (!initializationStarted) {
        return beginInitialization(initializer);
    }

    return initializationPromise;
}

async function rerunInitialization(initializer) {
    if (initializationState === "initializing" && initializationPromise) {
        return initializationPromise;
    }

    return beginInitialization(initializer);
}

function removeBrokenCollectionStorage() {
    if (!fs.existsSync(DB_FILE)) return;

    const stats = fs.statSync(DB_FILE);
    if (stats.isDirectory()) {
        const lockPath = path.join(DB_FILE, "LOCK");
        if (fs.existsSync(lockPath)) {
            fs.rmSync(lockPath, { force: true });
            console.error("[Zvec Bridge] Removed outdated database lock:", lockPath);
        }
        fs.rmSync(DB_FILE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        console.error("[Zvec Bridge] Database storage removed for recreation:", DB_FILE);
    } else if (stats.isFile()) {
        fs.rmSync(DB_FILE, { force: true });
        console.error("[Zvec Bridge] Damaged database file removed for recreation:", DB_FILE);
    }
}

function ensureCollection() {
    if (collection) return collection;

    try {
        collection = fs.existsSync(DB_FILE)
            ? ZVecOpen(DB_FILE)
            : ZVecCreateAndOpen(DB_FILE, schema);
        return collection;
    } catch (err) {
        throw new Error(`Could not open or create database at ${DB_FILE}. Existing storage was preserved. Check for another process or restore the database. ${err.message}`, { cause: err });
    }
}

let extractor = null;
let extractorPromise = null;

async function withTimeout(operation, timeoutMs, label) {
    if (timeoutMs <= 0) return operation;
    let timer;
    try {
        return await Promise.race([
            operation,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function getEmbedding(text, timeoutMs = 15000) {
    try {
        if (!extractor) {
            // Share the first model load, including the download, across callers.
            extractorPromise ??= withTimeout(
                pipeline('feature-extraction', EMBEDDING_MODEL, { progress_callback: () => {} }),
                120000,
                "Embedding model load"
            ).then((model) => {
                extractor = model;
            }).finally(() => {
                extractorPromise = null;
            });
            await extractorPromise;
        }
        const output = await withTimeout(extractor(text, { pooling: 'mean', normalize: true }), timeoutMs, "Embedding");
        return output.data;
    } catch (err) {
        console.error("[Zvec Bridge] Error calculating vector:", err);
        throw err;
    }
}

function chunkText(text, size = 1000, overlap = 200) {
    if (text.length <= size) return [text];
    const chunks = [];
    let offset = 0;
    while (offset < text.length) {
        chunks.push(text.substring(offset, offset + size));
        offset += (size - overlap);
        if (size <= overlap) break; // Prevent infinite loop if overlap is too large
    }
    return chunks;
}

function isExistingDirectory(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return false;

    try {
        return fs.statSync(filePath).isDirectory();
    } catch {
        return false;
    }
}

function isSupportedFile(filePath) {
    if (!filePath || shouldIgnorePath(filePath) || isExistingDirectory(filePath)) return false;

    const normalizedPath = filePath.toLowerCase();
    const baseName = path.basename(filePath).toLowerCase();
    const ext = path.extname(filePath).toLowerCase();

    if (!ALLOWED_EXTENSIONS.includes(ext)) return false;
    if (EXCLUDED_FILE_NAMES.has(baseName)) return false;
    if (/^\.env(?:\.|$)/i.test(baseName) || /^(?:credentials?|secrets?)(?:\.|$)/i.test(baseName)) return false;
    if (/\.(?:pem|key|p12|pfx|keystore)$/i.test(baseName)) return false;
    if (/\.d\.ts$/i.test(normalizedPath)) return false;
    if (/(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json|tsconfig\.app\.json|tsconfig\.node\.json|eslint\.config\.(js|cjs|mjs)|vite\.config\.(js|ts)|vitest\.config\.(js|ts)|babel\.config\.js|next\.config\.(js|mjs|ts)|tailwind\.config\.(js|cjs|mjs|ts)|postcss\.config\.(js|cjs|mjs|ts)|jest\.config\.(js|ts)|init-options\.json)$/i.test(normalizedPath)) {
        return false;
    }

    return true;
}

function shouldIgnorePath(filePath) {
    if (!filePath) return true;

    const relative = path.relative(PROJECT_ROOT, path.resolve(filePath));
    const inProject = relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    const normalized = (inProject ? `/${relative}` : filePath).split(path.sep).join("/");
    const isIgnoredDir = IGNORED_DIRS.some((dir) => normalized.includes(`/${dir}/`) || normalized.endsWith(`/${dir}`));
    if (isIgnoredDir) return true;

    if (isExistingDirectory(filePath)) return false;

    const ext = path.extname(filePath).toLowerCase();
    if (!ext) return false;

    return !ALLOWED_EXTENSIONS.includes(ext);
}

// Resolve both the requested path and its target, so symlinks cannot escape
// the project or bypass the source-file exclusions.
async function resolveProjectSource(filePath) {
    const fullPath = path.resolve(PROJECT_ROOT, filePath);
    const within = (root, candidate) => {
        const relative = path.relative(root, candidate);
        return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    if (!within(PROJECT_ROOT, fullPath) || !isSupportedFile(fullPath)) {
        throw new Error("Path must be a supported source file inside the project root.");
    }
    const [realRoot, realPath] = await Promise.all([
        fs.promises.realpath(PROJECT_ROOT),
        fs.promises.realpath(fullPath)
    ]);
    if (!within(realRoot, realPath) || !isSupportedFile(realPath)) {
        throw new Error("Resolved path must be a supported source file inside the project root.");
    }
    const stats = await fs.promises.stat(realPath);
    if (!stats.isFile()) throw new Error("Path must refer to a regular file.");
    return fullPath;
}

function escapeFilterValue(value) {
    return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function isLikelyGenericFile(filePath, textContent = "") {
    const normalizedPath = (filePath || "").toLowerCase();
    const normalizedText = (textContent || "").toLowerCase();

    const genericTokens = [
        "/app.tsx", "/app.jsx", "/main.tsx", "/main.jsx", "/index.tsx", "/index.jsx",
        "app shell", "main screen", "bootstrap", "entry point", "initializes the app"
    ];

    if (genericTokens.some((token) => normalizedPath.includes(token) || normalizedText.includes(token))) {
        return true;
    }

    return false;
}

function buildExplanation(query, filePath, textContent, score) {
    const normalizedQuery = String(query || "").toLowerCase();
    const normalizedPath = String(filePath || "").toLowerCase();
    const normalizedText = String(textContent || "").toLowerCase();
    const queryTokens = normalizedQuery.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);

    const matchedTokens = queryTokens.filter((token) => token.length >= 3 && (normalizedPath.includes(token) || normalizedText.includes(token)));
    const domainHints = ["procedural", "generator", "generate", "seed", "world", "system", "planner", "engine"].filter((token) => normalizedPath.includes(token) || normalizedText.includes(token));

    let explanation = "Contains relevant code and matches the request topic.";
    if (matchedTokens.length > 0) {
        explanation = `Contains query keywords: ${matchedTokens.slice(0, 4).join(", ")}.`;
    }
    if (domainHints.length > 0) {
        explanation += ` There are also signs of domain logic: ${domainHints.slice(0, 4).join(", ")}.`;
    }
    if (score > 0) {
        explanation += ` Relevance score: ${score}.`;
    }

    return explanation;
}

function rankSearchResults(query, results, excludePaths = [], includePaths = []) {
    const normalizedQuery = String(query || "").toLowerCase();
    const queryTokens = normalizedQuery.split(/[^\p{L}\p{N}_]+/u).filter(Boolean);

    const excludes = (Array.isArray(excludePaths) ? excludePaths : []).map(p => p.toLowerCase());
    const includes = (Array.isArray(includePaths) ? includePaths : []).map(p => p.toLowerCase());

    return results
        .map((res) => {
            const filePath = res.fields?.file_path || "";
            const textContent = res.fields?.text_content || "";
            const combined = `${filePath}\n${textContent}`.toLowerCase();

            let score = 0;
            if (queryTokens.length === 0) return { ...res, score: 0 };

            for (const token of queryTokens) {
                if (token.length < 3) continue;
                if (combined.includes(token)) score += 3;
            }

            const pathBoost = ["procedural", "generator", "generate", "seed", "world", "system", "planner", "engine"].filter((token) => combined.includes(token));
            score += pathBoost.length * 2;

            if (isLikelyGenericFile(filePath, textContent)) score -= 5;
            if (filePath.includes("src/") || filePath.includes("lib/")) score += 1;
            if (combined.includes("function") || combined.includes("class") || combined.includes("export")) score += 1;

            return {
                ...res,
                score,
                explanation: buildExplanation(query, filePath, textContent, score)
            };
        })
        .filter((res) => {
            const filePath = res.fields?.file_path || "";
            const textContent = res.fields?.text_content || "";
            if (!isSupportedFile(filePath)) return false;
            if (isLikelyGenericFile(filePath, textContent)) return false;

            const normalizedFilePath = filePath.toLowerCase();
            if (excludes.some(ex => normalizedFilePath.includes(ex))) {
                return false;
            }
            if (includes.length > 0 && !includes.some(inc => normalizedFilePath.includes(inc))) {
                return false;
            }

            return true;
        })
        .sort((a, b) => b.score - a.score);
}

function checkZvecStatus(status, action) {
    if (!status?.ok) throw new Error(`${action} failed: ${status?.message || status?.code || "unknown Zvec error"}`);
}

function emptyIndexManifest() {
    return {
        version: INDEX_MANIFEST_VERSION,
        projectRoot: PROJECT_ROOT,
        embeddingModel: EMBEDDING_MODEL,
        embeddingDimensions: EMBEDDING_DIMENSIONS,
        chunkSize: CHUNK_SIZE,
        chunkOverlap: CHUNK_OVERLAP,
        files: {},
        lastReconciledAt: null
    };
}

async function readIndexManifest() {
    try {
        const parsed = JSON.parse(await fs.promises.readFile(INDEX_MANIFEST_FILE, "utf-8"));
        return parsed.version === INDEX_MANIFEST_VERSION && parsed.files && typeof parsed.files === "object"
            ? parsed
            : null;
    } catch {
        return null;
    }
}

async function saveIndexManifest() {
    const directory = path.dirname(INDEX_MANIFEST_FILE);
    await fs.promises.mkdir(directory, { recursive: true });
    const tempFile = `${INDEX_MANIFEST_FILE}.${process.pid}.tmp`;
    await fs.promises.writeFile(tempFile, JSON.stringify(indexManifest, null, 2));
    await fs.promises.rename(tempFile, INDEX_MANIFEST_FILE);
}

function enqueueIndexOperation(operation) {
    const result = indexQueue.then(operation, operation);
    indexQueue = result.catch(() => {});
    return result;
}

async function removeFileFromIndexNow(filePath) {
    const resolvedPath = path.resolve(filePath);
    const relativePath = path.relative(PROJECT_ROOT, resolvedPath).split(path.sep).join("/");
    indexMetrics.lastStartedAt = new Date().toISOString();
    try {
        checkZvecStatus(ensureCollection().deleteByFilterSync(`file_path = "${escapeFilterValue(resolvedPath)}"`), "Delete file");
        if (indexManifest?.files[relativePath]) {
            delete indexManifest.files[relativePath];
            totalIndexedFiles = Object.keys(indexManifest.files).length;
            indexMetrics.filesRemoved++;
            await saveIndexManifest();
        }
        indexMetrics.lastCompletedAt = new Date().toISOString();
        indexMetrics.lastError = null;
        return { ok: true };
    } catch (err) {
        indexMetrics.filesFailed++;
        indexMetrics.lastError = err.message;
        console.error(`[Zvec Bridge] Error deleting ${resolvedPath} from index:`, err.message);
        return { ok: false, error: err.message };
    }
}

function removeFileFromIndex(filePath) {
    return enqueueIndexOperation(() => removeFileFromIndexNow(filePath));
}

async function indexFileNow(filePath, { force = false } = {}) {
    const resolvedPath = path.resolve(filePath);
    const relativePath = path.relative(PROJECT_ROOT, resolvedPath).split(path.sep).join("/");
    indexMetrics.lastStartedAt = new Date().toISOString();
    try {
        if (indexNeedsRebuild) {
            throw new Error("Index integrity is uncertain; run initialize_project_knowledge to rebuild it.");
        }
        if (!isSupportedFile(resolvedPath)) return removeFileFromIndexNow(resolvedPath);

        let content;
        try {
            await resolveProjectSource(resolvedPath);
            content = await fs.promises.readFile(resolvedPath, "utf-8");
        } catch (err) {
            if (err.code === "ENOENT") return removeFileFromIndexNow(resolvedPath);
            throw err;
        }

        const contentHash = crypto.createHash("sha256").update(content).digest("hex");
        const priorEntry = indexManifest?.files[relativePath];
        if (!force && priorEntry?.hash === contentHash) return { ok: true, skipped: true };

        const chunks = content.trim() ? chunkText(content, CHUNK_SIZE, CHUNK_OVERLAP) : [];
        const vectors = [];
        for (let offset = 0; offset < chunks.length; offset += INDEX_EMBEDDING_BATCH_SIZE) {
            if (shuttingDown) throw new Error("Indexing interrupted by shutdown.");
            const batch = chunks.slice(offset, offset + INDEX_EMBEDDING_BATCH_SIZE);
            const data = await getEmbedding(batch.length === 1 ? batch[0] : batch);
            const dimensions = data.length / batch.length;
            if (dimensions !== EMBEDDING_DIMENSIONS) {
                throw new Error(`Embedding model returned ${dimensions} dimensions; expected ${EMBEDDING_DIMENSIONS}. Set ZVEC_EMBEDDING_DIMENSIONS to match the model.`);
            }
            for (let i = 0; i < data.length; i += dimensions) {
                vectors.push(Array.from(data.subarray(i, i + dimensions)));
            }
        }

        if (shuttingDown) throw new Error("Indexing interrupted by shutdown.");
        const col = ensureCollection();
        // Keep the previous file indexed until every new chunk has embedded successfully.
        indexManifest.pendingFile = relativePath;
        await saveIndexManifest();
        checkZvecStatus(col.deleteByFilterSync(`file_path = "${escapeFilterValue(resolvedPath)}"`), "Replace file");
        const ext = path.extname(resolvedPath).replace(".", "").toLowerCase() || "txt";
        for (let i = 0; i < chunks.length; i++) {
            const safeId = crypto.createHash("md5").update(`${relativePath}_${i}`).digest("hex");
            checkZvecStatus(col.upsertSync({
                id: safeId,
                vectors: { code_embedding: vectors[i] },
                fields: { text_content: chunks[i], file_path: resolvedPath, language: ext }
            }), "Insert chunk");
        }

        if (chunks.length > 0) {
            indexManifest.files[relativePath] = {
                hash: contentHash,
                chunks: chunks.length,
                indexedAt: new Date().toISOString()
            };
        } else {
            if (indexManifest.files[relativePath]) indexMetrics.filesRemoved++;
            delete indexManifest.files[relativePath];
        }
        delete indexManifest.pendingFile;
        totalIndexedFiles = Object.keys(indexManifest.files).length;
        indexMetrics.filesUpdated++;
        await saveIndexManifest();
        indexMetrics.lastCompletedAt = new Date().toISOString();
        indexMetrics.lastError = null;
        return { ok: true, chunks: chunks.length };
    } catch (err) {
        indexMetrics.filesFailed++;
        indexMetrics.lastError = err.message;
        if (indexManifest?.pendingFile) indexNeedsRebuild = true;
        console.error(`[Zvec Bridge] Error indexing ${resolvedPath}:`, err.message);
        return { ok: false, error: err.message };
    }
}

function indexFile(filePath, options = {}) {
    return enqueueIndexOperation(() => indexFileNow(filePath, options));
}

async function collectProjectFiles() {
    const files = [];
    const walk = async (dirPath) => {
        const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
        for (const entry of entries) {
            const entryPath = path.join(dirPath, entry.name);
            if (shouldIgnorePath(entryPath)) continue;
            if (entry.isDirectory()) await walk(entryPath);
            else if (entry.isFile() && isSupportedFile(entryPath)) files.push(entryPath);
        }
    };
    await walk(PROJECT_ROOT);
    return files;
}

async function initializeKnowledgeBaseNow(forceRebuild = false) {
    let col = ensureCollection();
    let currentDocCount = col.stats?.docCount ?? 0;
    const failuresBefore = indexMetrics.filesFailed;
    const existingManifest = await readIndexManifest();
    const dimensionsChanged = existingManifest?.embeddingDimensions !== undefined
        && existingManifest.embeddingDimensions !== EMBEDDING_DIMENSIONS;
    if (dimensionsChanged && !forceRebuild) {
        throw new Error("Embedding dimensions changed. Existing database was preserved; request force_rebuild to recreate it.");
    }
    if (dimensionsChanged) {
        if (typeof col.closeSync === "function") col.closeSync();
        collection = null;
        removeBrokenCollectionStorage();
        col = ensureCollection();
        currentDocCount = col.stats?.docCount ?? 0;
    }
    const manifestCompatible = existingManifest
        && existingManifest.projectRoot === PROJECT_ROOT
        && existingManifest.embeddingModel === EMBEDDING_MODEL
        && existingManifest.embeddingDimensions === EMBEDDING_DIMENSIONS
        && existingManifest.chunkSize === CHUNK_SIZE
        && existingManifest.chunkOverlap === CHUNK_OVERLAP;
    const expectedDocuments = Object.values(existingManifest?.files || {}).reduce(
        (sum, entry) => sum + (Number.isInteger(entry.chunks) ? entry.chunks : 0), 0
    );
    if (!forceRebuild && manifestCompatible && !existingManifest.pendingFile && currentDocCount !== expectedDocuments) {
        indexNeedsRebuild = true;
        throw new Error(`Index has ${currentDocCount} documents but the manifest expects ${expectedDocuments}. Existing data was preserved; request force_rebuild to reconcile.`);
    }
    const needsFullRebuild = forceRebuild
        || !manifestCompatible
        || Boolean(existingManifest?.pendingFile)
        || (currentDocCount === 0 && Object.keys(existingManifest?.files || {}).length > 0);

    indexManifest = manifestCompatible ? existingManifest : emptyIndexManifest();
    if (needsFullRebuild) {
        checkZvecStatus(col.deleteByFilterSync('file_path != ""'), "Clear index");
        indexManifest = emptyIndexManifest();
        indexNeedsRebuild = false;
        totalIndexedFiles = 0;
        await saveIndexManifest();
        if (!forceRebuild && currentDocCount > 0) {
            console.error("[Zvec Bridge] Rebuilding the existing index to create or migrate its file manifest.");
        }
    }

    indexMetrics.lastStartedAt = new Date().toISOString();
    console.error("[Zvec Bridge] Reconciling project files with the index...");
    const projectFiles = await collectProjectFiles();
    totalIndexedFiles = Object.keys(indexManifest.files).length;
    const currentPaths = new Set(projectFiles.map((file) => path.relative(PROJECT_ROOT, file).split(path.sep).join("/")));

    for (const filePath of projectFiles) {
        if (shuttingDown) break;
        const result = await indexFileNow(filePath);
        if (!result.ok) continue;
    }
    if (shuttingDown) throw new Error("Reconciliation interrupted by shutdown.");

    for (const relativePath of Object.keys(indexManifest.files)) {
        if (!currentPaths.has(relativePath)) {
            await removeFileFromIndexNow(path.join(PROJECT_ROOT, relativePath));
        }
    }

    totalIndexedFiles = Object.keys(indexManifest.files).length;
    const filesFailed = indexMetrics.filesFailed - failuresBefore;
    if (filesFailed === 0 && !indexNeedsRebuild) {
        indexManifest.lastReconciledAt = new Date().toISOString();
    }
    await saveIndexManifest();
    indexMetrics.lastCompletedAt = new Date().toISOString();
    const result = {
        ok: filesFailed === 0 && !indexNeedsRebuild,
        dbFile: DB_FILE,
        projectRoot: PROJECT_ROOT,
        filesIndexed: totalIndexedFiles,
        filesFailed
    };
    console.error(`[Zvec Bridge] Reconciliation completed. Indexed files: ${totalIndexedFiles}; failures: ${indexMetrics.filesFailed}.`);
    return result;
}

function initializeKnowledgeBase(forceRebuild = false) {
    return enqueueIndexOperation(() => initializeKnowledgeBaseNow(forceRebuild));
}

async function ensureKnowledgeReady(options = {}) {
    const { waitForCompletion = false, timeoutMs = 0 } = options;

    ensureCollection();
    const shouldStartInitialization = !initializationStarted;

    if (shouldStartInitialization) {
        const initPromise = runInitializationOnce(() => initializeKnowledgeBase(false));
        if (!waitForCompletion) {
            initPromise.catch((err) => console.error("[Zvec Bridge] Error reconciling project index:", err.message));
        }
    }

    if (!waitForCompletion) {
        return {
            ready: (initializationState === "ready" || initializationState === "ready_with_errors") && !indexNeedsRebuild,
            status: initializationState,
            message: initializationMessage
        };
    }

    if (initializationPromise && timeoutMs > 0) {
        let timeoutId;
        const timeoutPromise = new Promise((resolve) => {
            timeoutId = setTimeout(() => resolve({ ready: false, status: "initializing", message: initializationMessage }), timeoutMs);
        });
        const result = await Promise.race([
            initializationPromise
                .then(() => ({
                    ready: (initializationState === "ready" || initializationState === "ready_with_errors") && !indexNeedsRebuild,
                    status: initializationState,
                    message: initializationMessage
                }))
                .catch(() => ({ ready: false, status: "failed", message: initializationMessage })),
            timeoutPromise
        ]);
        clearTimeout(timeoutId);
        return result;
    }

    if (initializationPromise) {
        try {
            await initializationPromise;
        } catch (err) {
            console.error("[Zvec Bridge] Error initializing knowledge base:", err.message);
            return { ready: false, status: "failed", message: initializationMessage };
        }
    }

    return {
        ready: (initializationState === "ready" || initializationState === "ready_with_errors") && !indexNeedsRebuild,
        status: initializationState,
        message: initializationMessage
    };
}

function startWatcher() {
    if (fileWatcher) return fileWatcher;
    fileWatcher = chokidar.watch(PROJECT_ROOT, {
        ignored: (p) => shouldIgnorePath(p),
        persistent: true,
        followSymlinks: false,
        ignoreInitial: true,
        awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 }
    });

    async function notifyResourceChanged(filePath) {
        const relativePath = path.relative(PROJECT_ROOT, filePath);
        if (!serverTransport) return;
        for (const uri of [`zvec://file/${relativePath}`, "zvec://knowledge/status"]) {
            if (!subscribedResources.has(uri)) continue;
            try {
                await serverTransport.send({
                    method: "notifications/resources/updated",
                    params: { uri }
                });
            } catch (err) {
                console.error("[Zvec Bridge] Failed to send resource notification:", err.message);
            }
        }
    }

    const scheduleIndex = (filePath) => {
        if (!isSupportedFile(filePath)) return;
        const priorTimer = pendingFileTimers.get(filePath);
        if (priorTimer) clearTimeout(priorTimer);
        pendingFileTimers.set(filePath, setTimeout(() => {
            pendingFileTimers.delete(filePath);
            indexFile(filePath).then((result) => {
                if (result.ok) return notifyResourceChanged(filePath);
            }).catch((err) => {
                console.error(`[Zvec Bridge] Watcher failed to index ${filePath}:`, err.message);
            });
        }, 200));
    };
    const scheduleRemoval = (filePath) => {
        const priorTimer = pendingFileTimers.get(filePath);
        if (priorTimer) clearTimeout(priorTimer);
        pendingFileTimers.delete(filePath);
        removeFileFromIndex(filePath).then(() => notifyResourceChanged(filePath));
    };

    fileWatcher
        .on("ready", () => { watcherReady = true; })
        .on("add", scheduleIndex)
        .on("change", scheduleIndex)
        .on("unlink", scheduleRemoval)
        .on("error", (err) => {
            watcherError = err.message;
            indexMetrics.lastError = err.message;
            console.error("[Zvec Bridge] File watcher error:", err.message);
        });
    return fileWatcher;
}

function getProjectInfo() {
    const info = {
        name: path.basename(PROJECT_ROOT),
        root: PROJECT_ROOT,
        dbFile: DB_FILE,
        embeddingModel: EMBEDDING_MODEL,
        embeddingDimensions: EMBEDDING_DIMENSIONS,
        allowedExtensions: ALLOWED_EXTENSIONS,
        ignoredDirs: IGNORED_DIRS,
        excludedFileCount: EXCLUDED_FILE_NAMES.size,
    };
    const detectors = [
        { file: "package.json",     type: "Node.js/JavaScript" },
        { file: "pyproject.toml",   type: "Python" },
        { file: "setup.py",         type: "Python" },
        { file: "go.mod",           type: "Go" },
        { file: "Cargo.toml",       type: "Rust" },
        { file: "pom.xml",          type: "Java (Maven)" },
        { file: "build.gradle",     type: "Java (Gradle)" },
        { file: "build.gradle.kts", type: "Kotlin" },
        { file: "Gemfile",          type: "Ruby" },
        { file: "composer.json",    type: "PHP" },
        { file: "Package.swift",    type: "Swift" },
        { file: "build.sbt",        type: "Scala" },
    ];
    for (const { file, type } of detectors) {
        if (fs.existsSync(path.join(PROJECT_ROOT, file))) { info.projectType = type; break; }
    }
    if (!info.projectType) {
        try {
            const entries = fs.readdirSync(PROJECT_ROOT, { withFileTypes: true });
            const extCounts = {};
            for (const e of entries) {
                if (!e.isFile()) continue;
                const ext = path.extname(e.name).toLowerCase();
                if (ext) extCounts[ext] = (extCounts[ext] || 0) + 1;
            }
            const sorted = Object.entries(extCounts).sort((a, b) => b[1] - a[1]);
            if (sorted.length > 0) {
                const topExt = sorted[0][0];
                const knownMap = { ".js": "JavaScript/Node.js", ".ts": "TypeScript/Node.js", ".py": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java", ".rb": "Ruby", ".php": "PHP", ".cs": ".NET", ".swift": "Swift", ".scala": "Scala" };
                info.projectType = knownMap[topExt] || `Unknown (${topExt})`;
            } else {
                info.projectType = "Unknown";
            }
        } catch { info.projectType = "Unknown"; }
    }
    try {
        const remote = execSync('git remote get-url origin', { cwd: PROJECT_ROOT, encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        info.gitRemote = remote.replace(/(\/\/)[^/@]+@/, '$1');
    } catch {}
    return info;
}

async function searchProjectKnowledge(query, { topK = 15, candidatePool = topK, excludePaths = [], includePaths = [] } = {}) {
    const startedAt = performance.now();
    try {
        if (indexNeedsRebuild) throw new Error("Index integrity is uncertain; rebuild the knowledge base before searching.");
        const queryVector = Array.from(await getEmbedding(query, 15000));
        if (queryVector.length !== EMBEDDING_DIMENSIONS) {
            throw new Error(`Embedding model returned ${queryVector.length} dimensions; expected ${EMBEDDING_DIMENSIONS}.`);
        }

        const response = await ensureCollection().query({
            fieldName: "code_embedding",
            vector: queryVector,
            topk: candidatePool
        });
        let results = [];
        if (Array.isArray(response)) results = response;
        else if (response?.rows) results = response.rows;
        else if (response?.results) results = response.results;
        else if (response?.documents) results = response.documents;
        else console.error("[Zvec Bridge] Unknown query response structure:", JSON.stringify(response));

        const sourceChecks = new Map();
        const allowed = await Promise.all(results.map(async (result) => {
            const filePath = result.fields?.file_path;
            if (!sourceChecks.has(filePath)) {
                sourceChecks.set(filePath, resolveProjectSource(filePath).then(() => true, () => false));
            }
            return await sourceChecks.get(filePath) ? result : null;
        }));
        const ranked = rankSearchResults(query, allowed.filter(Boolean), excludePaths, includePaths).slice(0, topK);
        searchMetrics.lastResultCount = ranked.length;
        if (ranked.length === 0) searchMetrics.emptyCount++;
        return ranked;
    } catch (err) {
        searchMetrics.errorCount++;
        throw err;
    } finally {
        const durationMs = performance.now() - startedAt;
        searchMetrics.count++;
        searchMetrics.totalDurationMs += durationMs;
        searchMetrics.maxDurationMs = Math.max(searchMetrics.maxDurationMs, durationMs);
        searchMetrics.lastSearchAt = new Date().toISOString();
    }
}

function getRuntimeMetrics() {
    return {
        search: {
            ...searchMetrics,
            averageDurationMs: searchMetrics.count === 0
                ? 0
                : Number((searchMetrics.totalDurationMs / searchMetrics.count).toFixed(2))
        },
        indexing: { ...indexMetrics },
        watcherActive: Boolean(fileWatcher) && watcherReady && !watcherError,
        watcherError
    };
}

const server = new Server({
    name: "zvec-project-knowledge",
    version: "2.0.0"
}, {
    capabilities: {
        tools: {},
        resources: { subscribe: true },
        prompts: {},
        completions: {},
        logging: {}
    }
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
        {
            name: "search_project_knowledge",
            description: "Search the indexed project codebase first to find relevant snippets compactly. If it returns no useful results, continue with the harness's normal text-search tools.",
            inputSchema: {
                type: "object",
                properties: {
                    query: { type: "string", description: "Natural-language or keyword query to search the indexed code" },
                    top_k: { type: "integer", minimum: 1, maximum: 100, description: "Maximum returned chunks, default 15" },
                    candidate_pool: { type: "integer", minimum: 1, maximum: 100, description: "Dense candidates before path filtering and reranking, default max(15, top_k)" },
                    exclude_paths: { type: "array", items: { type: "string" }, description: "Path substrings to exclude from results" },
                    include_paths: { type: "array", items: { type: "string" }, description: "Path substrings that must be present in results" }
                },
                required: ["query"]
            }
        },
        {
            name: "initialize_project_knowledge",
            description: "Create or rebuild the Zvec knowledge base index. Call this when the index is missing, stale, or corrupted.",
            inputSchema: {
                type: "object",
                properties: {
                    force_rebuild: { type: "boolean", description: "If true, clear the existing index before re-indexing" }
                }
            }
        },
        {
            name: "index_file",
            description: "Force indexing or updating a specific file in the knowledge base immediately.",
            inputSchema: {
                type: "object",
                properties: {
                    file_path: { type: "string", description: "Relative or absolute path of the file to index" }
                },
                required: ["file_path"]
            }
        },
        {
            name: "get_knowledge_status",
            description: "Get health, statistics, and configuration of the knowledge base (document count, init state, project root, detected extensions).",
            inputSchema: { type: "object", properties: {} }
        }
    ]
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params || {};

    if (name === "search_project_knowledge") {
        const query = args?.query;
        const excludePaths = args?.exclude_paths;
        const includePaths = args?.include_paths;
        const topK = args?.top_k === undefined ? 15 : args.top_k;
        const candidatePool = args?.candidate_pool === undefined ? Math.max(15, topK) : args.candidate_pool;

        if (typeof query !== "string" || !query.trim()) {
            return { content: [{ type: "text", text: "Empty search query." }] };
        }
        if (!Number.isInteger(topK) || !Number.isInteger(candidatePool) || topK < 1 || candidatePool < topK || candidatePool > 100) {
            return { isError: true, content: [{ type: "text", text: "Expected integer limits satisfying 1 <= top_k <= candidate_pool <= 100." }] };
        }

        console.error(`[Zvec Bridge] Searching: "${query}" (exclude: ${JSON.stringify(excludePaths)}, include: ${JSON.stringify(includePaths)})`);

        const readiness = await ensureKnowledgeReady({ waitForCompletion: false });
        if (!readiness.ready) {
            return { content: [{ type: "text", text: readiness.message || "Knowledge base is still initializing. Please retry shortly." }] };
        }

        let ranked;
        try {
            ranked = await searchProjectKnowledge(query, {
                topK,
                candidatePool,
                excludePaths,
                includePaths
            });
        } catch (err) {
            console.error("[Zvec Bridge] Search failed:", err);
            return { isError: true, content: [{ type: "text", text: `Project index search failed: ${err.message}. Continue with the harness's normal text-search tools.` }] };
        }
        const formatted = ranked.map(res => `
---
File: ${res.fields?.file_path || 'Unknown'}
Why selected: ${res.explanation || 'Contains relevant code.'}
Code:
${res.fields?.text_content || ''}
`).join("\n");

        return { content: [{ type: "text", text: formatted || "Nothing found in the Zvec codebase." }] };
    }

    if (name === "initialize_project_knowledge") {
        const forceRebuild = args?.force_rebuild === true;
        const result = await rerunInitialization(() => initializeKnowledgeBase(forceRebuild));
        const errorSummary = result.filesFailed > 0
            ? ` Files with errors: ${result.filesFailed}.`
            : (result.ok === false ? " Index integrity is uncertain; run a forced rebuild." : "");
        return { isError: !result.ok, content: [{ type: "text", text: `Knowledge base reconciled at ${result.dbFile}. Files indexed: ${result.filesIndexed}.${errorSummary}` }] };
    }

    if (name === "index_file") {
        const filePathArg = args?.file_path;
        if (typeof filePathArg !== "string" || !filePathArg.trim()) {
            return { content: [{ type: "text", text: "Empty file_path." }] };
        }
        const fullPath = path.resolve(PROJECT_ROOT, filePathArg);
        try { await resolveProjectSource(fullPath); } catch (err) {
            return { isError: true, content: [{ type: "text", text: `Cannot index file: ${err.message}` }] };
        }
        const readiness = await ensureKnowledgeReady({ waitForCompletion: true });
        if (!readiness.ready) return { content: [{ type: "text", text: readiness.message || "Knowledge base is not ready." }] };
        const result = await indexFile(fullPath, { force: true });
        if (!result.ok) return { isError: true, content: [{ type: "text", text: `Failed to index ${filePathArg}: ${result.error}` }] };
        return { content: [{ type: "text", text: `Successfully indexed: ${filePathArg}` }] };
    }

    if (name === "get_knowledge_status") {
        const col = ensureCollection();
        const stats = col.stats;
        const info = getProjectInfo();
        const statusInfo = {
            ...info,
            docCount: stats?.docCount ?? 0,
            indexCompleteness: stats?.indexCompleteness ?? {},
            initializationState,
            totalIndexedFiles,
            indexLastReconciledAt: indexManifest?.lastReconciledAt ?? null,
            indexNeedsRebuild,
            metrics: getRuntimeMetrics()
        };
        return { content: [{ type: "text", text: JSON.stringify(statusInfo, null, 2) }] };
    }

    throw new Error(`Tool not found: ${name}`);
});

// ── ListResources ───────────────────────────────────────────────────────────

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
        {
            uri: "zvec://project/info",
            name: "Project Information",
            description: "Metadata about the indexed project: root path, detected type, extensions, git remote.",
            mimeType: "application/json"
        },
        {
            uri: "zvec://knowledge/status",
            name: "Knowledge Base Status",
            description: "Current health and statistics of the Zvec knowledge base.",
            mimeType: "application/json"
        }
    ]
}));

// ── ListResourceTemplates ───────────────────────────────────────────────────

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: [
        {
            uriTemplate: "zvec://file/{path}",
            name: "Indexed File Content",
            description: "Read the original content of a file that has been indexed in the knowledge base.",
            mimeType: "text/plain"
        }
    ]
}));

// ── ReadResource ────────────────────────────────────────────────────────────

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;

    if (uri === "zvec://project/info") {
        return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(getProjectInfo(), null, 2) }]
        };
    }

    if (uri === "zvec://knowledge/status") {
        const col = ensureCollection();
        const stats = col.stats;
        const status = {
            dbPath: DB_FILE,
            exists: fs.existsSync(DB_FILE),
            docCount: stats?.docCount ?? 0,
            initializationState,
            totalIndexedFiles,
            indexLastReconciledAt: indexManifest?.lastReconciledAt ?? null,
            indexNeedsRebuild,
            metrics: getRuntimeMetrics()
        };
        return {
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(status, null, 2) }]
        };
    }

    if (uri.startsWith("zvec://file/")) {
        const filePath = decodeURIComponent(uri.slice("zvec://file/".length));
        const fullPath = path.resolve(PROJECT_ROOT, filePath);
        await resolveProjectSource(fullPath);
        const content = await fs.promises.readFile(fullPath, "utf-8");
        return {
            contents: [{ uri, mimeType: "text/plain", text: content }]
        };
    }

    throw new Error(`Unknown resource URI: ${uri}`);
});

// ── ListPrompts ─────────────────────────────────────────────────────────────

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [
        {
            name: "explore_codebase",
            description: "Get an overview of the project structure and key files.",
            arguments: [
                { name: "topic", description: "Specific topic or area to focus on (optional)", required: false }
            ]
        },
        {
            name: "find_similar_code",
            description: "Find code similar to a given snippet or pattern.",
            arguments: [
                { name: "code_snippet", description: "Code pattern or description to find similar implementations for", required: true }
            ]
        },
        {
            name: "explain_file",
            description: "Get detailed information about a specific file and its role in the project.",
            arguments: [
                { name: "file_path", description: "Path to the file to explain", required: true }
            ]
        },
        {
            name: "debug_help",
            description: "Search for error handling patterns, logging, and debugging approaches in the project.",
            arguments: [
                { name: "error_description", description: "Description of the error or issue", required: false }
            ]
        }
    ]
}));

// ── GetPrompt ───────────────────────────────────────────────────────────────

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    if (name === "explore_codebase") {
        const topic = args?.topic || "general structure";
        const readiness = await ensureKnowledgeReady({ waitForCompletion: false });
        if (!readiness.ready) {
            return { messages: [{ role: "user", content: { type: "text", text: `Knowledge base is initializing. Please retry shortly to explore: ${topic}` } }] };
        }
        let results;
        try { results = await searchProjectKnowledge(`project structure ${topic}`, { topK: 5 }); } catch {
            return { messages: [{ role: "user", content: { type: "text", text: "Embedding model still loading. Please retry shortly." } }] };
        }
        const fileList = results.map(r => r.fields?.file_path).filter(Boolean).join("\n");
        return {
            messages: [{
                role: "user",
                content: { type: "text", text: `Explore the project structure focusing on: ${topic}\n\nKey files found:\n${fileList || "No files found yet."}\n\nPlease provide an overview of the project structure and how these files relate to each other.` }
            }]
        };
    }

    if (name === "find_similar_code") {
        const snippet = args?.code_snippet;
        if (!snippet) return { messages: [{ role: "user", content: { type: "text", text: "Please provide a code snippet or description to search for." } }] };
        const readiness = await ensureKnowledgeReady({ waitForCompletion: false });
        if (!readiness.ready) {
            return { messages: [{ role: "user", content: { type: "text", text: "Knowledge base is initializing. Please retry shortly." } }] };
        }
        let ranked;
        try { ranked = await searchProjectKnowledge(snippet, { topK: 10 }); } catch {
            return { messages: [{ role: "user", content: { type: "text", text: "Embedding model still loading. Please retry shortly." } }] };
        }
        const found = ranked.slice(0, 5).map(r => `File: ${r.fields?.file_path}\nCode:\n${r.fields?.text_content}`).join("\n---\n");
        return {
            messages: [{
                role: "user",
                content: { type: "text", text: `Find code similar to:\n${snippet}\n\nResults:\n${found || "No similar code found."}\n\nAnalyze these results and explain how they relate to the provided snippet.` }
            }]
        };
    }

    if (name === "explain_file") {
        const filePath = args?.file_path;
        if (!filePath) return { messages: [{ role: "user", content: { type: "text", text: "Please provide a file path." } }] };
        const fullPath = path.resolve(PROJECT_ROOT, filePath);
        let content = "";
        try {
            await resolveProjectSource(fullPath);
            content = await fs.promises.readFile(fullPath, "utf-8");
        } catch {
            return { messages: [{ role: "user", content: { type: "text", text: `Could not read file: ${filePath}` } }] };
        }
        return {
            messages: [{
                role: "user",
                content: { type: "text", text: `Explain the following file and its role in the project:\n\nFile: ${filePath}\n\n\`\`\`\n${content.slice(0, 8000)}\n\`\`\`` }
            }]
        };
    }

    if (name === "debug_help") {
        const errorDesc = args?.error_description || "general debugging";
        const readiness = await ensureKnowledgeReady({ waitForCompletion: false });
        if (!readiness.ready) {
            return { messages: [{ role: "user", content: { type: "text", text: "Knowledge base is initializing. Please retry shortly." } }] };
        }
        let results;
        try { results = await searchProjectKnowledge(`error handling logging ${errorDesc}`, { topK: 5 }); } catch {
            return { messages: [{ role: "user", content: { type: "text", text: "Embedding model still loading. Please retry shortly." } }] };
        }
        const found = results.map(r => `File: ${r.fields?.file_path}\n${r.fields?.text_content}`).join("\n---\n");
        return {
            messages: [{
                role: "user",
                content: { type: "text", text: `Help debug: ${errorDesc}\n\nRelated error handling code:\n${found || "No relevant patterns found."}\n\nAnalyze these patterns and suggest debugging approaches.` }
            }]
        };
    }

    throw new Error(`Prompt not found: ${name}`);
});

// ── Complete (autocomplete) ─────────────────────────────────────────────────

server.setRequestHandler(CompleteRequestSchema, async (request) => {
    const { ref, argument } = request.params;
    let values = [];

    if (ref.type === "ref/prompt") {
        if (ref.name === "explore_codebase") {
            values = ["general structure", "authentication", "database", "API", "testing", "configuration"];
        } else if (ref.name === "find_similar_code") {
            values = ["error handling", "API routes", "database queries", "authentication", "middleware"];
        } else if (ref.name === "explain_file") {
            const col = ensureCollection();
            const stats = col.stats;
            if (stats?.docCount > 0) {
                try {
                    const results = await searchProjectKnowledge(argument?.value || "", { topK: 10 });
                    values = results.map(r => r.fields?.file_path).filter(Boolean);
                } catch {}
            }
        }
    } else if (ref.type === "ref/resource") {
        if (ref.uri === "zvec://file/{path}") {
            const col = ensureCollection();
            if (col.stats?.docCount > 0) {
                try {
                    const results = await searchProjectKnowledge(argument?.value || "", { topK: 10 });
                    values = results.map(r => r.fields?.file_path).filter(Boolean);
                } catch {}
            }
        }
    }

    const filtered = argument?.value
        ? values.filter(v => v.toLowerCase().startsWith(argument.value.toLowerCase()))
        : values;

    return {
        completion: { values: filtered.slice(0, 10), hasMore: filtered.length > 10 }
    };
});

// ── SetLevel (logging) ──────────────────────────────────────────────────────

server.setRequestHandler(SetLevelRequestSchema, async (request) => {
    const level = request.params?.level;
    console.error(`[Zvec Bridge] Log level set to: ${level}`);
    return {};
});

// ── Subscribe/Unsubscribe (resource change notifications) ───────────────────

const subscribedResources = new Set();

server.setRequestHandler(SubscribeRequestSchema, async (request) => {
    const { uri } = request.params;
    subscribedResources.add(uri);
    console.error(`[Zvec Bridge] Client subscribed to: ${uri}`);
    return {};
});

server.setRequestHandler(UnsubscribeRequestSchema, async (request) => {
    const { uri } = request.params;
    subscribedResources.delete(uri);
    console.error(`[Zvec Bridge] Client unsubscribed from: ${uri}`);
    return {};
});

// ─── MAIN ───────────────────────────────────────────────────────────────────

async function shutdown({ closeTransport = false, exitProcess = false } = {}) {
    if (shuttingDown) return;
    shuttingDown = true;

    for (const timer of pendingFileTimers.values()) clearTimeout(timer);
    pendingFileTimers.clear();
    if (fileWatcher) {
        await fileWatcher.close().catch(() => {});
        fileWatcher = null;
    }
    await indexQueue.catch(() => {});

    if (closeTransport) {
        try { await server.close(); } catch {}
    }
    if (collection && typeof collection.closeSync === "function") {
        try { collection.closeSync(); } catch (err) {
            console.error("[Zvec Bridge] Error closing the Zvec collection:", err.message);
        }
        collection = null;
    }
    if (exitProcess) process.exit(0);
}

async function main() {
    registerProcessHandlers();
    console.error(`[Zvec Bridge] Start. Project: ${PROJECT_ROOT}`);
    console.error(`[Zvec Bridge] Database: ${DB_FILE}`);
    console.error(`[Zvec Bridge] Extensions: ${ALLOWED_EXTENSIONS.join(", ")}`);
    console.error(`[Zvec Bridge] Model: ${EMBEDDING_MODEL} (${EMBEDDING_DIMENSIONS} dimensions)`);

    const transport = new StdioServerTransport();
    serverTransport = transport;
    transport.onclose = () => { void shutdown(); };
    process.stdin.once("end", () => { void shutdown({ closeTransport: true }); });
    process.once("SIGTERM", () => { void shutdown({ closeTransport: true, exitProcess: true }); });
    process.once("SIGINT", () => { void shutdown({ closeTransport: true, exitProcess: true }); });

    await server.connect(transport);
    await ensureKnowledgeReady({ waitForCompletion: false });
    if (shuttingDown) return;
    startWatcher();
}

if (process.env.ZVEC_MCP_SKIP_MAIN !== "1") {
    main().catch((err) => {
        console.error("[Zvec Bridge] Critical error:", err);
        process.exit(1);
    });
}

export {
    ensureCollection,
    isSupportedFile,
    shouldIgnorePath,
    ensureKnowledgeReady,
    initializeKnowledgeBase,
    rankSearchResults,
    runInitializationOnce,
    searchProjectKnowledge,
    startWatcher,
    collectProjectFiles,
    resolveProjectSource,
    chunkText
};
