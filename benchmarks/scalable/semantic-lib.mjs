// File-level lexical retrieval and evaluation shared by the semantic benchmark.
export function tokenize(text) {
    return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
}

export function buildBm25Index(documents) {
    const postings = new Map();
    let totalLength = 0;
    for (const document of documents) {
        const terms = tokenize(`${document.file}\n${document.content}`);
        totalLength += terms.length;
        const frequencies = new Map();
        for (const term of terms) frequencies.set(term, (frequencies.get(term) || 0) + 1);
        for (const [term, frequency] of frequencies) {
            if (!postings.has(term)) postings.set(term, []);
            postings.get(term).push({ file: document.file, frequency, length: terms.length });
        }
    }
    const count = documents.length;
    const averageLength = totalLength / count || 1;
    for (const [term, entries] of postings) {
        postings.set(term, { entries, idf: Math.log(1 + (count - entries.length + 0.5) / (entries.length + 0.5)) });
    }
    return { postings, averageLength };
}

export function searchBm25(index, query, limit) {
    const scores = new Map();
    for (const term of new Set(tokenize(query))) {
        const posting = index.postings.get(term);
        if (!posting) continue;
        for (const { file, frequency, length } of posting.entries) {
            const denominator = frequency + 1.2 * (0.25 + 0.75 * (length / index.averageLength));
            const score = posting.idf * ((frequency * 2.2) / denominator);
            scores.set(file, (scores.get(file) || 0) + score);
        }
    }
    return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([file]) => file);
}

export function reciprocalRankFusion(rankings, limit, constant = 60) {
    const scores = new Map();
    for (const ranking of rankings) {
        for (const [index, file] of [...new Set(ranking)].entries()) {
            scores.set(file, (scores.get(file) || 0) + 1 / (constant + index + 1));
        }
    }
    return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([file]) => file);
}

export function measure(query, rankedFiles) {
    const relevant = new Map(Array.isArray(query.relevant)
        ? query.relevant.map(file => [file, 1]) : Object.entries(query.relevant));
    const unique = [...new Set(rankedFiles)];
    if (!relevant.size) return { noAnswerFalsePositive: unique.length > 0 ? 1 : 0 };
    const recall = k => unique.slice(0, k).filter(file => relevant.has(file)).length / relevant.size;
    const first = unique.slice(0, 10).findIndex(file => relevant.has(file));
    const dcg = grades => grades.reduce((sum, grade, i) => sum + (2 ** grade - 1) / Math.log2(i + 2), 0);
    const ideal = [...relevant.values()].sort((a, b) => b - a).slice(0, 10);
    return { recall5: recall(5), recall10: recall(10), mrr10: first < 0 ? 0 : 1 / (first + 1), ndcg10: dcg(unique.slice(0, 10).map(file => relevant.get(file) || 0)) / dcg(ideal) };
}

export function validateQueries(queries, names) {
    const ids = new Set();
    const texts = new Set();
    for (const q of queries) {
        if (typeof q.id !== 'string' || !q.id.trim() || typeof q.query !== 'string' || !q.query.trim()) throw new Error('Each query needs a non-empty id and query.');
        const normalized = q.query.trim().toLowerCase().replace(/\s+/g, ' ');
        if (ids.has(q.id) || texts.has(normalized)) throw new Error(`Duplicate query id or text: ${q.id}`);
        ids.add(q.id); texts.add(normalized);
        if (!q.relevant || typeof q.relevant !== 'object') throw new Error(`Missing relevance labels for ${q.id}.`);
        const entries = Array.isArray(q.relevant) ? q.relevant.map(file => [file, 1]) : Object.entries(q.relevant);
        if (new Set(entries.map(([file]) => file)).size !== entries.length) throw new Error(`Duplicate relevance label for ${q.id}.`);
        for (const [file, grade] of entries) {
            if (!names.has(file) || !Number.isInteger(grade) || grade < 1) throw new Error(`Invalid relevance label for ${q.id}: ${file}.`);
        }
    }
    if (!queries.length) throw new Error('No queries selected.');
}
