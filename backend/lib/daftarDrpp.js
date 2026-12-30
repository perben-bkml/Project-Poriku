import { createHash, createHmac } from "node:crypto";
import jwt from "jsonwebtoken";
import { driveFileIdFromLink } from "./driveAttachment.js";

export const DRPP_ANTRIAN_RANGE = "'Write Antrian'!A3:W";

const trimmed = value => String(value ?? "").trim();

const openedProofKey = secret => createHmac("sha256", secret).update("poriku:daftar-drpp-opened").digest();
const openedProofSubject = ({userId, satker, year, workbook, noAntri, fileId}) =>
    createHash("sha256").update(JSON.stringify([userId, satker, year, workbook, noAntri, fileId])).digest("base64url");

export function signDrppOpenedProof(secret, context) {
    return jwt.sign({}, openedProofKey(secret), {subject: openedProofSubject(context), expiresIn: "5m"});
}

export function verifyDrppOpenedProof(secret, context, proof) {
    if (typeof proof !== "string" || !proof) return false;
    try {
        jwt.verify(proof, openedProofKey(secret), {algorithms: ["HS256"], subject: openedProofSubject(context)});
        return true;
    } catch {
        return false;
    }
}

// Column W keeps an empty line for each numbered DRPP without a PDF.
export function aksiDrppLinkEntries(numbers, links) {
    const urls = String(links ?? "").split("\n");
    return String(numbers ?? "").split(",").map(trimmed).filter(Boolean).map((number, index) => {
        const url = trimmed(urls[index]);
        return {number, url: /^https:\/\/drive\.google\.com\//.test(url) ? url : ""};
    });
}

export function daftarDrppEntries(row) {
    return aksiDrppLinkEntries(row[8], row[22]).map(({number, url}) => ({number, fileId: driveFileIdFromLink(url)}));
}

export function isDrppSubmission(row) {
    return Boolean(trimmed(row[0])) && ["gup", "ptup"].includes(trimmed(row[3]).toLowerCase());
}

export function hasDaftarDrppFile(rows, viewer, noAntri, fileId) {
    const matches = rows.filter(row => isDrppSubmission(row) && trimmed(row[0]) === noAntri
        && (viewer.role !== "user" || (viewer.name && row[11] === viewer.name)));
    return matches.length === 1 && daftarDrppEntries(matches[0]).some(entry => entry.fileId === fileId);
}

export async function readDrppViewState(sql, {year, workbook, userId, ids}) {
    const [state] = await sql`
        SELECT EXISTS (
            SELECT 1 FROM daftar_drpp_tracking WHERE tahun = ${year} AND workbook = ${workbook}
        ) AS active,
        ARRAY(SELECT ARRAY[no_antri, file_id] FROM daftar_drpp_baseline
            WHERE tahun = ${year} AND workbook = ${workbook} AND no_antri = ANY(${sql.array(ids)}::text[])
        ) AS baseline,
        ARRAY(SELECT ARRAY[no_antri, file_id] FROM daftar_drpp_opened
            WHERE user_id = ${userId} AND tahun = ${year} AND workbook = ${workbook}
                AND no_antri = ANY(${sql.array(ids)}::text[])
        ) AS opened`;
    // Key by submission as well as file. A receipt only applies where it was opened.
    return {
        active: state.active,
        baseline: new Set(state.baseline.map(pair => JSON.stringify(pair))),
        opened: new Set(state.opened.map(pair => JSON.stringify(pair))),
    };
}

export function applyDrppViewState(noAntri, entries, state) {
    return entries.map(entry => {
        if (!entry.fileId) return entry;
        const key = JSON.stringify([noAntri, entry.fileId]);
        const status = state?.opened.has(key) ? "opened"
            : state?.active && !state.baseline.has(key) ? "new" : "available";
        return {...entry, status};
    });
}

export async function recordDrppOpened(sql, {userId, year, workbook, noAntri, fileId}) {
    await sql`INSERT INTO daftar_drpp_opened (user_id, tahun, workbook, no_antri, file_id)
        VALUES (${userId}, ${year}, ${workbook}, ${noAntri}, ${fileId})
        ON CONFLICT (user_id, tahun, workbook, no_antri, file_id) DO NOTHING`;
}

export function activateDrppTracking(sql, {year, workbook, files}) {
    return sql.begin(async tx => {
        const [created] = await tx`INSERT INTO daftar_drpp_tracking (tahun, workbook) VALUES (${year}, ${workbook})
            ON CONFLICT DO NOTHING RETURNING tahun`;
        if (!created) return false;
        await tx`INSERT INTO daftar_drpp_baseline (tahun, workbook, no_antri, file_id)
            SELECT DISTINCT ${year}::integer, ${workbook}::text, no_antri, file_id
            FROM jsonb_to_recordset(${tx.json(files)}::jsonb) AS entries(no_antri text, file_id text)`;
        return true;
    });
}
