# v1.1.0 verification report

Executed December 1, 2026 on Apple M4 with 32 GiB RAM, macOS arm64, Node 24.22.2 and npm 11.19.1. Locked versions were Zvec 0.5.0, Transformers.js 4.3.2 and MCP SDK 1.32.2. The real-model checks used cached MiniLM artifacts.

| Check | Result | Evidence |
| --- | --- | --- |
| Locked install | PASS | `npm ci --cache <temporary-cache>`. npm reported its install-script policy warning. Native Zvec and ONNX both ran in later checks. |
| Automated tests | PASS | `npm test` passed 23 tests, with zero failures or skips, in both the working tree and the clean checkout after applying the release patch. |
| Native vector smoke | PASS | `node benchmarks/scalable/run.mjs vector --vector-count 1000 --query-count 100`. A 1,000-vector HNSW collection completed and all 100 queries ran. |
| Real stdio smoke | PASS | `node benchmarks/scalable/run.mjs stdio --queries 40 --unique-queries 40 --concurrency 4`. All 40 searches, watcher mutations, restart and interrupted-rebuild recovery passed. |
| Semantic regression | PASS | `node benchmarks/scalable/run.mjs semantic --dataset synthetic-v1 --warmup 1`. All 40 cases ran. Dense MRR@10 was 0.975 and RRF MRR@10 was 0.950. |
| Historical reproduction | PASS | Ran the historical evaluator with explicit ignored output paths. Recall@5, Recall@10 and MRR@10 matched the original for all three methods. |
| Existing v1.0.0 configuration and persisted data | PASS | Started the published v1.0.0 bridge over stdio with the Node executable, bridge entry point and only `PROJECT_ROOT` set. Copied its closed, 18-document index within a temporary project and switched to v1.1.0 at the same project path. Old tool arguments, resource and prompt discovery, filtered and unfiltered responses, document count and manifest file entries matched. The release candidate reported zero startup file updates and accepted `index_file`. The old bridge then opened the index after that write and returned the same search responses. |
| GitHub Actions config | PASS | Parsed the YAML and compared it with the published v1.0.0 workflow. It runs locked install and offline tests on Ubuntu 24.04 with Node 24. Hosted execution for the release commit is pending. |
| Raw benchmark audit | PASS | Recomputed native p95 from 1,000 rows and sustained p95 and throughput from the 400K run. Verified each sustained row's schema and synthetic query ID. Recomputed all four Django quality metrics from 120 raw rankings and the pinned judgments. Django input and query hashes matched. |
| Historical files | PASS | Recursive comparison against the public v1.0.0 archive found byte-for-byte equality across the complete `benchmarks/synthetic-v1` directory. |
| Packaging | PASS | `npm pack --dry-run --json --ignore-scripts`. Optional gzip asset passed decompression and checksum verification. |

The full-size timings are previously recorded measurements. This verification rechecks their raw evidence and runs the small reproduction commands. [Benchmark reports](benchmarks/scalable/results/README.md)
