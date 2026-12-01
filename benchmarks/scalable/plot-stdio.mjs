import { readFile } from 'node:fs/promises';

const rows = await Promise.all(process.argv.slice(2).map(async file => {
    const { config, load } = JSON.parse(await readFile(file, 'utf8'));
    const [measurement] = load;
    if (config.mock || load.length !== 1 || measurement.operations !== 1000 || measurement.errors || measurement.timeouts) {
        throw new Error(`Expected a completed 1,000-operation real-model run in ${file}`);
    }
    return { concurrency: config.concurrency, qps: measurement.qps, p95: measurement.p95Ms };
}));
rows.sort((a, b) => a.concurrency - b.concurrency);
if (!rows.length || new Set(rows.map(row => row.concurrency)).size !== rows.length) {
    throw new Error('Provide one real-model report per concurrency');
}

function panel(values, left, label, decimals, color) {
    const top = 104;
    const bottom = 236;
    const width = 300;
    const maximum = Math.max(...values) * 1.26;
    const bars = values.map((value, i) => {
        const height = value / maximum * (bottom - top);
        const x = left + (i + 0.5) * width / rows.length;
        return `<rect x="${x - 16}" y="${bottom - height}" width="32" height="${height}" rx="3" fill="${color}"/>
<text x="${x}" y="${bottom - height - 7}" text-anchor="middle">${value.toFixed(decimals)}</text>
<text x="${x}" y="${bottom + 22}" text-anchor="middle">${rows[i].concurrency}</text>`;
    }).join('\n');
    return `<text x="${left}" y="90" font-weight="600">${label}</text>
<line x1="${left}" y1="${bottom}" x2="${left + width}" y2="${bottom}" stroke="#81928d"/>
<text x="${left - 8}" y="${bottom + 4}" text-anchor="end">0</text>
${bars}
<text x="${left + width / 2}" y="284" text-anchor="middle" fill="#52645f">Maximum in-flight requests</text>`;
}

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="304" viewBox="0 0 720 304" role="img" aria-labelledby="title description">
<title id="title">MCP stdio throughput and tail latency</title>
<desc id="description">Comparison of measured throughput and p95 round-trip latency across client concurrency levels, using real MiniLM embeddings.</desc>
<rect width="720" height="304" fill="#fff"/>
<g font-family="system-ui, sans-serif" font-size="13" fill="#172e2a">
<text x="36" y="34" font-size="21" font-weight="600">MCP stdio throughput and tail latency</text>
<text x="36" y="58" fill="#52645f">1,000 operations per run · 40 unique queries · real MiniLM embeddings</text>
${panel(rows.map(row => row.qps), 36, 'Throughput · requests/s', 0, '#227663')}
${panel(rows.map(row => row.p95), 385, 'Round-trip p95 · ms', 1, '#365a83')}
</g>
</svg>\n`);
