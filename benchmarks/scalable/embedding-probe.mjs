import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { homedir, cpus, platform, release, totalmem } from 'node:os';
import { join } from 'node:path';
import { env, pipeline } from '@huggingface/transformers';

const corpus = new URL('../synthetic-v1/corpus/src/', import.meta.url);
const texts = await Promise.all((await readdir(corpus)).sort().map(file => readFile(new URL(file, corpus), 'utf8')));
const model = 'Xenova/all-MiniLM-L6-v2';
const dimensions = 384;
env.localModelPath = env.cacheDir = join(homedir(), '.cache', 'huggingface', 'transformers');
env.allowRemoteModels = false;
if (env.backends?.onnx) env.backends.onnx.logLevel = 'error';
const extractor = await pipeline('feature-extraction', model);
const options = { pooling: 'mean', normalize: true };
const sizes = [1, 2, 4, 8, 16];
const measurements = Object.fromEntries(sizes.map(size => [size, []]));

async function sample(size) {
    const start = performance.now();
    const vectors = [];
    for (let i = 0; i < texts.length; i += size) {
        const batch = texts.slice(i, i + size);
        const { data } = await extractor(batch.length === 1 ? batch[0] : batch, options);
        if (data.length !== batch.length * dimensions) throw new Error('Unexpected embedding shape');
        for (let j = 0; j < data.length; j += dimensions) vectors.push(data.slice(j, j + dimensions));
    }
    return { vectors, duration: performance.now() - start };
}

const reference = (await sample(1)).vectors;
let maxAbsoluteDelta = 0;
const maxDeltaByBatch = {};
for (const size of sizes) {
    const { vectors } = await sample(size);
    maxAbsoluteDelta = 0;
    for (const [i, vector] of vectors.entries()) {
        for (const [j, value] of vector.entries()) {
            if (!Number.isFinite(value)) throw new Error('Non-finite embedding');
            maxAbsoluteDelta = Math.max(maxAbsoluteDelta, Math.abs(value - reference[i][j]));
        }
    }
    maxDeltaByBatch[size] = maxAbsoluteDelta;
}

for (let run = 0; run < 9; run++) {
    for (let offset = 0; offset < sizes.length; offset++) {
        const size = sizes[(run + offset) % sizes.length];
        measurements[size].push((await sample(size)).duration);
    }
}
const modelSha256 = createHash('sha256').update(await readFile(join(env.cacheDir, model, 'onnx/model.onnx'))).digest('hex');
const transformers = JSON.parse(await readFile(new URL('../../node_modules/@huggingface/transformers/package.json', import.meta.url))).version;
const report = {
    node: process.version, os: `${platform()} ${release()} ${process.arch}`, cpu: cpus()[0]?.model, memoryBytes: totalmem(),
    transformers, model, modelSha256, dimensions, texts: texts.length, maxDeltaByBatch,
    measurementsMs: measurements,
    medianMs: Object.fromEntries(sizes.map(size => [size, [...measurements[size]].sort((a, b) => a - b)[4]]))
};
console.log(JSON.stringify(report, null, 2));
