import { getFormattedDate } from "./jakartaDate.js";

export const FIRST_PORIKU_YEAR = 2025;
export const MASTER_ROLE = "master admin";

export function scopeRequestYear(req, res, next) {
    const currentYear = Number(getFormattedDate().fullDateFormat.slice(0, 4));
    // Multipart handlers rerun this after parsing their fields. Keep the original
    // default for a request that crossed midnight during upload.
    const year = req.query.year ?? req.body?.year ?? req.porikuYear ?? String(currentYear);
    if (!["string", "number"].includes(typeof year) || !/^\d{4}$/.test(String(year)) || Number(year) < FIRST_PORIKU_YEAR) {
        return res.status(400).json({ message: "Tahun tidak valid." });
    }

    const maxYear = currentYear + (req.viewer?.role === MASTER_ROLE ? 2 : 0);
    if (Number(year) > maxYear) {
        return res.status(403).json({ message: `Anda dapat mengakses data sampai tahun ${maxYear}.` });
    }
    req.porikuYear = String(year);
    return next();
}

export function getSpreadsheetIdForYear(year, type, env = process.env) {
    const base = `SPREADSHEET_ID_${type.toUpperCase()}`;
    const annualId = env[`${base}_${year}`]?.trim();
    // Unsuffixed IDs identify the original 2025 workbooks. The old public
    // salary queue is deliberately shared when it has no year-specific ID.
    return annualId || (Number(year) === FIRST_PORIKU_YEAR || base === "SPREADSHEET_ID_GAJI"
        ? env[base]?.trim()
        : undefined);
}
