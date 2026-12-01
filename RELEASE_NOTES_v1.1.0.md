# v1.1.0 — Scalability & Retrieval Evaluation

Zvec MCP turns natural-language code queries into local source snippets for MCP clients. This release adds reproducible measurement of the vector engine, the MCP bridge and retrieval quality.

| Experiment | Measured result |
| --- | --- |
| Native Zvec vector engine | 1,000,000 synthetic 384-dimensional vectors with tuned HNSW construction. Native query p95 was **2.152 ms**. |
| MCP stdio load | 400,000 real-model searches against a separate 18-file fixture, with 40 distinct queries. **363.2 requests/s**, **97.26 ms p95**, zero errors and zero timeouts. |
| Django change localization | 120 held-out Repo-Premium queries. RRF MRR@10 was **0.503** versus **0.396** for dense retrieval, a **27.0% relative gain** for this sample. |

Other changes include an inverted BM25 evaluator, per-query source-path check reuse, optional MCP result limits and opt-in embedding batching. The production search uses dense retrieval and the existing reranker. The v1.0.0 stdio configuration and a copied v1.0.0 collection were verified locally with v1.1.0. The historical benchmark files match the public v1.0.0 tag byte for byte.

Measured on Apple M4 with 32 GiB RAM. The tuned HNSW profile is a benchmark configuration. Django scores are based on patch-derived file judgments. The reports describe the test conditions, trade-offs and reproduction commands. [Benchmark reports](benchmarks/scalable/results/README.md) · [Methodology](benchmarks/scalable/README.md) · [Changelog](CHANGELOG.md)

The optional `zvec-mcp-v1.1.0-stdio-400k.jsonl.gz` asset contains sustained-load observations. Use `SHA256SUMS` to verify its integrity.
