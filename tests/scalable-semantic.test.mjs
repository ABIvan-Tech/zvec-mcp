import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildBm25Index, searchBm25, reciprocalRankFusion, measure, validateQueries } from '../benchmarks/scalable/semantic-lib.mjs';

test('inverted BM25 ranks repeated and rare terms, and skips absent terms', () => {
    const index = buildBm25Index([
        { file: 'a', content: 'common rare rare' },
        { file: 'b', content: 'common' },
        { file: 'c', content: 'common other' }
    ]);
    assert.deepEqual(searchBm25(index, 'rare common', 3), ['a', 'b', 'c']);
    assert.deepEqual(searchBm25(index, 'absent', 3), []);
});

test('fusion and file-level metrics deduplicate and handle graded and no-answer labels', () => {
    assert.deepEqual(reciprocalRankFusion([['a', 'a', 'b'], ['b', 'c']], 3), ['b', 'a', 'c']);
    const result = measure({ relevant: { a: 2, b: 1 } }, ['a', 'a', 'c', 'b']);
    assert.equal(result.recall5, 1);
    assert.equal(result.mrr10, 1);
    assert.ok(result.ndcg10 > 0 && result.ndcg10 < 1);
    assert.equal(measure({ relevant: [] }, []).noAnswerFalsePositive, 0);
    assert.equal(measure({ relevant: [] }, ['a']).noAnswerFalsePositive, 1);
});

test('labels reject duplicate queries across splits, unknown files, and invalid grades', () => {
    const names = new Set(['a']);
    assert.throws(() => validateQueries([{ id: '1', query: 'hello', relevant: ['a'], split: 'tune' }, { id: '2', query: ' HELLO ', relevant: ['a'], split: 'test' }], names), /Duplicate/);
    assert.throws(() => validateQueries([{ id: '1', query: 'hello', relevant: ['missing'] }], names), /Invalid/);
    assert.throws(() => validateQueries([{ id: '1', query: 'hello', relevant: { a: 0 } }], names), /Invalid/);
});

test('semantic runner uses the same nonempty source files for lexical and dense retrieval', { timeout: 15000 }, async t => {
    const root = await fs.mkdtemp(join(tmpdir(), 'zvec-semantic-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.mkdir(join(root, 'corpus'));
    await fs.writeFile(join(root, 'corpus', 'source.js'), 'export const indexed = 1;');
    await fs.writeFile(join(root, 'corpus', 'empty.js'), ' \n');
    const manifest = join(root, 'dataset.json');
    await fs.writeFile(manifest, JSON.stringify({
        name: 'test', corpus: 'corpus', queries: 'queries.jsonl', provenance: { kind: 'offline smoke' }
    }));
    await fs.writeFile(join(root, 'queries.jsonl'), JSON.stringify({
        id: 'missing', query: 'empty', split: 'test', relevant: []
    }) + '\n');
    const mock = fileURLToPath(new URL('../test-support/mock-transformers.mjs', import.meta.url));
    const runner = fileURLToPath(new URL('../benchmarks/scalable/semantic.mjs', import.meta.url));
    await promisify(execFile)(process.execPath, [
        '--import', mock, runner, '--dataset', manifest, '--split', 'test', '--output-dir', root
    ], { env: { ...process.env, ZVEC_EMBEDDING_MODEL: 'mock/model', ZVEC_EMBEDDING_DIMENSIONS: '384' } });
    const report = JSON.parse(await fs.readFile(join(root, 'semantic.json')));
    t.after(() => fs.rm(report.rawPath, { force: true }));
    assert.equal(report.eligibleFileCount, 2);
    assert.equal(report.documentCount, 1);
    assert.equal(report.summaries.bm25.noAnswerFalsePositiveRate, 0);
    assert.equal(report.summaries.dense.noAnswerFalsePositiveRate, 1);
});
