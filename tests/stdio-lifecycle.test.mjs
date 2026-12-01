import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bridge = fileURLToPath(new URL('../zvec-mcp-bridge.js', import.meta.url));
const mock = fileURLToPath(new URL('../test-support/mock-transformers.mjs', import.meta.url));

async function openBridge(root, options = {}) {
    const transport = new StdioClientTransport({
        command: process.execPath,
        args: ['--import', mock, bridge],
        env: {
            PROJECT_ROOT: root,
            ZVEC_EXTENSIONS: '.js',
            ZVEC_EMBEDDING_DIMENSIONS: '384',
            CHOKIDAR_USEPOLLING: '1',
            ...options
        },
        stderr: 'pipe'
    });
    let logs = '';
    transport.stderr.on('data', chunk => { logs += chunk; });
    const client = new Client({ name: 'lifecycle-test', version: '1.0.0' });
    try {
        await client.connect(transport);
    } catch (error) {
        await client.close();
        throw new Error(logs, { cause: error });
    }
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    return {
        close: () => client.close(),
        call,
        async status() {
            const response = await call('get_knowledge_status');
            return JSON.parse(response.content[0].text);
        },
        async search(query, include_paths = []) {
            const response = await call('search_project_knowledge', { query, include_paths });
            return response.content[0].text;
        },
        logs: () => logs
    };
}

async function until(check, bridge) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (await check()) return;
        await delay(50);
    }
    assert.fail('Timed out waiting for indexing.\n' + bridge.logs());
}

test('stdio watches add/change/delete and reconciles persisted data after restart', { timeout: 30000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-lifecycle-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const anchor = path.join(root, 'anchor.js');
    const changed = path.join(root, 'changed.js');
    await fs.writeFile(anchor, 'export const originalAnchor = 1;');

    const first = await openBridge(root);
    try {
        await until(async () => {
            const status = await first.status();
            return status.initializationState === 'ready' && status.metrics.watcherActive;
        }, first);
        assert.equal((await first.status()).docCount, 1);

        await fs.writeFile(changed, 'export const addedMarker = 1;');
        await until(async () => (await first.search('addedMarker', ['changed.js'])).includes('addedMarker'), first);
        const manual = await Promise.all([
            first.call('index_file', { file_path: 'changed.js' }),
            first.call('index_file', { file_path: 'changed.js' })
        ]);
        for (const response of manual) assert.match(response.content[0].text, /Successfully indexed/);
        assert.equal((await first.status()).docCount, 2);

        await fs.writeFile(changed, 'export const updatedMarker = 2;');
        await until(async () => (await first.search('updatedMarker', ['changed.js'])).includes('updatedMarker'), first);
        assert.doesNotMatch(await first.search('addedMarker'), /addedMarker/);
        assert.match(await first.search('originalAnchor', ['ANCHOR.JS']), /originalAnchor/);
        assert.doesNotMatch(await first.search('updatedMarker', ['anchor.js']), /updatedMarker/);
        assert.equal((await first.status()).totalIndexedFiles, 2);

        await fs.unlink(changed);
        await until(async () => (await first.status()).docCount === 1, first);
        assert.equal((await first.status()).totalIndexedFiles, 1);
    } finally {
        await first.close();
    }

    const offline = path.join(root, 'offline.js');
    await fs.writeFile(offline, 'export const offlineMarker = 3;');
    const second = await openBridge(root);
    try {
        await until(async () => (await second.status()).initializationState === 'ready', second);
        const status = await second.status();
        assert.equal(status.docCount, 2);
        assert.equal(status.totalIndexedFiles, 2);
        assert.equal(status.metrics.indexing.filesUpdated, 1);
        const limited = await second.call('search_project_knowledge', { query: 'marker', top_k: 1, candidate_pool: 2 });
        assert.equal(limited.content[0].text.match(/\nFile: /g)?.length, 1);
        const invalidLimit = await second.call('search_project_knowledge', { query: 'marker', top_k: 2, candidate_pool: 1 });
        assert.equal(invalidLimit.isError, true);
        assert.match(await second.search('originalAnchor'), /originalAnchor/);
        assert.match(await second.search('offlineMarker'), /offlineMarker/);
        assert.doesNotMatch(await second.search('updatedMarker'), /updatedMarker/);
        const rebuild = await second.call('initialize_project_knowledge', { force_rebuild: true });
        assert.equal(rebuild.isError ?? false, false);
        assert.equal((await second.status()).docCount, 2);
    } finally {
        await second.close();
    }
});

test('stdio indexes multiple embedding batches and replaces longer files with fewer chunks', { timeout: 15000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-batched-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const file = path.join(root, 'sample.js');
    await fs.writeFile(file, '// indexed marker\n'.padEnd(7201, ' '));
    const bridge = await openBridge(root, { ZVEC_INDEX_EMBEDDING_BATCH_SIZE: '8' });
    try {
        await until(async () => (await bridge.status()).docCount === 10, bridge);
        const failingReplacement = 'export const rejected = 1;'.padEnd(7100, ' ') + 'forceMockEmbeddingFailure';
        await fs.writeFile(file, failingReplacement);
        const failed = await bridge.call('index_file', { file_path: 'sample.js' });
        assert.equal(failed.isError, true);
        assert.equal((await bridge.status()).docCount, 10);
        assert.match(await bridge.search('indexed marker'), /indexed marker/);
        await fs.writeFile(file, 'export const shortened = 1;');
        await until(async () => (await bridge.status()).docCount === 1, bridge);
        assert.match(await bridge.search('shortened'), /shortened/);
    } finally {
        await bridge.close();
    }
});

test('embedding dimension mismatch surfaces through stdio without inserting chunks', { timeout: 15000 }, async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zvec-dimensions-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await fs.writeFile(path.join(root, 'sample.js'), 'export const value = 42;');
    const bridge = await openBridge(root, { ZVEC_EMBEDDING_DIMENSIONS: '3' });
    try {
        const response = await bridge.call('initialize_project_knowledge');
        assert.equal(response.isError, true);
        assert.match(response.content[0].text, /Files with errors: 1/);
        const status = await bridge.status();
        assert.equal(status.docCount, 0);
        assert.equal(status.totalIndexedFiles, 0);
        assert.match(status.metrics.indexing.lastError, /returned 384 dimensions; expected 3/);
    } finally {
        await bridge.close();
    }
});
