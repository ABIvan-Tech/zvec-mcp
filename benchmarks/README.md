# Search benchmark

This benchmark compares complete MCP retrieval runs against a small, manually labeled set of project queries. It includes a lexical BM25 baseline and keeps the source tree, chunking, filters, and reranking fixed while changing the embedding model. Each embedding model gets a separate database under `.zvec/benchmark/`, so benchmark indexing does not replace the normal project index.

## Query format

Add one JSON object per line to `queries.jsonl`:

```json
{"id":"find-watcher","query":"Where are source file changes watched?","relevant":{"src/watcher.js":3,"tests/watcher.test.js":2}}
```

`relevant` maps project-relative file paths to relevance grades. Use `3` for a direct answer, `2` for a useful related file, and `1` for background context. Keep the query independent from the wording of the target code; write it the way a harness user would ask.

The repository includes a starter set for zvec-mcp itself. Replace or extend it with queries and relevance labels from the projects where this MCP will be used.

## Run

Close the project's normal MCP process first, then run from the project root:

```bash
node /path/to/zvec-mcp/scripts/benchmark-search.mjs \
  --queries benchmarks/queries.jsonl \
  --models Xenova/all-MiniLM-L6-v2@384,another-model@768 \
  --output .zvec/benchmark-report.json
```

The `@dimensions` suffix must match the model output size. The first run for each model builds a separate index; subsequent runs reuse it and reconcile changed files. Prediction files and the report are written under `.zvec/benchmark/` and `.zvec/`.

BM25 is included by default. Use `--baseline none` to skip it.

## Metrics

- MRR: reciprocal rank of the first relevant file.
- Recall@k: fraction of labeled relevant files found in the first `k` unique files.
- Precision@k: fraction of the first `k` unique files that are labeled relevant.
- nDCG@k: ranking quality that accounts for graded relevance.
- Mean and P95 query latency after model warm-up, plus index reconciliation time.

The BM25 baseline tokenizes file paths and source contents and applies standard Okapi BM25 scoring without embeddings. Its retrieval result is compared at file level with the embedding MCP results.

Compare embedding models with the same query set and gold labels. To study chunking or reranking, change one of those settings at a time and give the run a distinct report. Results are specific to the labeled projects and queries; they are not a universal model leaderboard.
