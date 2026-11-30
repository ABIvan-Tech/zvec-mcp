import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType, ZVecMetricType } from '@zvec/zvec';

test('restart reconciliation removes chunks of a deleted file from Zvec and the manifest', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zvec-reconcile-'));
  const storage = path.join(root, '.zvec');
  const db = path.join(storage, 'knowledge.db');
  fs.mkdirSync(storage);
  const schema = new ZVecCollectionSchema({
    name: 'project_code',
    fields: ['text_content', 'file_path', 'language'].map(name => ({ name, dataType: ZVecDataType.STRING })),
    vectors: [{ name: 'code_embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 384,
      indexParams: { indexType: ZVecIndexType.HNSW, metricType: ZVecMetricType.COSINE } }]
  });
  const col = ZVecCreateAndOpen(db, schema);
  assert.equal(col.insertSync({ id: 'existing', vectors: { code_embedding: new Array(384).fill(0.1) },
    fields: { text_content: 'old content', file_path: path.join(root, 'deleted.js'), language: 'js' } }).ok, true);
  col.closeSync();
  fs.writeFileSync(path.join(storage, 'index-manifest.json'), JSON.stringify({
    version: 1, projectRoot: root, embeddingModel: 'Xenova/all-MiniLM-L6-v2', embeddingDimensions: 384,
    chunkSize: 1000, chunkOverlap: 200, files: { 'deleted.js': { hash: 'old', chunks: 1 } }
  }));
  process.env.PROJECT_ROOT = root;
  process.env.ZVEC_MCP_SKIP_MAIN = '1';
  const { initializeKnowledgeBase, ensureCollection } = await import(pathToFileURL(path.resolve('zvec-mcp-bridge.js')).href);
  const result = await initializeKnowledgeBase();
  assert.equal(result.ok, true);
  assert.equal(result.filesIndexed, 0);
  assert.equal(ensureCollection().stats.docCount, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(storage, 'index-manifest.json'))).files, {});
  ensureCollection().closeSync();
});
