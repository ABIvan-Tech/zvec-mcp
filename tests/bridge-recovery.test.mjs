import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('preserves an unreadable database and reports the failure', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zvec-mcp-recovery-'));
  const projectRoot = path.join(tempRoot, 'project');
  const dbPath = path.join(projectRoot, '.zvec', 'knowledge.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, 'not-a-real-zvec-db');
  process.env.PROJECT_ROOT = projectRoot;
  process.env.ZVEC_MCP_SKIP_MAIN = '1';
  const bridgeUrl = pathToFileURL(path.resolve('zvec-mcp-bridge.js')).href + '?t=' + Date.now();
  const { ensureCollection } = await import(bridgeUrl);
  assert.throws(() => ensureCollection(), /Existing storage was preserved/);
  assert.equal(fs.readFileSync(dbPath, 'utf8'), 'not-a-real-zvec-db');
});
