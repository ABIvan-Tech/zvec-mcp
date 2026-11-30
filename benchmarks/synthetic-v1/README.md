# Synthetic retrieval evaluation

Run from the repository root after installing dependencies:

```sh
node benchmarks/synthetic-v1/evaluate.mjs
```

This writes `results.json` and `RESULTS.md` here. Optional first and second arguments choose those output paths. The evaluation creates and removes an isolated temporary project and Zvec database. It may download the model on first use and requires the native Zvec package. It is an optional benchmark, not a deterministic CI test.

## Corpus and labels

`synthetic-v1` contains 18 original synthetic JavaScript files, each deliberately short enough to occupy one 1,000-character chunk. They are illustrative descriptions and placeholder implementations, not production code. Forty manually authored queries comprise 18 semantic, 18 exact-symbol and four ambiguous queries. Every query has a list of relevant project-relative file IDs. Ambiguous queries have two relevant files. Labels describe files that answer the stated question; unlabeled files are treated as non-relevant. The corpus content hash in the report covers file names and contents, and a separate hash covers the versioned query file. Labels and queries were authored with the corpus, so these results can be optimistic and are not an independent evaluation on real projects.

## Methods and metrics

All methods use the same files and queries. The lexical baseline is in-memory BM25 with lowercased Unicode alphanumeric/underscore tokens from each path and file, `k1=1.2` and `b=0.75`. Vector retrieval embeds each query using the bridge's model and normalization, then obtains the top 15 Zvec cosine candidates. Reranking applies the bridge's actual `rankSearchResults` to those same candidates. This mirrors the default search candidate count and heuristic, with no path filters. The runner clears inherited extension and exclusion settings so they cannot alter the fixture. Results are evaluated as unique ranked files. Because every fixture is one chunk, chunk and file rank coincide. Each query is measured once after one untimed vector warm-up. For reranking, latency is the measured vector query time plus the measured reranking time on those same candidates. Lexical query time excludes in-memory index construction. All query timings exclude process startup and network transfer. The vector and reranking timings also exclude the production search path and realpath validation surrounding the reranker. Initial index time includes bridge reconciliation and first model load, and index size is the on-disk database directory and manifest after indexing.

For each query, Recall@k is the number of labeled relevant files in the first k results divided by the total labeled relevant files. MRR@10 is the mean across queries of the reciprocal rank of the first relevant file among the first 10 results, or zero when absent. Recall is also averaged across queries. Latency p50 and p95 use nearest-rank percentiles. The report records hardware, installed versions, sample size and cache conditions. The report records the SHA-256 of cached model.onnx when available. Model names are not pinned to a model revision, and tokenizer and configuration files are not hashed, so model upstream changes can affect subsequent runs.

The corpus is tiny, synthetic, and has conspicuous comments and identifiers. Exact-symbol labels reward identifier matches. The 40 latency observations are hardware and cache sensitive, with p95 determined by two tail samples. The results describe this fixture and do not establish general retrieval quality or production latency. The existing default is unchanged.
