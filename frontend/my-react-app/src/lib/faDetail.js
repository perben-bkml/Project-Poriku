const TARGET_COLUMNS = ["%", "Sisa Anggaran"];
const SIGN = "[-−–﹣－]";
const CURRENCY = String.raw`(?:\p{Sc}|Rp\.?|IDR|USD|EUR|SGD|JPY|GBP|AUD|MYR)`;
const NUMBER = String.raw`(?:\d{1,3}(?:[ '’]\d{3})+|\d+)(?:[.,]\d+)*`;
const NEGATIVE = new RegExp([
    String.raw`${SIGN}\s*${CURRENCY}?\s*${NUMBER}\s*(?:%|${CURRENCY})?`,
    String.raw`${CURRENCY}\s*${SIGN}\s*${NUMBER}\s*%?`,
    String.raw`${CURRENCY}?\s*${NUMBER}\s*(?:%|${CURRENCY})?\s*${SIGN}`,
    String.raw`${CURRENCY}?\s*\(\s*${CURRENCY}?\s*${SIGN}?\s*${NUMBER}\s*(?:%|${CURRENCY})?\s*\)`,
].map(pattern => `^(?:${pattern})$`).join("|"), "iu");
const UNSIGNED = new RegExp(String.raw`^${CURRENCY}?\s*${NUMBER}\s*(?:%|${CURRENCY})?$`, "iu");
const VALUE_SEPARATOR = /(?<=[\d%)])\s+(?=[-−–﹣－(\d\p{Sc}])/u;

function normalize(text) {
    return text.replace(/\s+/gu, " ").trim();
}

function targetColumn(text) {
    return TARGET_COLUMNS.find(column => column.toLowerCase() === normalize(text).toLowerCase());
}

function negativeText(text) {
    const value = normalize(text);
    return NEGATIVE.test(value) ? value : "";
}

function excelNegative(cell) {
    if (cell.t === "s") return negativeText(cell.v);
    if (cell.t !== "n" || cell.v >= 0) return "";
    const displayed = negativeText(cell.w || "");
    if (displayed) return displayed;
    const options = { maximumFractionDigits: 12 };
    if ((cell.z || "").replace(/"[^"]*"|\\./g, "").includes("%")) options.style = "percent";
    return new Intl.NumberFormat("id-ID", options).format(cell.v);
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
    const found = new Set();

    for (const name of workbook.SheetNames) {
        const sheet = workbook.Sheets[name];
        const cells = Object.entries(sheet).filter(([address]) => !address.startsWith("!"));
        const merges = new Map((sheet["!merges"] ?? []).map(range => [utils.encode_cell(range.s), range.e]));
        const headers = [];
        for (const [address, cell] of cells) {
            const column = cell.t === "s" && targetColumn(cell.v);
            if (!column) continue;
            const start = utils.decode_cell(address);
            headers.push({ start, end: merges.get(address) ?? start, column });
            found.add(column);
        }
        if (!headers.length) continue;
        headers.sort((a, b) => b.start.r - a.start.r);
        const paguHeading = cells.find(([, cell]) => cell.t === "s" && /^pagu revisi$/i.test(normalize(cell.v)));
        const descriptionEnd = paguHeading ? utils.decode_cell(paguHeading[0]).c
            : Math.min(...headers.map(header => header.start.c));

        const hits = [];
        for (const [address, cell] of cells) {
            const value = excelNegative(cell);
            if (!value) continue;
            const start = utils.decode_cell(address);
            const end = merges.get(address) ?? start;
            // The export can start a merged amount cell to either side of its header.
            const center = (start.c + end.c) / 2;
            const header = TARGET_COLUMNS.map(column => headers.find(item => item.column === column && start.r > item.end.r))
                .find(item => item && center >= item.start.c && center <= item.end.c);
            if (!header) continue;
            hits.push({ r: start.r, c: start.c, value, column: header.column, location: `Sheet “${name}” · ${address}` });
        }
        hits.sort((a, b) => a.r - b.r || a.c - b.c);
        for (const { r, value, column, location } of hits) {
            const context = Array.from({ length: descriptionEnd }, (_, c) => sheet[utils.encode_cell({ r, c })])
                .filter(cell => cell?.t === "s" && normalize(cell.v))
                .map(cell => normalize(cell.v)).join(" · ");
            matches.push({ value, column, location, context });
        }
    }
    return { matches, missingColumns: TARGET_COLUMNS.filter(column => !found.has(column)) };
}

function splitPdfAmounts(item) {
    if (NEGATIVE.test(item.text) || UNSIGNED.test(item.text)) return [item];
    const parts = item.text.split(VALUE_SEPARATOR);
    if (parts.length < 2 || parts.some(part => !NEGATIVE.test(part) && !UNSIGNED.test(part))) return [item];

    // PDF.js can combine adjacent numeric cells into a single text item. Estimate the
    // individual positions within that span so the column edges can separate them.
    const characterWidth = (item.end - item.x) / item.text.length;
    let offset = 0;
    return parts.map(text => {
        const start = item.text.indexOf(text, offset);
        offset = start + text.length;
        return { ...item, text, x: item.x + characterWidth * start, end: item.x + characterWidth * offset, split: true };
    });
}

function pdfRows(items, viewport, transform) {
    const positions = items.filter(item => item.str?.trim())
        .map(({ str, transform: matrix, width, height }) => {
            const [, , , , x, y] = transform(viewport.transform, matrix);
            return { text: normalize(str), x, y, end: x + width, height };
        }).flatMap(splitPdfAmounts).sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    for (const item of positions) {
        const row = rows.at(-1);
        if (row && Math.abs(row[0].y - item.y) <= Math.max(2, item.height / 3)) row.push(item);
        else rows.push([item]);
    }
    return rows.map(row => row.sort((a, b) => a.x - b.x));
}

function pdfHeaders(rows) {
    const headings = rows.flat();
    const headers = [];
    const percent = headings.find(item => targetColumn(item.text) === "%");
    const sisa = headings.find(item => targetColumn(item.text) === "Sisa Anggaran");
    if (percent) headers.push({ ...percent, column: "%" });
    if (sisa) {
        headers.push({ ...sisa, column: "Sisa Anggaran" });
    } else {
        // The supplied FA report prints SISA and ANGGARAN on two lines in one header cell.
        for (const top of headings.filter(item => /^sisa$/i.test(item.text))) {
            const bottom = headings.find(item => /^anggaran$/i.test(item.text)
                && item.y > top.y && item.y - top.y <= top.height * 2
                && item.x <= top.end && item.end >= top.x);
            if (bottom) {
                headers.push({ ...bottom, column: "Sisa Anggaran" });
                break;
            }
        }
    }
    return headers.sort((a, b) => a.x - b.x);
}

async function pdfHeaderBoxes(page, viewport, ops, transform, headers) {
    const { fnArray, argsArray } = await page.getOperatorList();
    let matrix = viewport.transform;
    const stack = [];
    const boxes = [];
    for (const [index, op] of fnArray.entries()) {
        if (op === ops.save) stack.push(matrix);
        else if (op === ops.restore) matrix = stack.pop() ?? viewport.transform;
        else if (op === ops.transform) matrix = transform(matrix, argsArray[index]);
        else if (op === ops.constructPath) {
            const bounds = argsArray[index][2];
            if (!bounds || bounds[2] <= bounds[0] || bounds[3] <= bounds[1]) continue;
            const corners = [
                [bounds[0], bounds[1]], [bounds[2], bounds[1]],
                [bounds[0], bounds[3]], [bounds[2], bounds[3]],
            ].map(([x, y]) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]]);
            const left = Math.min(...corners.map(([x]) => x));
            const right = Math.max(...corners.map(([x]) => x));
            const top = Math.min(...corners.map(([, y]) => y));
            const bottom = Math.max(...corners.map(([, y]) => y));
            const area = (right - left) * (bottom - top);
            if (area > 0) boxes.push({ left, right, top, bottom, area });
        }
    }
    return headers.map(header => boxes
        .filter(box => box.left <= header.x && box.right >= header.end
            && box.top <= header.y - header.height / 2 && box.bottom >= header.y)
        .sort((a, b) => a.area - b.area)[0]);
}

function pdfColumn(row, header, box, headings) {
    const center = (item) => (item.x + item.end) / 2;
    const x = center(header);
    // Text-only PDFs can lack header boxes. Use neighboring headings at the same level.
    const left = headings.filter(item => center(item) < x).at(-1);
    const right = headings.find(item => center(item) > x);
    const min = box?.left ?? (left ? (center(left) + x) / 2 : header.x - header.height * 4);
    const max = box?.right ?? (right ? (center(right) + x) / 2 : header.end + header.height * 4);
    return row.filter(item => box
        ? (item.split ? center(item) > min : item.end > min) && item.end <= max + 2
        : center(item) >= min && center(item) < max);
}

async function readPdf(file) {
    const { getDocument, GlobalWorkerOptions, OPS, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const { default: workerUrl } = await import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url");
    GlobalWorkerOptions.workerSrc = workerUrl;
    const task = getDocument({ data: new Uint8Array(await file.arrayBuffer()) });
    const matches = [];
    const found = new Set();
    const unreadablePages = [];
    const unrecognizedPages = [];
    try {
        const pdf = await task.promise;
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            const page = await pdf.getPage(pageNumber);
            const viewport = page.getViewport({ scale: 1 });
            const { items } = await page.getTextContent();
            const rows = pdfRows(items, viewport, Util.transform);
            const headers = pdfHeaders(rows);
            if (!rows.length) unreadablePages.push(pageNumber);
            else if (headers.length < TARGET_COLUMNS.length) unrecognizedPages.push(pageNumber);
            for (const header of headers) found.add(header.column);

            if (headers.length && rows.some(row => row.some(item => negativeText(item.text) || /^[-−–﹣－(]$/u.test(item.text)))) {
                const boxes = await pdfHeaderBoxes(page, viewport, OPS, Util.transform, headers);
                const headerBottom = Math.max(...headers.map(header => header.y));
                const headings = rows.flat().filter(item => Math.abs(item.y - headerBottom) <= item.height * 2)
                    .filter(item => item.y <= headerBottom && !headers.some(header => Math.abs(header.x - item.x) < item.height * 2))
                    .concat(headers).sort((a, b) => a.x - b.x);
                const descriptionEnd = headings.find(item => /pagu revisi/i.test(item.text))?.x ?? headers[0].x;
                for (const [index, row] of rows.entries()) {
                    if (row[0].y <= headerBottom) continue;
                    for (const [columnIndex, header] of headers.entries()) {
                        const box = boxes[columnIndex];
                        const value = negativeText(pdfColumn(row, header, box, headings).map(item => item.text).join(" "));
                        if (!value) continue;
                        const context = row.filter(item => item.end < descriptionEnd && /\p{L}/u.test(item.text))
                            .map(item => item.text).join(" · ");
                        matches.push({ value, column: header.column, location: `Halaman ${pageNumber} · baris teks ${index + 1}`, context });
                    }
                }
            }
            page.cleanup();
        }
    } finally {
        await task.destroy();
    }
    return { matches, missingColumns: TARGET_COLUMNS.filter(column => !found.has(column)), unreadablePages, unrecognizedPages };
}

export function checkFaDetail(file) {
    if (/\.pdf$/i.test(file.name)) return readPdf(file);
    if (/\.xlsx?$/i.test(file.name)) return readExcel(file);
    throw new Error("Pilih berkas PDF atau Excel (.xlsx atau .xls).");
}
