# Semantic retrieval results

Dataset repo-premium-django-cur-pre-120, split test, 2168 files, 120 distinct queries, 1 repetitions. Generated 2026-12-01T06:34:40.330Z. See semantic.json for provenance, hashes, environment and cache details.

| method | recall5 | recall10 | mrr10 | ndcg10 | noAnswerFalsePositiveRate | p50Ms | p95Ms | p99Ms |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bm25 | 0.5944 | 0.6833 | 0.4303 | 0.4780 |  | 3.7927 | 8.1548 | 9.5907 |
| dense | 0.5389 | 0.6472 | 0.3957 | 0.4451 |  | 20.1467 | 54.6273 | 88.5342 |
| reranked | 0.5847 | 0.6389 | 0.4036 | 0.4485 |  | 23.3427 | 64.4091 | 108.4793 |
| hybrid | 0.6514 | 0.7708 | 0.5027 | 0.5509 |  | 25.2985 | 61.0333 | 93.7201 |
