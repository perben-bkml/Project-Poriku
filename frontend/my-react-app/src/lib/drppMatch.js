const tableColumn = { activity: 1, spby: 3, amount: 4, recipient: 18 };
const commonWords = new Set(["pembayaran", "belanja", "untuk", "dalam", "kegiatan", "dan", "yang", "atas"]);
const companyPrefixes = new Set(["pt", "cv", "ud", "tbk"]);

export function rupiahUtuh(value) {
    const text = String(value ?? "").normalize("NFKC").trim().replace(/^Rp\.?\s*/i, "");
    const indonesia = /^(\d+|\d{1,3}(?:\.\d{3})+)(?:,(?:00|[-–]))?$/.exec(text);
    const international = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.00)?$/.exec(text);
    const integer = indonesia?.[1] ?? international?.[1];
    if (integer === undefined) return null;
    const amount = Number(integer.replace(/[.,]/g, ""));
    return Number.isSafeInteger(amount) ? amount : null;
}

const words = value => (String(value ?? "").normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);

function recipientKey(value) {
    const tokens = words(value);
    if (["bpp", "bendahara"].includes(tokens[0])) return "";
    return tokens.filter(token => !companyPrefixes.has(token)).join(" ");
}

function sameActivity(left, right) {
    const meaningful = value => [...new Set(words(value).filter(word => !commonWords.has(word)))];
    const a = meaningful(left), b = meaningful(right);
    const overlap = a.filter(word => b.includes(word)).length;
    const shorter = Math.min(a.length, b.length);
    if (shorter === 1) return a.length === b.length && a[0] === b[0] && a[0].length >= 5;
    return overlap >= 2 && overlap / shorter >= 0.75;
}

function evidence(entry, rows) {
    const recipient = recipientKey(entry.recipient);
    const nameMatch = Boolean(recipient) && rows.some(row => recipientKey(row[tableColumn.recipient]) === recipient);
    const textMatch = rows.some(row => sameActivity(entry.description, row[tableColumn.activity])
        || sameActivity(entry.recipient + " " + entry.description, row[tableColumn.activity]));
    return Number(nameMatch) + Number(textMatch);
}

// A DRPP line can cover a single table row or all rows sharing one Nomor SPBY.
// Arbitrary subsets with the same sum provide no evidence that the rows belong together.
function tableCandidates(rows) {
    const bySpby = new Map();
    const candidates = rows.map((row, index) => {
        const amount = rupiahUtuh(row[tableColumn.amount]);
        const spby = String(row[tableColumn.spby] ?? "").normalize("NFKC").replace(/\s+/g, "").toUpperCase();
        const item = { indexes: [index], amount, rows: [row] };
        if (spby && !/^[-–—.]+$/.test(spby)) {
            if (!bySpby.has(spby)) bySpby.set(spby, []);
            bySpby.get(spby).push(item);
        }
        return item;
    });
    for (const group of bySpby.values()) {
        if (group.length < 2 || group.some(item => item.amount === null)) continue;
        const amount = group.reduce((sum, item) => sum + item.amount, 0);
        if (Number.isSafeInteger(amount)) {
            candidates.push({ indexes: group.flatMap(item => item.indexes), amount, rows: group.flatMap(item => item.rows) });
        }
    }
    return candidates;
}

export function matchDrppRows(entries, rows) {
    const candidates = tableCandidates(rows);
    const claims = new Map();
    const results = entries.map(entry => {
        const exact = candidates.filter(candidate => candidate.amount === entry.amount)
            .map(candidate => ({ ...candidate, score: evidence(entry, candidate.rows) }));
        const bestScore = exact.reduce((score, candidate) => Math.max(score, candidate.score), -1);
        const best = exact.filter(candidate => candidate.score === bestScore);
        if (best.length === 1) {
            const [match] = best;
            const recipient = recipientKey(entry.recipient);
            const recipients = match.rows.map(row => recipientKey(row[tableColumn.recipient]));
            if (!bestScore && recipient && recipients.every(name => name && name !== recipient)) {
                return { entry, possible: best, reason: "Nominal sama, tetapi penerima berbeda." };
            }
            for (const index of match.indexes) claims.set(index, (claims.get(index) || 0) + 1);
            return { entry, match };
        }
        const possible = exact.length ? best : candidates.filter(candidate => evidence(entry, candidate.rows));
        return { entry, possible, reason: exact.length ? "Beberapa baris memiliki nominal yang sama."
            : possible.length ? "Nama atau keperluan mirip, tetapi nominal berbeda."
            : "Tidak ada baris yang cocok dengan nominal atau keterangan." };
    });

    const matchedIndexes = new Set();
    const review = [];
    for (const {entry, match, possible, reason} of results) {
        if (match && match.indexes.every(index => claims.get(index) === 1)) {
            for (const index of match.indexes) matchedIndexes.add(index);
        } else {
            review.push({ entry, reason: reason || "Baris ajuan yang sama cocok dengan lebih dari satu rincian DRPP.",
                candidates: [...new Set((possible || [match]).flatMap(candidate => candidate.indexes))] });
        }
    }
    return { indexes: [...matchedIndexes].sort((a, b) => a - b), review };
}
