import { pjkSpmFromSpp } from "./pjkSpm.js";

const text = value => String(value ?? "").trim();
const markerPrefix = "SAKTI:";

export function saktiSpmKey(value) {
    const match = text(value).match(/^(\d{1,5})\s*[AT]?$/i);
    return match && Number(match[1]) ? match[1].padStart(5, "0") : "";
}

export function saktiSpmKeys(value) {
    const keys = text(value).split(/[,&]/).map(saktiSpmKey);
    return keys.every(Boolean) ? [...new Set(keys)].sort() : [];
}

export function saktiNumberComparison(current, proposed, suffix) {
    const previous = text(current);
    const keys = saktiSpmKeys(previous);
    const next = saktiSpmKeys(proposed);
    const correctSuffix = previous.split(/[,&]/).every(part => {
        const ending = text(part).match(/[AT]$/i)?.[0];
        return !ending || ending.toUpperCase() === suffix;
    });
    if (!previous) return "missing";
    if (!correctSuffix || !keys.length || keys.some(key => !next.includes(key))) return "different";
    return keys.length === next.length ? "equal" : "partial";
}

export function saktiDrppDocument(value) {
    const match = text(value).match(/^(\d{1,5})\s*\/\s*DRPP\s*\/\s*(\d+)\s*\/\s*(\d{4})$/i);
    return match ? `${match[1].padStart(5, "0")}/DRPP/${match[2]}/${match[3]}` : "";
}

export function saktiDrppKey(value, year) {
    const match = text(value).match(/^(\d{1,5})(?:\s*\/\s*DRPP\s*\/\s*\d+\s*\/\s*(\d{4}))?$/i);
    return match && (!match[2] || match[2] === String(year)) && Number(match[1])
        ? match[1].padStart(5, "0") : "";
}

export function saktiAmount(value) {
    const raw = text(value).replace(/^Rp\.?\s*/i, "");
    if (!/^(?:\d+|\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+)$/.test(raw)) return null;
    const amount = Number(raw.replace(/[.,]/g, ""));
    return Number.isSafeInteger(amount) ? amount : null;
}

export function parseSaktiDrpp(textTable, year) {
    const rows = textTable.replace(/^\uFEFF/, "").split(/\r?\n/).flatMap((line, index) => {
        if (!line.trim()) return [];
        const cells = line.split("\t").map(text);
        if (/^(?:no\.?|nomor)\s+drpp$/i.test(cells[0])) return [];
        const [drpp, , , , , rawSpp, , rawAmount] = cells;
        const key = saktiDrppKey(drpp, year);
        const sppKey = saktiSpmKey(rawSpp);
        const spp = sppKey ? `${sppKey}T` : "";
        const id = index + 1;
        const result = { id, drpp, key, spp, spm: pjkSpmFromSpp(spp), amount: saktiAmount(rawAmount) };
        if (!key || !/\/\s*DRPP\s*\//i.test(drpp)) result.issue = "Nomor DRPP tidak valid atau berbeda tahun.";
        else if (!rawSpp) result.issue = "Nomor SPP belum tersedia di SAKTI.";
        else if (!sppKey || !/^\d{1,5}\s*T?$/i.test(rawSpp)) result.issue = "Nomor SPP tidak valid.";
        else if (result.amount === null) result.issue = "Kolom Jumlah tidak valid.";
        return [result];
    });

    const byKey = new Map();
    for (const row of rows) {
        if (row.issue) continue;
        const previous = byKey.get(row.key);
        if (!previous) byKey.set(row.key, row);
        else if (saktiDrppDocument(previous.drpp) === saktiDrppDocument(row.drpp)
            && previous.spp === row.spp && previous.amount === row.amount) {
            row.issue = "Baris duplikat di sumber.";
        } else {
            previous.issue = row.issue = "Nomor DRPP berulang dengan rincian berbeda.";
        }
    }
    return rows;
}

export function readSaktiLink(value) {
    const raw = text(value);
    if (!raw.startsWith(markerPrefix)) return null;
    try {
        const link = JSON.parse(raw.slice(markerPrefix.length));
        return Array.isArray(link?.spms) && link.spms.every(spm => typeof spm === "string" && saktiSpmKey(spm) === spm)
            && typeof link.date === "string" && (!link.date || /^\d{4}-\d{2}-\d{2}$/.test(link.date)) ? link : null;
    } catch {
        return null;
    }
}

export const writeSaktiLink = (spms, date) => markerPrefix + JSON.stringify({ spms, date });

const paymentKey = (spm, unit) => JSON.stringify([spm, unit]);

export function indexSaktiPayments(payments) {
    const index = new Map();
    for (const payment of payments) {
        const key = paymentKey(payment.spm, payment.unit);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(payment);
    }
    return index;
}

export function saktiPaymentDate(spms, unit, payments) {
    if (!spms.length) return { status: "review", reason: "Nomor SPM belum lengkap." };
    if (!unit) return { status: "review", reason: "Unit Kerja belum dipetakan ke Pembayaran BP." };
    const matches = spms.map(spm => payments.get(paymentKey(spm, unit)) || []);
    if (matches.some(rows => rows.length > 1)) {
        return { status: "review", reason: "Ada lebih dari satu pembayaran untuk SPM dan Unit Kerja yang sama." };
    }
    if (matches.some(rows => !rows[0]?.date)) {
        return { status: "waiting", reason: "Menunggu Tanggal SP2D di Pembayaran BP." };
    }
    const dates = new Set(matches.map(([payment]) => payment.date));
    return dates.size === 1
        ? { status: "matched", date: [...dates][0], reason: "Tanggal SP2D dari Pembayaran BP." }
        : { status: "review", reason: "Tanggal SP2D berbeda untuk beberapa SPM dalam satu pengajuan." };
}
