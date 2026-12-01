# Changelog

## 1.1.0 — Scalability & Retrieval Evaluation

- Added separate vector-engine, MCP stdio load and retrieval-quality benchmarks with reproducible commands, measured results and offline smoke tests.
- Added optional `top_k` and `candidate_pool` search arguments. The default is 15 candidates and up to 15 returned chunks. Chunks from the same file share one source-path check per query.
- Added opt-in within-file embedding batching via `ZVEC_INDEX_EMBEDDING_BATCH_SIZE`. The bridge uses serial embeddings by default.
- Moved generalized BM25 evaluation to an inverted index. Added evaluation of reciprocal rank fusion on a pinned Django snapshot.
- Verified reopening a published v1.0.0 collection and its manifest under v1.1.0 using the existing stdio configuration.

See the [release notes](RELEASE_NOTES_v1.1.0.md) and [measured reports](benchmarks/scalable/results/README.md).

## 1.0.0 — Foundation

- Established the local stdio MCP server, embedding pipeline, persistent Zvec collection and startup reconciliation.
- Added source-file eligibility checks, locked installation, deterministic integration tests and recovery documentation.
- Recorded the first 40-query synthetic retrieval evaluation.

See the [historical release notes](RELEASE_NOTES.md) and [published benchmark fixture](benchmarks/synthetic-v1/RESULTS.md).
