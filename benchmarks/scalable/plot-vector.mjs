import { readFile } from 'node:fs/promises';

const files = process.argv.slice(2);
if (!files.length) throw new Error('Pass one or more measured vector JSON reports');
const rows = await Promise.all(files.map(async file => JSON.parse(await readFile(file, 'utf8'))));
rows.sort((a, b) => a.config['vector-count'] - b.config['vector-count']);
const values = rows.map(({ config, results }) => ({
    count: config['vector-count'],
    p95: results.p95Ms,
    tuned: (config['hnsw-m'] ?? 50) !== 50 || (config['hnsw-ef-construction'] ?? 500) !== 500,
    completeness: results.statsAfterOptimize?.indexCompleteness?.embedding
}));
if (values.some(row => row.completeness !== 1 || !Number.isFinite(row.p95)) ||
    new Set(values.map(row => row.count)).size !== values.length) {
    throw new Error('Provide one successful report with a complete HNSW index per size');
}

const width = 720;
const left = 84;
const right = 28;
const top = 96;
const bottom = 274;
const barSpace = (width - left - right) / values.length;
const max = Math.max(...values.map(row => row.p95)) * 1.18;
const labels = new Intl.NumberFormat('en', { notation: 'compact' });
const bars = values.map(({ count, p95, tuned }, index) => {
    const x = left + barSpace * (index + 0.5);
    const height = p95 / max * (bottom - top);
    return `<rect x="${x - 26}" y="${bottom - height}" width="52" height="${height}" rx="3" fill="${tuned ? '#227663' : '#365a83'}"/>
    <text x="${x}" y="${bottom - height - 8}" text-anchor="middle">${p95.toFixed(3)}</text>
    <text x="${x}" y="${bottom + 23}" text-anchor="middle">${labels.format(count)}</text>`;
}).join('\n');
process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="335" viewBox="0 0 ${width} 335" role="img" aria-labelledby="title description">
<title id="title">Zvec p95 query latency by collection size</title>
<desc id="description">Measured p95 engine latency for each completed HNSW run. Values are milliseconds.</desc>
<rect width="${width}" height="335" fill="#ffffff"/>
<g font-family="system-ui, sans-serif" font-size="14" fill="#172e2a">
<text x="36" y="34" font-size="21" font-weight="600">Zvec p95 query latency by collection size</text>
<text x="36" y="58" fill="#52645f">Engine only, warm queries · milliseconds</text>
<rect x="36" y="73" width="13" height="13" rx="2" fill="#365a83"/>
<text x="56" y="84">Zvec defaults</text>
<rect x="175" y="73" width="13" height="13" rx="2" fill="#227663"/>
<text x="195" y="84">Tuned construction</text>
<line x1="${left}" y1="${bottom}" x2="${width - right}" y2="${bottom}" stroke="#81928d"/>
<text x="${left - 10}" y="${bottom + 4}" text-anchor="end">0</text>
${bars}
<text x="${(width + left - right) / 2}" y="322" text-anchor="middle">Vectors in collection</text>
</g>
</svg>\n`);
