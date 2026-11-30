import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ZVecCreateAndOpen, ZVecCollectionSchema, ZVecDataType, ZVecIndexType, ZVecMetricType } from '@zvec/zvec';

test('a document count mismatch fails reconciliation without deleting data', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zvec-integrity-'));
  const storage = path.join(root, '.zvec');
  fs.mkdirSync(storage);
  const schema = new ZVecCollectionSchema({ name: 'project_code',
    fields: ['text_content', 'file_path', 'language'].map(name => ({ name, dataType: ZVecDataType.STRING })),
    vectors: [{ name: 'code_embedding', dataType: ZVecDataType.VECTOR_FP32, dimension: 384,
      indexParams: { indexType: ZVecIndexType.HNSW, metricType: ZVecMetricType.COSINE } }] });
  const col = ZVecCreateAndOpen(path.join(storage, 'knowledge.db'), schema);
  assert.equal(col.insertSync({ id: 'existing', vectors: { code_embedding: new Array(384).fill(0.1) },
    fields: { text_content: 'old', file_path: path.join(root, 'old.js'), language: 'js' } }).ok, true);
  col.closeSync();
  fs.writeFileSync(path.join(storage, 'index-manifest.json'), JSON.stringify({ version: 1, projectRoot: root,
    embeddingModel: 'Xenova/all-MiniLM-L6-v2', embeddingDimensions: 384, chunkSize: 1000, chunkOverlap: 200,
    files: { 'old.js': { hash: 'old', chunks: 2 } } }));
  process.env.PROJECT_ROOT = root;
  process.env.ZVEC_MCP_SKIP_MAIN = '1';
  const { initializeKnowledgeBase, ensureCollection } = await import(pathToFileURL(path.resolve('zvec-mcp-bridge.js')).href);
  await assert.rejects(initializeKnowledgeBase(), /manifest expects 2/);
  assert.equal(ensureCollection().stats.docCount, 1);
  ensureCollection().closeSync();
});
