# Stdio load and recovery track

Run from the repository root with installed dependencies and a cached model, for example

```sh
node benchmarks/scalable/stdio.mjs --queries 1000 --unique-queries 40 --concurrency 1 --warmup 10 --timeout 120000 --output-dir .zvec/benchmark-scalable/stdio
```

Repeat with `--concurrency 4`, `8`, `16` and `32` to investigate in-flight load. `--queries 10000`, `100000`, and `400000` opt in to longer workloads after checking resources. `--max-duration-ms` sets an optional per-repetition wall-time limit; already-started requests finish and the report records the stop reason and actual count. `--repetitions` repeats the measured load on the same server. `--seed` rotates the fixed query order. Each repetition includes the configured number of total requests and the first `--unique-queries` fixture queries. The maximum unique count is 40. `--mock` uses the deterministic test embedding for offline protocol smoke checks. Mock lifecycle file visibility is skipped because all mock vectors are identical and path filtering occurs after candidate selection.

The runner copies the synthetic-v1 corpus into a new temporary project and configures one child server with its own database. It removes the temporary project on normal completion and on caught errors. A forced termination of the runner can leave that temporary directory behind. It never uses the working project's index. No results are written to the historical fixture.

The SDK client sends at most the requested number of simultaneous calls. Per-query latency covers request dispatch through receipt and parsing of the MCP response. The reported throughput also includes streaming per-query JSONL output. Warmup queries precede each timed repetition. Summary JSON goes to the requested directory. Per-query JSONL goes to the ignored `.zvec/benchmark-scalable/stdio-raw` directory. A failed run writes a failure JSON with its configuration and recent server logs. The recorded maximum concurrent calls is a client-side value. Server queue time, actual server parallelism, cache hits, and stage timings are unavailable and are reported as such.

After load, the real-model run checks watched creation, update, rename, and deletion, issues a search alongside a rebuild, checks an offline change after a clean restart, and starts a forced rebuild, checks whether initialization is active, then kills the server and checks another offline change at recovery. Mutation timings include search and polling delays. The report states whether initialization was active at the status check. It cannot prove the precise write operation in progress at the kill. A child process exit hook records its peak RSS and cumulative CPU from startup through load and lifecycle, including the first clean shutdown. The killed server cannot report exit-hook metrics. The model hash covers only cached `model.onnx`, when present. Its tokenizer, configuration, and model revision are not pinned or hashed.

The fixture has 18 short synthetic files and 40 queries authored with the corpus. Repeated queries do not represent unique user requests and its load results do not establish production performance or semantic quality. The child process timings and resource measurements include model loading, indexing and watcher activity as described in the JSON report. Model and OS caches may already be warm.
