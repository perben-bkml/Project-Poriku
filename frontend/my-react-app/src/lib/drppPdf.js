import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { rupiahUtuh } from "./drppMatch.js";

GlobalWorkerOptions.workerSrc = workerUrl;

const nomorDrppPattern = /\bNomor\s*:?\s*(\d+)\s*\/\s*DRPP\s*\/\s*\d+\s*\/\s*\d{4}(?!\d)/gi;
const jumlahSppPattern = /\bJumlah\s+SPP\s+ini\s*:\s*(?:Rp\s*\.?\s*)?([\d.,]+(?:[-–])?)/gi;
const tanpaNolAwal = value => value.replace(/^0+(?=\d)/, "");
const nilaiUnik = values => values.size === 1 ? values.values().next().value : null;

export async function readDrppPdf(file) {
    const task = getDocument({data: new Uint8Array(await file.arrayBuffer())});
    try {
        const pdf = await task.promise;
        const numbers = new Set();
        const amounts = new Set();
        let hasText = false;

        for (let index = 1; index <= pdf.numPages; index++) {
            const page = await pdf.getPage(index);
            const {items} = await page.getTextContent();
            // PDF drawing order can place a value before its label in the text stream.
            const text = textLines(items).map(lineText).join("\n");
            hasText ||= Boolean(text);
            if (index === 1) {
                for (const match of text.matchAll(nomorDrppPattern)) numbers.add(tanpaNolAwal(match[1]));
            }
            for (const match of text.matchAll(jumlahSppPattern)) {
                const amount = rupiahUtuh(match[1]);
                amounts.add(amount === null ? null : String(amount));
            }
            page.cleanup();
        }

        return {drpp: nilaiUnik(numbers), nominal: nilaiUnik(amounts), hasText};
    } finally {
        await task.destroy();
    }
}

const lineText = line => line.map(item => item.text).join(" ");

function textLines(items) {
    const positions = items.filter(item => item.str?.trim()).map(({str, transform, width}) => ({
        text: str.normalize("NFKC").trim().replace(/\s+/g, " "),
        left: transform[4], right: transform[4] + width, y: transform[5],
    })).sort((a, b) => b.y - a.y || a.left - b.left);
    const lines = [];
    for (const item of positions) {
        const line = lines.at(-1);
        if (line && Math.abs(line[0].y - item.y) <= 2) line.push(item);
        else lines.push([item]);
    }
    return lines.map(line => line.sort((a, b) => a.left - b.left));
}

function detailHeading(line, label) {
    for (const [index, item] of line.entries()) {
        let text = "";
        for (const part of line.slice(index)) {
            text = (text + " " + part.text.toLowerCase()).trim();
            if (!label.startsWith(text)) break;
            if (text === label) return {left: item.left, right: part.right};
        }
    }
    return null;
}

function detailColumns(line) {
    const receipt = detailHeading(line, "tgl dan no bukti");
    const description = detailHeading(line, "nama penerima dan keperluan");
    const npwp = detailHeading(line, "npwp");
    const account = detailHeading(line, "akun");
    const amount = detailHeading(line, "jumlah kotor");
    if (!receipt || !description || !npwp || !account || !amount) return null;
    return {
        numberEnd: receipt.left,
        descriptionStart: ((receipt.left + receipt.right) / 2 + description.left) / 2,
        descriptionEnd: (description.right + npwp.left) / 2,
        npwpEnd: npwp.right,
        amountStart: (account.right + amount.left) / 2,
    };
}

function readDetailPage(items) {
    const lines = textLines(items);
    const headerIndex = lines.findIndex(line => detailColumns(line));
    if (headerIndex < 0) {
        return {entries: [], incomplete: !lines.some(line =>
            /lampiran daftar rincian permintaan pembayaran|detail coa/i.test(lineText(line)))};
    }
    const columns = detailColumns(lines[headerIndex]);
    const entries = [];
    let current = null;
    let incomplete = false;
    for (const line of lines.slice(headerIndex + 1)) {
        if (/\bjumlah (?:lampiran|spp|s\.d\.)|^total\b/i.test(lineText(line))) break;
        const number = line.find(item => item.left < columns.numberEnd && /^\d{1,4}$/.test(item.text))?.text;
        if (number) {
            const amount = rupiahUtuh(lineText(line.filter(item => item.left >= columns.amountStart)));
            if (amount === null) {
                incomplete = true;
                current = null;
                continue;
            }
            // NPWP starts immediately beside the wrapped description in this layout.
            const npwp = line.find(item => item.left >= columns.descriptionEnd && item.left <= columns.npwpEnd
                && /^(?:\d{9,}|[-–])$/.test(item.text));
            current = {
                number, amount, recipient: "", description: "", descriptionEnd: npwp?.left ?? columns.descriptionEnd,
            };
            entries.push(current);
        }
        if (!current) continue;
        const text = lineText(line.filter(item => item.left >= columns.descriptionStart && item.left < current.descriptionEnd));
        if (number) current.recipient = text;
        else if (text) current.description = [current.description, text].filter(Boolean).join(" ");
    }
    return {entries, incomplete: incomplete || !entries.length};
}

export async function readDrppDetails(file) {
    const task = getDocument({data: new Uint8Array(await file.arrayBuffer())});
    try {
        const pdf = await task.promise;
        const entries = [], incompletePages = [];
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            const page = await pdf.getPage(pageNumber);
            const {items} = await page.getTextContent();
            const result = readDetailPage(items);
            entries.push(...result.entries.map(({number, amount, recipient, description}) =>
                ({number, amount, recipient, description, page: pageNumber})));
            if (result.incomplete) incompletePages.push(pageNumber);
            page.cleanup();
        }
        return {entries, incompletePages};
    } finally {
        await task.destroy();
    }
}
