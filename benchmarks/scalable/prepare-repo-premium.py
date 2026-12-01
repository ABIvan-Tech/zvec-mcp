"""Prepare the pinned Repo-Premium Django file-retrieval evaluation."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import tarfile
from tempfile import NamedTemporaryFile, TemporaryDirectory
from urllib.request import urlopen

import pyarrow.parquet as pq

DATASET_REVISION = "7e6fee25f60c185d860c9830181a36d05d6a3a74"
REPO = "django/django"
COMMIT = "4a72da71001f154ea60906a2f74898d32b7322a7"
SEED = "zvec-v1.1-eval"
QUERY_COUNT = 120
DATASET_URL = f"https://huggingface.co/datasets/hq-bench/repo-premium/resolve/{DATASET_REVISION}"
REPO_URL = f"https://github.com/{REPO}"
ARCHIVE_PREFIX = f"django-{COMMIT}/"


def download(url, target):
    if target.is_file():
        return
    with NamedTemporaryFile(dir=target.parent, delete=False) as file:
        temporary = Path(file.name)
    try:
        with urlopen(url, timeout=60) as response, temporary.open("wb") as file:
            shutil.copyfileobj(response, file)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def read_corpus(archive_file, expected, corpus):
    with tarfile.open(archive_file) as archive:
        for path, digest in sorted(expected.items()):
            relative = PurePosixPath(path)
            if relative.is_absolute() or ".." in relative.parts or relative.suffix != ".py":
                raise ValueError(f"Unexpected corpus path {path}")
            member = archive.getmember(ARCHIVE_PREFIX + path)
            with archive.extractfile(member) as source:
                data = source.read()
            if sha256(data) != digest:
                raise ValueError(f"Pinned corpus hash mismatch for {path}")
            target = corpus / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        for member in archive:
            if member.isfile() and PurePosixPath(member.name).name in {"LICENSE", "AUTHORS"}:
                relative = PurePosixPath(member.name.removeprefix(ARCHIVE_PREFIX))
                if not member.name.startswith(ARCHIVE_PREFIX) or relative.is_absolute() or ".." in relative.parts:
                    raise ValueError(f"Unexpected license path {member.name}")
                target = corpus / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(member) as source, target.open("wb") as file:
                    shutil.copyfileobj(source, file)


def select_queries(query_file, expected):
    by_task = pq.read_table(query_file, filters=[
        ("repo", "=", REPO), ("corpus_commit", "=", COMMIT), ("scored_in_paper", "=", True),
    ]).to_pylist()
    queries = []
    texts = set()
    ids = set()
    for row in sorted(by_task, key=lambda row: sha256(f"{SEED}:{row['query_id']}".encode())):
        labels = row["gold_files"]
        if not labels or len(set(labels)) != len(labels) or not set(labels) <= expected.keys():
            raise ValueError(f"Unexpected labels for {row['query_id']}")
        normalized = " ".join(row["query"].casefold().split())
        normalized_paths = normalized.replace("\\", "/")
        if any(path.casefold() in normalized_paths or
               ("/" in path and path.removesuffix(".py").replace("/", ".").casefold() in normalized)
               for path in labels):
            continue
        if row["query_id"] in ids or normalized in texts:
            continue
        texts.add(normalized)
        ids.add(row["query_id"])
        queries.append({"id": row["query_id"], "query": row["query"], "split": "test", "relevant": labels})
        if len(queries) == QUERY_COUNT:
            return queries
    raise ValueError(f"Only {len(queries)} distinct eligible judgments")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("work_dir", type=Path)
    args = parser.parse_args()
    root = args.work_dir
    root.mkdir(parents=True, exist_ok=True)
    corpus = root / "corpus"
    if corpus.exists():
        raise FileExistsError(f"Use a fresh corpus destination: {corpus}")
    queries_file, files_file, archive_file = (root / name for name in [
        "core.parquet", "corpus_files.parquet", "django.tar.gz",
    ])
    download(f"{DATASET_URL}/data/core/cur_pre.parquet", queries_file)
    download(f"{DATASET_URL}/metadata/corpus_files.parquet", files_file)
    download(f"https://codeload.github.com/{REPO}/tar.gz/{COMMIT}", archive_file)
    table = pq.read_table(files_file, filters=[("corpus_id", "=", f"{REPO}@{COMMIT}")])
    expected = {row["path"]: row["sha256"] for row in table.to_pylist()}
    if len(expected) != 2752:
        raise ValueError(f"Expected 2,752 pinned files, got {len(expected)}")
    queries = select_queries(queries_file, expected)
    manifest = {
        "name": "repo-premium-django-cur-pre-120",
        "corpus": "corpus",
        "queries": "queries.jsonl",
        "provenance": {
            "dataset": "https://huggingface.co/datasets/hq-bench/repo-premium",
            "version": DATASET_REVISION,
            "datasetLicense": "CC-BY-4.0",
            "repositories": [{"url": REPO_URL, "commit": COMMIT, "license": "BSD-3-Clause"}],
            "languageMix": {"Python": len(expected)},
            "selection": f"First {QUERY_COUNT} distinct Django queries by SHA-256 of {SEED}:query_id. Only scored cur_pre rows at the pinned corpus commit. Excludes normalized duplicates and literal gold paths or dotted module names in the query. No tuning split used.",
            "labeling": "Repo-Premium indexed_non_test_source gold files. Human-curated SWE-bench Verified issues with patch-derived binary labels.",
            "inputSha256": {file.name: sha256(file.read_bytes()) for file in [queries_file, files_file, archive_file]},
        },
    }
    with TemporaryDirectory(dir=root) as staging:
        staged_corpus = Path(staging) / "corpus"
        read_corpus(archive_file, expected, staged_corpus)
        (root / "queries.jsonl").write_text("".join(json.dumps(row) + "\n" for row in queries))
        (root / "dataset.json").write_text(json.dumps(manifest, indent=2) + "\n")
        staged_corpus.rename(corpus)
    print(root / "dataset.json")


if __name__ == "__main__":
    main()
