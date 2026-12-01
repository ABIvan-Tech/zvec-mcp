# Measured benchmark results

Runs took place on November 30 and December 1, 2026 on an Apple M4 with 10 logical CPUs and 32 GiB RAM, macOS arm64 (Darwin 27.2.0), Node 24.22.2, Transformers.js 4.3.2 and Zvec 0.5.0. The v1.0.0 fixture and published report retain their original bytes. The local checkout already contained changes at HEAD `dc892b066373193ccd3370934c0db77c6a3b2fa8` when the baseline was measured.

## Baseline and semantic regression

`npm ci` could not write to the default npm cache. Repeating it with `--cache /private/tmp/zvec-v11-npm-cache` installed the locked dependencies. All 14 baseline deterministic tests passed. The [40-query reproduction](baseline.md) matched the published Recall@5, Recall@10 and MRR@10 for all three methods. Initial index time was 288.339 ms versus 254.779 ms in the published run. Both used a cached model and the same corpus, query and ONNX hashes. One observed run per variant does not establish a timing regression.

| Method | Recall@5 | Recall@10 | MRR@10 | nDCG@10 |
| --- | ---: | ---: | ---: | ---: |
| Inverted BM25 | 0.975 | 1.000 | 0.8373 | 0.8760 |
| Dense | 1.000 | 1.000 | 0.9750 | 0.9815 |
| Bridge reranker | 1.000 | 1.000 | 0.9750 | 0.9815 |
| RRF | 1.000 | 1.000 | 0.9500 | 0.9631 |

The [semantic report](semantic/semantic.md) contains latency and evaluation details. RRF decreased MRR@10 and nDCG@10 on this fixture, so the bridge continues to use its existing ranking. The 40 queries were authored with the 18 source files and are all answerable. This regression fixture provides no no-answer judgments or evidence about real code. A separate Repo-Premium Django run uses pinned, patch-derived file labels. [Dataset criteria and candidate sources](../semantic-README.md)

## Embedding experiment

| Workload | Batch 1 median | Batch 8 median | Outcome |
| --- | ---: | ---: | --- |
| Warm inference over 18 short texts, nine alternating trials | 51.65 ms | 28.95 ms | Maximum absolute coordinate delta 1.19 × 10⁻⁷ |
| Fresh bridge indexing over 180 chunks, five alternating trials | 2,196.86 ms | 2,297.48 ms | Peak RSS median rose from 454 to 554 MiB |

Short-text batching reduced inference time on the sampled workload. The whole-bridge trial with padded repeated fixture files and cached model artifacts did not reproduce that gain. Serial embedding remains the default. The opt-in mode bounds inference batches within each file, keeps embeddings ahead of the replacement boundary, and retains the existing manifest and write serialization rules. [Inference measurements](embedding-probe.json) · [Bridge measurements](indexing-probe.json)

The stdio regression test exercises successful multi-batch indexing, a failed replacement preserving the existing contents, and a subsequent shorter replacement. Installed API types expose batch upsert, but this phase did not measure a safe production write strategy. Manifest persistence, HNSW tuning, code-aware chunking and alternative models remain experimental. The optional MCP result limits preserve the default of 15 candidates and 15 returned chunks. Filters are applied within the dense candidate pool.

## Measured search optimizations

The BM25 benchmark over 1,800 files derived from the versioned fixture returned identical top-15 rankings for all 40 queries. Median build time rose from 3.37 to 4.54 ms, and median total query time fell from 5.87 to 2.97 ms over nine alternating trials. The inverted index now backs both generalized semantic evaluation and the existing model comparison runner. [Lexical measurements](lexical-probe.json)

For 15 chunks of one file, the source-validation stage went from 0.502 to 0.070 ms median when validation was shared by path. For 15 distinct paths, medians were 0.473 and 0.476 ms. The bridge uses one in-flight validation per distinct path per query. Every distinct path still passes the same realpath and regular-file checks. There is no cross-query cache. The microbenchmark isolates filesystem checks and does not measure round-trip gains. [Path measurements](path-validation-probe.json)

An exact native metadata predicate returned one eligible path that was absent from the unfiltered top three. The MCP API accepts case-insensitive path substrings, so its filter stays in the bridge and operates within the configured pool. [Filter probe](path-validation-probe.json)

## Vector-engine scale

The seeded corpus uses normalized 384-dimensional float32 vectors. The query stream is separate. The large-size profile uses `m=12`, `efConstruction=48` and eight requested build threads. The smaller runs use `m=50`, `efConstruction=500` and one build thread. Engine p95 and harness QPS have different timing boundaries. Subset recall uses a separate HNSW collection with the same profile and exact cosine on its own corpus. It does not estimate recall over the complete collection at large sizes.

| Vectors | Construction profile | Build s | Peak RSS MiB | Engine p95 ms | Harness QPS | Subset Recall@10 |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 1,000 | Zvec default | 0.15 | 99 | 0.256 | 2,256 | 1.00 / 1K |
| 10,000 | Zvec default | 9.69 | 120 | 2.771 | 460 | 1.00 / 1K |
| 100,000 | Tuned | 9.09 | 424 | 1.640 | 600 | 0.74 / 10K |
| 400,000 | Tuned | 45.09 | 1,379 | 1.731 | 565 | 0.77 / 10K |
| 1,000,000 | Tuned | 180.53 | 3,461 | 2.152 | 510 | 0.75 / 10K |

The [100K default-parameter attempt](vector-timeout-1796074770439.json) hit a 300 s wall-clock limit with eight requested build threads. Initial diagnostics showed zero HNSW completeness after insertion and reopening. Those runs are retained locally outside the scale table. Each successful scale row required completeness of 1 after construction. The final 1M result is a replay after detecting and preventing one shared corpus/query RNG state in the first 1M run. The smaller and larger cohorts use different graph parameters and different ground-truth subsets. The production bridge's HNSW configuration has not changed. [400K report](vector-400000-1796104849856.json) · [1M report](vector-1000000-1796107090824.json) · [Measured p95 chart](vector-p95.svg)

## MCP stdio load and recovery

All rows use the real default model and at most 40 unique fixture queries. Concurrency here means client in-flight calls. The observed p95 rose as the run saturated, while throughput gains flattened above four in-flight requests.

| Operations | In-flight limit | Requests/s | p50 ms | p95 ms | p99 ms | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1,000 | 1 | 251 | 3.72 | 5.50 | 7.22 | 0 |
| 1,000 | 4 | 380 | 10.09 | 13.84 | 15.65 | 0 |
| 1,000 | 8 | 386 | 20.14 | 25.67 | 27.80 | 0 |
| 1,000 | 16 | 377 | 39.21 | 52.22 | 121.38 | 0 |
| 1,000 | 32 | 412 | 74.85 | 93.57 | 124.06 | 0 |
| 10,000 | 1 | 245 | 3.85 | 5.48 | 7.00 | 0 |

Lifecycle checks confirmed creation, update, rename, deletion, search during forced rebuild and restart reconciliation. In the 4, 8, 16 and 32 in-flight runs, an explicit status check observed active indexing before the server was killed. A subsequent launch reconciled the temporary project and returned a new file. The harness cannot identify the exact stage of the interrupted rebuild. The reports include client and server resource measurements and the tested mutation timings. [10K observations](stdio-10k-c1.json) · [Concurrency 32 observations](stdio-1k-c32.json)

The separate sustained run completed **400,000 real-model search operations** over 40 distinct queries at an in-flight limit of 32. It ran four warm repetitions of 100,000 requests on one server, with zero errors and zero timeouts. The timed workload lasted 1,101.4 s, for 363.2 requests/s. Nearest-rank percentiles across all 400,000 recorded round trips were 87.45 ms p50, 97.26 ms p95 and 113.11 ms p99. Throughput fell from 378.0 to 348.6 requests/s across repetitions. The experiment did not isolate the cause. The server peaked at 598 MiB RSS, separate from the client's 256 MiB peak. Recovery during an active rebuild succeeded in 334 ms measured from relaunch to ready. The collection contained 18 files, the model was already on disk, and the OS cache was uncontrolled. Queue time and cache hit counts were unavailable. [Full report](stdio-400k-c32.json) · [CSV](stdio.csv) · [Concurrency chart](stdio-concurrency.svg)

## Held-out change localization on Django

The 120 Repo-Premium queries were sampled independently of scores from the curated Django pool. Seventeen have multiple relevant files. Both retrieval paths used the same 2,168 nonempty Python files from the pinned snapshot. The bridge identified 2,751 eligible files before excluding empty sources. The first run exposed a candidate-corpus mismatch for empty files. The table uses the repeated run after alignment.

| Method | Recall@5 | Recall@10 | MRR@10 | nDCG@10 | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Inverted BM25 | 0.594 | 0.683 | 0.430 | 0.478 | 8.15 |
| Dense | 0.539 | 0.647 | 0.396 | 0.445 | 54.63 |
| Bridge reranker | 0.585 | 0.639 | 0.404 | 0.448 | 64.41 |
| RRF | 0.651 | 0.771 | 0.503 | 0.551 | 61.03 |

RRF led the held-out Django change-localization sample on all four quality metrics, with a latency cost versus dense and BM25. Its lower MRR on the synthetic regression and the limited genre of the curated Django issues leave the production default unchanged. The dense build took 363.1 seconds and the BM25 build took 226 ms for this run. Coverage is limited to patch-derived, answerable change-localization judgments. Real-code no-answer, standalone symbol-lookup, and explicitly labeled hard-negative evaluation remain open. [Django report](semantic-django/semantic.md) · [Dataset provenance](../semantic-README.md)
