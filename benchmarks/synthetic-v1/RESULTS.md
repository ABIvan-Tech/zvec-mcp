# Synthetic retrieval evaluation

Generated 2026-11-30T20:19:29.759Z. Corpus synthetic-v1 SHA-256 `7b66d1a37ffe4b3bfd231c5f559cc28a11318d8081e498ca1c6f3d37f29fbf05`, 18 files and 40 queries. Query-set SHA-256 `07988681be865ecd35eb515d92dd02489e61509307c5c40a980c1bc28f070f37`.

| Method | Recall@5 | Recall@10 | MRR@10 | p50 ms | p95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| lexical | 0.975 | 1.000 | 0.8373 | 0.083 | 0.245 |
| vector | 1.000 | 1.000 | 0.9750 | 1.903 | 3.231 |
| reranked | 1.000 | 1.000 | 0.9750 | 2.320 | 4.098 |

Initial index time 254.779 ms, including first model load. Index plus manifest 5328402 bytes. Model Xenova/all-MiniLM-L6-v2 (384 dimensions), cached model.onnx SHA-256 `759c3cd2b7fe7e93933ad23c4c9181b7396442a2ed746ec7c1d46192c469c46e`, Transformers 4.3.2, Zvec 0.5.0, Node v24.22.2. Apple M4, 10 logical CPUs, darwin arm64, 34359738368 bytes RAM. Fresh temporary index; model.onnx present in Transformers cache before indexing. One untimed vector query warm-up; OS cache uncontrolled.

See [methodology](README.md) for definitions and limitations. Raw per-query ranks and timings are in results.json.
