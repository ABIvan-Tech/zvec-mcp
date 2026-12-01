# Semantic retrieval results

Dataset synthetic-v1, split all, 18 files, 40 distinct queries, 1 repetitions. Generated 2026-12-01T06:34:41.549Z. See semantic.json for provenance, hashes, environment and cache details.

| method | recall5 | recall10 | mrr10 | ndcg10 | noAnswerFalsePositiveRate | p50Ms | p95Ms | p99Ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bm25 | 0.9750 | 1.0000 | 0.8373 | 0.8760 |  | 0.0077 | 0.0273 | 0.0501 |
| dense | 1.0000 | 1.0000 | 0.9750 | 0.9815 |  | 2.1911 | 3.0375 | 3.1433 |
| reranked | 1.0000 | 1.0000 | 0.9750 | 0.9815 |  | 2.7125 | 3.7352 | 4.1129 |
| hybrid | 1.0000 | 1.0000 | 0.9500 | 0.9631 |  | 2.2054 | 3.0640 | 3.1940 |
