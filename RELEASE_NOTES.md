# Proposed v1.0.0 release

Zvec MCP Bridge gives coding assistants a local semantic index for source code. The bridge runs as a stdio MCP server and uses a native Zvec collection with embeddings from Transformers.js.

- Added locked installation and a test workflow that runs without downloading an embedding model. Integration checks use real Zvec storage with deterministic embeddings.
- Hardened source-file eligibility for indexing and MCP file reads. Startup reconciles persisted data and reports index or watcher failures through MCP.
- Added a reproducible retrieval comparison for BM25, Zvec vector search, and the bridge reranker on 40 synthetic queries. The measured report and per-query results are versioned with the corpus.
- Documented client setup, collection recovery, and privacy boundaries.

Installation uses Node.js 24 and a supported Zvec/ONNX Runtime platform. The default model may be downloaded on first use. Configure one MCP process per project collection and keep local indexes private because they contain source text.

An existing collection that fails to open is preserved. Stop the MCP server and move its database and manifest aside before starting with a fresh index. An explicit rebuild can discard derived index data. See the [README](README.md) for what triggers migration and recovery.

## Release checklist

After approval, review the final diff and include only intended source, tests, lockfile, documentation, and synthetic benchmark materials. Confirm the GitHub Actions run on the intended release commit. Create the proposed annotated `v1.0.0` tag only after confirming its target and availability. Publish these notes through GitHub Releases after separate authorization to push and publish.

The bridge retains its existing [MIT license](LICENSE). The locked Zvec package, Transformers.js, and the default MiniLM model declare Apache-2.0. The MCP SDK and Chokidar declare MIT. Dependencies and model artifacts are installed or fetched from their upstream distributions.
