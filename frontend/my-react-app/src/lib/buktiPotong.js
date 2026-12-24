import { columns } from "../components/bendahara/head-data.js";

export const BUPOT_CHECKS = [
    { id: "21", label: "Cek PPh 21", articles: ["21"] },
    { id: "22/23", label: "Cek PPh 22/23", articles: ["22", "23"] },
];

export const BUPOT_GROUPS = [
    { id: "match", label: "Pajak Cocok" },
    { id: "mismatch", label: "Pajak Tidak Cocok" },
    { id: "possible", label: "Kemungkinan Ada Pajak" },
    { id: "none", label: "Tidak Ada Pajak" },
];

const columnIndex = id => columns.findIndex(column => column.id === id);
const PPN_AMOUNT = columnIndex("ppn");
const PPN_INVOICE = columnIndex("bpt ppn");
const TAX_FIELDS = ["21", "22", "23", "f"].map(article => ({
    article,
    nominal: columnIndex(`pph${article}`),
    number: columnIndex(`bpt-pph${article}`),
}));

const text = value => String(value ?? "").trim();
const label = value => text(value).replace(/\s+/g, " ").toLowerCase();
const hasValue = value => !/^(?:[-–—])?$/.test(text(value));
const bupotNumber = value => hasValue(value) ? text(value).toUpperCase() : "";
const rupiah = new Intl.NumberFormat("id-ID", {
    style: "currency", currency: "IDR", minimumFractionDigits: 0, maximumFractionDigits: 2,
});

function amount(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const raw = text(value).replace(/^rp\.?\s*/i, "");
    // Penulisan nominal di Tabel Ajuan memakai titik ribuan.
    if (/^[+-]?\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(raw)) {
        return Number(raw.replace(/\./g, "").replace(",", "."));
    }
    if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(raw)) {
        return Number(raw.replace(/,/g, ""));
    }
    if (/^[+-]?\d+(?:[.,]\d{1,2})?$/.test(raw)) return Number(raw.replace(",", "."));
    return null;
}

export async function readBuktiPotong(file, check) {
    const { read, utils } = await import("xlsx");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 0x03 || bytes[3] !== 0x04) {
        throw new Error("Pilih berkas Excel (.xlsx) hasil ekspor bukti potong.");
    }
    let workbook;
    try {
        workbook = read(bytes, { cellHTML: false });
    } catch {
        throw new Error("Berkas Excel tidak dapat dibaca. Periksa apakah berkas rusak atau terkunci.");
    }

    const reference = new Map(check.articles.map(article => [article, new Map()]));
    let foundHeader = false;
    let validAmounts = 0;
    for (const name of workbook.SheetNames) {
        const rows = utils.sheet_to_json(workbook.Sheets[name], { header: 1, blankrows: false });
        let indexes;
        for (const row of rows) {
            const headers = row.map(label);
            const numberIndex = headers.indexOf("nomor pemotongan");
            const nominalIndex = headers.findIndex(value => /^pajak penghasilan(?:\s*\(\s*rp\.?\s*\))?$/.test(value));
            const articleIndex = headers.indexOf("jenis pajak");
            if ([numberIndex, nominalIndex, articleIndex].every(index => index >= 0)) {
                foundHeader = true;
                indexes = { numberIndex, nominalIndex, articleIndex };
                continue;
            }
            if (!indexes) continue;
            const article = /^(?:(?:pph\s+)?pasal\s+|pph\s*)?(21|22|23)$/.exec(label(row[indexes.articleIndex]))?.[1];
            const records = reference.get(article);
            const number = bupotNumber(row[indexes.numberIndex]);
            if (!records || !number) continue;
            const nominal = amount(row[indexes.nominalIndex]);
            if (nominal !== null) validAmounts++;
            const previous = records.get(number);
            if (!previous) records.set(number, { nominal, conflict: false });
            else if (previous.nominal !== nominal) previous.conflict = true;
        }
    }
    if (!foundHeader) {
        throw new Error("Kolom Nomor Pemotongan, Jenis Pajak, dan Pajak Penghasilan (Rp) tidak ditemukan dalam berkas.");
    }
    if (!validAmounts) {
        throw new Error(`Berkas tidak berisi nominal bukti potong yang dapat diperiksa untuk PPh ${check.id}.`);
    }
    return reference;
}

function compareTax(field, reference) {
    const { article, number, nominal } = field;
    if (!number) return `PPh ${article}: Nomor Bupot belum diisi.`;
    const prefix = `PPh ${article} · Bupot ${number}`;
    const record = reference.get(article).get(number);
    if (!record) {
        const otherArticle = [...reference.entries()].find(([, records]) => records.has(number))?.[0];
        return otherArticle
            ? `${prefix}: Tercatat sebagai PPh ${otherArticle} di Excel.`
            : `${prefix}: Nomor Bupot tidak ditemukan di Excel untuk jenis pajak ini.`;
    }
    if (record.conflict) return `${prefix}: Nomor Bupot memiliki beberapa nominal berbeda di Excel.`;
    if (record.nominal === null) return `${prefix}: Nominal di Excel kosong atau tidak dapat dibaca.`;
    if (nominal === null) return `${prefix}: Nominal pengajuan kosong atau tidak dapat dibaca (Excel: ${rupiah.format(record.nominal)}).`;
    return nominal !== record.nominal
        ? `${prefix}: Nominal pengajuan ${rupiah.format(nominal)} berbeda dari Excel ${rupiah.format(record.nominal)}.`
        : "";
}

export function checkBuktiPotong(rows, check, reference) {
    const groups = Object.fromEntries(BUPOT_GROUPS.map(({ id }) => [id, []]));
    let unchecked = 0;
    for (const row of rows) {
        if (!row.slice(1).some(hasValue)) continue;
        const taxes = TAX_FIELDS.flatMap(({ article, number, nominal }) => {
            const value = amount(row[nominal]);
            const bupot = bupotNumber(row[number]);
            // Zero without a Bupot is an empty tax entry. A Bupot can genuinely certify zero.
            if (!bupot && (!hasValue(row[nominal]) || value === 0)) return [];
            return [{ article, number: bupot, nominal: value }];
        });
        const selected = taxes.filter(field => check.articles.includes(field.article));
        if (selected.length) {
            const reasons = selected.map(field => compareTax(field, reference)).filter(Boolean);
            groups[reasons.length ? "mismatch" : "match"].push({ row, reasons });
        } else if (!taxes.some(field => field.article !== "f") && hasValue(row[PPN_AMOUNT]) && bupotNumber(row[PPN_INVOICE])) {
            groups.possible.push({ row });
        } else if (!taxes.length) {
            groups.none.push({ row });
        } else {
            unchecked++;
        }
    }
    return { groups, unchecked };
}
