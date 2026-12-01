# Semantic retrieval track

Run the synthetic regression fixture with the installed model cached locally. Results are written to the selected directory, so choose a new directory when preserving a prior run.

```sh
node benchmarks/scalable/semantic.mjs --dataset synthetic-v1 --query-count 40 --candidate-pool 15 --top-k 10 --warmup 1 --repetitions 1 --timeout 60000 --output-dir .zvec/benchmark-scalable/semantic-smoke
```

This evaluation does not modify the historical `synthetic-v1` runner or its published results. It copies the selected corpus to a temporary project and indexes a temporary collection. Raw query observations stream to `.zvec/benchmark-scalable/semantic-raw/` and are excluded from Git. JSON, CSV and Markdown summaries go to the requested output directory. `--query-count 0` selects all queries. The arguments `--candidate-pool`, `--top-k`, `--warmup`, `--repetitions` and `--timeout` accept integers. Candidate pool and top-k must be at least 10 and top-k cannot exceed the candidate pool. Timeout applies to each embedding, database query, model load and initialization, and a timeout terminates the benchmark process because these APIs do not expose cancellation. It prints the temporary project path for later cleanup. Queries run serially.

For an external dataset, pass a path to a JSON manifest and select a split. Paths in the manifest are relative to the manifest itself.

```json
{
  "name": "reviewed-code-v1",
  "corpus": "corpus",
  "queries": "queries.jsonl",
  "provenance": {
    "repositories": [{ "url": "https://example.org/project", "commit": "COMMIT_ID", "license": "LICENSE_ID" }],
    "selection": "Describe selection criteria and language mix",
    "labeling": "Describe label authors, review and generated-query provenance"
  }
}
```

Each JSONL line contains `id`, `query`, `split` and `relevant`. `relevant` is either an array of project-relative file paths for binary relevance or a map of paths to positive integer grades. An empty array or map marks a no-answer query. Do not mix no-answer and unreviewed labels. Queries and IDs must be unique across the full dataset, including splits. Labels must refer to files selected by the bridge and cannot be duplicated. Keep a held-out `test` split independent of any `tune` split, and record the commit IDs, licenses, selection criteria, language mix, reviewer and generated-query provenance. The runner validates syntactic overlap, but independent semantic review, licensing and leakage checks remain the dataset owner's responsibility. The prepared Repo-Premium Django configuration below uses independent real-code queries and patch-derived labels.

All methods use the same selected nonempty files. The report records the number of eligible files before excluding empty or whitespace-only sources. BM25 indexes lowercased Unicode alphanumeric and underscore tokens in paths and full file text, with k1=1.2 and b=0.75. Its postings and inverse document frequencies are computed once. Dense retrieval indexes bridge chunks and requests the configured number of chunks. Dense results and the bridge's heuristic reranker are deduplicated to unique files in rank order. BM25 returns at most the configured number of files. Hybrid uses reciprocal rank fusion with constant 60 over the BM25 and dense file rankings. Candidate-pool units therefore differ for BM25 and dense when files contain multiple chunks. The returned top-k truncation is applied after file deduplication. No reranking or hybrid default is changed in the bridge.

Recall@5/10, MRR@10 and graded nDCG@10 are averaged over answerable queries only. A no-answer false positive means a method returned at least one file. This is a result-presence rule with no confidence threshold. The rate is reported separately over no-answer queries. Repetitions contribute repeated observations to these aggregates. Relevance is measured at file level and unlabeled files are treated as non-relevant. All methods use identical query order. BM25 build time and query times are measured separately. Dense and reranking times include query embedding and database query. Hybrid time sums lexical, embedding, database and fusion stages. Stage timings exclude stdio transport and production path checks. Workload throughput includes raw log writes. Model load occurs outside query timing. `process.resourceUsage().maxRSS` and process CPU usage cover the benchmark process only and native worker threads, while OS cache and transient subprocesses are not separately measured. The model ONNX hash is reported when cached, but tokenizer and model configuration hashes and upstream revision are not yet pinned. Hashes cover selected file paths and contents and the complete query file.

The `synthetic-v1` corpus and queries were authored together. Its output supports regression checks only and does not establish semantic quality on independent real code. The resulting latency figures reflect a small, warmed, serial local run and cannot establish scalability.

Potential sources for future independent labeling work include [CodeSearchNet Challenge](https://github.com/github/CodeSearchNet), whose 99 queries have human relevance judgments for code snippets, and [CoSQA](https://arxiv.org/abs/2105.13239), which reports human judgments for natural-language query and code pairs. CodeSearchNet has fewer than 100 queries. Both require a verified mapping to the file-level scoring unit, examination of source-code licenses and a pinned dataset revision before use. Neither has been imported or evaluated here.

## Repo-Premium Django test subset

The real-code run uses 120 issues from the published `cur_pre` pool at Repo-Premium revision `7e6fee25f60c185d860c9830181a36d05d6a3a74`. The selection is deterministic and independent of retrieval scores. It removes duplicate normalized queries and queries that explicitly expose a gold path or its full dotted module name. The exact evaluated Django snapshot is `4a72da71001f154ea60906a2f74898d32b7322a7`. The preparation script verifies the 2,752 Python files against the dataset's per-file SHA-256 values, retains upstream license files, and writes inputs under the ignored artifact directory. The bridge excludes `setup.py` by its existing source policy and skips 583 empty or whitespace-only files. The common searchable corpus contains 2,168 files and covers every selected judgment. [Dataset revision](https://huggingface.co/datasets/hq-bench/repo-premium/tree/7e6fee25f60c185d860c9830181a36d05d6a3a74) · [Django BSD license](https://github.com/django/django/blob/4a72da71001f154ea60906a2f74898d32b7322a7/LICENSE)

```sh
uv run --no-project --with pyarrow==26.0.1 python \
  benchmarks/scalable/prepare-repo-premium.py .zvec/benchmark-scalable/repo-premium-django
node benchmarks/scalable/run.mjs semantic \
  --dataset .zvec/benchmark-scalable/repo-premium-django/dataset.json \
  --split test --warmup 1 --timeout 420000 \
  --output-dir .zvec/benchmark-scalable/semantic-django
```

The dataset compilation is CC BY 4.0, and the Django source files retain their upstream licensing. The judgments are binary labels derived from the files edited by fixes for curated SWE-bench Verified issues. They cover change localization and can omit other relevant context. The selected pool contains answerable issues. It provides no independent no-answer judgments, standalone symbol lookups, or labels designed for ambiguity or hard-negative testing. All 120 selected rows are held out from parameter tuning. Retrieval uses the same candidate limits as the synthetic regression run. Django source and issue text are kept locally, with only compact measurements included in the repository.
