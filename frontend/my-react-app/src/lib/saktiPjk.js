const headerText = value => String(value ?? "").toLowerCase().replace(/[.\s]+/g, "");
const headerColumns = row => ({
    spp: row.findIndex(value => /^(?:no|nomor)spp$/.test(headerText(value))),
    date: row.findIndex(value => /^(?:tgl|tanggal)sp2d(?:\/sp3\/sp2b)?$/.test(headerText(value))),
});
const iso = (year, month, day) =>
    [String(year).padStart(4, "0"), String(month).padStart(2, "0"), String(day).padStart(2, "0")].join("-");

function dateFromCell(value, parseDateCode, date1904) {
    if (typeof value === "number") {
        const date = parseDateCode(value, { date1904 });
        return date ? iso(date.y, date.m, date.d) : String(value);
    }
    const text = String(value ?? "").trim();
    const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
    return match ? iso(match[3], match[2], match[1]) : text;
}

export async function readSaktiPjkWorkbook(data) {
    const { read, utils, SSF } = await import("xlsx");
    const sheetRows = 1010;
    const book = read(data, { type: "array", sheetRows });
    const date1904 = book.Workbook?.WBProps?.date1904;
    for (const sheetName of book.SheetNames) {
        const sheet = book.Sheets[sheetName];
        if (!sheet?.["!ref"]) continue;
        const rows = utils.sheet_to_json(sheet, { header: 1, defval: "" });
        const header = rows.findIndex(row => {
            const { spp, date } = headerColumns(row);
            return spp >= 0 && date >= 0;
        });
        if (header < 0) continue;
        const { spp, date } = headerColumns(rows[header]);
        const firstRow = utils.decode_range(sheet["!ref"]).s.r + 1;
        const source = rows.slice(header + 1).flatMap((row, index) => {
            const number = String(row[spp] ?? "").trim();
            const value = dateFromCell(row[date], SSF.parse_date_code, date1904);
            return number || value ? [{ row: firstRow + header + 1 + index, spp: number, date: value }] : [];
        });
        if (source.length > 1000 || (sheet["!fullref"] && utils.decode_range(sheet["!fullref"]).e.r >= sheetRows)) {
            throw new Error("Gunakan berkas dengan maksimal 1.000 baris data SAKTI.");
        }
        if (source.length) return source;
    }
    throw new Error("Data dengan kolom No SPP dan Tgl SP2D/SP3/SP2B tidak ditemukan di Excel.");
}
