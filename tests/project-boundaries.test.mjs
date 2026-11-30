import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-boundaries-'));
const root = path.join(temp, 'project');
await fs.mkdir(root);
await fs.writeFile(path.join(root, 'allowed.js'), 'export const value = 1;');
await fs.writeFile(path.join(root, '.env.production.js'), 'synthetic secret');
await fs.writeFile(path.join(root, 'credentials.js'), 'synthetic secret');
await fs.writeFile(path.join(root, 'MySecret.js'), 'synthetic secret');
await fs.writeFile(path.join(temp, 'outside.js'), 'outside project');
await fs.symlink(path.join(temp, 'outside.js'), path.join(root, 'escape.js'));
await fs.symlink(path.join(root, 'credentials.js'), path.join(root, 'alias.js'));
process.env.PROJECT_ROOT = root;
process.env.ZVEC_EXCLUDE_FILES = 'MySecret.js';
process.env.ZVEC_MCP_SKIP_MAIN = '1';
const { resolveProjectSource, collectProjectFiles, chunkText } = await import(pathToFileURL(path.resolve('zvec-mcp-bridge.js')).href);

test('only supported source files within the real project root are readable', async () => {
  assert.equal(await resolveProjectSource('allowed.js'), path.join(root, 'allowed.js'));
  for (const candidate of ['../outside.js', path.join(temp, 'outside.js'), 'escape.js', 'alias.js', '.env.production.js', 'credentials.js', 'MySecret.js']) {
    await assert.rejects(resolveProjectSource(candidate), candidate);
  }
  assert.deepEqual((await collectProjectFiles()).map(file => path.basename(file)), ['allowed.js']);
});

test('chunking preserves content and configured overlap', () => {
  const text = 'abcdefghijklmnopqrstuvwxyz';
  const chunks = chunkText(text, 10, 3);
  assert.deepEqual(chunks, ['abcdefghij', 'hijklmnopq', 'opqrstuvwx', 'vwxyz']);
  for (let i = 1; i < chunks.length; i++) {
    assert.equal(chunks[i - 1].slice(-3), chunks[i].slice(0, 3));
  }
});
