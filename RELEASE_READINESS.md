# v1.1.0 release readiness

**Local release candidate passed.** Approve publication after reviewing the release diff and confirming hosted CI for the final commit.

| Acceptance criterion | Result | Evidence |
| --- | --- | --- |
| Inspect Git and preserve existing changes | PASS | Public `main` and peeled v1.0.0 both resolve to `af6e5ffd70340e1b6a939435aacad377c2b1b87a`. The original local branch is its parent `dc892b066373193ccd3370934c0db77c6a3b2fa8` with pre-existing edits. The reviewed patch is based on public v1.0.0. |
| Standards and correctness review | PASS | Independent review covered indexing write order, manifest integrity, shutdown and write serialization, path eligibility and temporary directory handling. No confirmed production blocker. |
| Spec and backward-compatibility review | PASS | Independent review checked runtime defaults, release scope and dependency versions. The real stdio upgrade and reopen test passed on an isolated v1.0.0 index. |
| Release-scope fixes | PASS | Release preparation removes local output paths from summaries and excludes private editor settings. Benchmark and production search code remained the same during stabilization. |
| Package version and dependency lock | PASS | Both manifests declare 1.1.0. Compared with the published lockfile, the two root version fields are the only changes. |
| README, changelog and release notes | PASS | Includes architecture, installation, charts, separate benchmark tracks, commands, limitations and release notes. |
| Benchmark metadata and reproduction | PASS | Raw figures recomputed, recorded environment checked, fixed corpus and dataset provenance compared with matching input hashes. Small real-model and native runs passed. |
| Historical benchmark preservation | PASS | Full published v1.0.0 fixture is byte-identical. |
| Reports and optional raw asset | PASS | Compact JSON, CSV, Markdown and SVG ship in the release tree. Gzip and SHA-256 files are prepared locally under the ignored `.zvec/release-v1.1.0/assets/` directory. |
| Credentials, private data and oversized artifacts | PASS | Candidate files were scanned for common credential patterns and local paths. Generated collections and raw logs are ignored. The optional asset contains synthetic query IDs and numeric observations. Local editor settings remain on disk and are ignored. |
| Test and workflow verification | PASS | Locked install, 23 tests, three smokes and the historical regression passed. The pinned Ubuntu Actions workflow remains limited to the regular test suite. |
| Final review and publication boundaries | PASS | Release notes and a patch against public v1.0.0 are prepared. Human approval and green hosted CI are pending publication gates. |

No remaining local release blocker. The verification covered macOS arm64 and the checked-in Ubuntu workflow. Hosted execution for the reviewed commit remains pending. [Test report](RELEASE_TEST_REPORT.md) · [Release notes](RELEASE_NOTES_v1.1.0.md)

## Publication commands after approval

Apply the reviewed `v1.1.0-release.patch` to a clean checkout of public `main` at the pinned base. Push the review branch, open a PR and wait for CI before merging. The commands below assume the repository remote is `origin`.

```bash
git switch main
git pull --ff-only origin main
git switch -c codex/v1.1.0-release
git apply --check /path/to/v1.1.0-release.patch
git apply --index /path/to/v1.1.0-release.patch
git diff --cached --check
npm ci
npm test
git commit -m "Prepare Zvec MCP v1.1.0 release"
git push -u origin codex/v1.1.0-release
```

After approval, green CI, and merge of the reviewed commit, use a clean checkout and confirm the commit and versions before tagging.

```bash
git switch main
git pull --ff-only origin main
git status --short
git log -1 --oneline
node -p "require('./package.json').version"
git tag -a v1.1.0 -m "Scalability & Retrieval Evaluation"
git push origin refs/tags/v1.1.0
gh release create v1.1.0 --verify-tag \
  --title "v1.1.0 — Scalability & Retrieval Evaluation" \
  --notes-file RELEASE_NOTES_v1.1.0.md \
  /path/to/zvec-mcp-v1.1.0-stdio-400k.jsonl.gz /path/to/SHA256SUMS
```

## Exact release diff against published v1.0.0

- `M` `.gitignore`
- `A` `CHANGELOG.md`
- `M` `README.md`
- `A` `RELEASE_NOTES_v1.1.0.md`
- `A` `RELEASE_READINESS.md`
- `A` `RELEASE_TEST_REPORT.md`
- `A` `benchmarks/scalable/README.md`
- `A` `benchmarks/scalable/STDIO.md`
- `A` `benchmarks/scalable/V1.1-DRAFT.md`
- `A` `benchmarks/scalable/VECTOR.md`
- `A` `benchmarks/scalable/embedding-probe.mjs`
- `A` `benchmarks/scalable/indexing-probe.mjs`
- `A` `benchmarks/scalable/lexical-probe.mjs`
- `A` `benchmarks/scalable/path-validation-probe.mjs`
- `A` `benchmarks/scalable/plot-stdio.mjs`
- `A` `benchmarks/scalable/plot-vector.mjs`
- `A` `benchmarks/scalable/prepare-repo-premium.py`
- `A` `benchmarks/scalable/results/README.md`
- `A` `benchmarks/scalable/results/baseline.json`
- `A` `benchmarks/scalable/results/baseline.md`
- `A` `benchmarks/scalable/results/embedding-probe.json`
- `A` `benchmarks/scalable/results/indexing-probe.json`
- `A` `benchmarks/scalable/results/lexical-probe.json`
- `A` `benchmarks/scalable/results/path-validation-probe.json`
- `A` `benchmarks/scalable/results/semantic-django/semantic.csv`
- `A` `benchmarks/scalable/results/semantic-django/semantic.json`
- `A` `benchmarks/scalable/results/semantic-django/semantic.md`
- `A` `benchmarks/scalable/results/semantic/semantic.csv`
- `A` `benchmarks/scalable/results/semantic/semantic.json`
- `A` `benchmarks/scalable/results/semantic/semantic.md`
- `A` `benchmarks/scalable/results/stdio-10k-c1.json`
- `A` `benchmarks/scalable/results/stdio-1k-c1.json`
- `A` `benchmarks/scalable/results/stdio-1k-c16.json`
- `A` `benchmarks/scalable/results/stdio-1k-c32.json`
- `A` `benchmarks/scalable/results/stdio-1k-c4.json`
- `A` `benchmarks/scalable/results/stdio-1k-c8.json`
- `A` `benchmarks/scalable/results/stdio-400k-c32.json`
- `A` `benchmarks/scalable/results/stdio-concurrency.svg`
- `A` `benchmarks/scalable/results/stdio.csv`
- `A` `benchmarks/scalable/results/vector-1000-1796074457866.csv`
- `A` `benchmarks/scalable/results/vector-1000-1796074457866.json`
- `A` `benchmarks/scalable/results/vector-1000-1796074457866.md`
- `A` `benchmarks/scalable/results/vector-10000-1796074470327.csv`
- `A` `benchmarks/scalable/results/vector-10000-1796074470327.json`
- `A` `benchmarks/scalable/results/vector-10000-1796074470327.md`
- `A` `benchmarks/scalable/results/vector-100000-1796104796009.csv`
- `A` `benchmarks/scalable/results/vector-100000-1796104796009.json`
- `A` `benchmarks/scalable/results/vector-100000-1796104796009.md`
- `A` `benchmarks/scalable/results/vector-1000000-1796107090824.csv`
- `A` `benchmarks/scalable/results/vector-1000000-1796107090824.json`
- `A` `benchmarks/scalable/results/vector-1000000-1796107090824.md`
- `A` `benchmarks/scalable/results/vector-400000-1796104849856.csv`
- `A` `benchmarks/scalable/results/vector-400000-1796104849856.json`
- `A` `benchmarks/scalable/results/vector-400000-1796104849856.md`
- `A` `benchmarks/scalable/results/vector-p95.svg`
- `A` `benchmarks/scalable/results/vector-timeout-1796074770439.json`
- `A` `benchmarks/scalable/run.mjs`
- `A` `benchmarks/scalable/semantic-README.md`
- `A` `benchmarks/scalable/semantic-lib.mjs`
- `A` `benchmarks/scalable/semantic.mjs`
- `A` `benchmarks/scalable/stdio-resource.mjs`
- `A` `benchmarks/scalable/stdio.mjs`
- `A` `benchmarks/scalable/vector.mjs`
- `M` `package-lock.json`
- `M` `package.json`
- `M` `scripts/benchmark-search.mjs`
- `M` `test-support/mock-transformers.mjs`
- `A` `tests/scalable-semantic.test.mjs`
- `A` `tests/scalable-stdio.test.mjs`
- `A` `tests/scalable-vector.test.mjs`
- `M` `tests/stdio-lifecycle.test.mjs`
- `M` `zvec-mcp-bridge.js`
