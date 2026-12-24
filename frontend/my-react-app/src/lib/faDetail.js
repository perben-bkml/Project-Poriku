const SIGN = "[-−–﹣－]";
const CURRENCY = String.raw`(?:\p{Sc}|Rp\.?|IDR|USD|EUR|SGD|JPY|GBP|AUD|MYR)`;
const NUMBER = String.raw`(?:\d{1,3}(?:[ '’]\d{3})+|\d+)(?:[.,]\d+)*`;
const AMOUNT = new RegExp([
    String.raw`(?<![\p{L}\d.,/])(?<open>\(\s*)?(?<sign1>${SIGN}\s*)?(?<prefix>${CURRENCY}\s*)?(?<innerOpen>\(\s*)?(?<sign2>${SIGN}\s*)?`,
    String.raw`(?<number>${NUMBER})(?:\s*(?<unit>%|${CURRENCY}))?(?:\s*(?<sign3>${SIGN})(?!\s*(?:${CURRENCY}\s*)?\d))?(?:\s*(?<close>\)))?`,
    String.raw`(?![\p{L}\d/]|[.,]\d|${SIGN}\s*\d)`,
].join(""), "giu");
const GROUPED_NUMBER = /^(?:\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:[ '’]\d{3})+(?:[.,]\d+)?)$/u;
const CURRENCY_FORMAT = new RegExp(CURRENCY, "iu");
const NEGATIVE_SIGN = new RegExp(SIGN, "u");

function columnKind(text) {
    if (/%|\bpersen(?:tase)?\b|\bpercentage\b/i.test(text)) return "Persentase";
    if (/\b(?:rp|idr|rupiah|nominal|pagu|realisasi|anggaran|saldo|belanja|dana)\b/i.test(text)) return "Mata uang";
    return "";
}

function negativeAmounts(text, column = "") {
    const normalized = text.replace(/[\u00a0\u202f]/g, " ");
    let previous;
    const matches = [];
    for (const match of normalized.matchAll(AMOUNT)) {
        const [value] = match;
        const { open, innerOpen, close, sign1, sign2, sign3, prefix, number, unit } = match.groups;
        const negative = Boolean(sign1 || sign2 || sign3 || ((open || innerOpen) && close));
        // In a range such as 10% – 20%, the dash separates two positive values.
        const range = previous && !previous.negative && sign1?.trim() !== sign1
            && /^\s+$/.test(normalized.slice(previous.end, match.index));
        previous = { negative, end: match.index + value.length };
        if (!negative || range) continue;
        const kind = unit === "%" ? "Persentase"
            : (prefix || unit) ? "Mata uang"
            : column || (GROUPED_NUMBER.test(number) ? "Mata uang" : "");
        if (kind) matches.push({ value: value.trim(), kind });
    }
    return matches;
}

async function readExcel(file) {
    const { read, utils } = await import("xlsx");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
    const isOle = bytes[0] === 0xd0 && bytes[1] === 0xcf;
    const isBiff = bytes[0] === 0x09 && [0, 2, 4, 8].includes(bytes[1]);
    const header = new TextDecoder().decode(bytes.subarray(0, 4096)).trimStart();
    const isXmlOrHtml = /^(?:<\?xml\b|<!doctype\s+html\b|<html\b|<table\b|<workbook\b)/i.test(header);
    if (!(isZip || isOle || isBiff || isXmlOrHtml)) throw new Error("Berkas Excel tidak dapat dibaca.");
    const workbook = read(bytes, { cellNF: true, cellHTML: false });
    const matches = [];

    for (const name of workbook.SheetNames) {
        const sheet = workbook.Sheets[name];
        const columns = new Map();
        const addresses = Object.keys(sheet).filter(address => /^[A-Z]+[1-9]\d*$/.test(address))
            .map(address => ({ address, ...utils.decode_cell(address) }))
            .sort((a, b) => a.r - b.r || a.c - b.c);
        for (const { address, c } of addresses) {
            const cell = sheet[address];
            const label = columns.get(c) || "";
            const location = `Sheet “${name}” · ${address}`;
            if (typeof cell.v === "string" && cell.t === "s") {
                for (const match of negativeAmounts(cell.v, columnKind(label))) {
                    matches.push({ ...match, location, context: label });
                }
                if (columnKind(cell.v) && !/\d/.test(cell.v)) columns.set(c, cell.v.trim());
            } else if (cell.t === "n" && cell.v < 0) {
                const format = (cell.z || "").replace(/\[\$-[^\]]+\]/g, "");
                const displayed = cell.w || "";
                const isPercentage = format.replace(/"[^"]*"|\\./g, "").includes("%");
                const kind = isPercentage || displayed.includes("%") ? "Persentase"
                    : (CURRENCY_FORMAT.test(displayed) || CURRENCY_FORMAT.test(format)) ? "Mata uang"
                    : columnKind(label);
                if (!kind) continue;
                const value = negativeAmounts(displayed, kind)[0]?.value
                    || (isPercentage
                        ? new Intl.NumberFormat("id-ID", { style: "percent", maximumFractionDigits: 12 }).format(cell.v)
                        : new Intl.NumberFormat("id-ID", { maximumFractionDigits: 12 }).format(cell.v));
                matches.push({ value, kind, location, context: label });
            }
        }
    }
    return { matches };
}

function pdfLines(items) {
    const positions = items.filter(item => item.str?.trim())
        .map(({ str, transform, width, height }) => ({
            text: str, x: transform[4], y: transform[5], width, height,
        }))
        .sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const item of positions) {
        const row = rows.at(-1);
        if (row && Math.abs(row[0].y - item.y) <= Math.max(2, item.height / 3)) row.push(item);
        else rows.push([item]);
    }
    return rows.map(row => {
        const cells = [];
        for (const item of row.sort((a, b) => a.x - b.x)) {
            const previous = cells.at(-1);
            const gap = previous ? item.x - previous.end : Infinity;
            if (gap > Math.max(4, item.height)) {
                cells.push({ text: item.text, x: item.x, end: item.x + item.width });
            } else {
                previous.text += (gap > item.height * 0.12 ? " " : "") + item.text;
                previous.end = Math.max(previous.end, item.x + item.width);
            }
        }
        return cells;
    });
}

async function readPdf(file) {
    const { getDocument, GlobalWorkerOptions } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { default: workerUrl } = await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url");
    GlobalWorkerOptions.workerSrc = workerUrl;
    const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    const matches = [];
    const unreadablePages = [];
    let pagesChecked = 0;
    try {
        const pdf = await task.promise;
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            const page = await pdf.getPage(pageNumber);
            const { items } = await page.getTextContent();
            const lines = pdfLines(items);
            if (!lines.length) unreadablePages.push(pageNumber);
            else pagesChecked++;
            let headers = [];
            for (const [row, cells] of lines.entries()) {
                const labels = cells.filter(cell => columnKind(cell.text) && !NEGATIVE_SIGN.test(cell.text));
                if (cells.length > 1 && labels.length && !cells.some(cell => /\d/.test(cell.text))) {
                    headers = cells.map(cell => ({ ...cell, kind: columnKind(cell.text) }));
                }
                const context = cells.map(cell => cell.text.trim()).join(" · ");
                for (const cell of cells) {
                    const center = (cell.x + cell.end) / 2;
                    const header = headers.find((item, index) =>
                        center >= (item.x + (headers[index - 1]?.end ?? item.x - 20)) / 2 &&
                        center <= (item.end + (headers[index + 1]?.x ?? item.end + 20)) / 2);
                    for (const match of negativeAmounts(cell.text, header?.kind)) {
                        matches.push({ ...match, location: `Halaman ${pageNumber} · baris teks ${row + 1}`, context });
                    }
                }
            }
            page.cleanup();
        }
    } finally {
        await task.destroy();
    }
    return { matches, unreadablePages, pagesChecked };
}

export function checkFaDetail(file) {
    if (/\.pdf$/i.test(file.name)) return readPdf(file);
    if (/\.xlsx?$/i.test(file.name)) return readExcel(file);
    throw new Error("Pilih berkas PDF atau Excel (.xlsx atau .xls).");
}
