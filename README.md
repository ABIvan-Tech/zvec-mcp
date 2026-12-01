# Zvec MCP

Local code retrieval and evaluation for MCP clients. Zvec MCP watches a project, stores source embeddings locally in Zvec, and returns matching code snippets over stdio.

## v1.1.0 benchmark highlights

| Experiment | Result |
| --- | --- |
| Vector-engine scalability | **1,000,000** synthetic 384-dimensional vectors, **2.152 ms p95** native query latency with tuned HNSW. |
| MCP stdio load | **400,000** searches with real MiniLM embeddings against a separate **18-file fixture**. **363.2 requests/s**, **97.26 ms p95**, and **zero errors or timeouts**. |
| Django retrieval quality | **120** held-out change-localization queries. RRF scored **0.503 MRR@10**, up **27.0%** from **0.396** for dense retrieval. |
| Automated verification | **23 passing tests**. |

Measured on Apple M4 with 32 GiB RAM. Each row describes its own experiment. [Results and limitations](benchmarks/scalable/results/README.md) · [Reproduction guide](benchmarks/scalable/README.md) · [Changelog](CHANGELOG.md)

## What the bridge does

The MCP process is started by one harness for one project. It:

- creates or opens a local Zvec collection at `.zvec/knowledge.db` inside the project root;
- embeds text chunks with the Hugging Face Transformers feature-extraction pipeline using `Xenova/all-MiniLM-L6-v2`;
- reconciles the project tree with a local file-hash manifest at startup, embedding only new or changed files;
- watches for file add/change/delete events and updates the index automatically;
- exposes four MCP tools for search, re-indexing, single-file indexing, and status checks.

The watcher runs for the lifetime of the MCP process. When the harness starts MCP again, the bridge reconciles the project to pick up changes made while it was stopped. Do not connect the same project to MCP processes from multiple harnesses at once.

~~~mermaid
flowchart LR
    Project[Project source files] --> Scan[Startup scan and file watcher]
    Scan --> Chunk[Chunking and local embeddings]
    Scan <--> Manifest[File hash manifest]
    Chunk --> Zvec[(Local Zvec collection)]
    Client[MCP client] <-->|stdio| Bridge[MCP bridge]
    Bridge --> Query[Query embedding]
    Query --> Zvec
    Zvec --> Rank[Candidate filters and reranking]
    Rank --> Bridge
~~~

## Requirements

- Node.js 24 and npm for the documented setup
- A platform supported by the native Zvec binding and ONNX Runtime. The local quick start was checked on Apple Silicon macOS. The CI workflow targets Linux x64.
- Network access on first use to fetch model artifacts if they are absent from the local cache

The first model load can take up to two minutes. If your client has a shorter MCP tool timeout, allow startup indexing to finish and then check `get_knowledge_status`.

## Quick start

From a checkout of this repository, install the locked dependencies and run the deterministic tests.

```bash
npm ci
npm test
```

Configure the bridge in your MCP client using the example below. The client launches this command and manages the stdio connection.

```bash
PROJECT_ROOT=/absolute/path/to/your/project node zvec-mcp-bridge.js
```

If `PROJECT_ROOT` is not provided, the bridge uses the current working directory. Configure one MCP process per project.

## MCP configuration example

Use the equivalent stdio server configuration for your client. If the client cannot find Node on its PATH, set `command` to the absolute path to the Node 24 executable.

```json
{
  "mcpServers": {
    "zvec-project-knowledge": {
      "command": "node",
      "args": ["/absolute/path/to/zvec-mcp-bridge.js"],
      "env": {
        "PROJECT_ROOT": "/absolute/path/to/your/project"
      }
    }
  }
}
```

For a first run on a small project, create a temporary directory with a `retry.js` file containing `export const retryDelay = attempt => Math.min(1000 * 2 ** attempt, 30000);`, and point `PROJECT_ROOT` at that directory. Call `initialize_project_knowledge` with `{}`, then use `get_knowledge_status` with `{}` to check for one file and one chunk. Search with `{"query":"exponential retry backoff","include_paths":["retry.js"]}` and expect the source chunk with `retryDelay`. Search calls made during startup reconciliation return an initialization message.

## Supported files

The bridge auto-detects the project language and indexes source files for JavaScript/TypeScript, Python, Go, Rust, Java/Kotlin, Ruby, PHP, C/C++, Swift, Scala, Erlang, and .NET. `ZVEC_EXTENSIONS` can override the selected extensions.

It skips common config and lock files such as `package.json`, `package-lock.json`, `tsconfig.json`, `vite.config.*`, and similar files. It also ignores generated or dependency-heavy directories like `node_modules`, `.git`, `dist`, `build`, `.cache`, `.next`, and `.vscode`. The exact extension presets and exclusions are configured in the bridge source.

## MCP tools

### `search_project_knowledge`

Searches the local Zvec knowledge base for relevant code snippets.

Input:

- `query` (required): a natural-language search request
- `exclude_paths` (optional): reject results matching any of these case-insensitive path substrings
- `include_paths` (optional): keep results matching at least one of these case-insensitive path substrings when the list is nonempty
- `top_k` (optional): maximum returned chunks, default 15
- `candidate_pool` (optional): dense candidates before path filtering and reranking, default the larger of 15 and `top_k`. The limits must satisfy `1 <= top_k <= candidate_pool <= 100`.

Behavior:

- the bridge creates embeddings for the query;
- it runs a vector search with the configured candidate pool;
- results are filtered and re-ranked in JavaScript using keyword and path heuristics;
- each result includes a short explanation and the matched code chunk;
- if no useful code is returned, continue with the harness's regular text-search tools.

### `initialize_project_knowledge`

Initializes the knowledge base and indexes the project contents.

Input:

- `force_rebuild` (optional): if `true`, clears the existing index before re-indexing

### `index_file`

Indexes or refreshes a single file immediately.

Input:

- `file_path` (required): relative or absolute path to an eligible source file inside `PROJECT_ROOT`, for example `{"file_path":"retry.js"}`

### `get_knowledge_status`

Returns current database status information such as:

- database path
- whether the database exists
- document count
- initialization state
- project root
- indexed file count and last reconciliation time
- in-process search counts, empty results, errors, and latency aggregates

Resources provide project information, index status, and eligible source content through `zvec://project/info`, `zvec://knowledge/status`, and `zvec://file/{path}`. The server also exposes the `explore_codebase`, `find_similar_code`, `explain_file`, and `debug_help` prompts. See [AGENTS.md](AGENTS.md) for their intended use.

## Indexing details

- text is chunked into roughly 1000-character pieces with a 200-character overlap;
- the bridge embeds chunks serially by default. To test bounded batching within a file, set `ZVEC_INDEX_EMBEDDING_BATCH_SIZE` to an integer from 1 to 16;
- the bridge stores each chunk as a document with fields for `text_content`, `file_path`, and `language`;
- the embedding vector field is named `code_embedding`;
- `.zvec/index-manifest.json` stores file hashes and index configuration so startup can skip unchanged files;
- startup rebuilds an existing index when its manifest is missing, a file replacement was interrupted, or the model or chunking settings change. A rebuild can leave the collection incomplete if embedding fails;
- a configured dimension change or an unexplained difference between a compatible manifest and the stored chunk count requires explicit `force_rebuild: true`;
- `ZVEC_EMBEDDING_DIMENSIONS` must match the selected model's output size (default: `384`);
- `ZVEC_DB_FILE` can point to an isolated database, for example for benchmarks. Give each collection its own directory because the manifest lives next to the database.

## Limitations and privacy

- The bridge serves one trusted local MCP client over stdio. The client can read eligible source and receive retrieved snippets. Its own retention and model-provider settings determine where that content goes next.
- Transformers.js computes embeddings locally and caches downloaded model files in `~/.cache/huggingface/transformers`. Zvec stores source text alongside the vectors. Keep the database, its manifest, and bridge logs private. Logs can contain query text and project paths.
- The source policy checks file paths, extensions, and known config and credential names. Use a project root that contains only material you are willing to expose to your client. Credentials embedded inside an otherwise eligible source file can still be indexed.
- Use a trusted project tree. Filesystem validation cannot guard against a concurrent local process rewriting directory entries during a read. If native watch fails on the host filesystem, set `CHOKIDAR_USEPOLLING=1` in the MCP environment or reconcile manually. Polling adds filesystem activity.
- Path filters and reranking act on the configured dense candidate pool. A match outside that pool is unavailable to the reranker. The bridge returns source chunks and explanations for context.
- If an existing collection fails to open, the bridge reports the failure and preserves its files. Stop the MCP process before moving a damaged collection and its manifest aside or selecting a fresh database directory. Use one process per collection, including when benchmarking.

## Retrieval evaluation

After `npm ci`, run the optional model-backed evaluation on synthetic corpus v1.

```bash
node benchmarks/synthetic-v1/evaluate.mjs
```

The evaluation scores the same 40 manually labeled queries over 18 synthetic source files. Each fixture fits in one chunk. The runner measures query latency in a warm process. The recorded run built a fresh Zvec index in 254.779 ms with cached model artifacts. The index and manifest occupied 5,328,402 bytes.

| Method | Recall@5 | Recall@10 | MRR@10 | p50 / p95 (ms) |
|---|---:|---:|---:|---:|
| Lexical | 0.975 | 1.000 | 0.8373 | 0.083 / 0.245 |
| Zvec vector | 1.000 | 1.000 | 0.9750 | 1.903 / 3.231 |
| Zvec vector + bridge reranker | 1.000 | 1.000 | 0.9750 | 2.320 / 4.098 |

The reranker tied vector retrieval on the three quality metrics. The corpus and labels were authored together, so the scores describe this fixture. See the [methodology](benchmarks/synthetic-v1/README.md), [measured report](benchmarks/synthetic-v1/RESULTS.md), and [machine-readable results](benchmarks/synthetic-v1/results.json) for formulas, model and cache details, and hardware.

### Embedding-model comparison

The existing model-comparison runner uses a separate manually labeled query set for this repository.

```bash
node scripts/benchmark-search.mjs \
  --queries benchmarks/queries.jsonl \
  --models Xenova/all-MiniLM-L6-v2@384 \
  --output .zvec/benchmark-report.json
```

Stop the project's normal MCP process while running the benchmark; the runner starts its own process and uses isolated per-model databases.

See [benchmarks/README.md](benchmarks/README.md) for query labeling, supported metrics, and how to use the runner with another project. The benchmark uses an isolated database under `.zvec/benchmark/` and leaves the normal project index untouched.

### Vector scalability and MCP concurrency

The vector chart shows native query latency by collection size. The MCP chart plots separate 1,000-operation runs with real embeddings and different client in-flight limits.

![Native vector p95 latency from 1,000 to 1,000,000 vectors](benchmarks/scalable/results/vector-engine-scale-v1.1.0.png)

The 1K and 10K runs use Zvec's default HNSW construction settings. The 100K, 400K and 1M runs use the tuned benchmark profile. [Generated vector chart](benchmarks/scalable/results/vector-p95.svg)

![MCP stdio throughput and p95 latency at 1, 4, 8, 16 and 32 in-flight requests](benchmarks/scalable/results/mcp-stdio-concurrency-v1.1.0.png)

The chart's two series use requests per second and milliseconds. The 400K sustained run is a separate measurement from the concurrency sweep. [Generated concurrency chart](benchmarks/scalable/results/stdio-concurrency.svg)

### Django retrieval evaluation

The pinned Django snapshot yielded 2,168 nonempty searchable Python files. The 120 held-out Repo-Premium queries use binary changed-file judgments.

| Method | Recall@10 | MRR@10 | nDCG@10 | p95 |
| --- | ---: | ---: | ---: | ---: |
| BM25 | 0.683 | 0.430 | 0.478 | 8.15 ms |
| Dense | 0.647 | 0.396 | 0.445 | 54.63 ms |
| Dense + reranker | 0.639 | 0.404 | 0.448 | 64.41 ms |
| Hybrid RRF | 0.771 | 0.503 | 0.551 | 61.03 ms |

BM25 had the lowest latency on this sample. RRF led on quality and remains an evaluation option. Production uses dense retrieval with heuristics. The dataset covers answerable change-localization tasks and uses patch-derived judgments. [Django report](benchmarks/scalable/results/semantic-django/semantic.md) · [Dataset provenance](benchmarks/scalable/semantic-README.md)

### Reproduce a small run

```bash
npm ci
npm test
node benchmarks/scalable/run.mjs vector --vector-count 1000 --query-count 100
node benchmarks/scalable/run.mjs stdio --queries 40 --unique-queries 40 --concurrency 4
node benchmarks/scalable/run.mjs semantic --dataset synthetic-v1 --warmup 1
```

Stdio and semantic evaluation use the embedding model. The CI test suite uses offline fixtures. Large runs and the Django preparation step are opt-in. The large vector profile trades off construction time and recall and uses exact cosine comparisons on a bounded subset. MCP load repeats 40 queries and measures client round-trip time. Server queue time is unmeasured. Sequential embeddings remain the default because batches of eight increased indexing time and memory in the full bridge trial. [Full commands and methodology](benchmarks/scalable/README.md)

## Example prompt

A useful example prompt for the LLM can be taken from [AGENTS.md](AGENTS.md).
