import { periodDate } from "./anggaranPeriod.js";
import { saktiSpmKey, saktiSpmKeys } from "./saktiDrpp.js";

export function planSaktiPjkDates(source, targets) {
    const bySpm = new Map();
    const results = [];
    for (const entry of source) {
        const key = saktiSpmKey(entry.spp);
        if (!key) {
            results.push({ key: `source-${entry.row}`, numbers: entry.spp, status: "skipped",
                reason: "Nomor SPP SAKTI tidak valid." });
            continue;
        }
        if (!bySpm.has(key)) bySpm.set(key, { dates: new Set(), invalid: false, matched: false });
        const item = bySpm.get(key);
        const date = periodDate(entry.date);
        if (date) item.dates.add(date);
        else if (entry.date) item.invalid = true;
    }
    const counts = new Map();
    for (const target of targets) counts.set(target.id, (counts.get(target.id) || 0) + 1);

    for (const target of targets) {
        if (!target.verified) continue;
        const keys = saktiSpmKeys(target.numbers);
        const entries = keys.map(key => bySpm.get(key));
        if (!entries.some(Boolean)) continue;
        const result = { key: `target-${target.row}`, ...target };
        for (const entry of entries) {
            if (entry) entry.matched = true;
        }
        if (counts.get(target.id) > 1) {
            result.reason = "Nomor antrian pengajuan tercatat lebih dari sekali.";
        } else if (entries.some(entry => entry?.invalid || entry?.dates.size > 1)) {
            result.reason = "Tanggal SP2D untuk SPP yang sama tidak valid atau berbeda di sumber.";
        } else if (entries.some(entry => !entry?.dates.size)) {
            result.reason = "Tanggal SP2D belum tersedia untuk semua SPM pengajuan ini.";
        } else {
            const dates = new Set(entries.flatMap(entry => [...entry.dates]));
            if (dates.size === 1) result.date = [...dates][0];
            else result.reason = "Pengajuan ini memiliki beberapa SPM dengan tanggal SP2D berbeda.";
        }
        result.status = !result.date ? "skipped" : result.date === target.current ? "same"
            : target.current ? "conflict" : "ready";
        results.push(result);
    }

    for (const [key, item] of bySpm) {
        if (!item.matched) results.push({
            key: `source-${key}T`, numbers: `${key}T`, status: "skipped",
            date: item.dates.size === 1 ? [...item.dates][0] : "",
            reason: item.invalid || item.dates.size > 1 ? "Tanggal SP2D tidak valid atau berbeda di sumber."
                : !item.dates.size ? "Tanggal SP2D belum tersedia di SAKTI."
                : "Tidak ada SPM yang cocok di Sudah Verifikasi.",
        });
    }
    return results;
}
