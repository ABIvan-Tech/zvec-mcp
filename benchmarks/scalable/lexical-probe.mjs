import { readFile, readdir } from 'node:fs/promises';
import { buildBm25Index, searchBm25, tokenize } from './semantic-lib.mjs';

const corpus = new URL('../synthetic-v1/corpus/src/', import.meta.url);
const fixture = await Promise.all((await readdir(corpus)).sort().map(async file => ({
    file, content: await readFile(new URL(file, corpus), 'utf8')
})));
const queries = (await readFile(new URL('../synthetic-v1/queries.jsonl', import.meta.url), 'utf8'))
    .trim().split('\n').map(line => JSON.parse(line).query);
const documents = Array.from({ length: 100 }, (_, i) => fixture.map(({ file, content }) => ({
    file: `copy-${i}/${file}`, content
}))).flat();
const topK = 15;

function buildScanIndex() {
    const df = new Map();
    const rows = documents.map(({ file, content }) => {
        const words = tokenize(`${file}\n${content}`);
        const tf = new Map();
        for (const word of words) tf.set(word, (tf.get(word) ?? 0) + 1);
        for (const word of tf.keys()) df.set(word, (df.get(word) ?? 0) + 1);
        return { file, tf, length: words.length };
    });
    return { rows, df, averageLength: rows.reduce((sum, row) => sum + row.length, 0) / rows.length };
}

function scanBm25({ rows, df, averageLength }, query) {
    const terms = new Set(tokenize(query));
    const scores = [];
    for (const { file, tf, length } of rows) {
        let score = 0;
        for (const word of terms) {
            const frequency = tf.get(word);
            if (!frequency) continue;
            const count = df.get(word);
            const idf = Math.log(1 + (rows.length - count + 0.5) / (count + 0.5));
            const denominator = frequency + 1.2 * (0.25 + 0.75 * (length / averageLength));
            score += idf * ((frequency * 2.2) / denominator);
        }
        if (score > 0) scores.push([file, score]);
    }
    return scores.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, topK).map(([file]) => file);
}

const measure = operation => {
    const start = performance.now();
    const value = operation();
    return { value, ms: performance.now() - start };
};
const builds = [() => buildScanIndex(), () => buildBm25Index(documents)];
const methods = [scanBm25, (index, query) => searchBm25(index, query, topK)];
const [old, inverted] = builds.map(build => build());
for (const query of queries) {
    if (JSON.stringify(methods[0](old, query)) !== JSON.stringify(methods[1](inverted, query))) {
        throw new Error(`Ranking mismatch for ${query}`);
    }
}
const samples = { scan: [], inverted: [] };
for (let run = 0; run < 9; run++) {
    for (const method of run % 2 ? [1, 0] : [0, 1]) {
        const build = measure(builds[method]);
        const search = measure(() => queries.map(query => methods[method](build.value, query)));
        samples[method === 0 ? 'scan' : 'inverted'].push({ buildMs: build.ms, queryBatchMs: search.ms });
    }
}
const median = values => values.sort((a, b) => a - b)[4];
const medians = Object.fromEntries(Object.entries(samples).map(([method, rows]) => [method, {
    buildMs: median(rows.map(row => row.buildMs)),
    queryBatchMs: median(rows.map(row => row.queryBatchMs))
}]));
console.log(JSON.stringify({ documents: documents.length, queries: queries.length, topK, identicalRankings: true, medians, samples }, null, 2));
