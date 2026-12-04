import { getDocument, GlobalWorkerOptions } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = workerUrl;

const nomorDrppPattern = /\bNomor\s*:?\s*(\d+)\s*\/\s*DRPP\s*\/\s*\d+\s*\/\s*\d{4}(?!\d)/gi;
const jumlahSppPattern = /\bJumlah\s+SPP\s+ini\s*:\s*(?:Rp\s*\.?\s*)?([\d.,]+(?:[-–])?)/gi;
const tanpaNolAwal = value => value.replace(/^0+(?=\d)/, "");
const nilaiUnik = values => values.size === 1 ? values.values().next().value : null;

function rupiahUtuh(value) {
    // Nominal in Aksi Pengajuan is stored in whole rupiah.
    const indonesia = /^(\d+|\d{1,3}(?:\.\d{3})+)(?:,(?:00|[-–]))?$/.exec(value);
    const international = /^(\d+|\d{1,3}(?:,\d{3})+)(?:\.00)?$/.exec(value);
    const integer = indonesia?.[1] ?? international?.[1];
    if (integer === undefined) return null;
    const amount = tanpaNolAwal(integer.replace(/[.,]/g, ""));
    return Number.isSafeInteger(Number(amount)) ? amount : null;
}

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
            const text = items.map(item => item.str ?? "").join(" ").normalize("NFKC");
            hasText ||= Boolean(text.trim());
            if (index === 1) {
                for (const match of text.matchAll(nomorDrppPattern)) numbers.add(tanpaNolAwal(match[1]));
            }
            for (const match of text.matchAll(jumlahSppPattern)) amounts.add(rupiahUtuh(match[1]));
            page.cleanup();
        }

        return {drpp: nilaiUnik(numbers), nominal: nilaiUnik(amounts), hasText};
    } finally {
        await task.destroy();
    }
}
