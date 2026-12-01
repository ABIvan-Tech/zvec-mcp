# Scalable retrieval benchmark

Run from the repository root with Node 24 and the locked dependencies from `npm ci`. The runners use temporary project roots and collections. Default report locations and raw observations are under the ignored `.zvec/benchmark-scalable/` directory. Run timed workloads serially on an otherwise idle host. Each track answers a different question.

| Track | Workload | What the result measures |
| --- | --- | --- |
| Vector | Seeded float32 corpus and independent seeded queries | Zvec insertion, HNSW build, engine latency, and agreement with exact cosine on a bounded subset |
| Semantic | Source files and explicit file-level relevance judgments | Retrieval quality for BM25, dense retrieval, dense plus bridge reranking, and reciprocal rank fusion |
| Stdio | Actual SDK client and one bridge process per collection | End-to-end load, watcher updates, restart and recovery |

## Smoke

```sh
npm test
node benchmarks/scalable/run.mjs vector --vector-count 1000 --query-count 100
node benchmarks/scalable/run.mjs stdio --mock --queries 40 --unique-queries 10 --concurrency 4
node benchmarks/scalable/run.mjs semantic --dataset synthetic-v1 --warmup 1
```

The stdio mock substitutes constant embeddings and exercises protocol and storage behavior offline. Omit `--mock` for load with the real model. The semantic track requires the actual model. See its [dataset format and scoring rules](semantic-README.md).

## Resource-gated runs

The seeded vector corpus is generated batch by batch. Start with 1K, 10K, and 100K vectors. Review the measured HNSW build time, resident memory and index bytes before increasing the collection size.

```sh
node benchmarks/scalable/run.mjs vector --vector-count 100000 --dimensions 384 --build-concurrency 8 \
  --query-count 1000 --batch-size 128 --warmup 5 --seed 42 \
  --timeout 600000 --max-rss-mb 6144 --max-disk-mb 20480 \
  --output-dir .zvec/benchmark-scalable/vector-100k
```

For the measured large-size profile add `--hnsw-m 12 --hnsw-ef-construction 48 --ground-truth-size 10000 --ground-truth-queries 20`. Enable larger sizes explicitly by changing `--vector-count` to `400000` and then `1000000`, and budget sufficient time for the native HNSW build. A count of 400,000 search operations against a smaller corpus tests load independently of database capacity. For stdio, increase `--queries` from 1,000 to 10,000, 100,000, and 400,000, and sweep `--concurrency` across 1, 4, 8, 16, and 32. Compare error counts and latency tails before increasing either. The fixture supplies at most 40 distinct queries. A reported 400,000 operations on this fixture can include many repetitions.

```sh
node benchmarks/scalable/run.mjs stdio --queries 1000 --unique-queries 40 \
  --concurrency 4 --warmup 10 --timeout 30000 \
  --output-dir .zvec/benchmark-scalable/stdio-1k-c4
```

Vector wall time includes driver work such as generating query vectors and checking limits. Engine latency times the native query alone. The wall-clock deadline is enforced from a supervisor process. The memory and disk limits are observations at checkpoints around native operations. A long HNSW build can exceed either resource limit before returning control to the runner. Stdio measures client in-flight requests and round-trip latency. Server concurrency, per-request queue time, and transport phase time require additional instrumentation. OS cache state is uncontrolled.

To reproduce the 400K real-model stdio workload, time four repetitions of 100,000 requests on one server:

```sh
node benchmarks/scalable/run.mjs stdio --queries 100000 --repetitions 4 --concurrency 32 \
  --max-duration-ms 360000 --output-dir .zvec/benchmark-scalable/stdio-400k
```

The limit applies to each repetition. An incomplete repetition reports its actual operation count and stop reason.

## Reproducing the baseline and embedding comparison

```sh
mkdir -p .zvec/benchmark-scalable/baseline
node benchmarks/synthetic-v1/evaluate.mjs \
  .zvec/benchmark-scalable/baseline/results.json \
  .zvec/benchmark-scalable/baseline/RESULTS.md
node benchmarks/scalable/embedding-probe.mjs
node benchmarks/scalable/indexing-probe.mjs
node benchmarks/scalable/lexical-probe.mjs
node benchmarks/scalable/path-validation-probe.mjs
```

The first probe times warm Transformers.js feature extraction with batch sizes 1, 2, 4, 8 and 16 and checks numerical agreement with scalar embeddings. The second runs the same bridge with batch sizes 1 and 8 against fresh collections, using 18 repeated synthetic files with 10 chunks each. It compares elapsed indexing time and per-process peak RSS across alternating trials. These experiments isolate the indexing optimization. They do not measure throughput for online query batching.

The bridge keeps its existing per-file write queue and manifest protocol. Every new chunk embedding must succeed before a replacement begins. A configured batch size bounds one inference call. An already-running ONNX call may finish after timeout or shutdown. The bridge checks for shutdown before launching the next batch or beginning a replacement. Changes to the batch size use the same schema and model.

The installed Zvec 0.5.0 types expose batch upsert, HNSW build and query parameters, and scalar prefilter expressions. The production bridge still uses single-document writes. Any future batch write change should verify partial-success behavior against the manifest protocol. Production path filters are case-insensitive substring checks after dense candidate retrieval, with path eligibility validated on read. A native exact-equality prefilter worked in the isolated path probe. The MCP path filters retain case-insensitive substring matching.

See the [vector runner details](VECTOR.md), [stdio runner details](STDIO.md), and [measured results](results/README.md) for completed and skipped runs and [the v1 fixture](../synthetic-v1/RESULTS.md) for the published baseline.

## Regenerating plots

From the repository root, use the JSON reports from successful runs.

```sh
node benchmarks/scalable/plot-vector.mjs benchmarks/scalable/results/vector-{1000,10000,100000,400000,1000000}-*.json \
  > benchmarks/scalable/results/vector-p95.svg
node benchmarks/scalable/plot-stdio.mjs benchmarks/scalable/results/stdio-1k-c{1,4,8,16,32}.json \
  > benchmarks/scalable/results/stdio-concurrency.svg
```
