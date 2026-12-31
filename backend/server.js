import express from "express";
import cors from "cors";
import { google } from "googleapis";
import axios from "axios";
import postgres from "postgres";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import cookieParser from "cookie-parser";
import session from "express-session";
import 'dotenv/config'
import dateFormat from "dateformat";
import mime from 'mime-types';
import multer from 'multer';
import stream from 'stream';
import readXlsxFile from 'read-excel-file/node';
import dns from 'node:dns/promises';
import { createHash, randomInt } from 'node:crypto';
import {AKSI_BP_LOG_SHEET, AKSI_BP_LOG_HEAD, aksiBpError, aksiBpSource,
    aksiLegacyGroups, parseAksiBpLog, planAksiBp, aksiBpLogRequests, aksiBpMoveLog} from './lib/aksiPembayaranBp.js';
import { pjkSpmFromSpp, missingPjkSpmWrites } from './lib/pjkSpm.js';
import { planSaktiPjkDates } from './lib/saktiPjk.js';
import { parseSaktiDrpp, readSaktiLink, writeSaktiLink, saktiAmount, saktiDrppDocument, saktiDrppKey,
    indexSaktiPayments, saktiNumberComparison, saktiPaymentDate, saktiSpmKey, saktiSpmKeys } from './lib/saktiDrpp.js';
import {SPM_DETAIL_VERSION, anggaranSpmSnapshot, pilihLingkupSpm, parseSpmDetailQuery,
    bacaRincianSpm, spmDetailError} from './lib/anggaranSpm.js';
import {registerAnggaranPeriod, periodDate} from './lib/anggaranPeriod.js';
import { kunciRealisasiTahun, REALISASI_LOCK, simpanSinkronRealisasi, sinkronkanBarisRealisasi } from './lib/anggaranRealisasi.js';
import { driveAttachmentMatches, driveFileIdFromLink, hasAttachmentCellValue } from './lib/driveAttachment.js';
import { changedDrppCells } from './lib/drppRows.js';
import { DRPP_ANTRIAN_RANGE, aksiDrppLinkEntries, daftarDrppEntries, isDrppSubmission,
    hasDaftarDrppFile, readDrppViewState, applyDrppViewState, recordDrppOpened,
    signDrppOpenedProof, verifyDrppOpenedProof } from './lib/daftarDrpp.js';
import { sheetsTransportOptions, withBackoff } from './lib/sheetsBackoff.js';
import { cachedRequest } from './lib/requestCache.js';
import { appendNumberedSheetRows, renumberSheetRows } from './lib/sheetRowNumbers.js';
import { indexKkpCodeNumbers, nextKkpCode } from './lib/kkpCodes.js';
import { getFormattedDate } from './lib/jakartaDate.js';
import { MASTER_ROLE, scopeRequestYear, getSpreadsheetIdForYear } from './lib/requestYear.js';
import { createLayananGajiReplies, replyRequestKey, REPLY_REFERENCE_HEADER } from './lib/layananGajiReplies.js';


// Initialize tools
const app = express();
app.set('trust proxy', 1);
const upload = multer({ storage: multer.memoryStorage() });

// REFACTOR: string helpers that were redefined inline in several routes
const trimmed = (value) => String(value ?? "").trim();
const filled = (value) => trimmed(value) !== "";
// Drive rejects "/" in a file name, and both jenis labels and Status Pegawai can carry one
const safePart = (value) => String(value ?? "").replace(/[\\/]/g, "-").trim();

const readRange = (client, spreadsheetId, range, options = {}) =>
    withBackoff(() => client.spreadsheets.values.get({ spreadsheetId, range, ...options }, sheetsTransportOptions));

const readRanges = (client, spreadsheetId, ranges, options = {}) =>
    withBackoff(() => client.spreadsheets.values.batchGet({ spreadsheetId, ranges, ...options }, sheetsTransportOptions));

const writeRange = (client, spreadsheetId, range, values, valueInputOption = "RAW") =>
    withBackoff(() => client.spreadsheets.values.update({
        spreadsheetId, range, valueInputOption, requestBody: { values },
    }, sheetsTransportOptions));

const writeRanges = (client, spreadsheetId, data, valueInputOption = "RAW") =>
    withBackoff(() => client.spreadsheets.values.batchUpdate({
        spreadsheetId, requestBody: { valueInputOption, data },
    }, sheetsTransportOptions));

// Allowing CORS to get request and cookies from frontend
const allowedOrigins = process.env.FRONTEND_ORIGIN 
    ? process.env.FRONTEND_ORIGIN.split(',') 
    : ['https://poriku.vercel.app', 'http://localhost:5173', 'http://localhost:3000'];
const DRPP_OPEN_PROOF_HEADER = "X-Poriku-Drpp-Receipt";

const corsOption = {
    origin: function (origin, callback) {
        if (!origin || allowedOrigins.includes(origin)) {
            callback(null, true);
        } else {
            callback(new Error('Not allowed by CORS'));
        }
    },
    credentials: true,
    exposedHeaders: [DRPP_OPEN_PROOF_HEADER],
}

// Middleware
app.use(express.json());
app.use(cors(corsOption));
app.use(cookieParser());

// Cookie debugging middleware (only in development)
if (process.env.NODE_ENV !== "production") {
    app.use((req, res, next) => {
        if (req.path === '/check-auth' || req.path === '/login-auth' || req.path === '/logout') {
            console.log(`[${req.method}] ${req.path} - Cookies:`, Object.keys(req.cookies));
        }
        next();
    });
}
app.use(session({
    secret: process.env.SESSION_SECRET || 'your-secret-key-here',
    resave: false,
    saveUninitialized: false,
    cookie: { 
        secure: true, // MUST be true for sameSite 'none'
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
        httpOnly: true, // Prevent XSS attacks
        sameSite: 'none', // MUST be 'none' for cross-site cookies (Vercel frontend -> Render backend)
        path: '/'
    },
    name: 'session_id' // Custom session name for better security
}));

// --- Authorisation ------------------------------------------------------------
// Every route is gated here rather than one by one, so the whole policy reads as a
// single block and a route added later is denied until it is listed. Every path in
// this file is static, so an exact "METHOD /path" match is enough.
// "master admin" is never listed - it passes everything, like canOpen on the frontend.

const USER = ["user"];
const ADMIN = ["admin"];
const GAJI = ["admin_gaji"];
const USER_ADMIN = ["user", "admin"];
const ADMIN_GAJI = ["admin", "admin_gaji"];
const ANY_ROLE = ["user", "admin", "admin_gaji"];



// Reachable without a session: login itself, the public Layanan Gaji page, and the
// Google redirect targets the browser lands on without passing through the app
const PUBLIC_ROUTES = new Set([
    "POST /login-auth",
    "POST /logout",
    "GET /check-auth",
    // Input-Form-Gaji.jsx: Bakamla staff hold no account, so the form has to be reachable
    // signed out. Guarded by a per IP rate limit and a repeat check instead of by a role.
    "POST /layanan-gaji/form",
    // Gaji.jsx's Antrian Pelayanan table. Two projected columns, rate limited per IP.
    "GET /layanan-gaji/antrian-publik",
    // Which of the two systems that page should show, and the old queue behind the switch
    "GET /layanan-gaji/pengaturan",
    "GET /bendahara/antrian-gaji",
    "GET /auth/google/callback",
    "GET /auth/google/verif/callback",
    "GET /auth/google/gaji/callback",
    "GET /auth/success",
]);

const PUBLIC_YEAR_ROUTES = new Set([
    "POST /layanan-gaji/form",
    "GET /layanan-gaji/antrian-publik",
    "GET /bendahara/antrian-gaji",
]);

const ROUTE_ROLES = {
    // Navbar and the Home landing page, so every signed in role needs them.
    "GET /notification": ANY_ROLE,
    "POST /notification/mark-read": ANY_ROLE,
    "GET /home/dashboard": ANY_ROLE,
    // Buat-Pengajuan opens these in a popup when the Drive token has lapsed
    "GET /auth/google": ANY_ROLE,
    "GET /auth/google/verif": ANY_ROLE,
    "GET /auth/google/gaji": ANY_ROLE,
    "GET /auth/status": ANY_ROLE,

    // Daftar Pengajuan, Buat Pengajuan, Lihat Antrian
    "GET /bendahara/antrian": USER_ADMIN,
    "GET /bendahara/sisa-gup": USER_ADMIN,
    "GET /bendahara/filter-date": USER_ADMIN,
    "GET /bendahara/daftar-pengajuan/drpp-pdf": USER_ADMIN,
    "POST /bendahara/daftar-pengajuan/drpp-pdf/opened": USER,
    "POST /bendahara/daftar-pengajuan/perbaikan-pajak": USER,
    "POST /bendahara/buat-ajuan": USER,
    "PATCH /bendahara/edit-table": USER,
    "DELETE /bendahara/delete-ajuan": USER,

    // Called from both sides: data-transaksi by Buat-Pengajuan and the three aksi
    // screens, data-pjk by Monitor-PJK and Kelola-PJK
    "GET /bendahara/data-transaksi": USER_ADMIN,
    "GET /verifikasi/data-pjk": USER_ADMIN,

    // Kelola Pengajuan, Monitoring DRPP
    "GET /bendahara/kelola-ajuan": ADMIN,
    "POST /bendahara/kelola-ajuan/ekspor-hari-ini": ADMIN,
    "POST /bendahara/kelola-ajuan/impor-sakti": ADMIN,
    "GET /bendahara/batas-gup": ADMIN,
    "PUT /bendahara/batas-gup": ADMIN,
    "POST /bendahara/aksi-ajuan": ADMIN,
    "POST /bendahara/aksi-ajuan/pembayaran-bp-preview": ADMIN,
    "GET /bendahara/get-ajuan": ADMIN,
    "GET /bendahara/monitoring-drpp": ADMIN,
    "GET /bendahara/cek-drpp": ADMIN,
    "POST /bendahara/aksi-drpp": ADMIN,

    // Pengujian PJK, Kelola PJK, Form Verifikasi
    "GET /verifikasi/pengujian-pjk": ADMIN,
    "POST /verifikasi/pengujian-pjk/sinkron-sakti": ADMIN,
    "GET /verifikasi/cek-drpp": ADMIN,
    "GET /verifikasi/hasil-verif/pending": USER_ADMIN,
    "POST /verifikasi/aksi-pjk": ADMIN,
    "GET /verifikasi/cari-spm": ADMIN,
    "POST /verifikasi/verifikasi-form": ADMIN,
    "POST /verifikasi/generate-pdf": ADMIN,

    // Anggaran. The read scopes itself - role="user" only ever sees its own unit kerja,
    // the same way /home/dashboard does. Everything that writes is
    // admin only, and the delete carries revisiId in the query so this stays a plain
    // lookup rather than needing a ROUTE_ROLES_PREFIX entry.
    "GET /anggaran": ANY_ROLE,
    "GET /anggaran/periode": ANY_ROLE,
    "GET /anggaran/periode/rincian": ANY_ROLE,
    "GET /anggaran/rincian-spm": ANY_ROLE,
    "GET /anggaran/revisi": ADMIN,
    "POST /anggaran/unggah": ADMIN,
    "POST /anggaran/unggah/terapkan": ADMIN,
    "DELETE /anggaran/unggah": ADMIN,
    "POST /anggaran/realisasi/segarkan": ADMIN,
    "POST /anggaran/realisasi/override": ADMIN,
    "DELETE /anggaran/realisasi/override": ADMIN,

    // Kelola KKP. A user reaches the SBM half of the screen as "Kalkulator SBM Jaldis" and
    // prices a trip against the reference, so the read is open to any role; maintaining that
    // reference stays admin only. The delete carries unggahanId in the query so this stays a
    // plain lookup rather than a ROUTE_ROLES_PREFIX entry.
    "GET /kkp/sbm": ANY_ROLE,
    "POST /kkp/sbm/unggah": ADMIN,
    "POST /kkp/sbm/unggah/terapkan": ADMIN,
    "DELETE /kkp/sbm/unggah": ADMIN,

    // Kelola KKP: the transaksi register. Lives on a tab of the Pembayaran BP spreadsheet
    // but is not part of that screen's data, so it keeps its own /kkp prefix. Both the
    // delete's row and the SPM's kode travel in the query or the body, so these stay plain
    // lookups rather than ROUTE_ROLES_PREFIX entries.
    "GET /kkp/transaksi": ADMIN,
    "POST /kkp/transaksi": ADMIN,
    "PATCH /kkp/transaksi": ADMIN,
    "DELETE /kkp/transaksi": ADMIN,
    "POST /kkp/transaksi/spm": ADMIN,

    // Monitor Data Gaji is read-only for admin; only admin_gaji may write
    "GET /bendahara/monitor-perubahan-gaji": ADMIN_GAJI,
    "GET /bendahara/monitor-surat-masuk": ADMIN_GAJI,
    "POST /dokumen-gaji/kirim": GAJI,
    "POST /surat-masuk/kirim": GAJI,

    // Layanan Gaji: the permintaan dokumen queue. Closed to plain admin - the rows carry
    // NIP, pangkat and jabatan for named staff, which only the gaji desk handles.
    "GET /layanan-gaji/antrian": GAJI,
    "POST /layanan-gaji/lampiran": GAJI,
    "POST /layanan-gaji/kirim-ulang": GAJI,
    "PATCH /layanan-gaji/email": GAJI,
    "POST /layanan-gaji/periksa-email": GAJI,
    "POST /layanan-gaji/periksa-balasan": GAJI,
    "DELETE /layanan-gaji/antrian": GAJI,
    "GET /layanan-gaji/pengaturan/admin": GAJI,
    "PATCH /layanan-gaji/pengaturan": GAJI,
    "PATCH /layanan-gaji/pengumuman": GAJI,

    // Also feeds SPM Bendahara, which users open; their rows are scoped to their satker
    "GET /bendahara/pembayaran-bp": USER_ADMIN,
    "GET /bendahara/pembayaran-bp/options": ADMIN,
    "GET /bendahara/pembayaran-bp/cari": USER_ADMIN,
    "GET /bendahara/pembayaran-bp/rek-koran": USER_ADMIN,
    "GET /bendahara/pembayaran-bp/bukti-setor": ADMIN,
    "GET /bendahara/pembayaran-bp/tup": ADMIN,
    "POST /bendahara/pembayaran-bp/tup/tutup-paksa": ADMIN,
    "PATCH /bendahara/pembayaran-bp/rek-koran": ADMIN,
    "POST /bendahara/pembayaran-bp": ADMIN,
    "PATCH /bendahara/pembayaran-bp": ADMIN,
    "DELETE /bendahara/pembayaran-bp": ADMIN,

    // Clears the Google credentials the whole process shares
    "POST /auth/logout": [],
};

// Routes carrying a path parameter cannot be matched by an exact key, so they are listed
// by prefix instead. Kept apart from the table above so that stays a plain lookup, and
// checked only after it misses - an exact entry always wins.
// A prefix must end in "/" so that "/dokumen-gaji/12" matches but a longer sibling route
// such as "/dokumen-gaji-arsip" cannot.
const ROUTE_ROLES_PREFIX = [
    // Reading a Dokumen Gaji row follows Monitor Data Gaji, which admin may read; writing
    // and deleting follow POST /dokumen-gaji/kirim, which only admin_gaji may do
    { method: "GET", prefix: "/dokumen-gaji/", roles: ADMIN_GAJI },
    { method: "PUT", prefix: "/dokumen-gaji/", roles: GAJI },
    { method: "DELETE", prefix: "/dokumen-gaji/", roles: GAJI },
    { method: "GET", prefix: "/surat-masuk/", roles: ADMIN_GAJI },
    { method: "PUT", prefix: "/surat-masuk/", roles: GAJI },
    { method: "DELETE", prefix: "/surat-masuk/", roles: GAJI },
];

const rolesForRoute = (method, path) => ROUTE_ROLES[`${method} ${path}`]
    || ROUTE_ROLES_PREFIX.find(route => route.method === method && path.startsWith(route.prefix))?.roles
    || [];

app.use((req, res, next) => {
    // Query string is already stripped from req.path; drop a trailing slash so
    // /bendahara/antrian/ cannot slip past the table
    const path = req.path.length > 1 ? req.path.replace(/\/$/, "") : req.path;
    const key = `${req.method} ${path}`;
    if (req.method === "OPTIONS") return next();
    if (PUBLIC_ROUTES.has(key)) return PUBLIC_YEAR_ROUTES.has(key) ? scopeRequestYear(req, res, next) : next();

    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null;
    const jwtToken = bearerToken || req.cookies.auth_token;
    let viewer;
    try {
        viewer = jwt.verify(jwtToken, process.env.JWT_SECRET);
    } catch {
        return res.status(401).json({ message: "Sesi tidak valid, silakan login ulang." });
    }
    if (
        viewer.role !== MASTER_ROLE &&
        !rolesForRoute(req.method, path).includes(viewer.role) &&
        !(path.startsWith('/layanan-gaji') && (viewer.id === 'bendahara-pengeluaran' || viewer.username === 'bendahara-pengeluaran'))
    ) {
        return res.status(403).json({ message: "Akses ditolak." });
    }
    req.viewer = viewer;
    return scopeRequestYear(req, res, next);
});

// Setting Up Postgres
const sql = postgres(process.env.DATABASE_URL, {
    ssl: 'require',
});

// Credentials for Pengajuan Gsheet
const SCOPES = ["https://www.googleapis.com/auth/spreadsheets"]
const auth = new google.auth.JWT({
    email: process.env.AJUAN_CLIENT_EMAIL,
    key: process.env.AJUAN_PRIVATE_KEY,
    scopes: SCOPES,
});

// Credentials for Verifikasi Gsheet
const auth2 = new google.auth.JWT({
    email: process.env.VERIF_CLIENT_EMAIL,
    key: process.env.VERIF_PRIVATE_KEY,
    scopes: SCOPES,
});

// OAuth2 Client for Google Drive Ajuan
const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
);

// OAuth2 Client for Google Drive Verif
const oauth2ClientVerif = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID_VERIF,
    process.env.GOOGLE_CLIENT_SECRET_VERIF,
    process.env.GOOGLE_REDIRECT_URI_VERIF
);

// Gsheet API Setup
const sheets = google.sheets({ version: "v4", auth })
const sheets2 = google.sheets({ version: "v4", auth: auth2 })

// The year the request is scoped to. Pembayaran BP needs it for its tab name as well
// as its spreadsheet id, so it lives here rather than inline in getSpreadsheetId.
const getRequestYear = (req) => req.porikuYear;

// Helper to get spreadsheet IDs based on year from request
function getSpreadsheetId(req, type) {
    return getSpreadsheetIdForYear(getRequestYear(req), type);
}

function requireSpreadsheetId(req, res, type) {
    const spreadsheetId = getSpreadsheetId(req, type);
    if (!spreadsheetId) {
        res.status(503).json({ message: `Spreadsheet ${type} untuk tahun ${getRequestYear(req)} belum dikonfigurasi.` });
    }
    return spreadsheetId;
}

// --- Notifikasi writer --------------------------------------------------------
// Each recipient owns a 4 column block: [id, judul, keterangan, status baca].
// Row 1 holds the recipient name, row 2 is a sub header, data starts on row 3.

// Convert a 0-based column index to a sheet column letter (0 -> A, 26 -> AA)
function getColumnLetter(index) {
    let letter = '';
    let tempIndex = index;
    while (tempIndex >= 0) {
        letter = String.fromCharCode((tempIndex % 26) + 65) + letter;
        tempIndex = Math.floor(tempIndex / 26) - 1;
    }
    return letter;
}

// Locate a recipient's block on row 1. Exact match first, then the substring
// match GET /notification uses - guards against prefix collisions such as
// "Biro Umum" vs "Biro Umum dan Keuangan".
function findNotificationColumnIndex(headerRow, recipientName) {
    const target = String(recipientName || '').trim().toLowerCase();
    if (!target) return -1;
    const normalized = headerRow.map(columnName => String(columnName || '').trim().toLowerCase());
    const exact = normalized.findIndex(columnName => columnName === target);
    if (exact !== -1) return exact;
    return normalized.findIndex(columnName => columnName !== '' && columnName.includes(target));
}

// Append one notification per recipient. The id MUST equal (sheet row - 2) because
// /notification/mark-read resolves a row with `Number(notifId) + 2` - any other id makes a later
// "mark as read" stamp 'yes' onto the wrong notification. Recipients share the header read and the
// write, so notifying both admin blocks costs three calls rather than six.
// Returns a per-entry result; expected misses are {ok:false}, real API failures still reject.
async function writeNotifications(spreadsheetId, entries) {
    const wanted = (entries || []).filter(entry => String(entry?.recipient || '').trim() && entry?.title);
    if (!spreadsheetId || wanted.length === 0) {
        console.warn("[notifikasi] dilewati, data tidak lengkap:", entries);
        return wanted.map(() => ({ ok: false, reason: "missing-args" }));
    }

    const headerResponse = await readRange(sheets, spreadsheetId, "'Notifikasi'!A1:CF1");
    const headerRow = headerResponse.data.values?.[0] || [];

    const targets = wanted.map(entry => {
        const recipient = String(entry.recipient).trim();
        const columnIndex = findNotificationColumnIndex(headerRow, recipient);
        if (columnIndex === -1) console.warn(`[notifikasi] kolom tidak ditemukan untuk: "${recipient}"`);
        return {
            entry,
            recipient,
            idColumnLetter: columnIndex === -1 ? "" : getColumnLetter(columnIndex),
            statusColumnLetter: columnIndex === -1 ? "" : getColumnLetter(columnIndex + 3),
        };
    });

    const found = targets.filter(target => target.idColumnLetter);
    if (found.length === 0) return targets.map(() => ({ ok: false, reason: "recipient-not-found" }));

    // Sheets trims trailing empty rows but returns interior ones as [], so `length` is the offset
    // of the last populated row - an interior gap cannot shift it.
    const blocks = new Map(found.map(target => [target.idColumnLetter, target.statusColumnLetter]));
    const blockResponse = await readRanges(sheets, spreadsheetId,
        [...blocks].map(([start, end]) => `'Notifikasi'!${start}3:${end}`));

    // Two entries addressed to one recipient resolve to the same block length, so the second
    // would land on the first's row and silently replace it. Track the next free row per column.
    const berikutnya = new Map([...blocks.keys()].map((column, index) =>
        [column, 3 + (blockResponse.data.valueRanges?.[index]?.values || []).length]));
    for (const target of found) {
        target.row = berikutnya.get(target.idColumnLetter);
        berikutnya.set(target.idColumnLetter, target.row + 1);
        target.id = target.row - 2;
    }

    await writeRanges(sheets, spreadsheetId, found.map(target => ({
        range: `'Notifikasi'!${target.idColumnLetter}${target.row}:${target.statusColumnLetter}${target.row}`,
        values: [[target.id, target.entry.title, target.entry.description || "", 'no']],
    })), "RAW");

    for (const target of found) {
        console.log(`[notifikasi] "${target.recipient}" <- id ${target.id} baris ${target.row}: ${target.entry.title}`);
    }
    return targets.map(target => target.idColumnLetter
        ? { ok: true, id: target.id, row: target.row }
        : { ok: false, reason: "recipient-not-found" });
}

async function writeNotification(spreadsheetId, recipientName, title, description) {
    const [result] = await writeNotifications(spreadsheetId, [{ recipient: recipientName, title, description }]);
    return result || { ok: false, reason: "missing-args" };
}

// Gdrive API Setup (will be initialized with OAuth2 tokens)
let drive = null;
const driveFolderId = process.env.DRIVE_FOLDER_ID_AJUAN;

// Gdrive and Gdocs API for Verifikasi
let driveVerif = null;
let docsVerif = null;
const driveFolderIdVerif = process.env.DRIVE_FOLDER_ID_VERIF;

// OAuth Token Management Functions
async function saveOAuthTokens(tokens) {
    try {
        await sql`
            INSERT INTO oauth_tokens (id, access_token, refresh_token, expiry_date, created_at)
            VALUES (1, ${tokens.access_token}, ${tokens.refresh_token || null}, ${tokens.expiry_date || null}, NOW())
            ON CONFLICT (id) DO UPDATE SET
                access_token = EXCLUDED.access_token,
                -- COALESCE, never EXCLUDED alone: a refresh response carries a new access
                -- token and no refresh token, and writing that null over the stored one is
                -- what leaves the next restart unable to refresh and demanding a fresh consent
                refresh_token = COALESCE(EXCLUDED.refresh_token, oauth_tokens.refresh_token),
                expiry_date = EXCLUDED.expiry_date,
                updated_at = NOW()
        `;
        console.log('OAuth tokens saved to database');
    } catch (error) {
        console.error('Failed to save OAuth tokens:', error);
    }
}

// google-auth-library refreshes on its own when a request finds the access token expired, and
// announces it here rather than through the call that triggered it. Without this the new token
// lives only in memory: every restart refreshes again, and a refresh token Google chose to
// rotate is lost - which surfaces later as a browser consent nobody expected to need.
oauth2Client.on('tokens', () => saveOAuthTokens(oauth2Client.credentials));

async function loadOAuthTokens() {
    try {
        const result = await sql`SELECT access_token, refresh_token, expiry_date FROM oauth_tokens WHERE id = 1 LIMIT 1`;
        if (result.length > 0) {
            const tokenData = result[0];
            const tokens = {
                access_token: tokenData.access_token,
                refresh_token: tokenData.refresh_token,
                expiry_date: tokenData.expiry_date
            };
            
            oauth2Client.setCredentials(tokens);
        drive = google.drive({ version: "v3", auth: oauth2Client });
            console.log('OAuth tokens loaded from database');
            return true;
        }
        return false;
    } catch (error) {
        console.error('Failed to load OAuth tokens:', error);
        return false;
    }
}

// OAuth Token Management Functions for Verification
async function saveVerifOAuthTokens(tokens) {
    try {
        await sql`
            INSERT INTO oauth_tokens_verif (id, access_token, refresh_token, expiry_date, created_at)
            VALUES (1, ${tokens.access_token}, ${tokens.refresh_token || null}, ${tokens.expiry_date || null}, NOW())
            ON CONFLICT (id) DO UPDATE SET
                access_token = EXCLUDED.access_token,
                -- COALESCE, never EXCLUDED alone: a refresh response carries a new access
                -- token and no refresh token, and writing that null over the stored one is
                -- what leaves the next restart unable to refresh and demanding a fresh consent
                refresh_token = COALESCE(EXCLUDED.refresh_token, oauth_tokens_verif.refresh_token),
                expiry_date = EXCLUDED.expiry_date,
                updated_at = NOW()
        `;
        console.log('Verification OAuth tokens saved to database');
    } catch (error) {
        console.error('Failed to save verification OAuth tokens:', error);
    }
}

oauth2ClientVerif.on('tokens', () => saveVerifOAuthTokens(oauth2ClientVerif.credentials));

async function loadVerifOAuthTokens() {
    try {
        const result = await sql`SELECT access_token, refresh_token, expiry_date FROM oauth_tokens_verif WHERE id = 1 LIMIT 1`;
        if (result.length > 0) {
            const tokenData = result[0];
            const tokens = {
                access_token: tokenData.access_token,
                refresh_token: tokenData.refresh_token,
                expiry_date: tokenData.expiry_date
            };
            
            oauth2ClientVerif.setCredentials(tokens);
            console.log('Verification OAuth tokens loaded from database');
            return true;
        }
        return false;
    } catch (error) {
        console.error('Failed to load verification OAuth tokens:', error);
        return false;
    }
}

// Function to initialize Verifikasi APIs with OAuth tokens
async function initializeVerifAPIs() {
    try {
        // Load verification tokens first
        await loadVerifOAuthTokens();
        
        // Check if oauth2ClientVerif has credentials
        if (oauth2ClientVerif.credentials && Object.keys(oauth2ClientVerif.credentials).length > 0) {
            driveVerif = google.drive({ version: 'v3', auth: oauth2ClientVerif });
            docsVerif = google.docs({ version: 'v1', auth: oauth2ClientVerif });
            console.log('Verifikasi Google APIs initialized successfully');
        } else {
            console.log('No OAuth tokens found for Verifikasi APIs initialization');
        }
    } catch (error) {
        console.error('Error initializing Verifikasi APIs:', error);
    }
}

// Initialize OAuth tokens on server startup
loadOAuthTokens();
initializeVerifAPIs();

//Endpoints
// Google OAuth2 Authentication
app.get("/auth/google", (req, res) => {
    const authUrl = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: [
            'https://www.googleapis.com/auth/drive.file',
            'https://www.googleapis.com/auth/userinfo.profile'
        ],
        prompt: 'consent'
    });
    res.redirect(authUrl);
});

// Google OAuth2 Callback
app.get("/auth/google/callback", async (req, res) => {
    const { code } = req.query;
    
    try {
        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);
        
        // Initialize Google Drive with OAuth2 tokens
        drive = google.drive({ version: "v3", auth: oauth2Client });
        
        // Save tokens to database for persistence across server restarts
        await saveOAuthTokens(tokens);
        
        res.redirect('/auth/success');
    } catch (error) {
        console.error('OAuth2 callback error:', error);
        res.status(500).json({ error: 'Authentication failed' });
    }
});

// Google OAuth2 Verification Authentication
app.get("/auth/google/verif", (req, res) => {
    const authUrl = oauth2ClientVerif.generateAuthUrl({
        access_type: 'offline',
        scope: [
            'https://www.googleapis.com/auth/drive',
            'https://www.googleapis.com/auth/documents',
            'https://www.googleapis.com/auth/userinfo.profile'
        ],
        prompt: 'consent'
    });
    res.redirect(authUrl);
});

// Google OAuth2 Verification Callback
app.get("/auth/google/verif/callback", async (req, res) => {
    const { code } = req.query;
    
    try {
        const { tokens } = await oauth2ClientVerif.getToken(code);
        oauth2ClientVerif.setCredentials(tokens);
        
        // Initialize Verifikasi APIs with OAuth2 tokens
        driveVerif = google.drive({ version: 'v3', auth: oauth2ClientVerif });
        docsVerif = google.docs({ version: 'v1', auth: oauth2ClientVerif });
        
        // Save verification tokens to database
        await saveVerifOAuthTokens(tokens);
        
        res.redirect('/auth/verif/success');
    } catch (error) {
        console.error('OAuth2 verification callback error:', error);
        res.status(500).json({ error: 'Verification authentication failed' });
    }
});

// Check authentication status
app.get("/auth/status", (req, res) => {
    const isAuthenticated = drive !== null && oauth2Client.credentials.access_token;
    res.json({ authenticated: isAuthenticated });
});

// Logout/Remove OAuth2 account
app.post("/auth/logout", (req, res) => {
    try {
        // Clear OAuth2 credentials
        oauth2Client.setCredentials({});
        
        // Clear drive instance
        drive = null;
        
        // Clear session if exists
        if (req.session) {
            req.session.tokens = null;
        }
        
        res.json({ message: "Successfully logged out from Google Drive" });
    } catch (error) {
        console.error('Logout error:', error);
        res.status(500).json({ error: "Failed to logout" });
    }
});

// Authentication success page
app.get("/auth/success", (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Authentication Successful</title>
            <style>
                body {
                    font-family: Arial, sans-serif;
                    display: flex;
                    justify-content: center;
                    align-items: center;
                    height: 100vh;
                    margin: 0;
                    background-color: #f5f5f5;
                }
                .container {
                    text-align: center;
                    background: white;
                    padding: 2rem;
                    border-radius: 8px;
                    box-shadow: 0 2px 10px rgba(0,0,0,0.1);
                }
                .success {
                    color: #4CAF50;
                    font-size: 1.2rem;
                    margin-bottom: 1rem;
                }
            </style>
        </head>
        <body>
            <div class="container">
                <div class="success">✓ Authentication Successful!</div>
                <p>You can now upload files. This window will close automatically.</p>
            </div>
            <script>
                // Send success message to parent window
                if (window.opener) {
                    window.opener.postMessage('oauth-success', '*');
                }
                
                // Close the popup window automatically after 2 seconds
                setTimeout(() => {
                    window.close();
                }, 2000);
                
                // Try to close immediately (some browsers allow this)
                try {
                    window.close();
                } catch (e) {
                    // Fallback: close after delay
                }
            </script>
        </body>
        </html>
    `);
});

// Login page
app.post("/login-auth", async (req, res) => {
    const { username, password } = req.body;
    try {

        //Get user data
        const userData= await sql`
            SELECT id, username, name, role, password FROM poriku_users WHERE username = ${username} LIMIT 1
        `;
        //Check if user exist
        if (userData.length === 0 ){
            return res.status(401).json({ message: "Invalid username or password" });
        }
        //Verify Password
        const validPassword = await bcrypt.compare(password, userData[0].password);
        if (!validPassword) {
            return res.status(401).json({ message: "Invalid username or password" });
        }
        //Create JWT Token
        const token = jwt.sign(
            { id: userData[0].id, username: userData[0].username, name: userData[0].name, role: userData[0].role },
            process.env.JWT_SECRET,
            { expiresIn: "12h" }
        );

            // Set cookie with the token
        // console.log("=== COOKIE SETTING DEBUG ===");
        // console.log("Setting auth cookie for user:", userData[0].name);
        // console.log("Environment:", process...env.NODE_ENV);
        // console.log("Frontend Origin:", process...env.FRONTEND_ORIGIN);
        // console.log("Hostname Domain:", process...env.HOSTNAME_DOMAIN);
        // console.log("Cookie config:", {
        //     httpOnly: true,
        //     secure: process...env.NODE_ENV === "production",
        //     sameSite: process...env.NODE_ENV === "production" ? 'none' : 'lax',
        //     domain: process...env.NODE_ENV === "production" ? process...env.HOSTNAME_DOMAIN : undefined,
        //     path: '/',
        //     maxAge: 5 * 60 * 60 * 1000
        // });

        res.cookie("auth_token", token, {   //The cookie name is "auth_token"
            httpOnly: true, // Prevent JavaScript access
            secure: true, // MUST be true for sameSite: 'none'
            sameSite: 'none', // MUST be 'none' for cross-origin (Render -> Vercel)
            // DO NOT set domain. If omitted, it defaults to the exact API domain, 
            // which is correct for third-party cookies. Setting it to frontend domain breaks it.
            path: '/', // Add explicit path
            maxAge: 5 * 60 * 60 * 1000, // 5 hours
        });

        console.log("✅ Auth cookie set successfully");

        // Make array to send only Name and Role
        const sendData = [userData[0].name, userData[0].role]

        // Return the token in the body so the frontend can store it in localStorage and
        // send it as Authorization: Bearer on subsequent requests (Safari/iOS ITP fix).
        // The cookie path remains for backward compat with Chrome/desktop.
        const user = {
            id: userData[0].id,
            username: userData[0].username,
            name: userData[0].name,
            role: userData[0].role,
        };
        res.json({data: sendData, user, token, message: "Login Success!"})
    } catch (error) {
        console.log("Error sending data to DB.", error)
        res.status(500).json({error: "Can't write data to DB."})
    }
})

//Logout Handler
app.post("/logout", (req, res) => {
    try {
        
        res.clearCookie("auth_token", {
            httpOnly: true,
            secure: true,
            sameSite: 'none',
            path: '/', // Add explicit path
            expires: new Date(0) // Set to past date to ensure deletion
        })
        console.log("Cookie cleared successfully");
        res.status(200).json({ message: "Logout Successful!"})
    } catch (error) {
        console.error("Error during logout:", error);
        res.status(500).json({ error: "Logout failed" });
    }
})

//Check user auth — reads JWT from Authorization header (Safari/iOS) or cookie (Chrome/desktop)
app.get("/check-auth", (req, res) => {
    const bearerToken = req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null;
    const token = bearerToken || req.cookies.auth_token;
    
    if (!token) {
        console.log("❌ Authentication failed: No token found");
        return res.status(401).json({ message: "Not authenticated" });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        console.log("✅ Auth check successful for user:", decoded.name);
        console.log("Token expires at:", new Date(decoded.exp * 1000));
        res.status(200).json({ 
            user: {
                id: decoded.id,
                name: decoded.name,
                // The login id used by username-specific menu access rules
                username: decoded.username,
                role: decoded.role } 
            });
    } catch (error) {
        console.log("❌ Auth check failed - Token invalid:", error.message);
        res.status(400).json({ message: "Invalid token" });
    }
});

// Whose rows a request may see. The name comes off the token, never the query: a "user"
// is scoped to its own satker, an admin sees every satker, and Lihat-Antrian sends no
// username at all and gets the whole queue.
const antrianOwner = (req) =>
    req.query.username && req.viewer?.role === "user" ? req.viewer.name : null;

// Render data antrian
// GUP/PTUP are tracked by Nomor SPM, everything else by Nomor SPP, so one box searches
// whichever number the row's own kategori makes meaningful. Digits only on both sides, so
// "00041" and "41" agree and a stray prefix cannot miss.
const nomorAntrianKolom = (row) => antrianKategori(row) === "gup" ? 10 : 9;

function cariNomorAntrian(rows, cari) {
    const teks = String(cari ?? "");
    // No digits at all means no search; digits that normalise away (a bare "0") are still a
    // search, and one nothing matches - returning the full list there reads as a broken filter
    if (!/\d/.test(teks)) return rows;
    const dicari = teks.replace(/\D/g, "").replace(/^0+/, "");
    return rows.filter(row => {
        const nilai = String(row[nomorAntrianKolom(row)] ?? "").replace(/\D/g, "").replace(/^0+/, "");
        return nilai !== "" && nilai === dicari;
    });
}

// Filter before pagination so totals and date-filtered results use the same Jenis selection.
function filterJenisAntrian(rows, jenisKey, subjenis) {
    let filtered = rows;
    if (trimmed(jenisKey)) {
        const jenis = JENIS_PENGAJUAN[trimmed(jenisKey).toLowerCase()] || resolveJenis(jenisKey);
        filtered = jenis ? rows.filter(row => resolveJenis(row[ANTRIAN_JENIS_INDEX]) === jenis) : [];
    }
    return trimmed(subjenis)
        ? filtered.filter(row => trimmed(row[ANTRIAN_SUBJENIS_INDEX]) === trimmed(subjenis))
        : filtered;
}

function filterKategoriAntrian(rows, kategori) {
    if (!kategori) return rows;
    if (kategori === "pajak-bermasalah") return rows.filter(row => row[ANTRIAN_DRPP_PAJAK_INDEX]?.length);
    return kategori === "perbaikan-pjk"
        ? rows.filter(row => [row[ANTRIAN_SUBSTANSI_INDEX], row[ANTRIAN_KELENGKAPAN_INDEX]]
            .some(value => trimmed(value).toLowerCase() === "ok catatan"))
        : rows.filter(row => antrianKategori(row) === kategori);
}

const includeDrppPajak = req => req.query.pajakDrpp === "true" || req.query.kategori === "pajak-bermasalah";

function scopeAntrianRows(rows, req, scopeToSatker) {
    const owner = antrianOwner(req);
    // Lihat Antrian has an all-Satker mode. Daftar attachments and tax details are private.
    if (scopeToSatker && req.viewer?.role === "user") {
        return rows.filter(row => req.viewer.name && row[ANTRIAN_UNIT_KERJA_INDEX] === req.viewer.name);
    }
    if (owner) return rows.filter(row => row[ANTRIAN_UNIT_KERJA_INDEX] === owner);
    const unit = normalizeSatker(req.query.unitKerja);
    return unit ? rows.filter(row => normalizeSatker(row[ANTRIAN_UNIT_KERJA_INDEX]) === unit) : rows;
}

const countAntrianIssueTabs = rows => ({
    jumlahPerluPerbaikanPjk: filterKategoriAntrian(rows, "perbaikan-pjk").length,
    jumlahPajakBermasalah: filterKategoriAntrian(rows, "pajak-bermasalah").length,
});

async function loadAntrianList(req, res, spreadsheetId) {
    const includePajak = includeDrppPajak(req);
    const includeDrpp = req.query.drppPdf === "true";
    const rows = scopeAntrianRows(await fetchMergedAntrianRows(spreadsheetId, includePajak, includeDrpp),
        req, includePajak || includeDrpp);
    const details = includePajak ? countAntrianIssueTabs(rows) : {};
    if (includeDrpp) {
        res.set("Cache-Control", "private, no-store");
        if (req.viewer.role === "user") details.drpp = await summarizeDaftarDrpp(rows, req, spreadsheetId);
    }
    return {rows, details, includePajak, includeDrpp};
}

app.get("/bendahara/antrian", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const { page = 1, limit = 5, flow, kategori, cariNomor } = req.query;

        const {rows, details} = await loadAntrianList(req, res, spreadsheetId);
        let filteredRows = filterJenisAntrian(cariNomorAntrian(rows, cariNomor), req.query.jenis, req.query.subjenis);
        // flow="gup" narrows to GUP/PTUP, the only jenis on 'Write Antrian'
        if (flow) {
            filteredRows = filteredRows.filter(row => row[ANTRIAN_FLOW_INDEX] === flow);
        }
        // kategori is the daftar's tab split, counted over every row rather than a page
        filteredRows = filterKategoriAntrian(filteredRows, kategori);
        filteredRows = sortAntrianRows(filteredRows, req.query);

        const totalFiltered = filteredRows.length;

        // Pagination logic (from the bottom up)
        const startIndex = (page - 1) * limit;
        const endIndex = startIndex + parseInt(limit);
        const paginatedRows = filteredRows.slice(startIndex, endIndex);

        // Rows are already ANTRIAN_ROW_WIDTH wide from the canonical projection
        res.json({ data: paginatedRows, realAllAntrianRows: totalFiltered, ...details, pending: [...pendingHasilVerif.keys()] });

    } catch (error) {
        console.error("Error in /bendahara/antrian:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }
})

// Filter data antrian based on keyword
app.get("/bendahara/filter-date", async (req, res) => {
    const { datePrefix, page = 1, limit = 5, kategori } = req.query;

    if (!datePrefix || typeof datePrefix !== 'string') {
        return res.status(400).json({ message: "Invalid date prefix." });
    }

    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const {rows, details, includePajak, includeDrpp} = await loadAntrianList(req, res, spreadsheetId);
        let allRows = filterKategoriAntrian(rows, kategori);
        allRows = filterJenisAntrian(cariNomorAntrian(allRows, req.query.cariNomor), req.query.jenis, req.query.subjenis);

        // Filter rows whose timestamp matches the date prefix
        const filteredRows = sortAntrianRows(
            allRows.filter(row => String(row[1] ?? "").startsWith(datePrefix)),
            req.query,
        );
        // Error handling if no keyword found
        if (filteredRows.length === 0 && !includePajak && !includeDrpp) {
            return res.status(404).json({ error: "No matching rows found." });
        }

        // Calculate pagination
        const totalRows = filteredRows.length;
        const startIndex = (page - 1) * limit;
        const rowData = filteredRows.slice(startIndex, startIndex + parseInt(limit));
        const totalPages = Math.ceil(totalRows / limit)

        // Send paginated data and total rows count for pagination
        res.json({
            data: rowData,
            totalPages,
            ...details,
            pending: [...pendingHasilVerif.keys()]
        });

    } catch (error) {
        console.error("Error in /bendahara/filter-date:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }
});

// --- Sisa GUP harian ----------------------------------------------------------
// GUP is capped per calendar day and the cap is shared by every satker, so the daftar can
// show which dates still have room before a bendahara commits to one.
const GUP_DAILY_LIMIT = 300000000;
const SISA_GUP_TTL_MS = 60 * 1000;

// Tanggal Acc is written USER_ENTERED, so Sheets may have turned it into a real date. Read
// UNFORMATTED_VALUE and a coerced cell arrives as a serial instead of a locale string, where
// "03/04/2026" would be ambiguous. Request Tanggal is written RAW and stays ISO text.
const SHEET_EPOCH_MS = Date.UTC(1899, 11, 30);
const SHEET_SERIAL_MAX = 100000; // year 2173; past this toISOString throws rather than returns
function toIsoDate(value) {
    if (typeof value === "number") {
        // A stray number in a date column is not a date, and NaN is typeof "number"
        if (!Number.isFinite(value) || value < 1 || value > SHEET_SERIAL_MAX) return "";
        return new Date(SHEET_EPOCH_MS + Math.round(value) * 86400000).toISOString().slice(0, 10);
    }
    const text = String(value ?? "").trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
    const dmy = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
    return dmy ? `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}` : "";
}

// The gup antrian is the only sheet carrying jenis "gup", so no flow logic is needed here.
// Keyed by spreadsheet rather than by month so changing month costs no read.
async function readGupSlotRows(spreadsheetId) {
    const response = await readRange(sheets, spreadsheetId,
        `'${AJUAN_FLOWS.gup.antrianSheet}'!A3:L`, { valueRenderOption: "UNFORMATTED_VALUE" });

    const rows = [];
    let nominalTidakValid = 0;
    for (const row of response.data.values || []) {
        if (String(row?.[3] ?? "").trim().toLowerCase() !== "gup") continue;
        const nominal = parseRupiah(row[4]);
        // NaN would poison the whole day's sum, so drop the row and say so instead
        if (!Number.isFinite(nominal)) { nominalTidakValid++; continue; }
        // A row holds the slot it was approved for, falling back to the one it asked for
        const disetujui = toIsoDate(row[6]);
        rows.push({
            tanggal: disetujui || toIsoDate(row[5]),
            sumber: disetujui ? "disetujui" : "request",
            nominal,
            status: String(row[7] ?? "").trim(),
            unitKerja: String(row[11] ?? "").trim(),
        });
    }
    return { rows, nominalTidakValid };
}

// The grid only draws weekdays, so a booking that landed on a Saturday would otherwise
// vanish from the month's total with nothing to show for it
const isAkhirPekan = (iso) => [0, 6].includes(new Date(`${iso}T00:00:00Z`).getUTCDay());

// A booking made through this app has to be visible on the next press of the button, or
// the panel invites the very double booking it exists to prevent
const forgetSisaGup = (spreadsheetId) => backendRequestCache.delete(`sisa-gup|${spreadsheetId}`);

// An admin may close the month early - past the batas the grid grays the dates out and
// says no GUP may be submitted there. Kept in Postgres so neither reading nor writing it
// spends a Sheets call, one row per month so a year change cannot read the wrong batas.
const UNDEFINED_TABLE = "42P01";
const isBulan = value => typeof value === "string" && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value);

function getScopedGupMonth(req) {
    const year = getRequestYear(req);
    const month = req.query.month ?? `${year}-${getFormattedDate().MonthDateFormat.slice(5)}`;
    return isBulan(month) && month.startsWith(`${year}-`) ? month : null;
}

async function readBatasGup(month) {
    try {
        const [row] = await sql`SELECT tanggal, diubah_oleh, updated_at FROM gup_batas_tanggal WHERE bulan = ${month}`;
        return row ? { tanggal: row.tanggal, diubahOleh: row.diubah_oleh, updatedAt: row.updated_at } : null;
    } catch (error) {
        // The grid is useful without a batas, so a missing table degrades instead of 500ing
        if (error.code === UNDEFINED_TABLE) return null;
        throw error;
    }
}

async function readBatasAkhirTahunGup(year) {
    const tahun = Number(year);
    if (!Number.isInteger(tahun) || tahun < 1000 || tahun > 9999) return "";
    try {
        const [row] = await sql`
            SELECT to_char(tanggal, 'YYYY-MM-DD') AS tanggal FROM gup_batas_akhir_tahun WHERE tahun = ${tahun}`;
        return row?.tanggal || "";
    } catch (error) {
        if (error.code === UNDEFINED_TABLE) return "";
        throw error;
    }
}

async function gupYearEndDateError(req, requestedDate, previousDate = "") {
    if (!trimmed(requestedDate) || trimmed(requestedDate) === trimmed(previousDate)) return "";
    const date = periodDate(toIsoDate(requestedDate));
    if (date && date === toIsoDate(previousDate)) return "";
    const batas = await readBatasAkhirTahunGup(getRequestYear(req));
    if (!batas) return "";
    if (!date) return "Tanggal GUP tidak valid.";
    return date > batas ? `Tanggal GUP melewati batas akhir tahun (${batas}).` : "";
}

async function saveBatasGup(db, month, tanggal, viewer) {
    if (!tanggal) {
        await db`DELETE FROM gup_batas_tanggal WHERE bulan = ${month}`;
        return;
    }
    await db`
        INSERT INTO gup_batas_tanggal (bulan, tanggal, diubah_oleh, updated_at)
        VALUES (${month}, ${tanggal}, ${viewer}, NOW())
        ON CONFLICT (bulan) DO UPDATE
        SET tanggal = EXCLUDED.tanggal, diubah_oleh = EXCLUDED.diubah_oleh, updated_at = NOW()`;
}

async function saveBatasAkhirTahunGup(db, year, tanggal, viewer) {
    if (!tanggal) {
        await db`DELETE FROM gup_batas_akhir_tahun WHERE tahun = ${year}`;
        return;
    }
    await db`
        INSERT INTO gup_batas_akhir_tahun (tahun, tanggal, diubah_oleh, updated_at)
        VALUES (${year}, ${tanggal}, ${viewer}, NOW())
        ON CONFLICT (tahun) DO UPDATE
        SET tanggal = EXCLUDED.tanggal, diubah_oleh = EXCLUDED.diubah_oleh, updated_at = NOW()`;
}

app.get("/bendahara/sisa-gup", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const month = getScopedGupMonth(req);
        if (!month) return res.status(400).json({ message: "Bulan harus berada di tahun yang dipilih." });

        // Deliberately outside the cache: an admin closing the month must take effect at once
        const [{ rows, nominalTidakValid }, batas, batasAkhirTahun] = await Promise.all([
            cached(`sisa-gup|${spreadsheetId}`, () => readGupSlotRows(spreadsheetId), SISA_GUP_TTL_MS),
            readBatasGup(month),
            readBatasAkhirTahunGup(month.slice(0, 4)),
        ]);

        // The whole month ships at once so picking a date on the grid costs no round trip
        const days = {};
        let tanpaTanggal = 0;
        let akhirPekan = 0;
        for (const row of rows) {
            if (!row.tanggal) { tanpaTanggal++; continue; }
            if (!row.tanggal.startsWith(month)) continue;
            if (isAkhirPekan(row.tanggal)) { akhirPekan++; continue; }
            const day = days[row.tanggal] || (days[row.tanggal] = { used: 0, rows: [] });
            day.used += row.nominal;
            day.rows.push({
                unitKerja: row.unitKerja, nominal: row.nominal,
                status: row.status, sumber: row.sumber,
            });
        }

        return res.status(200).json({
            limit: GUP_DAILY_LIMIT, month, days,
            batasTanggal: batas?.tanggal || "",
            batasAkhirTahun,
            diabaikan: { tanpaTanggal, akhirPekan, nominalTidakValid },
        });
    } catch (error) {
        console.error("Error in GET /bendahara/sisa-gup:", error);
        return res.status(500).json({ message: "Gagal memuat sisa GUP." });
    }
});

app.get("/bendahara/batas-gup", async (req, res) => {
    try {
        const month = getScopedGupMonth(req);
        if (!month) return res.status(400).json({ message: "Bulan harus berada di tahun yang dipilih." });
        const [batas, batasAkhirTahun] = await Promise.all([
            readBatasGup(month),
            readBatasAkhirTahunGup(month.slice(0, 4)),
        ]);
        return res.status(200).json({
            month, tanggal: batas?.tanggal || "", batasAkhirTahun,
            diubahOleh: batas?.diubahOleh || "", updatedAt: batas?.updatedAt || null,
        });
    } catch (error) {
        console.error("Error in GET /bendahara/batas-gup:", error);
        return res.status(500).json({ message: "Gagal memuat batas tanggal GUP." });
    }
});

// Omitted fields leave that setting alone. An empty date clears the corresponding limit.
app.put("/bendahara/batas-gup", async (req, res) => {
    try {
        const { month, tanggal, batasAkhirTahun } = req.body || {};
        if (!isBulan(month)) return res.status(400).json({ message: "Bulan tidak valid." });
        const year = getRequestYear(req);
        if (!month.startsWith(`${year}-`)) return res.status(400).json({ message: "Bulan harus berada di tahun yang dipilih." });
        const updateBulan = tanggal !== undefined;
        const updateTahun = batasAkhirTahun !== undefined;
        if (!updateBulan && !updateTahun) return res.status(400).json({ message: "Pilih batas GUP yang akan disimpan." });
        const monthly = trimmed(tanggal);
        const annual = trimmed(batasAkhirTahun);
        if (monthly && (!periodDate(monthly) || !monthly.startsWith(`${month}-`))) {
            return res.status(400).json({ message: "Tanggal harus berada di bulan yang sama." });
        }
        if (annual && (!periodDate(annual) || !annual.startsWith(`${year}-`))) {
            return res.status(400).json({ message: "Tanggal batas akhir tahun harus berada di tahun yang sama." });
        }
        const save = async db => {
            if (updateBulan) await saveBatasGup(db, month, monthly, req.viewer.name);
            if (updateTahun) await saveBatasAkhirTahunGup(db, Number(year), annual, req.viewer.name);
        };
        if (updateBulan && updateTahun) await sql.begin(save);
        else await save(sql);
        return res.status(200).json({
            month, diubahOleh: req.viewer.name,
            ...(updateBulan && {tanggal: monthly}),
            ...(updateTahun && {batasAkhirTahun: annual}),
        });
    } catch (error) {
        if (error.code === UNDEFINED_TABLE) {
            console.error("Tabel batas GUP belum tersedia. Periksa migrasi 004 dan 014.", error);
            return res.status(500).json({ message: "Tabel batas GUP belum tersedia di database." });
        }
        console.error("Error in PUT /bendahara/batas-gup:", error);
        return res.status(500).json({ message: "Gagal menyimpan batas tanggal GUP." });
    }
});



// Write data from table on sheet
// Two submission flows share this route. GUP/PTUP keep the original sheets; every
// other Jenis Pengajuan is a verifikasi flow that writes the '... Verif' pair, which
// has no Request Tanggal column and keeps its ID counter in O1 rather than R1.
const ANTRIAN_ROW_WIDTH = 20;

const AJUAN_FLOWS = {
    gup: {
        key: "gup",
        antrianSheet: "Write Antrian",
        tableSheet: "Write Table",
        counterCell: "R1",
        // R2 down; R1 is the id counter above, so a write here must never target row 1
        tanggalSp2dColumn: "R",
        unitKerjaColumn: "L",
        lampiranColumn: "T",
        antrianLastColumn: "T",
        // Past the canonical width, so widening the read cannot shift an existing index
        perbaikanColumn: "U",
        adminPengubahColumn: "V",
        drppLinkColumn: "W",
        saktiLinkColumn: "X",
        tableColumnCount: 22,
        hasRequestTanggal: true,
        antrianMap: null, // already the canonical layout
    },
    verif: {
        key: "verif",
        antrianSheet: "Write Antrian Verif",
        tableSheet: "Write Table Verif",
        counterCell: "O1",
        unitKerjaColumn: "I",
        lampiranColumn: "O",
        antrianLastColumn: "O",
        tableColumnCount: 4,
        hasRequestTanggal: false,
        pjk: {
            spp: "G",
            spm: "H",
            substansi: "J",
            kelengkapan: "K",
            mulaiVerif: "L",
            selesaiVerif: "M",
            catatan: "N",
            // Link to the newest Hasil Verifikasi PDF. Past O, which is the lampiran and
            // the last column the antrian write path touches.
            dokVerif: "P",
            majuSpm: "Q",
            tanggalSp2d: "R",
            defaults: { substansi: "Belum", kelengkapan: "Belum Verif" },
        },
        // Past the PJK columns, which already run beyond antrianLastColumn
        perbaikanColumn: "S",
        subjenisColumn: "T",
        deadlineColumn: "U",
        repairStatusColumn: "V",
        repairUploadColumn: "W",
        adminPengubahColumn: "X",
        // canonical index ('Write Antrian' layout) -> column on this sheet
        antrianMap: { 0: 0, 1: 1, 2: 2, 3: 3, 4: 4, 7: 5, 9: 6, 10: 7, 11: 8, 14: 11, 15: 12, 16: 13, 19: 14 },
    },
};

const getAjuanFlow = (value) => AJUAN_FLOWS[value === "verif" ? "verif" : "gup"];

// 0-based indices of the PJK columns, derived from the letters above so the two cannot drift
const PJK_COLUMN = Object.fromEntries(
    Object.entries(AJUAN_FLOWS.verif.pjk)
        .filter(([, letter]) => typeof letter === "string")
        .map(([name, letter]) => [name, letter.charCodeAt(0) - 65])
);
const PJK_VERIFIED_VALUES = ["OK", "OK Catatan"];

// Tanggal Perbaikan: stamped by edit-table, cleared by whichever route writes a verdict, so a
// filled cell means "the satker saved a change since the last verification decision on this row".
// Derived from the letter, like PJK_COLUMN, so the two cannot drift.
const perbaikanIndex = (flowConfig) => flowConfig.perbaikanColumn.charCodeAt(0) - 65;
const subjenisIndex = (flowConfig) => flowConfig.subjenisColumn ? flowConfig.subjenisColumn.charCodeAt(0) - 65 : -1;
const antrianReadColumn = (flowConfig) => flowConfig.repairUploadColumn || flowConfig.subjenisColumn || flowConfig.perbaikanColumn;
const STATUS_DIPERBAIKI = "Telah Diperbaiki";

// The four verdict columns share one rule: a real negative answer, not a blank and not a
// not-yet-checked one. Substansi/Kelengkapan start at "Belum"/"Belum Verif" and Status Pajak at
// "", so treating those as problems would flag every pengajuan the moment it is submitted.
const PJK_BELUM_VALUES = ["Belum", "Belum Verif"];
const bermasalahNilai = (value) => {
    const text = trimmed(value);
    return text !== "" && !PJK_VERIFIED_VALUES.includes(text) && !PJK_BELUM_VALUES.includes(text);
};

// Status column F on 'Write Antrian Verif'. The sheet owns that column; these are the
// values the app has to recognise. Twin of daftarStatusLists in head-data.js.
const STATUS_SUDAH_VERIFIKASI = [
    "Sudah Di Verifikasi", "Sudah Verifikasi", "Verifikasi OK", "Verifikasi OK Dengan Catatan",
];
// Write Antrian retains its original status; only Write Antrian Verif was renamed.
const STATUS_SUDAH_MAJU = ["Sudah Diajukan ke KPPN", "Sudah SP2D"];
const STATUS_SUDAH_MAJU_VERIF = ["Siap Maju SPM", "Sudah SP2D"];
const PJK_STATUS_INDEX = 5; // column F
const pjkSudahVerifikasi = row =>
    STATUS_SUDAH_MAJU_VERIF.includes(trimmed(row[PJK_STATUS_INDEX]))
    || (filled(row[PJK_COLUMN.selesaiVerif])
        && [row[PJK_COLUMN.substansi], row[PJK_COLUMN.kelengkapan]]
            .every(value => PJK_VERIFIED_VALUES.includes(trimmed(value))));

const pjkNeedsCorrection = row => [row[PJK_COLUMN.substansi], row[PJK_COLUMN.kelengkapan]]
    .some(value => trimmed(value).toLowerCase() === "ok catatan");
const monitorPjkEligible = (row) =>
    (trimmed(row[PJK_STATUS_INDEX]).toLowerCase() === "sudah sp2d" || filled(row[PJK_COLUMN.tanggalSp2d]))
    && pjkNeedsCorrection(row);

// Calendar arithmetic in UTC avoids shifting a date through local/DST time zones.
// Preserve ISO or Indonesian day-first spelling, including its separator and padding.
function pjkRepairDeadline(value) {
    const iso = toIsoDate(value);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const [year, month, day] = iso.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    date.setUTCDate(date.getUTCDate() + 10);
    if (typeof value === "number") return Math.round(value) + 10;
    const dmy = trimmed(value).match(/^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/);
    if (dmy) return [String(date.getUTCDate()).padStart(dmy[1].length, "0"),
        String(date.getUTCMonth() + 1).padStart(dmy[3].length, "0"), date.getUTCFullYear()].join(dmy[2]);
    return date.toISOString().slice(0, 10);
}

function isPjkRepairOverdue(deadline, serverDate) {
    const iso = toIsoDate(deadline);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
    const [year, month, day] = iso.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1
        && date.getUTCDate() === day && serverDate > iso;
}

function ensurePjkMonitorColumns(spreadsheetId) {
    return cached(`pjk-columns|${spreadsheetId}`, async () => {
        const flow = AJUAN_FLOWS.verif;
        const response = await withBackoff(() => sheets.spreadsheets.get({
            spreadsheetId, fields: "sheets(properties(sheetId,title,gridProperties.columnCount))",
        }));
        const sheet = response.data.sheets?.find(item => item.properties.title === flow.antrianSheet);
        if (!sheet) throw new Error("Sheet antrian verifikasi tidak ditemukan.");
        const required = flow.adminPengubahColumn.charCodeAt(0) - 64;
        const count = sheet.properties.gridProperties.columnCount;
        if (count < required) {
            await withBackoff(() => sheets.spreadsheets.batchUpdate({spreadsheetId, requestBody: {requests: [
                {appendDimension: {sheetId: sheet.properties.sheetId, dimension: "COLUMNS", length: required - count}},
            ]}}));
        }
    }, 0);
}

// Jenis is stored as a label, so the flow a row belongs to is read back off it
function resolveJenis(value) {
    const target = String(value ?? "").trim().toLowerCase();
    return Object.values(JENIS_PENGAJUAN).find(jenis =>
        jenis.sheetValue.toLowerCase() === target || String(jenis.verifValue || "").toLowerCase() === target
    ) || null;
}

// Both antrian sheets are projected onto the 'Write Antrian' column layout, so the
// list and everything reading it work against one shape
function toCanonicalAntrianRow(row, flowConfig) {
    const canonical = Array(ANTRIAN_ROW_WIDTH).fill("");
    if (!flowConfig.antrianMap) {
        (row || []).slice(0, ANTRIAN_ROW_WIDTH).forEach((cell, index) => { canonical[index] = cell ?? ""; });
        return canonical;
    }
    for (const [target, source] of Object.entries(flowConfig.antrianMap)) {
        canonical[target] = row?.[source] ?? "";
    }
    canonical[ANTRIAN_SUBJENIS_INDEX] = row?.[subjenisIndex(flowConfig)] ?? "";
    canonical[ANTRIAN_CORRECTION_LINK_INDEX] = row?.[flowConfig.repairUploadColumn.charCodeAt(0) - 65] ?? "";
    canonical[ANTRIAN_REPAIR_STATUS_INDEX] = row?.[flowConfig.repairStatusColumn.charCodeAt(0) - 65] ?? "";
    canonical[ANTRIAN_REPAIR_DEADLINE_INDEX] = row?.[flowConfig.deadlineColumn.charCodeAt(0) - 65] ?? "";
    return canonical;
}

// Canonical indices the routes and the frontend both index by position
const ANTRIAN_JENIS_INDEX = 3;
const ANTRIAN_UNIT_KERJA_INDEX = 11;
// Appended past the canonical width so every existing index keeps its meaning. Tells
// the frontend which flow a row came from, so edit/delete can be routed back to it.
const ANTRIAN_FLOW_INDEX = ANTRIAN_ROW_WIDTH;
// A GUP/PTUP pengajuan keeps its Bupot on its own row but its PJK on the mirror row,
// so the mirror's lampiran is carried across for the daftar to show
const ANTRIAN_PJK_INDEX = ANTRIAN_ROW_WIDTH + 1;
// The verifikator writes their note on the mirror row, the bendahara theirs on the
// original, and the user needs to read both
const ANTRIAN_PJK_CATATAN_INDEX = ANTRIAN_ROW_WIDTH + 2;
const ANTRIAN_DOK_VERIF_INDEX = ANTRIAN_ROW_WIDTH + 3;
const ANTRIAN_HASIL_VERIF_ID_INDEX = ANTRIAN_ROW_WIDTH + 4;
// The PJK verdicts. The daftar needs them because an OK Catatan keeps a row editable
// however far its status has moved, and neither column is in the canonical layout.
const ANTRIAN_SUBSTANSI_INDEX = ANTRIAN_ROW_WIDTH + 5;
const ANTRIAN_KELENGKAPAN_INDEX = ANTRIAN_ROW_WIDTH + 6;
const ANTRIAN_PERBAIKAN_INDEX = ANTRIAN_ROW_WIDTH + 7;
const ANTRIAN_SUBJENIS_INDEX = ANTRIAN_ROW_WIDTH + 8;
const ANTRIAN_CORRECTION_LINK_INDEX = ANTRIAN_ROW_WIDTH + 9;
const ANTRIAN_REPAIR_STATUS_INDEX = ANTRIAN_ROW_WIDTH + 10;
const ANTRIAN_REPAIR_DEADLINE_INDEX = ANTRIAN_ROW_WIDTH + 11;
const ANTRIAN_REPAIR_OVERDUE_INDEX = ANTRIAN_ROW_WIDTH + 12;
const ANTRIAN_DRPP_PAJAK_INDEX = ANTRIAN_ROW_WIDTH + 13;
const ANTRIAN_DRPP_PDF_INDEX = ANTRIAN_ROW_WIDTH + 14;

// The daftar groups by jenis, not by flow: GUP KKP runs the verifikasi flow but the
// bendahara files it alongside GUP/PTUP, so ANTRIAN_FLOW_INDEX cannot answer this.
const KATEGORI_GUP_JENIS = new Set(["gup", "ptup", "gup kkp"]);
const antrianKategori = (row) =>
    KATEGORI_GUP_JENIS.has(String(row[ANTRIAN_JENIS_INDEX] ?? "").trim().toLowerCase()) ? "gup" : "ls";

// GUP/PTUP are verified twice and independently - Pajak/Anggaran by the bendahara on
// 'Write Antrian', Substansi/Kelengkapan by the verifikator on the mirror. Either side
// finishing first would otherwise show the user a status the other side contradicts, so
// a problem or an open verification outranks the other row's optimistic status.
function antrianStatusRank(status) {
    const value = String(status ?? "").toLowerCase();
    if (value.includes("masalah")) return 3;
    // Below Ada Masalah on purpose: one sheet being satisfied must not hide the other sheet's
    // still-open complaint, so a repaired side never outranks an unrepaired one.
    if (value.includes("diperbaiki")) return 2;
    if (value.includes("sedang di verifikasi")) return 1;
    return 0;
}

// The mirror row carries its own id, so timestamp + nama is the only link back to the
// 'Write Antrian' row that produced it. Both are written in the same batch, so they match
// exactly; a nama colliding within the same second is the only way this is ambiguous.
const mirrorRowKey = (timestamp, nama) =>
    JSON.stringify([String(timestamp ?? "").trim(), String(nama ?? "").trim()]);

// Every 'Write Antrian Verif' row that could be the mirror of the given 'Write Antrian' row.
// Nothing found and several found are different problems - a GUP/PTUP submitted before the
// mirror existed simply has none and one can be registered, whereas an ambiguous match must
// be left alone - so callers that can tell them apart get the whole list. Takes the rows
// rather than fetching them so callers that already hold the sheet do not pay for a second read.
function indexMirrorAntrianRows(mirrorRows) {
    const byKey = new Map();
    mirrorRows.forEach((row, index) => {
        const key = mirrorRowKey(row?.[1], row?.[2]);
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key).push(index);
    });
    return byKey;
}

function findMirrorAntrianMatches(mirrorRows, antrianRowValues, mirrorIndex) {
    const key = mirrorRowKey(antrianRowValues?.[1], antrianRowValues?.[2]);
    if (key === mirrorRowKey("", "")) return []; // nothing to match on

    if (mirrorIndex) {
        return (mirrorIndex.get(key) || []).map(index => ({
            row: index + 1, canonical: toCanonicalAntrianRow(mirrorRows[index], AJUAN_FLOWS.verif),
        }));
    }
    const matches = [];
    (mirrorRows || []).forEach((row, index) => {
        if (mirrorRowKey(row?.[1], row?.[2]) === key) {
            matches.push({ row: index + 1, canonical: toCanonicalAntrianRow(row, AJUAN_FLOWS.verif) });
        }
    });
    return matches;
}

// Picks the mirror out of those matches. Returns { row, canonical } only when exactly one row
// matches - a duplicate or missing match means we cannot tell which row is the mirror, and
// touching the wrong one is worse than doing nothing.
function matchMirrorAntrianRow(mirrorRows, antrianRowValues, purpose = "update") {
    const matches = findMirrorAntrianMatches(mirrorRows, antrianRowValues);
    if (matches.length !== 1) {
        const key = mirrorRowKey(antrianRowValues?.[1], antrianRowValues?.[2]);
        console.warn(`Mirror row for ${key}: ${matches.length} matches, skipping mirror ${purpose}.`);
        return null;
    }
    return matches[0];
}

const NUMERIC_TEXT_COLLATOR = new Intl.Collator("id-ID", {numeric: true, sensitivity: "base"});
// These values follow the columns displayed by Daftar-Pengajuan.jsx.
const isAntrianGupKkp = row => row[ANTRIAN_FLOW_INDEX] === "verif"
    && trimmed(row[ANTRIAN_JENIS_INDEX]).toLowerCase() === "gup kkp";

function antrianSortDate(value) {
    if (typeof value === "number") {
        return toIsoDate(Math.floor(value)) ? SHEET_EPOCH_MS + value * 86400000 : null;
    }
    const match = trimmed(value).match(/^([\d/-]+)(?:[ T]+((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?))?$/);
    if (!match) return null;
    const date = periodDate(toIsoDate(match[1]));
    return date ? Date.parse(`${date}T${match[2] || "00:00"}Z`) : null;
}

function antrianSortNominal(value) {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    const text = trimmed(value);
    if (!text) return null;
    const decimalPlaces = text.match(/,(\d+)\)?$/)?.[1].length || 0;
    const numeric = parseRupiah(text) / 10 ** decimalPlaces;
    return Number.isFinite(numeric) ? numeric : null;
}

const ANTRIAN_REPAIR_LABELS = {
    "": "Belum Diperbaiki",
    "sudah upload": "Sudah Diperbaiki",
    tolak: "Perbaikan Ditolak",
    ok: "Sudah OK",
};
function antrianRepairLabel(row) {
    if (row[ANTRIAN_REPAIR_OVERDUE_INDEX] === true) return "Lewat Batas Deadline";
    const status = trimmed(row[ANTRIAN_REPAIR_STATUS_INDEX]);
    const key = status.toLowerCase();
    return Object.hasOwn(ANTRIAN_REPAIR_LABELS, key) ? ANTRIAN_REPAIR_LABELS[key] : status;
}

const ANTRIAN_SORT_COLUMNS = new Map([
    ["id", row => row[0]],
    ["jenis", row => jenisDenganSubjenis(row[ANTRIAN_JENIS_INDEX], row[ANTRIAN_SUBJENIS_INDEX])],
    ["nominal", row => antrianSortNominal(row[4])],
    ["tglAjuan", row => antrianSortDate(row[1])],
    ["unitKerja", row => row[ANTRIAN_UNIT_KERJA_INDEX]],
    ["tglProses", row => antrianSortDate(row[isAntrianGupKkp(row) ? 14 : 6])],
    ["drpp", row => isAntrianGupKkp(row) ? null : row[8]],
    ["spp", row => row[9]],
    ["spm", row => row[isAntrianGupKkp(row) ? 9 : 10]],
    ["status", row => row[7]],
    ["substansi", row => row[ANTRIAN_SUBSTANSI_INDEX]],
    ["kelengkapan", row => row[ANTRIAN_KELENGKAPAN_INDEX]],
    ["deadlinePerbaikan", row => antrianSortDate(row[ANTRIAN_REPAIR_DEADLINE_INDEX])],
    ["statusPerbaikan", antrianRepairLabel],
]);

// Default and tie order remain latest first. Both routes sort before their page slice.
const compareAntrianLatest = (a, b) => String(b[1] ?? "").localeCompare(String(a[1] ?? ""));
function sortAntrianRows(rows, {sortBy, sortDir}) {
    const getValue = ANTRIAN_SORT_COLUMNS.get(sortBy);
    if (!getValue || (sortDir !== "asc" && sortDir !== "desc")) return [...rows].sort(compareAntrianLatest);

    const direction = sortDir === "asc" ? 1 : -1;
    return rows.map(row => {
        const value = getValue(row);
        if (typeof value === "number") return {row, key: value};
        const key = trimmed(value);
        return {row, key: key === "" || /^[-–—]$/.test(key) ? null : key};
    }).sort((a, b) => {
        if (a.key === null || b.key === null) {
            if (a.key === b.key) return compareAntrianLatest(a.row, b.row);
            return a.key === null ? 1 : -1;
        }
        const order = typeof a.key === "number" && typeof b.key === "number"
            ? a.key - b.key : NUMERIC_TEXT_COLLATOR.compare(a.key, b.key);
        return order * direction || compareAntrianLatest(a.row, b.row);
    }).map(({row}) => row);
}

// The daftar shows both antrian sheets as one list. GUP/PTUP also register a mirror row
// on 'Write Antrian Verif', so those are dropped here - the 'Write Antrian' original is
// the authoritative one and carries the columns the mirror does not have.
async function fetchMergedAntrianRows(spreadsheetId, includePajak, includeDrpp) {
    await ensurePjkMonitorColumns(spreadsheetId);
    const flows = [AJUAN_FLOWS.gup, AJUAN_FLOWS.verif];
    const response = await readRanges(
        sheets,
        spreadsheetId,
        [
            ...flows.map(flow => includeDrpp && flow.key === "gup"
                ? DRPP_ANTRIAN_RANGE : `'${flow.antrianSheet}'!A3:${antrianReadColumn(flow)}`),
            ...(includePajak ? ["'Monitoring DRPP'!A3:K"] : []),
        ],
    );
    const masalahPajak = includePajak ? indexDrppPajak(response.data.valueRanges?.[flows.length]?.values || []) : null;

    // The mirrors are dropped from the list itself, but they hold the only copy of the PJK
    // lampiran, the verifikator's note and the PJK-side status, so they are indexed on the
    // way past
    const mirrorByKey = new Map();
    const merged = [];
    flows.forEach((flow, index) => {
        const rows = response.data.valueRanges?.[index]?.values || [];
        for (const row of rows) {
            const canonical = toCanonicalAntrianRow(row, flow);
            canonical[ANTRIAN_PERBAIKAN_INDEX] = row?.[perbaikanIndex(flow)] ?? "";
            // Overlay, never an override: only a row the sheet already calls bermasalah can read
            // as repaired. Applied per row and before the mirror is stashed, so each sheet answers
            // for its own complaint and the rank merge below picks the worse of the two.
            if (antrianStatusRank(canonical[7]) === 3 && filled(canonical[ANTRIAN_PERBAIKAN_INDEX])) {
                canonical[7] = STATUS_DIPERBAIKI;
            }
            if (flow.key === "verif") {
                canonical[ANTRIAN_DOK_VERIF_INDEX] = row?.[PJK_COLUMN.dokVerif] ?? "";
                canonical[ANTRIAN_SUBSTANSI_INDEX] = row?.[PJK_COLUMN.substansi] ?? "";
                canonical[ANTRIAN_KELENGKAPAN_INDEX] = row?.[PJK_COLUMN.kelengkapan] ?? "";
                const jenis = resolveJenis(canonical[ANTRIAN_JENIS_INDEX]);
                if (jenis?.flow === "gup") { // mirror of a 'Write Antrian' row
                    mirrorByKey.set(mirrorRowKey(canonical[1], canonical[2]), canonical);
                    continue;
                }
            }
            canonical[ANTRIAN_FLOW_INDEX] = flow.key;
            if (includeDrpp && flow.key === "gup" && isDrppSubmission(row)) {
                canonical[ANTRIAN_DRPP_PDF_INDEX] = daftarDrppEntries(row);
            }
            merged.push(canonical);
        }
    });

    for (const row of merged) {
        if (row[ANTRIAN_FLOW_INDEX] !== "gup") {
            row[ANTRIAN_PJK_INDEX] = row[19]; // its own lampiran already is the PJK
            row[ANTRIAN_HASIL_VERIF_ID_INDEX] = row[0];
            continue;
        }
        const mirror = mirrorByKey.get(mirrorRowKey(row[1], row[2]));
        row[ANTRIAN_PJK_INDEX] = mirror?.[19] || "";
        row[ANTRIAN_PJK_CATATAN_INDEX] = mirror?.[16] || "";
        row[ANTRIAN_DOK_VERIF_INDEX] = mirror?.[ANTRIAN_DOK_VERIF_INDEX] || "";
        row[ANTRIAN_HASIL_VERIF_ID_INDEX] = mirror?.[0] || "";
        row[ANTRIAN_SUBSTANSI_INDEX] = mirror?.[ANTRIAN_SUBSTANSI_INDEX] || "";
        row[ANTRIAN_KELENGKAPAN_INDEX] = mirror?.[ANTRIAN_KELENGKAPAN_INDEX] || "";
        row[ANTRIAN_CORRECTION_LINK_INDEX] = mirror?.[ANTRIAN_CORRECTION_LINK_INDEX] || "";
        row[ANTRIAN_REPAIR_STATUS_INDEX] = mirror?.[ANTRIAN_REPAIR_STATUS_INDEX] || "";
        row[ANTRIAN_REPAIR_DEADLINE_INDEX] = mirror?.[ANTRIAN_REPAIR_DEADLINE_INDEX] || "";
        if (antrianStatusRank(mirror?.[7]) > antrianStatusRank(row[7])) row[7] = mirror[7];
    }
    const serverDate = getFormattedDate().fullDateFormat;
    for (const row of merged) {
        row[ANTRIAN_REPAIR_OVERDUE_INDEX] = isPjkRepairOverdue(row[ANTRIAN_REPAIR_DEADLINE_INDEX], serverDate);
        if (masalahPajak && row[ANTRIAN_FLOW_INDEX] === "gup") {
            const issues = masalahPajak.get(drppPajakKey(row[0], row[ANTRIAN_UNIT_KERJA_INDEX]));
            if (issues) row[ANTRIAN_DRPP_PAJAK_INDEX] = issues;
        }
    }
    return merged;
}

async function summarizeDaftarDrpp(rows, req, workbook) {
    const submissions = rows.filter(row => row[ANTRIAN_DRPP_PDF_INDEX]?.some(entry => entry.fileId));
    if (!submissions.length) return {groups: []};
    try {
        const state = await readDrppViewState(sql, {
            year: getRequestYear(req), workbook, userId: req.viewer.id,
            ids: [...new Set(submissions.map(row => trimmed(row[0])))],
        });
        const groups = [];
        for (const row of submissions.sort(compareAntrianLatest)) {
            const noAntri = trimmed(row[0]);
            const entries = applyDrppViewState(noAntri, row[ANTRIAN_DRPP_PDF_INDEX], state);
            row[ANTRIAN_DRPP_PDF_INDEX] = entries;
            const newFiles = entries.filter(entry => entry.status === "new");
            if (newFiles.length) groups.push({noAntri, entries: newFiles});
        }
        return {groups};
    } catch (error) {
        console.error("Gagal membaca status PDF DRPP Daftar Pengajuan:", error.code || error.name);
        return {groups: [], unavailable: true};
    }
}

// sheetValue is what lands in the Jenis column of the flow's own antrian sheet. GUP/PTUP
// keep their lowercase keys there so existing rows and the edit dropdown stay readable,
// and use verifValue for their mirror row so 'Write Antrian Verif' reads consistently
// against the labels the other jenis write.
const JENIS_PENGAJUAN = {
    "gup": { sheetValue: "gup", verifValue: "GUP", flow: "gup", hasTable: true },
    "ptup": { sheetValue: "ptup", verifValue: "PTUP", flow: "gup", hasTable: true },
    "gup-kkp": { sheetValue: "GUP KKP", flow: "verif", hasTable: true, majuSpm: true },
    "ls-banyak-penerima": { sheetValue: "LS Banyak Penerima", flow: "verif", hasTable: true, majuSpm: true },
    "ls-bendahara": { sheetValue: "LS Bendahara", flow: "verif", hasTable: true, majuSpm: true },
    "ls-kontraktual": { sheetValue: "LS Kontraktual", flow: "verif", hasTable: true, majuSpm: true },
    "ls-pegawai": { sheetValue: "LS Pegawai", flow: "verif", hasTable: true, majuSpm: true },
    "ls-platform": { sheetValue: "LS Platform Pembayaran Pemerintah", flow: "verif", hasTable: true, majuSpm: true },
};

// Twin of subjenisPengajuan in the frontend. Validate the parent/child pair before writing T.
const SUBJENIS_PENGAJUAN = {
    "ls-bendahara": ["Perjalanan Dinas Jabatan", "Perjalanan Dinas Pindah", "Honorarium Kegiatan", "Honorarium Tim"],
    "ls-kontraktual": ["SBSN", "RM", "PLN"],
    "ls-pegawai": [
        "Gaji Induk PNS",
        "Gaji Induk PPPK",
        "Gaji Ke-13 PNS",
        "Gaji Ke-13 PPPK",
        "Gaji Susulan",
        "Gaji THR PNS",
        "Gaji THR PPPK",
        "Kekurangan Gaji Induk PNS",
        "Kekurangan Gaji Induk PPPK",
        "Kekurangan Tunkin PNS",
        "Kekurangan Tunkin PPPK",
        "Kekurangan Tunkin TNI",
        "Kekurangan Uang Makan PNS",
        "Kekurangan Uang Makan PPPK",
        "Tunkin Ke-13 PNS",
        "Tunkin Ke-13 PPPK",
        "Tunkin Ke-13 TNI",
        "Tunkin PNS",
        "Tunkin PPPK",
        "Tunkin Susulan",
        "Tunkin THR PNS",
        "Tunkin THR PPPK",
        "Tunkin THR TNI",
        "Tunkin TNI",
        "Uang Makan PNS",
        "Uang Makan PPPK",
    ],
    "ls-banyak-penerima": ["E-Katalog", "Honor PPNPN"],
};

function validasiSubjenis(jenisKey, value, allowBlank = false) {
    const options = SUBJENIS_PENGAJUAN[jenisKey] || [];
    const subjenis = trimmed(value);
    if (!subjenis) return options.length && !allowBlank ? "Subjenis pengajuan wajib diisi." : "";
    return options.includes(subjenis) ? "" : "Subjenis pengajuan tidak sesuai dengan jenis pengajuan.";
}

const jenisDenganSubjenis = (jenis, subjenis) => [jenis, subjenis].map(trimmed).filter(Boolean).join(" - ");

// Nomor SPP is stored zero padded to 5 digits. Anything not purely numeric is left alone
// rather than mangled, and the sheet write must stay RAW to keep the leading zeros.
const formatNomorSpp = (value) => {
    const text = trimmed(value);
    return /^\d+$/.test(text) ? text.padStart(5, "0") : text;
};

const buildPjkFileName = (satker, jenisLabel, nomor, nominal) => [satker, jenisLabel, nomor, nominal]
    .map(value => String(value ?? "").replace(/[\\/]/g, "-").trim())
    .filter(Boolean)
    .join("_") + ".pdf";

// The counter cell lags any row added to the sheet by hand, and handing out an id that
// already exists makes TRANS_ID ambiguous. Never issue below the highest id actually present.
const nextAntrianId = (rows, counter) => Math.max(
    parseInt(counter) || 0,
    (rows || []).reduce((max, row) => Math.max(max, Number(row?.[0]) || 0), 0)
) + 1;

// One antrian row plus the single cell writes that belong with it
function buildAntrianWrites(flowConfig, rowNumber, values, unitKerja, lampiranLink, nomorSpp = "") {
    const writes = [
        {
            range: `'${flowConfig.antrianSheet}'!A${rowNumber}:${getColumnLetter(values.length - 1)}${rowNumber}`,
            values: [values],
        },
        {
            range: `'${flowConfig.antrianSheet}'!${flowConfig.counterCell}`,
            values: [[values[0]]],
        },
        {
            //Write Satuan Kerja Name
            range: `'${flowConfig.antrianSheet}'!${flowConfig.unitKerjaColumn}${rowNumber}`,
            values: [[unitKerja]],
        },
        {
            //Write file link
            range: `'${flowConfig.antrianSheet}'!${flowConfig.lampiranColumn}${rowNumber}`,
            values: [[lampiranLink]],
        },
    ];

    // Every row on the verifikasi antrian starts unverified, mirrors included
    if (flowConfig.pjk) {
        writes.push({
            range: `'${flowConfig.antrianSheet}'!${flowConfig.pjk.substansi}${rowNumber}:${flowConfig.pjk.kelengkapan}${rowNumber}`,
            values: [[flowConfig.pjk.defaults.substansi, flowConfig.pjk.defaults.kelengkapan]],
        });
        writes.push({
            range: `'${flowConfig.antrianSheet}'!${flowConfig.pjk.spp}${rowNumber}`,
            values: [[formatNomorSpp(nomorSpp)]],
        });
        const spm = pjkSpmFromSpp(nomorSpp);
        if (spm) writes.push({range: `'${flowConfig.antrianSheet}'!${flowConfig.pjk.spm}${rowNumber}`, values: [[spm]]});
    }
    return writes;
}

const driveFolderIdVerifPjk = process.env.DRIVE_FOLDER_ID_VERIF_PJK;

// Bupot keeps its unrestricted handling; PJK is PDF only. multer applies fileSize
// across all fields, so the cap is the larger of the two.
const uploadAjuan = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 100 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.fieldname === "filePjk" && file.mimetype !== "application/pdf") {
            return cb(new Error("Berkas PJK harus berformat PDF."));
        }
        cb(null, true);
    }
});

function handleAjuanUpload(req, res, next) {
    uploadAjuan.fields([{ name: "file", maxCount: 1 }, { name: "filePjk", maxCount: 1 }])(req, res, (err) => {
        if (err) {
            const message = err.code === "LIMIT_FILE_SIZE"
                ? "Ukuran berkas melebihi 100 MB."
                : (err.message || "Berkas tidak valid.");
            return res.status(400).json({ message });
        }
        return scopeRequestYear(req, res, next);
    });
}

async function uploadToDriveFolder(uploadFile, folderId, fileName, appProperties) {
    const bufferStream = new stream.Readable();
    bufferStream.push(uploadFile.buffer);
    bufferStream.push(null);

    const driveResponse = await driveGaji.files.create({
        requestBody: { name: fileName || uploadFile.originalname, parents: [folderId], appProperties },
        media: { mimeType: uploadFile.mimetype, body: bufferStream },
        fields: "webViewLink",
        supportsAllDrives: true,
        supportsTeamDrives: true
    });
    return driveResponse.data.webViewLink || "";
}

async function replaceDriveAttachment(file, folderId, existingLink, fileName) {
    const id = /^https:\/\/drive\.google\.com\//i.test(existingLink ?? "") ? driveFileIdFromLink(existingLink) : null;
    if (await driveAttachmentMatches(driveGaji, id, folderId, file, fileName)) return existingLink;
    return uploadToDriveFolder(file, folderId, fileName);
}

// Removes the uploaded file itself. A file that is already gone counts as removed - the
// caller only needs to know the link no longer points at anything it should keep.
async function deleteDriveFile(link) {
    const fileId = driveFileIdFromLink(link);
    if (!fileId) return { deleted: false, reason: "link tidak dikenali" };
    try {
        await driveGaji.files.delete({ fileId, supportsAllDrives: true });
        return { deleted: true };
    } catch (error) {
        const status = error?.code || error?.response?.status;
        if (status === 404 || status === 410) return { deleted: true };
        console.error(`Gagal menghapus berkas Drive ${fileId}:`, error?.message || error);
        return { deleted: false, reason: error?.message || "gagal menghapus dari Drive" };
    }
}

// Deletes every link in one go rather than one after another - these are independent
// files and the caller is holding a response open. Returns the reasons that failed.
async function deleteDriveFiles(links) {
    const wanted = [...new Set((links || []).filter(Boolean))];
    if (wanted.length === 0) return [];
    const results = await Promise.all(wanted.map(link => deleteDriveFile(link)));
    return results.filter(result => !result.deleted).map(result => result.reason);
}

app.post("/bendahara/buat-ajuan", handleAjuanUpload, async (req, res) => {
    //Extracting each part from formData
    const textdata = JSON.parse(req.body.textdata);
    const tabledata = JSON.parse(req.body.tabledata);
    const userdata = req.body.userdata;

    if (textdata && tabledata && userdata) {
        try {
            const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
            if (!spreadsheetId) return;

            const [namaPengisi, jenisKey, jumlahAjuan, tanggalAjuan, nomorSpp = ""] = textdata;
            const jenisSlug = String(jenisKey || "").trim();
            const jenis = JENIS_PENGAJUAN[jenisSlug];
            if (!jenis) {
                return res.status(400).json({ message: "Jenis pengajuan tidak dikenal." });
            }
            const subjenis = trimmed(req.body.subjenis);
            const subjenisError = validasiSubjenis(jenisSlug, subjenis);
            if (subjenisError) return res.status(400).json({ message: subjenisError });
            if (jenis.flow === "verif" && trimmed(nomorSpp) === "") {
                return res.status(400).json({ message: "Nomor SPP wajib diisi." });
            }
            const flow = AJUAN_FLOWS[jenis.flow];
            const hasTable = jenis.hasTable && Array.isArray(tabledata) && tabledata.length > 0;
            if (jenis.hasTable && !hasTable) {
                return res.status(400).json({ message: "Data tabel wajib diisi." });
            }
            if (jenisSlug === "gup") {
                const cutoffError = await gupYearEndDateError(req, tanggalAjuan);
                if (cutoffError) return res.status(400).json({message: cutoffError, code: "GUP_DATE_RESTRICTED"});
            }
            // Read here rather than at the upload below: whether a PJK is coming decides
            // the mirror, which decides what this route has to read from the sheet
            const bupotFile = req.files?.file?.[0];
            const pjkFile = req.files?.filePjk?.[0];

            // GUP/PTUP also register in the verifikasi antrian, using the same short
            // layout the other jenis write, but never get a Write Table Verif block.
            // Every GUP/PTUP row registers a mirror on the verifikasi antrian for the PJK step.
            const mirrorFlow = jenis.flow === "gup" ? AJUAN_FLOWS.verif : null;

            // Get textdata/input data antrian and tabledata
            const ranges = [
                `'${flow.antrianSheet}'!A:A`,
                `'${flow.tableSheet}'!A:A`,
                `'${flow.antrianSheet}'!${flow.counterCell}`  //Getting antrian ID counter
            ]
            if (mirrorFlow) {
                ranges.push(`'${mirrorFlow.antrianSheet}'!A:A`, `'${mirrorFlow.antrianSheet}'!${mirrorFlow.counterCell}`);
            }

            const allRequest = await readRanges(sheets, spreadsheetId, ranges);

            const responseAntrian = allRequest.data.valueRanges[0].values || [];
            const responseTable = allRequest.data.valueRanges[1].values || [];
            const responseId = allRequest.data.valueRanges[2].values || [];

            const lastFilledRows = responseAntrian.length || 0;
            const lastTableRows = responseTable.length || 0;
            const timestamp = getFormattedDate().fullDateTimeFormat;

            const newIdCounter = nextAntrianId(responseAntrian, responseId);

            // File Upload Handling
            let fileLink = "";    //Bupot, GUP/PTUP only
            let pjkLink = "";     //PJK, verifikasi flow only

            if (bupotFile || pjkFile) {
                // Dedicated uploader account, not the shared /auth/google token
                if (!await requireGajiDriveAuth(req, res)) return;
                if (pjkFile && !driveFolderIdVerifPjk) {
                    console.error("DRIVE_FOLDER_ID_VERIF_PJK belum diatur - upload dibatalkan.");
                    return res.status(503).json({ message: "Folder penyimpanan PJK belum dikonfigurasi. Hubungi admin." });
                }
                if (bupotFile) fileLink = await uploadToDriveFolder(bupotFile, driveFolderId);
                if (pjkFile) {
                    const pjkName = buildPjkFileName(
                        req.viewer?.name,
                        jenisDenganSubjenis(jenis.verifValue || jenis.sheetValue, subjenis),
                        jenis.flow === "gup" ? newIdCounter : formatNomorSpp(nomorSpp),
                        jumlahAjuan
                    );
                    pjkLink = await uploadToDriveFolder(pjkFile, driveFolderIdVerifPjk, pjkName);
                }
            }

            // The verifikasi sheet has no Request Tanggal column, so its row stops at Nominal
            const antrianValues = jenis.flow === "gup"
                ? [newIdCounter, timestamp, namaPengisi, jenis.sheetValue, jumlahAjuan, tanggalAjuan]
                : [newIdCounter, timestamp, namaPengisi, jenis.sheetValue, jumlahAjuan];

            // Posting on the antrian sheet. Lampiran holds Bupot for GUP/PTUP, PJK otherwise.
            const startAntrianRow = lastFilledRows + 1;
            const data = buildAntrianWrites(
                flow,
                startAntrianRow,
                antrianValues,
                userdata,
                jenis.flow === "gup" ? fileLink : pjkLink,
                nomorSpp
            );
            if (flow.subjenisColumn) {
                data.push({ range: `'${flow.antrianSheet}'!${flow.subjenisColumn}${startAntrianRow}`, values: [[subjenis]] });
            }

            if (mirrorFlow) {
                const mirrorRows = allRequest.data.valueRanges[3].values || [];
                const mirrorId = nextAntrianId(mirrorRows, allRequest.data.valueRanges[4].values || []);
                const mirrorRow = mirrorRows.length + 1;
                data.push(...buildAntrianWrites(
                    mirrorFlow,
                    mirrorRow,
                    [mirrorId, timestamp, namaPengisi, jenis.verifValue, jumlahAjuan],
                    userdata,
                    pjkLink
                ));
            }

            // Posting on the table sheet
            let startTableRow = 0;
            let endTableRow = 0;
            let tableColumnCount = 0;
            if (hasTable) {
                startTableRow = lastTableRows + 3;
                endTableRow = startTableRow + tabledata.length - 1;
                tableColumnCount = tabledata[0].length;
                const tableColumnEnd = getColumnLetter(tableColumnCount - 1);
                data.push({
                    range: `'${flow.tableSheet}'!A${startTableRow}:${tableColumnEnd}${endTableRow}`,
                    values: tabledata,
                });
                // Transaksi ID and row count, the key /bendahara/data-transaksi reads back.
                // Folded into this batch since both values are already known.
                data.push({
                    range: `'${flow.tableSheet}'!X${startTableRow}:Y${startTableRow}`,
                    values: [[`TRANS_ID:${newIdCounter}`, tabledata.length - 1]],
                });
            }

            await writeRanges(sheets, spreadsheetId, data, "RAW");
            forgetSisaGup(spreadsheetId); // the slot grid must show this booking at once
            forgetWriteTable(spreadsheetId);
            await tandaiRealisasiUsang(anggaranTahun(req));

            if (!hasTable) {
                return res.status(200).json({message: "Data sent successfully."});
            }

            // Coloring Gsheet Table header & giving borders
            // Apply backoff for getting sheet info
            const sheetInfo = await withBackoff(async () => {
                return await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
            });

            const sheet = sheetInfo.data.sheets.find((s) => s.properties.title === flow.tableSheet);
            const sheetId = sheet.properties.sheetId
            const tableBorderStyle = { style: "SOLID", width: 1, color: {red: 0, green: 0, blue: 0,}, }
            const batchUpdateRequest = {
                requests: [
                    // Style Header
                    {
                        repeatCell: {
                            range: {
                                sheetId: sheetId,
                                startRowIndex: startTableRow - 1, // Zero-based index
                                endRowIndex: startTableRow, // Only the first row
                                startColumnIndex: 0, // Start at column A (zero-based)
                                endColumnIndex: tableColumnCount, // Number of columns in tabledata[0]
                            },
                            cell: {
                                userEnteredFormat: {
                                    backgroundColor: {
                                        red: 0.2, // RGB for blue
                                        green: 0.4,
                                        blue: 0.6,
                                    },
                                    horizontalAlignment: "CENTER",
                                    textFormat: {
                                        bold: true,
                                        foregroundColor: {
                                            red: 1.0,
                                            green: 1.0,
                                            blue: 1.0
                                        }
                                    }
                                },
                            },
                            fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)",
                        },
                    },
                    // Add borders
                    {
                        updateBorders: {
                            range: {
                                sheetId: sheetId,
                                startRowIndex: startTableRow - 1, // Zero-based index
                                endRowIndex: endTableRow, // All rows
                                startColumnIndex: 0, // Start at column A (zero-based)
                                endColumnIndex: tableColumnCount, // Number of columns in tabledata[0]
                            },
                            top: tableBorderStyle,
                            bottom: tableBorderStyle,
                            left: tableBorderStyle,
                            right: tableBorderStyle,
                            innerHorizontal: tableBorderStyle,
                            innerVertical: tableBorderStyle,
                        }
                    },
                ],
            };

            // Apply backoff for batch update (coloring and borders)
            await withBackoff(async () => {
                return await sheets.spreadsheets.batchUpdate({
                    spreadsheetId,
                    resource: batchUpdateRequest
                });
            });

            return res.status(200).json({
                message: "Data sent successfully.",
                warning: await peringatanMakAman(anggaranTahun(req), userdata, tabledata),
            });
        } catch (error) {
            console.error("Error in /bendahara/buat-ajuan:", error);
            return res.status(500).json({message: "Failed to process request due to server error."});
        }
    } else {
        return res.status(400).json({message: "Invalid Data."});
    }
})


// PJK annotations use cell formatting, independently of DRPP's markers in column W.
const PJK_ROW_COLORS = {
    "pjk-green": { red: 214 / 255, green: 245 / 255, blue: 225 / 255 },
    "pjk-red": { red: 251 / 255, green: 225 / 255, blue: 222 / 255 },
};
const pjkRgbKey = (rgb) => rgb
    ? [rgb.red, rgb.green, rgb.blue].map(value => Math.round((value || 0) * 255)).join(",") : "";

async function readPjkRowColors(spreadsheetId, flow, startRow, endRow, tableData) {
    const response = await withBackoff(() => sheets.spreadsheets.get({
        spreadsheetId,
        ranges: [`'${flow.tableSheet}'!A${startRow}:A${endRow}`],
        includeGridData: true,
        fields: "sheets(properties(sheetId),data(startRow,rowData(values(userEnteredFormat(backgroundColor,backgroundColorStyle)))))",
    }));
    const sheet = response.data.sheets?.[0];
    if (!sheet) throw new Error("Sheet tabel PJK tidak ditemukan.");
    const grid = sheet.data?.[0] || {};
    const offset = startRow - 1 - (grid.startRow ?? startRow - 1);
    const colors = tableData.map((_, index) => {
        const format = grid.rowData?.[index + offset]?.values?.[0]?.userEnteredFormat;
        const key = pjkRgbKey(format?.backgroundColorStyle?.rgbColor || format?.backgroundColor);
        return [Object.keys(PJK_ROW_COLORS).find(color => pjkRgbKey(PJK_ROW_COLORS[color]) === key) || ""];
    });
    const revision = createHash("sha256").update(JSON.stringify({
        rows: tableData.map(row => Array.from({length: flow.tableColumnCount}, (_, i) => String(row[i] ?? ""))),
        colors,
    })).digest("hex");
    return { colors, revision, sheetId: sheet.properties.sheetId };
}

function pjkColorError(message, statusCode = 409) {
    return Object.assign(new Error(message), {statusCode});
}

async function preparePjkRowColors(spreadsheetId, antrianRow, noAntri, payload) {
    if (payload === undefined) return [];
    if (!payload || !Array.isArray(payload.changes) || !payload.changes.length
        || typeof payload.revision !== "string") {
        throw pjkColorError("Data warna baris tidak valid.", 400);
    }
    const changes = payload.changes;
    const seen = new Set();
    for (const change of changes) {
        if (!change || !Number.isInteger(change.index) || change.index < 0 || seen.has(change.index)
            || (change.color !== "" && !Object.hasOwn(PJK_ROW_COLORS, change.color))) {
            throw pjkColorError("Data warna baris tidak valid.", 400);
        }
        seen.add(change.index);
    }

    // Derive the table from the verified antrian row, never a client-supplied sheet/row offset.
    let flow = AJUAN_FLOWS.verif;
    let sourceId = noAntri;
    if (resolveJenis(antrianRow[3])?.flow === "gup") {
        flow = AJUAN_FLOWS.gup;
        const original = await readRange(sheets, spreadsheetId, `'${flow.antrianSheet}'!A:C`);
        const key = mirrorRowKey(antrianRow[1], antrianRow[2]);
        const matches = (original.data.values || []).filter(row => mirrorRowKey(row[1], row[2]) === key);
        if (matches.length !== 1) throw pjkColorError("Pengajuan asal tidak dapat dipastikan. Muat ulang tabel sebelum menyimpan warna.");
        sourceId = matches[0][0];
    }
    const markers = await readRange(sheets, spreadsheetId, `'${flow.tableSheet}'!X:Y`);
    const matches = (markers.data.values || []).map((row, index) => ({row, index}))
        .filter(({row}) => row[0] === `TRANS_ID:${sourceId}`);
    if (matches.length !== 1) throw pjkColorError("Tabel pengajuan berubah. Muat ulang sebelum menyimpan warna.");
    const count = Number(matches[0].row[1]);
    if (!Number.isInteger(count) || count < 1 || changes.some(change => change.index >= count)) {
        throw pjkColorError("Jumlah baris tabel berubah. Muat ulang sebelum menyimpan warna.");
    }
    const startRow = matches[0].index + 2; // X/Y is on the header; colors belong to the following data rows.
    const endRow = startRow + count - 1;
    const values = await readRange(sheets, spreadsheetId,
        `'${flow.tableSheet}'!A${startRow}:${getColumnLetter(flow.tableColumnCount - 1)}${endRow}`,
        {valueRenderOption: "UNFORMATTED_VALUE", majorDimension: "ROWS"});
    const data = values.data.values || [];
    if (data.length !== count) throw pjkColorError("Data tabel berubah. Muat ulang sebelum menyimpan warna.");
    const snapshot = await readPjkRowColors(spreadsheetId, flow, startRow, endRow, data);
    if (snapshot.revision !== payload.revision) {
        throw pjkColorError("Data atau warna tabel berubah sejak dibuka. Kembali lalu buka ulang pengajuan sebelum menyimpan.");
    }
    return changes.map(({index, color}) => ({repeatCell: {
        range: {sheetId: snapshot.sheetId, startRowIndex: startRow - 1 + index,
            endRowIndex: startRow + index, startColumnIndex: 0, endColumnIndex: flow.tableColumnCount},
        cell: {userEnteredFormat: color ? {backgroundColorStyle: {rgbColor: PJK_ROW_COLORS[color]}} : {}},
        fields: "userEnteredFormat.backgroundColor,userEnteredFormat.backgroundColorStyle",
    }}));
}

app.get("/bendahara/data-transaksi", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const transaksiKeyword = req.query.tableKeyword;
        const flowConfig = getAjuanFlow(req.query.flow);
        const includeDrppMarks = req.query.drppMarks === "true" && flowConfig.key === "gup";
        const tableSheet = `'${flowConfig.tableSheet}'`;
        const matchRange = `${tableSheet}!X:Y`;
        let drppMarksAvailable = includeDrppMarks;
        let markerRows;
        if (includeDrppMarks) res.set("Cache-Control", "private, no-store");
        if (includeDrppMarks && req.viewer.role === "user") {
            const {data: {valueRanges}} = await readRanges(sheets, spreadsheetId, [
                matchRange, `'${flowConfig.antrianSheet}'!A3:L`, "'Monitoring DRPP'!B3:I",
            ]);
            const [markers, submissions, monitoring] = valueRanges;
            const originals = (submissions.values || []).filter(row => `TRANS_ID:${trimmed(row[0])}` === transaksiKeyword);
            const [source] = originals;
            if (originals.length !== 1 || !isDrppSubmission(source) || !filled(source[11]) || source[11] !== req.viewer.name) {
                return res.status(404).json({error: "Pengajuan tidak ditemukan."});
            }
            const key = drppPajakKey(source[0], source[11]);
            drppMarksAvailable = (monitoring.values || []).some(row => drppPajakKey(row[0], row[2]) === key
                && statusPajakBermasalah(row[6], row[7]));
            markerRows = markers.values || [];
        } else {
            const {data} = await readRange(sheets, spreadsheetId, matchRange);
            markerRows = data.values || [];
        }

        const markerIndex = markerRows.findIndex(row => row[0] === transaksiKeyword);
        const markerCount = markerRows[markerIndex]?.[1];
        if (markerIndex < 0 || !markerCount) {
            return res.status(400).json({error: "Keyword not found"});
        }
        const changedBlock = () => res.status(409).json({error: "Tabel pengajuan berubah. Buka ulang detail pengajuan."});
        if (drppMarksAvailable && (!Number.isSafeInteger(Number(markerCount)) || Number(markerCount) < 1
            || markerRows.findLastIndex(row => row[0] === transaksiKeyword) !== markerIndex)) {
            return changedBlock();
        }
        const keywordRow = markerIndex + 2;
        const endKeywordTableRow = keywordRow + parseInt(markerCount) - 1;
        // The X/Y header detects table moves between the two reads.
        const keywordTableRange = drppMarksAvailable
            ? `${tableSheet}!A${keywordRow - 1}:Y${endKeywordTableRow}`
            : `${tableSheet}!A${keywordRow}:${getColumnLetter(flowConfig.tableColumnCount - 1)}${endKeywordTableRow}`;
        const {data: table} = await readRange(sheets, spreadsheetId, keywordTableRange,
            {majorDimension: "ROWS", valueRenderOption: "UNFORMATTED_VALUE"});

        let rows = table.values || [];
        let drppRowMarks;
        if (drppMarksAvailable) {
            const [header, ...contents] = rows;
            if (header?.[23] !== transaksiKeyword || Number(header[24]) !== Number(markerCount)
                || contents.some(row => String(row[23] ?? "").startsWith("TRANS_ID:"))) return changedBlock();
            rows = contents;
            drppRowMarks = rows.map(row => ["colored", "color-purple"].includes(row[22]) ? row[22] : "");
        }

        const keywordTableData = rows.map(row =>
            Array.from({length: flowConfig.tableColumnCount}, (_, index) => row[index] ?? ""));

        const rowColors = req.query.pjkColors === "true"
            ? await readPjkRowColors(spreadsheetId, flowConfig, keywordRow, endKeywordTableRow, keywordTableData)
            : undefined;

        res.json({
            data: keywordTableData,
            keywordRowPos: keywordRow - 1,
            keywordEndRow: endKeywordTableRow,
            tandaMak: await tandaiMak(req, keywordTableData),
            ...(drppRowMarks ? {drppRowMarks} : {}),
            ...(rowColors ? {rowColors: {colors: rowColors.colors, revision: rowColors.revision}} : {}),
        })
    } catch (error) {
        console.error("Error in /bendahara/data-transaksi:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }
})

const ajuanEditError = (message, statusCode = 409) => Object.assign(new Error(message), {statusCode});

async function loadAjuanEditContext(req, spreadsheetId, flow, id) {
    if (!filled(id)) throw ajuanEditError("Nomor pengajuan wajib diisi.", 400);
    await ensurePjkMonitorColumns(spreadsheetId);
    const sourceResponse = await readRange(sheets, spreadsheetId, `'${flow.antrianSheet}'!A3:${antrianReadColumn(flow)}`);
    const matches = (sourceResponse.data.values || []).map((raw, index) => ({raw, row: index + 3}))
        .filter(({raw}) => String(raw[0]) === String(id));
    if (matches.length !== 1) throw ajuanEditError("Pengajuan tidak dapat dipastikan. Muat ulang daftar pengajuan.");
    const source = matches[0];
    const canonical = toCanonicalAntrianRow(source.raw, flow);
    const unitKerja = canonical[ANTRIAN_UNIT_KERJA_INDEX];
    if (req.viewer.role === "user" && (!filled(unitKerja) || normalizeSatker(unitKerja) !== normalizeSatker(req.viewer.name))) {
        throw ajuanEditError("Akses pengajuan ditolak.", 403);
    }
    let target = flow.key === "verif" ? source : null;
    if (flow.key === "gup") {
        const verif = AJUAN_FLOWS.verif;
        const response = await readRange(sheets, spreadsheetId, `'${verif.antrianSheet}'!A:${antrianReadColumn(verif)}`);
        const rawRows = response.data.values || [];
        const mirrors = findMirrorAntrianMatches(rawRows, source.raw);
        if (mirrors.length > 1) throw ajuanEditError("Baris PJK pengajuan ini tidak dapat dipastikan. Hubungi admin.");
        if (mirrors.length === 1) {
            target = {row: mirrors[0].row, raw: rawRows[mirrors[0].row - 1]};
            if (resolveJenis(target.raw[3])?.flow !== "gup"
                || normalizeSatker(target.raw[8]) !== normalizeSatker(unitKerja)) {
                throw ajuanEditError("Baris PJK tidak sesuai dengan pengajuan asal. Hubungi admin.");
            }
        }
    }
    const lockedStatuses = flow.key === "gup"
        ? ["Sudah Diterbitkan DRPP", ...STATUS_SUDAH_MAJU]
        : [...STATUS_SUDAH_VERIFIKASI, ...STATUS_SUDAH_MAJU_VERIF];
    const hasPjkCorrection = !!target && pjkNeedsCorrection(target.raw);
    const bendaharaApproved = flow.key !== "gup"
        || [canonical[12], canonical[13]].every(verdict => trimmed(verdict).toLowerCase() === "ok");
    return {spreadsheetId, flow, id, sourceResponse, source, canonical, unitKerja, target,
        hasPjkCorrection, pjkCorrectionOnly: hasPjkCorrection && bendaharaApproved,
        locked: lockedStatuses.some(status => trimmed(status).toLowerCase() === trimmed(canonical[7]).toLowerCase())};
}

async function savePjkCorrection(req, res, context) {
    const allowed = new Set(["antriPosition", "flow", "pjkCorrection", "year"]);
    if (Object.keys(req.body).some(key => !allowed.has(key)) || req.files?.file?.length) {
        throw ajuanEditError("Pengajuan OK Catatan hanya dapat diperbaiki dengan mengunggah PJK baru. Data pengajuan tidak boleh diubah.", 403);
    }
    const file = req.files?.filePjk?.[0];
    if (!file || file.mimetype !== "application/pdf") throw ajuanEditError("Unggah berkas Perbaikan PJK dalam format PDF.", 400);
    if (!await requireGajiDriveAuth(req, res)) return;
    if (!driveFolderIdVerifPjk) throw ajuanEditError("Folder penyimpanan PJK belum dikonfigurasi. Hubungi admin.", 503);
    const verif = AJUAN_FLOWS.verif;
    const target = context.target.raw;
    const name = buildPjkFileName(context.unitKerja,
        jenisDenganSubjenis(target[3], target[subjenisIndex(verif)]),
        context.flow.key === "gup" ? context.id : formatNomorSpp(target[PJK_COLUMN.spp]), context.canonical[4])
        .replace(/\.pdf$/i, "_Perbaikan PJK.pdf");
    const link = await uploadToDriveFolder(file, driveFolderIdVerifPjk, name);
    let fresh;
    try {
        // Drive uploads can take time; resolve row positions again before writing V/W.
        fresh = await loadAjuanEditContext(req, context.spreadsheetId, context.flow, context.id);
        if (!fresh.pjkCorrectionOnly || String(fresh.target.raw[0]) !== String(target[0])) {
            throw ajuanEditError("Status verifikasi berubah. Muat ulang pengajuan sebelum mengunggah perbaikan.");
        }
    } catch (error) {
        await deleteDriveFiles([link]).catch(() => []);
        throw error;
    }
    const oldLink = trimmed(fresh.target.raw[verif.repairUploadColumn.charCodeAt(0) - 65]);
    await writeRanges(sheets, context.spreadsheetId, [{
        range: `'${verif.antrianSheet}'!${verif.repairStatusColumn}${fresh.target.row}:${verif.repairUploadColumn}${fresh.target.row}`,
        values: [["Sudah Upload", link]],
    }], "RAW");
    // The original PJK (O) is retained. Only a superseded correction file may be removed.
    const failed = oldLink && oldLink !== link && oldLink !== trimmed(fresh.target.raw[14])
        ? await deleteDriveFiles([oldLink]) : [];
    return res.status(200).json({message: "Perbaikan PJK berhasil diunggah.", correctionLink: link,
        ...(failed.length ? {warning: "Berkas tersimpan, tetapi perbaikan PJK sebelumnya gagal dihapus dari Drive."} : {})});
}

// Patch/Updates table data based on edited data from user
app.patch("/bendahara/edit-table", handleAjuanUpload, async (req, res) => {
    const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
    if (!spreadsheetId) return;
    const flowConfig = getAjuanFlow(req.body.flow);
    let editContext;
    try {
        if (req.body.flow && !["gup", "verif"].includes(req.body.flow)) throw ajuanEditError("Alur pengajuan tidak valid.", 400);
        const id = JSON.parse(req.body.antriPosition);
        editContext = await loadAjuanEditContext(req, spreadsheetId, flowConfig, id);
        if (editContext.pjkCorrectionOnly) return await savePjkCorrection(req, res, editContext);
        if (req.body.pjkCorrection === "true") throw ajuanEditError("Status verifikasi berubah. Muat ulang daftar pengajuan.");
        if (editContext.locked && !editContext.hasPjkCorrection) {
            throw ajuanEditError("Pengajuan ini tidak dapat diubah pada status saat ini.", 403);
        }
    } catch (error) {
        return res.status(error.statusCode || (error instanceof SyntaxError ? 400 : 500))
            .json({message: error.message || "Gagal memproses perubahan pengajuan."});
    }
    //Extracting each part from formData
    const textdata = JSON.parse(req.body.textdata);
    const tabledata = JSON.parse(req.body.tabledata);
    const tablePosition = JSON.parse(req.body.tablePosition);
    const antriPosition = JSON.parse(req.body.antriPosition);
    const lastTableEndRow = JSON.parse(req.body.lastTableEndRow);

    // LS Pegawai and LS Platform submit no table at all, so the whole table half of
    // this route has to be skippable
    const hasTable = Array.isArray(tabledata) && tabledata.length > 0;
    // Uploading a replacement supersedes a removal, so a request carrying both is a replace
    const removePjk = req.body.removePjk === "true" && !req.files?.filePjk?.[0];

    if (!textdata || !tabledata || !antriPosition || (hasTable && (!tablePosition || !lastTableEndRow))) {
        return res.status(400).json({message: "Invalid Data."})
    }
    if (flowConfig.key === "verif" && trimmed(req.body.nomorSpp) === "") {
        return res.status(400).json({ message: "Nomor SPP wajib diisi." });
    }
    try {

        // File Upload Handling. Bupot replaces the lampiran on this row; PJK always belongs
        // to the verifikasi side, which for GUP/PTUP is the mirror row on the other sheet.
        let fileLink = "";
        let pjkLink = "";
        const bupotFile = req.files?.file?.[0];
        const pjkFile = req.files?.filePjk?.[0];

        // Setting antrian data range
        textdata.unshift(getFormattedDate().fullDateTimeFormat);

        // The form works in jenis slugs, the sheet stores labels. They only coincide for
        // GUP/PTUP, so writing the slug straight through would corrupt every other jenis.
        const editJenisKey = String(textdata[2] ?? "").trim();
        const editJenis = JENIS_PENGAJUAN[editJenisKey];
        if (!editJenis || editJenis.flow !== flowConfig.key) {
            return res.status(400).json({ message: "Jenis pengajuan tidak dikenal." });
        }
        textdata[2] = editJenis.sheetValue;

        // Column F on the verifikasi antrian is Status, not Request Tanggal. Writing the
        // full row there would blank the status, so the trailing date is dropped instead.
        const antrianValues = flowConfig.hasRequestTanggal ? textdata : textdata.slice(0, 4);

        // Apply backoff strategy for getting antrian data
        // The whole row, not just A - the mirror is matched on the timestamp and nama this row
        // still holds, and the lampiran is the only handle on the file it currently points at.
        // Both are about to be overwritten.
        const antriResponse = editContext.sourceResponse;

        const matchResult = antriResponse.data.values || [];
        let antriRow = null;
        let currentAntrianValues = null;
        let currentCanonical = null;
        let currentLampiran = "";
        let currentUnitKerja = "";
        for (let i = 0; i < matchResult.length; i++) {
            if (String(matchResult[i][0]) === String(antriPosition)) {
                antriRow = i + 1 + 2; //Convert to 1-based row index. +2 to exclude header and start from A3
                currentAntrianValues = matchResult[i];
                currentCanonical = toCanonicalAntrianRow(matchResult[i], flowConfig);
                currentLampiran = currentCanonical[19];
                currentUnitKerja = currentCanonical[ANTRIAN_UNIT_KERJA_INDEX];
                break;
            }
        }
        if (!antriRow) {
            return res.status(400).json({ error: "Keyword not found" });
        }

        const storedSubjenis = trimmed(currentAntrianValues[subjenisIndex(flowConfig)]);
        const subjenis = req.body.subjenis === undefined ? storedSubjenis : trimmed(req.body.subjenis);
        // Legacy parent-only records remain editable; never invent a historical subcategory.
        const legacySubjenis = !storedSubjenis && resolveJenis(currentAntrianValues[3]) === editJenis;
        const subjenisError = validasiSubjenis(editJenisKey, subjenis, legacySubjenis);
        if (subjenisError) return res.status(400).json({ message: subjenisError });
        if (editJenisKey === "gup") {
            const oldRequestDate = trimmed(currentCanonical[3]).toLowerCase() === "gup" ? currentCanonical[5] : "";
            const cutoffError = await gupYearEndDateError(req, antrianValues[4], oldRequestDate);
            if (cutoffError) return res.status(400).json({message: cutoffError, code: "GUP_DATE_RESTRICTED"});
        }

        // Validate the parent/subjenis pair before any Drive writes or removal.
        if (bupotFile || pjkFile || removePjk) {
            if (!await requireGajiDriveAuth(req, res)) return;
            if (pjkFile && !driveFolderIdVerifPjk) {
                console.error("DRIVE_FOLDER_ID_VERIF_PJK belum diatur - upload dibatalkan.");
                return res.status(503).json({ message: "Folder penyimpanan PJK belum dikonfigurasi. Hubungi admin." });
            }
            if (bupotFile) fileLink = await uploadToDriveFolder(bupotFile, driveFolderId);
        }

        if (pjkFile) {
            const pjkName = buildPjkFileName(
                req.viewer?.name,
                jenisDenganSubjenis(editJenis.verifValue || editJenis.sheetValue, subjenis),
                flowConfig.key === "gup" ? currentAntrianValues[0] : formatNomorSpp(req.body.nomorSpp),
                textdata[3]
            );
            pjkLink = await uploadToDriveFolder(pjkFile, driveFolderIdVerifPjk, pjkName);
        }
        // Setting table data range
        const startTableRow = tablePosition;
        const endTableRow = hasTable ? startTableRow + tabledata.length - 1 : 0;
        const tableColumnCount = hasTable ? tabledata[0].length : 0;
            // Getting sheet ID
        // Get Sheet IDs with backoff
        const sheetInfo = hasTable ? await withBackoff(() => sheets.spreadsheets.get({
            spreadsheetId, fields: "sheets.properties(sheetId,title)",
        })) : null;

        const tableSheetId = hasTable
            ? sheetInfo.data.sheets.find((s) => s.properties.title === flowConfig.tableSheet).properties.sheetId
            : null;

        // For Border Style
        const tableBorderStyle = { style: "SOLID", width: 1, color: {red: 0, green: 0, blue: 0,}, }

        // Calculate Row Adjustments
        const endRowDifference = Math.abs(endTableRow - lastTableEndRow);
        let requests = [];

        if (!hasTable) {
            // no table block to resize
        } else if (endTableRow > lastTableEndRow) {
            // ADD empty rows if new data is longer
            requests.push({
                insertDimension: {
                    range: {
                        sheetId: tableSheetId,
                        dimension: "ROWS",
                        startIndex: lastTableEndRow,
                        endIndex: lastTableEndRow + endRowDifference,
                    },
                    inheritFromBefore: false, // Ensures no formatting is copied
                }
            });
            // ADD border to style new empty rows
            requests.push({
                updateBorders: {
                    range: {
                        sheetId: tableSheetId,
                        startRowIndex: lastTableEndRow,  // Start from new rows
                        endRowIndex: lastTableEndRow + endRowDifference, // Apply to inserted rows
                        startColumnIndex: 0, //Starts from A
                        endColumnIndex: tableColumnCount, // Apply to the whole table width
                    },
                    top: tableBorderStyle,
                    bottom: tableBorderStyle,
                    left: tableBorderStyle,
                    right: tableBorderStyle,
                    innerHorizontal: tableBorderStyle,
                    innerVertical: tableBorderStyle,
                }
            })

        } else if (endTableRow < lastTableEndRow) {
            // DELETE extra rows if new data is shorter
            requests.push({
                deleteDimension: {
                    range: {
                        sheetId: tableSheetId,
                        dimension: "ROWS",
                        startIndex: endTableRow,
                        endIndex: lastTableEndRow,
                    },
                }
            });
        }

        // Execute Batch Update for row adjustments first (if any requests remain)
        if (requests.length > 0) {
            await withBackoff(async () => {
                return await sheets.spreadsheets.batchUpdate({
                    spreadsheetId,
                    resource: { requests },
                });
            });
        }

        // Prepare batch data updates (Preserves text formatting with single API call)
        const batchDataUpdates = [
            {
                range: `'${flowConfig.antrianSheet}'!B${antriRow}:${getColumnLetter(antrianValues.length)}${antriRow}`,
                values: [antrianValues]
            }
        ];
        if (flowConfig.adminPengubahColumn && filled(req.viewer.name)
            && (ADMIN.includes(req.viewer.role) || req.viewer.role === MASTER_ROLE)) {
            batchDataUpdates.push({
                range: `'${flowConfig.antrianSheet}'!${flowConfig.adminPengubahColumn}${antriRow}`,
                values: [[req.viewer.name]],
            });
        }
        if (flowConfig.subjenisColumn) {
            batchDataUpdates.push({ range: `'${flowConfig.antrianSheet}'!${flowConfig.subjenisColumn}${antriRow}`, values: [[subjenis]] });
        }

        if (flowConfig.pjk && req.body.nomorSpp !== undefined) {
            batchDataUpdates.push({
                range: `'${flowConfig.antrianSheet}'!${flowConfig.pjk.spp}${antriRow}`,
                values: [[formatNomorSpp(req.body.nomorSpp)]]
            });
            const spm = pjkSpmFromSpp(req.body.nomorSpp);
            if (!filled(currentAntrianValues[PJK_COLUMN.spm]) && spm) {
                batchDataUpdates.push({range: `'${flowConfig.antrianSheet}'!${flowConfig.pjk.spm}${antriRow}`, values: [[spm]]});
            }
        }

        if (hasTable) {
            batchDataUpdates.push(
                {
                    range: `'${flowConfig.tableSheet}'!A${startTableRow}:${getColumnLetter(tableColumnCount - 1)}${endTableRow}`,
                    values: tabledata
                },
                {
                    range: `'${flowConfig.tableSheet}'!Y${startTableRow}`,
                    values: [[`${tabledata.length - 1}`]]
                }
            );
        }

        // Add file link update if file was uploaded
        if (fileLink) {
            batchDataUpdates.push({
                range: `'${flowConfig.antrianSheet}'!${flowConfig.lampiranColumn}${antriRow}`,
                values: [[fileLink]]
            });
        }

        // Where this pengajuan's PJK lives: on its own row for a verifikasi jenis, on the
        // mirror row on the other sheet for GUP/PTUP
        let pjkTarget = null;
        // The row that actually carries the PJK verdicts, so the repair notification can tell
        // whether the verifikator is the one waiting on this edit
        let pjkRowValues = null;
        if (flowConfig.key === "gup") {
            // The mirror row is matched on the values this row had before the edit, so it has
            // to be re-synced here or the two drift apart and can never be paired again.
            const mirrorFlow = AJUAN_FLOWS.verif;
            const mirrorResponse = await readRanges(sheets, spreadsheetId, [
                `'${mirrorFlow.antrianSheet}'!A:${mirrorFlow.perbaikanColumn}`,
                `'${mirrorFlow.antrianSheet}'!${mirrorFlow.counterCell}`,
            ]);
            const mirrorRows = mirrorResponse.data.valueRanges[0].values || [];
            const mirrorMatches = findMirrorAntrianMatches(mirrorRows, currentAntrianValues);
            // Same four columns the mirror was created with, jenis under its verif label
            const mirrorValues = [textdata[0], textdata[1], editJenis.verifValue || editJenis.sheetValue, textdata[3]];

            if (mirrorMatches.length === 1) {
                const mirrorMatch = mirrorMatches[0];
                batchDataUpdates.push({
                    range: `'${mirrorFlow.antrianSheet}'!B${mirrorMatch.row}:E${mirrorMatch.row}`,
                    values: [mirrorValues]
                });
                pjkTarget = { flow: mirrorFlow, row: mirrorMatch.row, currentLink: mirrorMatch.canonical[19] };
                pjkRowValues = mirrorRows[mirrorMatch.row - 1] || [];
            } else if (mirrorMatches.length === 0 && pjkLink) {
                // GUP/PTUP only started registering a mirror when the PJK upload shipped, so
                // rows submitted before that have no verifikasi row for the PJK to hang off.
                // Register one now, exactly as buat-ajuan would have, rather than refusing an
                // upload the user can never make succeed. Only when a PJK is actually being
                // attached - a plain edit has no reason to move an old row into the PJK queue.
                const mirrorRow = mirrorRows.length + 1;
                const mirrorId = nextAntrianId(mirrorRows, mirrorResponse.data.valueRanges[1].values || []);
                batchDataUpdates.push(...buildAntrianWrites(
                    mirrorFlow,
                    mirrorRow,
                    [mirrorId, ...mirrorValues],
                    currentUnitKerja || req.viewer?.name || "",
                    pjkLink
                ));
                console.log(`Registered missing mirror row ${mirrorRow} for antrian ${antriPosition}.`);
                pjkTarget = { flow: mirrorFlow, row: mirrorRow, currentLink: "" };
            } else if (mirrorMatches.length > 1) {
                // Cannot tell which row is the mirror; touching the wrong one is worse than nothing
                console.warn(`Mirror row for antrian ${antriPosition}: ${mirrorMatches.length} matches, skipping mirror update.`);
            }
        } else {
            pjkTarget = { flow: flowConfig, row: antriRow, currentLink: currentLampiran };
            pjkRowValues = currentAntrianValues;
        }

        // A missing mirror is registered above, so what is left here is a mirror that cannot be
        // identified - either several rows match, or there is nothing to remove the PJK from.
        if ((pjkLink || removePjk) && !pjkTarget) {
            return res.status(409).json({ message: "Baris verifikasi untuk pengajuan ini tidak dapat dipastikan, PJK tidak dapat diperbarui. Hubungi admin." });
        }

        // Whatever the lampiran cells stop pointing at gets removed from Drive, so replacing
        // a file does not leave the superseded one behind
        const linksToDelete = [];
        if (pjkTarget && (removePjk || pjkLink)) {
            batchDataUpdates.push({
                range: `'${pjkTarget.flow.antrianSheet}'!${pjkTarget.flow.lampiranColumn}${pjkTarget.row}`,
                values: [[removePjk ? "" : pjkLink]]
            });
            if (pjkTarget.currentLink && pjkTarget.currentLink !== pjkLink) {
                linksToDelete.push(pjkTarget.currentLink);
            }
        }
        // The Bupot sits on this row and is only ever replaced, never removed
        if (fileLink && currentLampiran && currentLampiran !== fileLink && flowConfig.key === "gup") {
            linksToDelete.push(currentLampiran);
        }

        // Tanggal Perbaikan on every save, not only on a flagged row: the cell means "edited since
        // the last verdict", and the verdict routes are what clear it. GUP/PTUP get both rows -
        // one edit answers whichever sheet raised the complaint.
        const perbaikanStamp = getFormattedDate().fullDateTimeFormat;
        batchDataUpdates.push({
            range: `'${flowConfig.antrianSheet}'!${flowConfig.perbaikanColumn}${antriRow}`,
            values: [[perbaikanStamp]]
        });
        if (flowConfig.key === "gup" && pjkTarget) {
            batchDataUpdates.push({
                range: `'${pjkTarget.flow.antrianSheet}'!${pjkTarget.flow.perbaikanColumn}${pjkTarget.row}`,
                values: [[perbaikanStamp]]
            });
        }

        // Execute batch data update with backoff (preserves text format)
        await writeRanges(sheets, spreadsheetId, batchDataUpdates, "RAW");
        if (flowConfig.key === "gup") forgetPjkDrppSheets(spreadsheetId);
        forgetSisaGup(spreadsheetId); // nominal or tanggal may have moved to another day
        forgetWriteTable(spreadsheetId);
        await tandaiRealisasiUsang(anggaranTahun(req));

        // Tell whichever desk raised a problem that the satker has responded. Only the first save
        // after a verdict notifies - a still-empty Tanggal Perbaikan is what says the desk has not
        // heard about this row yet. Not awaited: the edit is already on the sheet, so a handful of
        // Notifikasi round trips has no business holding up the response.
        const perluKabar = [];
        if (bermasalahNilai(currentCanonical[12]) || bermasalahNilai(currentCanonical[13])) {
            if (!filled(currentAntrianValues[perbaikanIndex(flowConfig)])) perluKabar.push("Bendahara");
        }
        if (pjkRowValues && (bermasalahNilai(pjkRowValues[PJK_COLUMN.substansi])
            || bermasalahNilai(pjkRowValues[PJK_COLUMN.kelengkapan]))) {
            if (!filled(pjkRowValues[perbaikanIndex(AJUAN_FLOWS.verif)])) perluKabar.push("Verifikasi");
        }
        if (perluKabar.length > 0) {
            writeNotifications(spreadsheetId, perluKabar.map(recipient => ({
                recipient,
                title: "Pengajuan Telah Diperbaiki",
                // Each desk gets the No. its own screen shows: for a GUP/PTUP the verifikator
                // works off the mirror row, whose id is not the one on 'Write Antrian'
                description: `No. Antri ${recipient === "Verifikasi" ? trimmed(pjkRowValues[0]) : antriPosition}` +
                    ` - ${perbaikanStamp.split(' ')[0]}` +
                    `\n${editJenis.sheetValue}${currentUnitKerja ? ` - ${currentUnitKerja}` : ""}`,
            }))).catch(error => console.error("Gagal menulis notifikasi (edit-table):", error));
        }

        console.log("✅ Update successful!");

        // Drive last: the sheet no longer points at these files, so a failure here leaves
        // unreferenced files rather than links to something already deleted
        const failed = await deleteDriveFiles(linksToDelete);
        const peringatan = [];
        if (failed.length > 0) peringatan.push("berkas lama gagal dihapus dari Drive");
        // Off the antrian row rather than the request: this is the value the realisasi join
        // will actually use, and edit-table never rewrites it
        const peringatanMak = await peringatanMakAman(anggaranTahun(req), currentUnitKerja, tabledata);
        if (peringatanMak) peringatan.push(peringatanMak);
        if (peringatan.length > 0) {
            return res.status(200).json({
                message: `Data tersimpan, tetapi ${peringatan.join(" ")}`,
                warning: failed.length > 0 ? failed.join("; ") : peringatanMak,
            });
        }

        res.status(200).json({ message: "Table updated successfully." });

    } catch (error) {
        console.error("Error in /bendahara/edit-table:", error);
        res.status(500).json({ message: "Server error." });
    }
})

// Delete Antrian and Tabledata based on keyword
app.delete("/bendahara/delete-ajuan", async (req, res) => {
    const delKeyword = req.query.tableKeyword;
    const delTableKeyword = `TRANS_ID:${delKeyword}`
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const flowConfig = getAjuanFlow(req.query.flow);
        const editContext = await loadAjuanEditContext(req, spreadsheetId, flowConfig, delKeyword);
        if (editContext.hasPjkCorrection || editContext.locked) {
            return res.status(403).json({message: "Pengajuan ini tidak dapat dihapus pada status saat ini."});
        }
        // Finding keyword range with data from X & Y columns on the flow's table sheet, and
        // the full row on its antrian sheet - D carries the Jenis, which says whether a table
        // exists, and the lampiran is the only handle on the uploaded file. For GUP/PTUP the
        // mirror sheet rides along in the same batch so the mirror needs no second read.
         const isGupFlow = flowConfig.key === "gup";
         const matchRange = [
            `'${flowConfig.tableSheet}'!X:Y`,  //Table data Range
            `'${flowConfig.antrianSheet}'!A:${flowConfig.antrianLastColumn}`, //Antrian data Range
            ];
         if (isGupFlow) {
             matchRange.push(`'${AJUAN_FLOWS.verif.antrianSheet}'!A:${AJUAN_FLOWS.verif.antrianLastColumn}`);
         }

         // The sheet ids are needed either way, so that lookup runs alongside the read
         // rather than after it
         const [matchResponse, sheetInfo] = await Promise.all([
             readRanges(sheets, spreadsheetId, matchRange),
             withBackoff(async () => {
                 return await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties(sheetId,title)" });
             }),
         ]);

         const responseTable = matchResponse.data.valueRanges[0].values || [];
         const responseAntrian = matchResponse.data.valueRanges[1].values || [];
         const responseMirror = isGupFlow ? (matchResponse.data.valueRanges[2].values || []) : [];
         // Matching range with user inputted keyword
         let keywordRow = null;  //To get the keyword row range. Used to grab table data later.
         let keywordTableRow = null;  //To get how long the row is on the keyword table data.
         let keywordAntrian = null; //To get antrian row range.
         let antrianRowValues = null;
         for (let i = 0; i < responseTable.length; i++) {
             if (responseTable[i][0] === delTableKeyword) {
                 keywordRow = i + 1 ; //Convert to 1-based row index.
                 keywordTableRow = responseTable[i][1]; //Getting the number of rows stated on Column Y
                 break;
             }
         }
         for (let i = 0; i < responseAntrian.length; i++) {
            if (String(responseAntrian[i][0]) === String(delKeyword)) {
                keywordAntrian = i + 1; //Convert to 1-based row index
                antrianRowValues = responseAntrian[i];
                break;
            }
         }
         if (!keywordAntrian){
             return res.status(400).json({ error: "Keyword not found" })
         }
         // LS Pegawai and LS Platform never wrote a table block. Anything else that
         // should have one but has no findable marker is a mismatch, not an empty table -
         // deleting only the antrian row there would orphan the table.
         const jenis = resolveJenis(antrianRowValues?.[ANTRIAN_JENIS_INDEX]);
         const expectsTable = jenis ? jenis.hasTable : true;
         if (expectsTable && (!keywordRow || !keywordTableRow)) {
             return res.status(400).json({ error: "Keyword not found" })
         }
         const deleteTable = expectsTable && keywordRow && keywordTableRow;
        //  Delete Rows
        const findSheetId = (title) => sheetInfo.data.sheets.find((s) => s.properties.title === title).properties.sheetId;
        const antriSheetId = findSheetId(flowConfig.antrianSheet);
            // Create the batch update request
        const batchRequest = {
            requests: [
                { // Delete row in Antri Sheet
                    deleteDimension: {
                        range: {
                            sheetId: antriSheetId,
                            dimension: "ROWS",
                            startIndex: keywordAntrian - 1,  //Zero-based index
                            endIndex: keywordAntrian
                        }
                    }
                }
            ]
        };

        if (deleteTable) {
            batchRequest.requests.push({ // Delete row in Table Sheet
                deleteDimension: {
                    range: {
                        sheetId: findSheetId(flowConfig.tableSheet),
                        dimension: "ROWS",
                        startIndex: keywordRow - 3, //Zero based index. Add -2 to delete two columns above
                        endIndex: parseInt(keywordRow) + parseInt(keywordTableRow) //Zero based index.
                    }
                }
            });
        }

        // A GUP/PTUP pengajuan also registered a mirror row on 'Write Antrian Verif' under
        // its own id, so deleting only the original would leave that mirror behind. It is
        // matched on timestamp + nama; anything but a single hit is left alone rather than
        // risk deleting an unrelated row.
        const mirrorMatch = isGupFlow
            ? matchMirrorAntrianRow(responseMirror, antrianRowValues, "delete")
            : null;
        if (mirrorMatch) {
            batchRequest.requests.push({
                deleteDimension: {
                    range: {
                        sheetId: findSheetId(AJUAN_FLOWS.verif.antrianSheet),
                        dimension: "ROWS",
                        startIndex: mirrorMatch.row - 1,
                        endIndex: mirrorMatch.row
                    }
                }
            });
        }

        // Every file this pengajuan uploaded: the Bupot on its own row, and the PJK which
        // for GUP/PTUP only ever lived on the mirror row
        const linksToDelete = [toCanonicalAntrianRow(antrianRowValues, flowConfig)[19]];
        if (mirrorMatch) linksToDelete.push(mirrorMatch.canonical[19]);
        // Send the batch update request with backoff
        await withBackoff(async () => {
            return await sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                resource: batchRequest
            });
        });

        console.log("Successfully delete data.")
        if (flowConfig.key === "gup") forgetPjkDrppSheets(spreadsheetId);
        forgetSisaGup(spreadsheetId); // the day this row held is free again
        forgetWriteTable(spreadsheetId);
        await tandaiRealisasiUsang(anggaranTahun(req));

        // Drive last, for the same reason as the edit route: a failure here leaves
        // unreferenced files rather than rows pointing at something already deleted
        const driveReady = linksToDelete.some(Boolean) ? await ensureGajiDriveReady() : true;
        const failed = driveReady
            ? await deleteDriveFiles(linksToDelete)
            : ["akun Drive belum terhubung"];
        if (failed.length > 0) {
            return res.status(200).json({
                message: "Pengajuan dihapus, tetapi berkas di Drive gagal dihapus.",
                warning: failed.join("; ")
            });
        }

        res.status(200).json({ message: "Table Deleted successfully." });

    } catch (error) {
        console.error("Error in /bendahara/delete-ajuan:", error);
        res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Server error." });
    }
})

//Kelola-Pengajuan handlers
app.get("/bendahara/kelola-ajuan", async (req, res) => {
    const { bulan } = req.query;
    const filterMonth = bulan !== undefined;
    if (filterMonth && (typeof bulan !== "string" || !/^(0[1-9]|1[0-2])$/.test(bulan))) {
        return res.status(400).json({ error: "Bulan harus dalam format 01–12." });
    }

    const { MonthDateFormat, PrevMonthDate } = getFormattedDate();
    const selectedYear = getRequestYear(req);
    const isHistoricalYear = selectedYear !== MonthDateFormat.slice(0, 4);
    const datePrefixes = filterMonth ? [`${selectedYear}-${bulan}`] : [MonthDateFormat, PrevMonthDate];
    const gupFlow = AJUAN_FLOWS.gup;
    const adminIndex = gupFlow.adminPengubahColumn.charCodeAt(0) - 65;
    const filterByStatus = (rows, status) => {
        const wanted = Array.isArray(status) ? status : [status];
        return rows.filter(row => row.slice(0, adminIndex).some(value => wanted.includes(value)));
    };
    // Keep Tanggal Perbaikan at 20 and the PJK verdicts at 21/22 in the API.
    const projectRow = (row, [substansi = "", kelengkapan = ""] = []) => [
        ...row.slice(0, adminIndex), substansi, kelengkapan, row[adminIndex] ?? "",
    ];
    const completedRows = rows => [
        filterByStatus(rows, "Sudah Diterbitkan DRPP").map(row => projectRow(row)),
        filterByStatus(rows, STATUS_SUDAH_MAJU).map(row => projectRow(row)),
    ];

      try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;

        const dateRange = `'${gupFlow.antrianSheet}'!B:B`;
        const mirrorRange = `'${AJUAN_FLOWS.verif.antrianSheet}'!A:${AJUAN_FLOWS.verif.pjk.tanggalSp2d}`;
        const [dateRows, mirrors] = filterMonth
            ? [(await readRange(sheets, spreadsheetId, dateRange)).data.values]
            : (await readRanges(sheets, spreadsheetId, [dateRange, mirrorRange])).data.valueRanges.map(range => range.values);

        const filteredRows = (dateRows || [])
            .map((row, index) => ({ date: row[0], rowIndex: index + 1 }))
            .filter(({ date }) => date && (
                (!filterMonth && isHistoricalYear) ||
                datePrefixes.some(prefix => String(date).startsWith(`${prefix}-`))
            ));

        if (filteredRows.length === 0) {
            return res.json({ data: [[], [], [], [], [], [], []] });
        }
        // Sort rows in reverse order (latest dates first)
        const reversedRows = filteredRows.reverse();

        // Fetch full row data using continuous range to avoid URL length issues
        const minRow = reversedRows.at(-1).rowIndex;
        const maxRow = reversedRows[0].rowIndex;

        const rowRange = `'${gupFlow.antrianSheet}'!A${minRow}:${gupFlow.adminPengubahColumn}${maxRow}`;
        const { data: { values = [] } } = await readRange(sheets, spreadsheetId, rowRange);
        const offsets = reversedRows.map(({ rowIndex }) => rowIndex - minRow);
        const allRowsData = await syncKelolaPjkDates(req, spreadsheetId, {
            rows: values, offsets, minRow, rowRange, mirrorRange, mirrors,
        });

        // Extract only the rows we need based on rowIndex
        let rowData = reversedRows.map(row => {
            const dataIndex = row.rowIndex - minRow;
            return allRowsData[dataIndex] || [];
        });
        const perbaikanAt = perbaikanIndex(gupFlow);
        rowData = rowData.map(row => {
            while (row.length < adminIndex) {
                row.push("");
            }
            // The same overlay the daftar applies, so a row in the Telah Diperbaiki table cannot
            // still be showing a red Ada Masalah pill in its Status column
            if (antrianStatusRank(row[7]) === 3 && filled(row[perbaikanAt])) row[7] = STATUS_DIPERBAIKI;
            return row;
        });

        if (filterMonth) {
            return res.json({ data: [[], [], [], [], ...completedRows(rowData), []] });
        }

        // PJK status of each mirror row, keyed the same way delete and edit pair them
        const pjkByKey = new Map();
        for (const row of mirrors || []) {
            pjkByKey.set(mirrorRowKey(row[1], row[2]), [row[PJK_COLUMN.substansi], row[PJK_COLUMN.kelengkapan]]);
        }

        // Bendahara is done but the verifikator has not signed off yet. A row with no mirror
        // has no PJK to wait on, so it stays where it was.
        const isOk = value => trimmed(value) === "OK";
        const waitingPjk = (row) => {
            const pjk = pjkByKey.get(mirrorRowKey(row[1], row[2]));
            return !!pjk && isOk(row[12]) && isOk(row[13])
                && !(PJK_VERIFIED_VALUES.includes(String(pjk[0] ?? "").trim())
                    && PJK_VERIFIED_VALUES.includes(String(pjk[1] ?? "").trim()));
        };

        // The Status formula overwrites the stage with "Ada Masalah" the moment Pajak or
        // Ketersediaan Anggaran goes bad, so a flagged row matches none of the stage buckets and
        // drops out of this screen entirely - the very rows the admin most needs to see. They
        // belong with Sedang Diverifikasi, whose three tables split them by verdict. Matched on
        // rank rather than the exact wording, so a reworded formula cannot hide them again.
        const perluTindakan = (row) => antrianStatusRank(row[7]) >= 2;
        // Set, because filterByStatus matches any cell in the row: a Catatan someone typed as
        // "Sedang Di Verifikasi" would otherwise put the row in both lists and render it twice
        const sedangAll = [...new Set([
            ...filterByStatus(rowData, "Sedang Di Verifikasi"),
            ...rowData.filter(perluTindakan),
        ])];
        const sudahAll = filterByStatus(rowData, STATUS_SUDAH_VERIFIKASI);
        const menungguPJK = [...sedangAll, ...sudahAll].filter(waitingPjk)
            .map(row => projectRow(row, pjkByKey.get(mirrorRowKey(row[1], row[2]))));

        res.json({ data: [
            filterByStatus(rowData, "Dalam Antrian").map(row => projectRow(row)),
            sedangAll.filter(row => !waitingPjk(row)).map(row => projectRow(row)),
            sudahAll.filter(row => !waitingPjk(row)).map(row => projectRow(row)),
            filterByStatus(rowData, "Diajukan Hari Ini").map(row => projectRow(row)),
            ...completedRows(rowData),
            menungguPJK,
        ] });

      } catch (error) {
            console.error("Error in /bendahara/kelola-ajuan:", error);
            res.status(500).json({ error: "Failed to fetch data." });
      } 
})

app.post("/bendahara/kelola-ajuan/ekspor-hari-ini", async (req, res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !/^\d+$/.test(id))) {
        return res.status(400).json({error: "Pilih pengajuan yang akan diekspor."});
    }

    try {
        const spreadsheetId = requireSpreadsheetId(req, res, "AJUAN");
        if (!spreadsheetId) return;
        const {tableSheet, tableColumnCount} = AJUAN_FLOWS.gup;
        const sheet = `'${tableSheet}'`;
        const wanted = [...new Set(ids)];
        const markers = new Map(wanted.map(id => [`TRANS_ID:${id}`, []]));
        const result = await readRange(sheets, spreadsheetId, `${sheet}!X:Y`);
        (result.data.values || []).forEach(([marker, count], index) => {
            markers.get(marker)?.push({marker, start: index + 1, count: Number(count)});
        });

        const blocks = [];
        for (const id of wanted) {
            const [block, duplicate] = markers.get(`TRANS_ID:${id}`);
            if (!block || duplicate || !Number.isSafeInteger(block.count) || block.count < 1) {
                return res.status(409).json({error: `Rincian pengajuan ${id} tidak dapat ditemukan atau jumlah barisnya tidak valid.`});
            }
            blocks.push(block);
        }

        let header;
        const rows = [];
        const exportRow = row => Array.from({length: tableColumnCount}, (_, index) => row?.[index] ?? null);
        // Include X/Y in each read to verify that the block did not move after the marker lookup.
        for (let offset = 0; offset < blocks.length; offset += 50) {
            const batch = blocks.slice(offset, offset + 50);
            const response = await readRanges(sheets, spreadsheetId,
                batch.map(({start, count}) => `${sheet}!A${start}:Y${start + count}`),
                {valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "FORMATTED_STRING"});
            for (const [index, {marker, count}] of batch.entries()) {
                const [sourceHeader, ...contents] = response.data.valueRanges?.[index]?.values || [];
                if (sourceHeader?.[23] !== marker || Number(sourceHeader[24]) !== count
                    || !sourceHeader.slice(0, tableColumnCount).some(filled)
                    || contents.some(row => /^TRANS_ID:\d+$/.test(row[23]))) {
                    return res.status(409).json({error: "Tabel pengajuan berubah. Muat ulang halaman lalu coba lagi."});
                }
                header ??= exportRow(sourceHeader);
                for (const row of contents) {
                    const [, , , nomorSpby, nilaiTagihan] = row;
                    if (filled(nomorSpby) || filled(nilaiTagihan)) rows.push(exportRow(row));
                }
            }
        }
        return res.json({header, rows});
    } catch (error) {
        console.error("Error exporting Ajuan Hari Ini:", error);
        return res.status(500).json({error: "Gagal memuat rincian pengajuan."});
    }
});

const SAKTI_ANTRIAN = `'${AJUAN_FLOWS.gup.antrianSheet}'`;
const SAKTI_MIRROR = `'${AJUAN_FLOWS.verif.antrianSheet}'`;
const saktiLinkIndex = AJUAN_FLOWS.gup.saktiLinkColumn.charCodeAt(0) - 65;

const AKSI_DRPP_LINK_RANGE = `'Write Antrian'!${AJUAN_FLOWS.gup.drppLinkColumn}`;
const AKSI_DRPP_LINK_KEY = "aksiDrppPdf";
const driveFolderIdDrpp = process.env.DRIVE_FOLDER_ID_DRPP?.trim();
const DRPP_PDF_MAX_BYTES = 10 * 1024 * 1024;
const uploadAksiDrpp = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: DRPP_PDF_MAX_BYTES, files: 10 },
}).any();

function handleAksiDrppUpload(req, res, next) {
    if (!req.is("multipart/form-data")) return next();
    uploadAksiDrpp(req, res, (error) => {
        if (error) {
            const message = error.code === "LIMIT_FILE_SIZE" ? "Ukuran PDF DRPP melebihi 10 MB."
                : error.code === "LIMIT_FILE_COUNT" ? "Maksimal 10 PDF DRPP per penyimpanan."
                : "Unggahan PDF DRPP tidak valid.";
            return res.status(400).json({ message });
        }
        try {
            const body = JSON.parse(req.body.data);
            if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
            req.body = { ...body, year: req.body.year ?? body.year };
        } catch {
            return res.status(400).json({ message: "Data pengajuan tidak valid." });
        }
        return scopeRequestYear(req, res, next);
    });
}

function aksiDrppFiles(files, rows) {
    const uploads = new Map();
    for (const file of files || []) {
        const match = /^fileDrpp-(0|[1-9]\d*)$/.exec(file.fieldname);
        const index = match ? Number(match[1]) : -1;
        if (!filled(rows[index]?.drpp) || uploads.has(index)) {
            throw aksiBpError("Setiap PDF DRPP harus memiliki baris dan Nomor DRPP.");
        }
        if (!file.buffer.subarray(0, 1024).includes("%PDF-")) {
            throw aksiBpError("Berkas DRPP harus berformat PDF.");
        }
        uploads.set(index, { ...file, mimetype: "application/pdf" });
    }
    return uploads;
}

function aksiDrppLinksByNumber(numbers, links) {
    const byNumber = new Map();
    for (const {number, url} of aksiDrppLinkEntries(numbers, links)) {
        if (!byNumber.has(number)) byNumber.set(number, []);
        byNumber.get(number).push(url);
    }
    return byNumber;
}

async function uploadAksiDrppPdf(file, spreadsheetId, transId, drpp) {
    const year = getFormattedDate().fullDateFormat.slice(0, 4);
    // A retry after a pending or failed Sheets write can reuse the Drive file.
    const key = createHash("sha256").update(JSON.stringify([spreadsheetId, transId, drpp]))
        .update(file.buffer).digest("hex");
    const existing = await driveGaji.files.list({
        q: `'${driveFolderIdDrpp}' in parents and trashed = false and appProperties has { key='${AKSI_DRPP_LINK_KEY}' and value='${key}' }`,
        fields: "files(webViewLink)",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
    });
    const link = existing.data.files?.find(item => item.webViewLink)?.webViewLink
        || await uploadToDriveFolder(file, driveFolderIdDrpp,
            `DRPP ${safePart(drpp)} - ${safePart(transId)} Tahun ${year}.pdf`, { [AKSI_DRPP_LINK_KEY]: key });
    if (!link) throw new Error("Drive belum mengembalikan tautan PDF DRPP.");
    return link;
}

//Aksi-Pengajuan Handler
async function saveAksiPengajuan(req, res) {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const {updatedAntriData, monitoringDrppData, documentData, tanggalSp2d, drppProcess} = req.body
        if (!updatedAntriData) {
            return res.status(400).json({ message: "Invalid or missing data." });
        }

        const {no_antri, ajuan_verifikasi, tgl_verifikasi, status_pajak, sedia_anggaran, tgl_setuju, drpp, spp, spm, catatan} = updatedAntriData;
        if (!trimmed(no_antri)) throw aksiBpError('Identitas pengajuan wajib diisi.');
        const activeDrppRows = monitoringDrppData && drppProcess !== false && Array.isArray(documentData)
            ? documentData : [];
        const drppUploads = aksiDrppFiles(req.files, activeDrppRows);
        const hasDrppRows = Boolean(monitoringDrppData && documentData !== undefined);

        //Handling Write Antrian Sheet update with backoff
        // A:N so the pre-update satker (L) and pajak/anggaran status (M/N) are
        // available for the notification check below - no extra API call. The verif
        // antrian rides along so the mirror row can be found without a second read.
        const getAntrianResponse = await readRanges(
            sheets,
            spreadsheetId,
            [
                SAKTI_ANTRIAN,
                SAKTI_MIRROR,
                ...(monitoringDrppData ? [`'Monitoring DRPP'!B:${DRPP_ADMIN_COLUMN}`] : []),
            ],
        );

        const allRows = getAntrianResponse.data.valueRanges[0].values || [];
        const mirrorRows = getAntrianResponse.data.valueRanges[1].values || [];
        let rowIndex = null;

        // Find the matching row based on no_antri
        for (let i = 2; i < allRows.length; i++) {
            if (trimmed(allRows[i][0]) === trimmed(no_antri)) { // Matching row found
                rowIndex = i + 1; // Convert to 1-based index
                break;
            }
        }

        if (!rowIndex) {
            return res.status(400).json({ error: "Keyword not found in column A" });
        }

        const previousAntrianRow = allRows[rowIndex - 1];
        if (trimmed(previousAntrianRow[3]).toLowerCase() === "gup") {
            const cutoffError = await gupYearEndDateError(req, tgl_setuju, previousAntrianRow[6]);
            if (cutoffError) return res.status(400).json({message: cutoffError});
        }

        const saktiLink = readSaktiLink(previousAntrianRow[saktiLinkIndex]);
        let preparedBp=null;
        if (documentData !== undefined) {
            const expectedSaktiNumbers = saktiLink ? [trimmed(previousAntrianRow[9]), trimmed(previousAntrianRow[10])] : null;
            if (JSON.stringify(req.body.saktiNumbers ?? null) !== JSON.stringify(expectedSaktiNumbers)) {
                throw aksiBpError("Data SAKTI berubah. Buka kembali Aksi Pengajuan sebelum menyimpan.", 409);
            }
            if (!monitoringDrppData || String(monitoringDrppData.trans_id).trim()!==String(no_antri).trim())
                throw aksiBpError('Identitas rincian DRPP tidak sesuai dengan pengajuan.');
            if (!saktiLink) {
                preparedBp=await prepareAksiPembayaranBp(req,previousAntrianRow,getAntrianResponse.data.valueRanges[2]?.values || []);
            }
            if (preparedBp?.plan && !req.body.skipPembayaranBp) {
                const {plan}=preparedBp, token=req.body.bpPreviewToken;
                const changed=plan.changes.length>0 || plan.registrations.length>0;
                if (token && token!==plan.token && changed || !token && plan.additions.length) {
                    const error=aksiBpError('Data Pembayaran BP berubah atau Nomor SPM sudah ada. Periksa penambahan nominal dan konfirmasi kembali.',409);
                    error.code='BP_CONFIRMATION_REQUIRED';error.preview=publicAksiBpPreview(preparedBp);throw error;
                }
            } else if (preparedBp?.plan && req.body.skipPembayaranBp) {
                const matchedSpms=[...new Set((drppProcess===false ? [] : documentData).map(row=>spmDigits(row?.spm)).filter(Boolean))];
                if (!matchedSpms.length) throw aksiBpError('Nomor SPM yang sudah ada tidak ditemukan pada rincian DRPP. Muat ulang sebelum menyimpan.',409);
                const paymentDates=matchedSpms.map(spm=>preparedBp.snapshot.payments
                    .filter(payment=>payment.spm===spm).map(payment=>toIsoDate(payment.tanggalSp2d)).find(Boolean) || '');
                if (paymentDates.some(date=>!periodDate(date))) throw aksiBpError('Tanggal SP2D salah satu SPM tidak ditemukan atau tidak valid di Pembayaran BP. Muat ulang sebelum menyimpan.',409);
                const dates=[...new Set(paymentDates)];
                if (dates.length>1) throw aksiBpError('Tanggal SP2D SPM yang sudah ada berbeda. Periksa Pembayaran BP sebelum menyimpan.',409);
                preparedBp.skipBpWrite=true;
                preparedBp.existingTanggalSp2d=dates[0];
            }
        }

        const oldDrppLinks = previousAntrianRow[columnIndexOf(AJUAN_FLOWS.gup.drppLinkColumn)] ?? "";
        const savedByNumber = aksiDrppLinksByNumber(previousAntrianRow[8], oldDrppLinks);
        const savedLinks = new Set([...savedByNumber.values()].flat().filter(Boolean));
        const mirrorMatch = matchMirrorAntrianRow(mirrorRows, previousAntrianRow, "update");
        let managedDate;
        let managedLink;
        let writeManagedDate = false;
        if (saktiLink && hasDrppRows) {
            if (activeDrppRows.some(row => {
                const sppKey = saktiSpmKey(row.spp);
                const spmKey = saktiSpmKey(row.spm);
                return (filled(row.spp) || filled(row.spm)) && (!sppKey || sppKey !== spmKey);
            })) throw aksiBpError("Nomor SPP dan SPM pada DRPP SAKTI harus menggunakan nomor dasar yang sama.");
            const spms = activeDrppRows.length && activeDrppRows.every(row => saktiSpmKey(row.spm))
                ? saktiSpmKeys(spm) : [];
            const sameSpms = saktiSpmsEqual(saktiLink.spms, spms);
            writeManagedDate = !sameSpms || drppProcess === false;
            managedDate = "";
            let syncDate = sameSpms ? saktiLink.date : "";
            if (spms.length && !sameSpms) {
                const nextRow = [...previousAntrianRow];
                nextRow[17] = "";
                const result = saktiAjuanDate(nextRow, null, null, spms, await readSaktiPayments(req));
                managedDate = syncDate = result.date || "";
            }
            managedLink = drppProcess === false ? "" : writeSaktiLink(spms, syncDate);
        }
        const drppLinks = activeDrppRows.map(row => {
            const savedLink = savedByNumber.get(trimmed(row.drpp))?.shift() || "";
            return filled(row.drpp) && savedLinks.has(row.drppLink) ? row.drppLink : savedLink;
        });
        if ((drppUploads.size || drppLinks.some(Boolean)) && activeDrppRows.some(row => trimmed(row.drpp).includes(","))) {
            throw aksiBpError("Nomor DRPP tidak boleh mengandung koma jika ada PDF DRPP.");
        }
        if (drppUploads.size) {
            if (!driveFolderIdDrpp) {
                console.error("DRIVE_FOLDER_ID_DRPP belum diatur - upload PDF DRPP dibatalkan.");
                throw aksiBpError("Folder penyimpanan PDF DRPP belum dikonfigurasi. Hubungi admin.", 503);
            }
            try {
                if (!await requireGajiDriveReady(res, "Token PDF DRPP")) return;
                for (const [index, file] of drppUploads) {
                    drppLinks[index] = await uploadAksiDrppPdf(file, spreadsheetId, trimmed(no_antri), trimmed(activeDrppRows[index].drpp));
                }
            } catch (error) {
                console.error("Gagal mengunggah PDF DRPP:", error.code || error.message);
                throw aksiBpError("Gagal mengunggah PDF DRPP ke Google Drive. Silakan coba lagi.", 502);
            }
        }
        const drppLinkCell = drppLinks.filter((_, index) => filled(activeDrppRows[index].drpp))
            .join("\n").trimEnd();
        if (preparedBp?.plan && !preparedBp.skipBpWrite) await registerAksiBpContributions(preparedBp);

        const ajuanVerifikasiValue = ajuan_verifikasi === "TRUE" ? getFormattedDate().fullDateFormat : "";

        // Whether this save is actually a new decision. Ticking Buat DRPP or filling a date is
        // not one, and both the notification below and the Tanggal Perbaikan clear turn on it.
        const verdictChanged = trimmed(status_pajak) !== trimmed(previousAntrianRow[12])
            || trimmed(sedia_anggaran) !== trimmed(previousAntrianRow[13]);
        // A fresh note on an unchanged verdict is still this desk answering the satker, so it
        // clears Tanggal Perbaikan too - the rule aksi-pjk already applies through
        // documentFieldChanged. The notification below deliberately stays on the verdict alone,
        // which is what it has always fired on.
        const keputusanBaru = verdictChanged || trimmed(catatan) !== trimmed(previousAntrianRow[16]);
        const { antrianSheet, adminPengubahColumn } = AJUAN_FLOWS.gup;
        const adminName = req.viewer?.name;

        // Update multiple columns in a single request. If tgl_verifikasi exist then don't update tgl mulai verif.
        const updateData = [
            [`'Write Antrian'!P${rowIndex}`, tgl_verifikasi],
            [`'Write Antrian'!M${rowIndex}`, status_pajak],
            [`'Write Antrian'!N${rowIndex}`, sedia_anggaran],
            [`'Write Antrian'!G${rowIndex}`, tgl_setuju],
            monitoringDrppData ? [`'Write Antrian'!I${rowIndex}`, drppLinkCell
                ? `'${activeDrppRows.map(row => trimmed(row.drpp)).filter(Boolean).join(", ")}` : drpp] : null,
            hasDrppRows && drppLinkCell !== oldDrppLinks
                ? [`${AKSI_DRPP_LINK_RANGE}${rowIndex}`, drppLinkCell ? `'${drppLinkCell}` : ""] : null,
            monitoringDrppData ? [`'Write Antrian'!J${rowIndex}`, spp] : null,
            monitoringDrppData ? [`'Write Antrian'!K${rowIndex}`, spm] : null,
            [`'Write Antrian'!Q${rowIndex}`, catatan],
            // Keep the name literal in the same USER_ENTERED batch as the action.
            filled(adminName) ? [`'${antrianSheet}'!${adminPengubahColumn}${rowIndex}`, `'${adminName}`] : null,
            tgl_verifikasi === "" ? [`'Write Antrian'!O${rowIndex}`, ajuanVerifikasiValue]  : null, // Condition for column O
            // Cleared whenever the verdict moves, including back to OK, so Tanggal Perbaikan keeps
            // meaning "edited since this desk last decided" - a row that goes bad a second time
            // must not still be claiming it was repaired. Not on an unchanged save, or re-opening
            // the form to set a date would drop the satker's answer unanswered. Only meaningful
            // when set from this screen; a verdict typed straight into the sheet leaves it standing.
            keputusanBaru ? [`'Write Antrian'!${AJUAN_FLOWS.gup.perbaikanColumn}${rowIndex}`, ""] : null,
        ].filter(item => item !== null); //filter null to exclude it from the array


        await writeRanges(
            sheets,
            spreadsheetId,
            updateData.map(([range, value]) => ({
                range,
                values: [[value]]
            })),
            "USER_ENTERED",
        );
        if (monitoringDrppData) forgetPjkDrppSheets(spreadsheetId);
        forgetSisaGup(spreadsheetId); // Tanggal Acc decides which day the row books

        // One RAW batch across both sheets. RAW because USER_ENTERED above would parse
        // "00041" down to 41 and coerce a date into a serial; batchUpdate takes ranges on
        // any sheet, so this stays a single request however many of the cells apply.
        const { antrianSheet: verifSheet, pjk } = AJUAN_FLOWS.verif;
        const cellAt = (sheet, column, row, value) => ({
            range: `'${sheet}'!${column}${row}`,
            values: [[value]],
        });
        const rawCells = [];
        // GUP/PTUP keep their Nomor SPP only on 'Write Antrian', so the mirror the PJK
        // screen reads shows it blank without this
        const effectiveSpp=monitoringDrppData ? spp : previousAntrianRow[9];
        if (mirrorMatch) rawCells.push(cellAt(verifSheet, pjk.spp, mirrorMatch.row, formatNomorSpp(effectiveSpp)));
        if (mirrorMatch && managedLink !== undefined) {
            rawCells.push(cellAt(verifSheet, pjk.spm, mirrorMatch.row, trimmed(spm)));
        } else if (mirrorMatch && !filled(mirrorMatch.canonical[10]) && pjkSpmFromSpp(effectiveSpp)) {
            rawCells.push(cellAt(verifSheet, pjk.spm, mirrorMatch.row, pjkSpmFromSpp(effectiveSpp)));
        }
        if (managedLink !== undefined && managedLink !== previousAntrianRow[saktiLinkIndex]) {
            rawCells.push(cellAt(antrianSheet, AJUAN_FLOWS.gup.saktiLinkColumn, rowIndex, managedLink));
        }
        // Only when Buat DRPP was part of this save; an unrelated save carries no
        // documentData and would otherwise clear these
        if (monitoringDrppData) {
            const sp2dValue = managedDate ?? (preparedBp?.skipBpWrite
                ? preparedBp.existingTanggalSp2d
                : trimmed(tanggalSp2d));
            // rowIndex 1 is the header, and R1 holds the id counter
            if (rowIndex > 1 && (!saktiLink || writeManagedDate)) {
                rawCells.push(cellAt(AJUAN_FLOWS.gup.antrianSheet, AJUAN_FLOWS.gup.tanggalSp2dColumn, rowIndex, sp2dValue));
            }
            // For GUP/PTUP the DRPP side decides Maju SPM, so a Nomor SPM here is what
            // marks the mirror as gone to SPM
            if (mirrorMatch) {
                rawCells.push(cellAt(verifSheet, pjk.majuSpm, mirrorMatch.row, trimmed(spm) ? "yes" : ""));
                if (!saktiLink || writeManagedDate) {
                    rawCells.push(cellAt(verifSheet, pjk.tanggalSp2d, mirrorMatch.row, sp2dValue));
                }
            }
        }
        if (rawCells.length) {
            await writeRanges(sheets, spreadsheetId, rawCells, "RAW");
            if (monitoringDrppData && mirrorMatch) forgetPjkDrppSheets(spreadsheetId);
        }

        // Handling Monitoring DRPP Sheet update
        if (monitoringDrppData) {
            const trans_id=no_antri, satker=allRows[rowIndex-1][11], jenis=allRows[rowIndex-1][3];

            // Straight from the grid, so the three stay aligned and a row the admin
            // emptied or removed simply is not there. Unticking Buat DRPP means none.
            const drppRows = drppProcess === false ? []
                : (documentData || []).filter(row => trimmed(row?.drpp) !== "");
            const drppArray = drppRows.map(row => trimmed(row.drpp));
            const nominalArray = drppRows.map(row => trimmed(row.nominal));
            // Column F has always carried Nomor SPP despite the name
            const spmDrppArray = drppRows.map(row => trimmed(row.spp));

            // Apply backoff for getting monitoring data
            const monitoringRows = getAntrianResponse.data.valueRanges[2]?.values || [];
            let existingStartRow = null;
            let existingRowCount = 0;
            const existingByDrpp = new Map();

            for (const [index, row] of monitoringRows.entries()) {
                if (trimmed(row[0]) !== trimmed(trans_id)) {
                    if (existingStartRow) break;
                    continue;
                }
                existingStartRow ??= index + 1;
                existingRowCount++;
                const drpp = trimmed(row[3]);
                if (normalizeSatker(row[2]) === normalizeSatker(satker)) {
                    // A repeated DRPP number cannot identify which review belongs to the row.
                    existingByDrpp.set(drpp, existingByDrpp.has(drpp) ? null : row);
                }
            }

            const newRowCount = drppArray.length;
            const drppCounts = new Map();
            for (const drpp of drppArray) drppCounts.set(drpp, (drppCounts.get(drpp) || 0) + 1);

            // Carry the review with its DRPP when document rows are reordered.
            const rowsToWrite = drppArray.map((drpp, index) => {
                const existing = drppCounts.get(drpp) === 1 ? existingByDrpp.get(drpp) : null;
                const jenisLabel = jenis.toUpperCase();
                const changed = !existing || trimmed(existing[4]) !== spmDrppArray[index]
                    || trimmed(existing[5]) !== nominalArray[index] || trimmed(existing[8]) !== jenisLabel;
                const previousAdmin = existing?.[DRPP_ADMIN_INDEX - 1] ?? ""; // Range starts at B.
                return [
                    trans_id,
                    existing?.[1] || getFormattedDate().fullDateFormat,
                    satker,
                    drpp,
                    spmDrppArray[index],
                    nominalArray[index],
                    existing?.[6] || "Belum",
                    existing?.[7] || "Belum",
                    jenisLabel,
                    existing?.[9] || "",
                    changed && filled(adminName) ? adminName : previousAdmin,
                ];
            });

            if (existingStartRow && newRowCount !== existingRowCount) {
                const sheetInfo = await withBackoff(() => sheets.spreadsheets.get({
                    spreadsheetId, fields: "sheets.properties(sheetId,title)",
                }));
                const sheetId = sheetInfo.data.sheets.find(s => s.properties.title === "Monitoring DRPP").properties.sheetId;
                const range = {
                    sheetId, dimension: "ROWS",
                    startIndex: existingStartRow + Math.min(existingRowCount, newRowCount) - 1,
                    endIndex: existingStartRow + Math.max(existingRowCount, newRowCount) - 1,
                };
                const change = newRowCount > existingRowCount
                    ? { insertDimension: { range, inheritFromBefore: false } }
                    : { deleteDimension: { range } };
                await withBackoff(() => sheets.spreadsheets.batchUpdate({
                    spreadsheetId, requestBody: { requests: [change] },
                }));
            }

            if (newRowCount > 0) {
                const firstRow = existingStartRow ?? monitoringRows.length + 1;
                if (!existingStartRow || newRowCount !== existingRowCount) {
                    const range = `Monitoring DRPP!B${firstRow}:${DRPP_ADMIN_COLUMN}${firstRow + newRowCount - 1}`;
                    await writeRange(sheets, spreadsheetId, range, rowsToWrite, "RAW");
                } else {
                    const writes = changedDrppCells(monitoringRows, firstRow, rowsToWrite);
                    if (writes.length) await writeRanges(sheets, spreadsheetId, writes, "RAW");
                }
            }
        }

        // Source writes succeeded. Financial amounts and their contribution log now commit
        // together, while the workbook lock still covers this entire action.
        let warning=null;
        if (preparedBp && !preparedBp.skipBpWrite) {
            try {warning=await syncPembayaranBpFromAksi(preparedBp);}
            catch(error) {console.error('Gagal mencatat ke Pembayaran BP (aksi-ajuan):',error);warning=error.message || 'Transaksi gagal dicatat di Pembayaran BP.';}
            if (warning) warning=`Aksi tersimpan, tetapi ${warning}`;
        }

        // Notify the satker. Isolated: the sheet update already succeeded, so a
        // failed notification must not turn this into an error the admin retries.
        try {
            const antrianRow = allRows[rowIndex - 1] || []; // rowIndex is 1-based
            const satker = String(antrianRow[11] || "").trim();
            const pajak = String(status_pajak || "").trim();
            const anggaran = String(sedia_anggaran || "").trim();

            // Blank means "belum dicek", not a problem
            const hasProblem = (pajak !== "" && pajak !== "OK") ||
                               (anggaran !== "" && anggaran !== "OK");
            // Only on change, else re-saving the form would send a duplicate
            if (hasProblem && verdictChanged && satker) {
                // Keterangan line is dropped entirely when catatan is empty
                const keterangan = String(catatan || "").trim();
                const deskripsi = `No. Antri ${no_antri} - ${getFormattedDate().fullDateTimeVerifFormat.split(' ')[0]}` +
                                  (keterangan ? `\nKeterangan: ${keterangan}` : "");

                await writeNotification(
                    spreadsheetId,
                    satker,
                    "Ada Masalah di Pajak/Anggaran",
                    deskripsi
                );
            }
        } catch (notifError) {
            console.error("Gagal menulis notifikasi (aksi-ajuan):", notifError);
        }

        res.json({ message: "Data updated successfully!", warning, drppLinks });

    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({message:error.message,code:error.code,preview:error.preview});
        console.error("Error in /bendahara/aksi-ajuan:", error);
        res.status(500).json({ error: "Failed to update data." });
    }
}

// DRPP review saves share the lock used by Aksi Pengajuan when it replaces DRPP rows.
function queueDrppWrite(req, task) {
    const bpId = getSpreadsheetId(req, "PEMBAYARAN_BP");
    return bpId
        ? queuePembayaranBpFinance(bpId, task)
        : queuePembayaranBpWrite(getSpreadsheetId(req, "AJUAN"), task);
}

app.post('/bendahara/aksi-ajuan',handleAksiDrppUpload,async(req,res)=>{
    try {
        if (req.body.documentData !== undefined || req.body.monitoringDrppData) {
            await queueDrppWrite(req, () => saveAksiPengajuan(req, res));
        }
        else await saveAksiPengajuan(req,res);
    } catch(error) {
        console.error('Gagal mengunci penyimpanan aksi:',error.code || error.message);
        if (!res.headersSent) res.status(503).json({message:'Penyimpanan sedang diproses. Coba lagi; nominal tidak ditambahkan ulang.'});
    }
});



function aksiMonitoringDrppRows(rows, transId) {
    const id = trimmed(transId);
    const matchedRows = [];
    for (const row of rows) {
        const rowTransId = trimmed(row[0]);
        if (rowTransId && rowTransId !== id) {
            if (matchedRows.length) break;
            continue;
        }
        if (rowTransId || matchedRows.length) {
            matchedRows.push({ drpp: row[3] || "", nominal: row[5] || "", spp: row[4] || "" });
        }
    }
    return matchedRows;
}

const aksiSpmNumbers = spm => [...new Set(String(spm ?? "").split(/[,&]/).map(trimmed).filter(Boolean))];

async function readAksiDrppSpmDetails(req, spreadsheetId, transId, numbers) {
    const bpId = getSpreadsheetId(req, "PEMBAYARAN_BP");
    if (!numbers.length || !bpId) return [];
    const snapshot = await readAksiBpSnapshot(bpId, pembayaranBpSheetName(req));
    const source = aksiBpSource(getRequestYear(req), spreadsheetId, transId);
    return snapshot.log.filter(row => row.source === source && row.sheetId === snapshot.sheetId)
        .flatMap(row => row.details);
}

function resolveAksiDrppRows(monitoringRows, numbers, savedDetails) {
    const details = [...savedDetails];
    const matchedRows = monitoringRows.length ? monitoringRows
        : details.filter(row => row.nominal !== undefined);
    const resolvedRows = matchedRows.map(row => {
        const index = details.findIndex(detail => detail.drpp === trimmed(row.drpp) && detail.spp === trimmed(row.spp));
        const saved = index >= 0 ? details.splice(index, 1)[0].spm : null;
        const resolved = saved ?? (numbers.length === 1 ? numbers[0]
            : numbers.find(number => spmDigits(number) === spmDigits(row.spp)) || "");
        return { ...row, spm: resolved, spmUnresolved: Boolean(numbers.length && !resolved) };
    });
    resolvedRows.push(...details.filter(row => !row.drpp && row.nominal !== undefined)
        .map(row => ({...row, spmUnresolved: false})));
    return resolvedRows;
}

//Fetch monitoring data for Aksi-Pengajuan
app.get("/bendahara/get-ajuan", async (req, res) => {
    const { trans_id, spm } = req.query;
    if (!trans_id) {
        return res.status(400).json({ error: "Missing trans_id" });
    }

    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        // Fetch the relevant columns with backoff
        const {data: {valueRanges}} = await readRanges(sheets, spreadsheetId, [
            "Monitoring DRPP!B2:G", SAKTI_ANTRIAN,
        ]);
        const queueRow = (valueRanges[1].values || []).slice(2).find(row => trimmed(row[0]) === trimmed(trans_id));
        const saktiManaged = Boolean(readSaktiLink(queueRow?.[saktiLinkIndex]));
        const drppLinks = aksiDrppLinksByNumber(queueRow?.[8], queueRow?.[columnIndexOf(AJUAN_FLOWS.gup.drppLinkColumn)]);
        const monitoringRows = aksiMonitoringDrppRows(valueRanges[0].values || [], trans_id);
        const numbers = aksiSpmNumbers(saktiManaged ? queueRow[10] : spm);
        const details = saktiManaged ? [] : await readAksiDrppSpmDetails(req, spreadsheetId, trans_id, numbers);
        const documentRows = saktiManaged ? monitoringRows.map(row => {
            const spm = numbers.find(number => saktiSpmKey(number) === saktiSpmKey(row.spp)) || "";
            return { ...row, spm, spmUnresolved: Boolean(row.spp && !spm) };
        }) : resolveAksiDrppRows(monitoringRows, numbers, details);
        const matchedRows = documentRows.map(row => ({
            ...row, drppLink: drppLinks.get(trimmed(row.drpp))?.shift() || "",
        }));
        if (!matchedRows.length) return res.status(404).json({error:'No matching data found'});
        return res.status(200).json({data:matchedRows,
            saktiNumbers: saktiManaged ? [trimmed(queueRow[9]), trimmed(queueRow[10])] : null,
            tanggalSp2d: saktiManaged ? toIsoDate(queueRow[17]) : undefined,
            warning:matchedRows.some(r=>r.spmUnresolved)
            ? 'Nomor SPM beberapa DRPP belum dapat dipastikan. Isi Nomor SPM yang sesuai sebelum menyimpan.' : ''});

    } catch (error) {
        console.error("Error in /bendahara/get-ajuan:", error);
        return res.status(500).json({ error: "Internal server error" });
    }
});

//Monitoring DRPP component handlers
const DRPP_ADMIN_COLUMN = "L";
const DRPP_ADMIN_INDEX = DRPP_ADMIN_COLUMN.charCodeAt(0) - 65;
const DRPP_NOTE_INDEX = 10;

function projectDrppRows(rows) {
    const fullData = rows.map(row => Array.from({ length: DRPP_ADMIN_INDEX + 1 }, (_, index) => row[index] ?? ""));
    return {
        data: fullData.map(row => [...row.slice(0, DRPP_NOTE_INDEX), row[DRPP_ADMIN_INDEX]]),
        fullData,
    };
}

// 'Write Table' is block structured: each transaksi opens with a header row carrying
// "Nomor SPBY" in D and "TRANS_ID:nn" in X, its data rows follow beneath. These three
// fields are free text, so one term can match many blocks - unlike the SPM/DRPP numbers,
// which are unique and stop at the first hit.
const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");
const includesTerm = (term) => {
    const wanted = term.toLowerCase();
    return (cell) => cell.toLowerCase().includes(wanted);
};

// Read only the columns used for Cari and Jenis Pajak, in one batch.
const WRITE_TABLE_RANGES = [
    "'Write Table'!B:E",   // 0: B Nama Kegiatan, D Nomor SPBY, E Nilai Tagihan
    "'Write Table'!H:Q",   // 1: the tax amounts and their bupot numbers
    "'Write Table'!S:S",   // 2: Penerima
    "'Write Table'!X:X",   // 3: TRANS_ID
];
const WRITE_TABLE_TTL_MS = 60 * 1000;

const readWriteTable = (spreadsheetId) => cached(`write-table|${spreadsheetId}`, async () => {
    const response = await readRanges(sheets, spreadsheetId, WRITE_TABLE_RANGES);
    return response.data.valueRanges.map(range => range.values || []);
}, WRITE_TABLE_TTL_MS);

const forgetWriteTable = (spreadsheetId) => backendRequestCache.delete(`write-table|${spreadsheetId}`);

const WRITE_TABLE_CARI = {
    uraian: { range: 0, index: 0, build: includesTerm },              // B, Nama Kegiatan
    nominal: { range: 0, index: 3, build: (term) => {                 // E, Nilai Tagihan
        const wanted = digitsOnly(term);
        // Exact on digits so "5.000.000" and "5000000" agree and "500" cannot flood
        return wanted ? (cell) => digitsOnly(cell) === wanted : () => false;
    } },
    penerima: { range: 2, index: 0, build: includesTerm },            // S, Penerima
};

// Offsets within H:Q, pointing at the amount and never at its bupot number: a row is
// taxed when the amount is filled, whether or not the bupot has been recorded yet.
const JENIS_PAJAK_KOLOM = { ppn: 0, "pph-21": 2, "pph-22": 4, "pph-23": 6, "pph-final": 8 };
const adaNilai = (cell) => {
    const teks = trimmed(cell);
    return teks !== "" && !/^0+$/.test(teks.replace(/[.,\s]/g, ""));
};

// Walks the blocks once, carrying the id of the block each data row belongs to.
function forEachWriteTableRow(kolom, visit) {
    const jumlahBaris = Math.max(...kolom.map(range => range.length));
    let transId = null;
    for (let i = 0; i < jumlahBaris; i++) {
        if (trimmed(kolom[0][i]?.[2]) === "Nomor SPBY") {
            // A header row opens the next block and carries its id. Never matched against,
            // or searching "Penerima" would hit every block's column labels.
            transId = (trimmed(kolom[3][i]?.[0]).match(/TRANS_ID:(\d+)/) || [])[1] || null;
            continue;
        }
        if (transId) visit(transId, i);
    }
}

async function transIdsFromWriteTable(spreadsheetId, cocok) {
    const kolom = await readWriteTable(spreadsheetId);
    const found = new Set();
    forEachWriteTableRow(kolom, (transId, index) => {
        if (cocok(kolom, index)) found.add(transId);
    });
    return found;
}

function drppTaxTypesByTransId(kolom, rows) {
    const taxTypes = new Map(rows.map(row => [row.transId, []]));
    const fields = Object.entries(JENIS_PAJAK_KOLOM);
    forEachWriteTableRow(kolom, (transId, index) => {
        const types = taxTypes.get(transId);
        if (!types) return;
        for (const [jenis, offset] of fields) {
            if (adaNilai(kolom[1][index]?.[offset]) && !types.includes(jenis)) types.push(jenis);
        }
    });
    return Object.fromEntries(taxTypes);
}

const cocokCari = (field, term) => {
    const matches = field.build(term);
    return (kolom, i) => matches(trimmed(kolom[field.range][i]?.[field.index]));
};

const drppPajakKey = (transId, satker) => JSON.stringify([trimmed(transId), normalizeSatker(satker)]);
const pajakAdaMasalah = status => trimmed(status).toLowerCase() === "ada masalah";
const statusPajakBermasalah = (pungutan, setoran) => pajakAdaMasalah(pungutan) || pajakAdaMasalah(setoran);

const drppRowIdentity = row => JSON.stringify([1, 3, 4].map(index => trimmed(row[index])));
const drppPajakIssue = row => {
    const [no, drpp, pungutan, setoran, catatan] = [0, 4, 7, 8, 10].map(index => trimmed(row[index]));
    return {no, drpp, pungutan, setoran, catatan};
};
const drppPajakIssueKey = issue => JSON.stringify([issue.no, issue.drpp, issue.pungutan, issue.setoran, issue.catatan]);

function indexDrppPajak(rows) {
    const issues = new Map();
    for (const row of rows) {
        if (!filled(row[1]) || !filled(row[3]) || !statusPajakBermasalah(row[7], row[8])) continue;
        const key = drppPajakKey(row[1], row[3]);
        if (!issues.has(key)) issues.set(key, []);
        issues.get(key).push(drppPajakIssue(row));
    }
    return issues;
}

app.post("/bendahara/daftar-pengajuan/perbaikan-pajak", async (req, res) => {
    if (req.viewer.role !== "user" || !filled(req.viewer.name)) return res.status(403).json({message: "Akses ditolak."});
    const {noAntri, issues} = req.body || {};
    if (typeof noAntri !== "string" || !filled(noAntri) || !Array.isArray(issues) || !issues.length
        || issues.some(issue => !issue || typeof issue !== "object")) {
        return res.status(400).json({message: "Identitas pengajuan atau masalah pajak tidak valid."});
    }
    const spreadsheetId = requireSpreadsheetId(req, res, "AJUAN");
    if (!spreadsheetId) return;
    const transId = trimmed(noAntri);
    const confirmed = new Set(issues.map(drppPajakIssueKey));
    const key = drppPajakKey(transId, req.viewer.name);
    try {
        await queueDrppWrite(req, async () => {
            const {data: {valueRanges}} = await readRanges(sheets, spreadsheetId, [
                "'Write Antrian'!A3:L", "'Monitoring DRPP'!A3:K",
            ]);
            const [submissions, monitoring] = valueRanges;
            const originals = (submissions.values || []).filter(row => trimmed(row[0]) === transId);
            if (originals.length !== 1 || !isDrppSubmission(originals[0]) || originals[0][11] !== req.viewer.name) {
                return res.status(404).json({message: "Pengajuan tidak ditemukan."});
            }
            const updates = [];
            for (const [index, row] of (monitoring.values || []).entries()) {
                const pungut = pajakAdaMasalah(row[7]);
                const setor = pajakAdaMasalah(row[8]);
                if ((!pungut && !setor) || drppPajakKey(row[1], row[3]) !== key) continue;
                if (!confirmed.has(drppPajakIssueKey(drppPajakIssue(row)))) {
                    return res.status(409).json({message: "Masalah pajak berubah. Buka ulang detail pengajuan."});
                }
                const rowNum = index + 3;
                const start = pungut ? "H" : "I";
                const end = setor ? "I" : "H";
                updates.push({range: `'Monitoring DRPP'!${start}${rowNum}:${end}${rowNum}`,
                    values: [Array(pungut && setor ? 2 : 1).fill(STATUS_DIPERBAIKI)]});
            }
            if (updates.length) await writeRanges(sheets, spreadsheetId, updates, "RAW");
            res.sendStatus(204);
        });
    } catch (error) {
        console.error("Gagal menandai perbaikan pajak:", error.code || error.name);
        if (!res.headersSent) res.status(503).json({message: "Perbaikan pajak gagal disimpan. Silakan coba lagi."});
    }
});

// Monitoring DRPP carries the transaction id in B. Rows 1 and 2 are headers.
function drppRowsForTransIds(totalRows, transIds) {
    const rows = [];
    totalRows.forEach((row, index) => {
        if (index + 1 < 3 || !transIds.has(trimmed(row[1]))) return;
        rows.push({ values: row, rowIndex: index + 1 });
    });
    return rows.sort((a, b) => b.rowIndex - a.rowIndex).map(row => row.values);
}

app.get("/bendahara/monitoring-drpp", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const { filterKeyword = {}, cariNomor } = req.query;
        // Coerced once, here: query values arrive as strings, and `startIndex + limit` is a
        // string concatenation that silently returns every remaining row instead of one page
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, parseInt(req.query.limit, 10) || 10);
        const fetchAll = req.query.limit === "all";
        
        // Parse cariNomor if it exists
        let parsedCariNomor = null;
        if (cariNomor) {
            try {
                parsedCariNomor = typeof cariNomor === 'string' ? JSON.parse(cariNomor) : cariNomor;
            } catch (e) {
                parsedCariNomor = null;
            }
        }

        const cariWriteTable = Object.keys(WRITE_TABLE_CARI).find(key => trimmed(parsedCariNomor?.[key]) !== "");
        const hasSearch = parsedCariNomor && (parsedCariNomor.spm || parsedCariNomor.spby
            || parsedCariNomor.drpp || parsedCariNomor.bupot || cariWriteTable);
        const includeTaxTypes = fetchAll && !hasSearch;
        const monitoringRange = `'Monitoring DRPP'!A:${DRPP_ADMIN_COLUMN}`;
        // Include just the tax types in the response so the browser can filter without re-reading Sheets.
        const [monitoring, ...writeTableRanges] = includeTaxTypes
            ? (await readRanges(sheets, spreadsheetId, [monitoringRange, ...WRITE_TABLE_RANGES])).data.valueRanges
            : [(await readRange(sheets, spreadsheetId, monitoringRange)).data];

        const totalRows = monitoring.values || [];
        let allRows = totalRows.slice(2).map((row, index) => ({
            satker: row[3] || "",
            pungut: trimmed(row[7]),
            setor: trimmed(row[8]),
            month: trimmed(row[2]).split("-")[1],
            drpp: trimmed(row[4]),
            transId: trimmed(row[1]),
            rowIndex: index + 3,
        })).filter(row => row.drpp);

        if (filterKeyword.month) {
            allRows = allRows.filter(row => row.month === filterKeyword.month);
        }
        // Cards summarize the selected month across all pages, independently of Cari and other filters.
        let hBelum = 0, hSudah = 0;
        let iBelum = 0, iSudah = 0;
        for (const row of allRows) {
            if (row.pungut === "Belum") hBelum++;
            if (row.pungut === "Sudah") hSudah++;
            if (row.setor === "Belum") iBelum++;
            if (row.setor === "Sudah") iSudah++;
        }
        const countData = [hBelum, hSudah, iBelum, iSudah, allRows.length];

        //Filter rows based on keyword
        if (filterKeyword.satker && filterKeyword.satker !== "Master") {
            allRows = allRows.filter(row => row.satker.startsWith(filterKeyword.satker));
        }
        if (filterKeyword.pungutan) {
            allRows = allRows.filter(row => row.pungut === filterKeyword.pungutan);
        }
        if (filterKeyword.setoran) {
            allRows = allRows.filter(row => row.setor === filterKeyword.setoran);
        }
        const taxTypesByTransId = includeTaxTypes
            ? drppTaxTypesByTransId(writeTableRanges.map(range => range.values || []), allRows)
            : undefined;
        const jenis = filterKeyword.jenisPajak;
        if (jenis) {
            if (!Object.hasOwn(JENIS_PAJAK_KOLOM, jenis)) return res.status(400).json({ error: "Jenis pajak tidak dikenal." });
            if (taxTypesByTransId) {
                allRows = allRows.filter(row => taxTypesByTransId[row.transId]?.includes(jenis));
            } else {
                const transIds = await transIdsFromWriteTable(spreadsheetId,
                    (kolom, i) => adaNilai(kolom[1][i]?.[JENIS_PAJAK_KOLOM[jenis]]));
                allRows = allRows.filter(row => transIds.has(row.transId));
            }
        }

        // Handle cariNomor search logic
        if (hasSearch) {

            if (parsedCariNomor.spm && parsedCariNomor.spm !== "") {
                // Search for SPM in column index 5 (column F)
                const spmValue = parsedCariNomor.spm;
                const matchedRows = [];

                const normalizedSpmValue = spmValue.padStart(5, '0');
                
                totalRows.forEach((row, index) => {
                    const columnFValue = row[5] || "";
                    // Check if the column value matches (exact match or padded match)
                    if (columnFValue === spmValue || columnFValue === normalizedSpmValue) {
                        matchedRows.push({
                            data: row,
                            rowIndex: index + 1
                        });
                    }
                });
                
                // Filter to get only rows from row 3 downward
                const visibleMatchedRows = matchedRows.filter(row => row.rowIndex >= 3);

                if (visibleMatchedRows.length > 0) {
                    return res.json({
                        ...projectDrppRows(visibleMatchedRows.map(row => row.data)),
                        realAllDRPPRows: visibleMatchedRows.length,
                        countData,
                    });
                } else {
                    return res.json({ 
                        data: [], 
                        realAllDRPPRows: 0, 
                        countData,
                        fullData: []
                    });
                }
            } else if (parsedCariNomor.spby && parsedCariNomor.spby !== "") {
                // Get all data from column D
                const getAllSpby = await readRange(sheets, spreadsheetId, "'Write Table'!D:D");

                const spbyRows = getAllSpby.data.values || [];
                const spbyValue = parsedCariNomor.spby;
                let matchedRowPosition = -1;

                // Find first match of spby in column D
                for (let i = 0; i < spbyRows.length; i++) {
                    const cellValue = spbyRows[i][0] || "";
                    if (cellValue.includes(spbyValue)) {
                        matchedRowPosition = i + 1; // Convert to 1-based indexing
                        break;
                    }
                }

                if (matchedRowPosition === -1) {
                    return res.json({ 
                        data: [], 
                        realAllDRPPRows: 0, 
                        countData: countData, 
                        fullData: []
                    });
                }

                // Calculate search range (from matched row up to 170 rows above)
                const searchStartRow = Math.max(1, matchedRowPosition - 150);
                const searchEndRow = matchedRowPosition;
                
                // Get both column D and X data for the search range in one request
                const searchRange = `'Write Table'!D${searchStartRow}:X${searchEndRow}`;
                const searchResponse = await readRange(sheets, spreadsheetId, searchRange);

                const searchData = searchResponse.data.values || [];
                let nomorSpbyRowPosition = -1;
                let transId = null;

                // Find "Nomor SPBY" exact match in column D within the range
                for (let i = searchData.length - 1; i >= 0; i--) { // Search from bottom to top (nearest to matched row)
                    if (searchData[i][0] === "Nomor SPBY") {
                        nomorSpbyRowPosition = searchStartRow + i;
                        // Get TRANS_ID from column X
                        const columnXValue = searchData[i][20] || ""; // X is at index 20 in D:X range
                        
                        // Extract number from "TRANS_ID:xx" format
                        const transIdMatch = columnXValue.match(/TRANS_ID:(\d+)/);
                        if (transIdMatch) {
                            transId = transIdMatch[1]; // Extract just the number as string
                        }
                        break;
                    }
                }

                if (!transId) {
                    return res.json({ 
                        data: [], 
                        realAllDRPPRows: 0, 
                        countData: countData, 
                        fullData: []
                    });
                }

                // Find matches in Monitoring DRPP column B using already fetched totalRows
                const matchedDrppRows = [];
                totalRows.forEach((row, index) => {
                    const columnBValue = row[1] || ""; // Column B index 1
                    if (columnBValue === transId) {
                        matchedDrppRows.push({
                            data: row,
                            rowIndex: index + 1
                        });
                    }
                });

                // Filter to get only rows from row 3 downward
                const visibleMatchedDrppRows = matchedDrppRows.filter(row => row.rowIndex >= 3);

                if (visibleMatchedDrppRows.length > 0) {
                    return res.json({
                        ...projectDrppRows(visibleMatchedDrppRows.map(row => row.data)),
                        realAllDRPPRows: visibleMatchedDrppRows.length,
                        countData,
                    });
                } else {
                    return res.json({ 
                        data: [], 
                        realAllDRPPRows: 0, 
                        countData: countData, 
                        fullData: []
                    });
                }
            } else if (parsedCariNomor.drpp && parsedCariNomor.drpp !=="") {
                // Search for DRPP in column index 4 (column E)
                const drppValue = parsedCariNomor.drpp;
                const matchedRow = [];

                const normalizedDrppValue = drppValue.padStart(5, '0');

                totalRows.forEach((row, index) => {
                    const columnFValue = row[4] || "";
                    // Check if the column value matches (exact match or padded match)
                    if (columnFValue === drppValue || columnFValue === normalizedDrppValue) {
                        matchedRow.push({
                            data: row,
                            rowIndex: index + 1
                        });
                    }
                });

                // Filter to get only rows from row 3 downward
                const drppMatchedRows = matchedRow.filter(row => row.rowIndex >= 3);

                if (drppMatchedRows.length > 0) {
                    return res.json({
                        ...projectDrppRows(drppMatchedRows.map(row => row.data)),
                        realAllDRPPRows: drppMatchedRows.length,
                        countData,
                    });
                } else {
                    return res.json({
                        data: [],
                        realAllDRPPRows: 0,
                        countData,
                        fullData: []
                    });
                }
            } else if (parsedCariNomor.bupot && parsedCariNomor.bupot !== "") {
                // Search for Bupot/Faktur in col I and Q
                const getAllBupot = await readRange(sheets, spreadsheetId, "'Write Table'!I:Q");

                const bupotRows = getAllBupot.data.values || [];
                const bupotValue = parsedCariNomor.bupot;
                let matchedRowPosition = -1;

                // Find first match of bupot in any column from I to Q
                for (let i = 0; i < bupotRows.length; i++) {
                    let foundMatch = false;
                    
                    // Check all columns in the I:Q range (indices 0 through 8)
                    for (let j = 0; j < 9; j++) { // I to Q is 9 columns
                        const cellValue = bupotRows[i][j] || "";
                        if (cellValue.includes(bupotValue)) {
                            matchedRowPosition = i + 1; // Convert to 1-based indexing
                            foundMatch = true;
                            break;
                        }
                    }
                    
                    if (foundMatch) {
                        break;
                    }
                }

                if (matchedRowPosition === -1) {
                    return res.json({
                        data: [],
                        realAllDRPPRows: 0,
                        countData: countData,
                        fullData: []
                    });
                }

                // Calculate search range (from matched row up to 170 rows above)
                const searchStartRow = Math.max(1, matchedRowPosition - 150);
                const searchEndRow = matchedRowPosition;

                // Get both column D and X data for the search range in one request
                const searchRange = `'Write Table'!D${searchStartRow}:X${searchEndRow}`;
                const searchResponse = await readRange(sheets, spreadsheetId, searchRange);

                const searchData = searchResponse.data.values || [];
                let nomorBupotRowPosition = -1;
                let transId = null;

                // Find "Nomor SPBY" exact match in column D within the range
                for (let i = searchData.length - 1; i >= 0; i--) { // Search from bottom to top (nearest to matched row)
                    if (searchData[i][0] === "Nomor SPBY") {
                        nomorBupotRowPosition = searchStartRow + i;
                        // Get TRANS_ID from column X
                        const columnXValue = searchData[i][20] || ""; // X is at index 20 in D:X range

                        // Extract number from "TRANS_ID:xx" format
                        const transIdMatch = columnXValue.match(/TRANS_ID:(\d+)/);
                        if (transIdMatch) {
                            transId = transIdMatch[1]; // Extract just the number as string
                        }
                        break;
                    }
                }

                if (!transId) {
                    return res.json({
                        data: [],
                        realAllDRPPRows: 0,
                        countData: countData,
                        fullData: []
                    });
                }

                // Find matches in Monitoring DRPP column B using already fetched totalRows
                const matchedDrppRows = [];
                totalRows.forEach((row, index) => {
                    const columnBValue = row[1] || ""; // Column B index 1
                    if (columnBValue === transId) {
                        matchedDrppRows.push({
                            data: row,
                            rowIndex: index + 1
                        });
                    }
                });

                // Filter to get only rows from row 3 downward
                const visibleMatchedDrppRows = matchedDrppRows.filter(row => row.rowIndex >= 3);

                if (visibleMatchedDrppRows.length > 0) {
                    return res.json({
                        ...projectDrppRows(visibleMatchedDrppRows.map(row => row.data)),
                        realAllDRPPRows: visibleMatchedDrppRows.length,
                        countData,
                    });
                } else {
                    return res.json({
                        data: [],
                        realAllDRPPRows: 0,
                        countData: countData,
                        fullData: []
                    });
                }
            } else if (cariWriteTable) {
                const transIds = await transIdsFromWriteTable(spreadsheetId,
                    cocokCari(WRITE_TABLE_CARI[cariWriteTable], trimmed(parsedCariNomor[cariWriteTable])));
                const matched = drppRowsForTransIds(totalRows, transIds);
                const start = (page - 1) * limit;
                const pageRows = fetchAll ? matched : matched.slice(start, start + limit);
                return res.json({
                    ...projectDrppRows(pageRows),
                    realAllDRPPRows: matched.length,
                    countData,
                });
            }
        }

        const sortedRows = allRows.reverse();
        const startIndex = (page - 1) * limit;
        const visibleRows = fetchAll ? sortedRows : sortedRows.slice(startIndex, startIndex + limit);
        res.json({ ...projectDrppRows(visibleRows.map(row => totalRows[row.rowIndex - 1])),
            realAllDRPPRows: sortedRows.length, countData, taxTypesByTransId });

    } catch (error) {
        console.error("Error in /bendahara/monitoring-drpp:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }
})

//Aksi DRPP handler
app.get("/bendahara/cek-drpp", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const tablePos  = req.query;
        const colorStartRow = parseInt(tablePos.startRow) + 1;
        const range = `'Write Table'!W${colorStartRow}:W${tablePos.endRow}`;

        // Apply backoff for getting color status
        const response = await readRange(sheets, spreadsheetId, range);

        let result = response.data.values || [];

        // Add empty rows to fill based on row numbers
        const num_Columns = parseInt(tablePos.startRow) - parseInt(tablePos.endRow);
        result = result.map(row => {
            while (row.length < num_Columns) {
                row.push("");
            }
            return row;
        })

        res.json({ data: result })

    } catch (error) {
        console.error("Error in /bendahara/cek-drpp:", error);
        res.status(500).json({ error: "Cannot fetch color status." });
    }
})

async function saveAksiDrpp(req, res) {
    const {numbers, pajakStatus, colorData} = req.body;
    const hasProblem = statusPajakBermasalah(pajakStatus?.pungutan, pajakStatus?.setoran);
    const catatan = trimmed(pajakStatus?.catatan);
    const adminName = req.viewer?.name;
    if (hasProblem && !catatan) {
        return res.status(400).json({ message: "Isi Catatan Pemeriksaan sebelum menyimpan masalah pajak." });
    }
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const getDrppRows = await readRanges(
            sheets,
            spreadsheetId,
            [
                "'Monitoring DRPP'!A3:K",   // Includes pre-save tax statuses and the shared inspection note
                "'Write Table'!X:X",        // Range to update colored row status
            ],
        );

        const totalRows = getDrppRows.data.valueRanges[0].values || [];
        const colorRows = getDrppRows.data.valueRanges[1].values || [];

        // totalRows/DRPP status handler (find DRPP status number order on sheet)
        let trackedRowNum = null;
        for (let i = 0; i < totalRows.length; i++) {
            const row = totalRows[i];
            if (trimmed(row[0]) === trimmed(numbers.data) && `TRANS_ID:${trimmed(row[1])}` === colorData.id &&
                (!numbers.identity || drppRowIdentity(row) === numbers.identity)) {
                trackedRowNum = i + 3; // A3 = index 0 => row number = i + 3
                break;
            }
        }

        if (!trackedRowNum) {
            return res.status(409).json({ message: "Data DRPP berubah. Buka kembali dari Monitoring DRPP." });
        }
        const drppRow = totalRows[trackedRowNum - 3];
        if (Array.isArray(numbers.taxStatuses)
            && [7, 8].some((column, index) => trimmed(drppRow[column]) !== trimmed(numbers.taxStatuses[index]))) {
            return res.status(409).json({message: "Status pajak berubah. Buka kembali dari Monitoring DRPP."});
        }

        const spmNumber = trimmed(drppRow[5]);
        const satker = normalizeSatker(drppRow[3]);

        // colorRows/colored row status handler
        let foundRow = null;
        for (let i = 0; i < colorRows.length; i++) {
            if (colorRows[i][0] === colorData.id) {
                foundRow = i + 1 + 1; // Adjust for 1-based indexing and +1 to skip table header
                break;
            }
        }

        if (!foundRow) {
            console.log(`Keyword "${colorData}" tidak ditemukan.`);
        }

        const noteValues = filled(adminName) ? [catatan, adminName] : [catatan];
        const noteColEnd = noteValues.length === 2 ? DRPP_ADMIN_COLUMN : "K";
        const noteUpdate = rowNum => ({
            range: `'Monitoring DRPP'!K${rowNum}:${noteColEnd}${rowNum}`,
            values: [noteValues],
        });

        const updateData = [
            {
                range: `'Monitoring DRPP'!H${trackedRowNum}:I${trackedRowNum}`,
                values: [[pajakStatus.pungutan || "", pajakStatus.setoran || ""]],
            },
            noteUpdate(trackedRowNum),
            {
                range: `'Write Table'!W${foundRow}`,
                values: colorData.data,
            }
        ];

        // Column K is user-visible. Share a note for a payment reference only within the same Satker.
        if (spmNumber && satker) {
            totalRows.forEach((row, index) => {
                const rowNum = index + 3;
                if (rowNum === trackedRowNum || trimmed(row[5]) !== spmNumber || normalizeSatker(row[3]) !== satker) return;
                if (String(row[DRPP_NOTE_INDEX] ?? "") !== catatan) updateData.push(noteUpdate(rowNum));
            });
        }

        await writeRanges(sheets, spreadsheetId, updateData, "RAW");

        // Notify the satker. Isolated, same as aksi-ajuan.
        try {
            const satker = String(drppRow[3] || "").trim();
            const pungutan = String(pajakStatus?.pungutan || "").trim();
            const setoran = String(pajakStatus?.setoran || "").trim();

            // Only on an actual change, to avoid duplicates on re-save
            const changed = pungutan !== String(drppRow[7] || "").trim() ||
                            setoran !== String(drppRow[8] || "").trim();

            if (hasProblem && changed && satker) {
                const deskripsi = `DRPP ${numbers.data} - ${getFormattedDate().fullDateTimeVerifFormat.split(' ')[0]}` +
                                  `\nKeterangan: ${catatan}`;

                await writeNotification(
                    spreadsheetId,
                    satker,
                    "Ada Masalah di Pungut/Setor Pajak",
                    deskripsi
                );
            }
        } catch (notifError) {
            console.error("Gagal menulis notifikasi (aksi-drpp):", notifError);
        }

        res.status(200).json({ message: "Status pajak berhasil diperbarui." });

    } catch (error) {
        console.error("Error in /bendahara/aksi-drpp:", error);
        res.status(500).json({ message: "Error processing data." });
    }
}

app.post("/bendahara/aksi-drpp", async (req, res) => {
    try {
        await queueDrppWrite(req, () => saveAksiDrpp(req, res));
    } catch (error) {
        console.error("Gagal mengunci penyimpanan DRPP:", error.code || error.message);
        if (!res.headersSent) res.status(503).json({ message: "Penyimpanan DRPP sedang diproses. Silakan coba lagi." });
    }
});

//Verifikasi Section
//Kelola-PJK Page
app.get("/verifikasi/data-pjk", async (req, res) => {
    try {
        const spreadsheetIdVerif = requireSpreadsheetId(req, res, 'VERIF');
        if (!spreadsheetIdVerif) return;
        const { satkerPrefix = "", filterKeyword = "", page = 1, limit = 10, searchKeyword = "", monthKeyword = "" } = req.query;

        //Get all data from range A
        const response = await readRange(sheets2, spreadsheetIdVerif, "'Daftar SPM'!A:H");
        let allRows = response.data.values || [];

        //Format setup
        allRows = allRows.map((row, index) => ({
            satker: row[0] || "",           // Column A
            nomorSpm: row[1] || "",         // Column B
            date: row[2] || "",             // Column C
            status: row[7] || "",           // Column H
            rowIndex: index + 1
        }));

        //Filter if keyword exist
        if (satkerPrefix !== "") {
            // Exact match, not startsWith: 'Daftar SPM' carries both "Biro Umum" and
            // "Biro Umum TU Rumga", and a prefix test hands the first account the second's rows.
            const satkerDicari = normalizeSatker(satkerPrefix);
            allRows = allRows.filter(row => normalizeSatker(row.satker) === satkerDicari);
        }
        if (filterKeyword !== "") {
        allRows = allRows.filter(row => row.status.includes(filterKeyword));
        }
        if (searchKeyword !== "") {
            allRows = allRows.filter(row => row.nomorSpm.includes(searchKeyword));
        }
        if (monthKeyword !== "") {
            // Map numeric month to Indonesian abbreviation
            const monthMap = {
                "01": "Jan", "02": "Feb", "03": "Mar", "04": "Apr",
                "05": "Mei", "06": "Jun", "07": "Jul", "08": "Agu",
                "09": "Sep", "10": "Okt", "11": "Nov", "12": "Des"
            };
            const monthAbbr = monthMap[monthKeyword];

            allRows = allRows.filter(row => {
                // Extract month from date string (format: dd-mmm-yyyy)
                const dateParts = row.date.split('-');
                if (dateParts.length >= 3) {
                    const month = dateParts[1]; // Middle part is the month abbreviation
                    return month === monthAbbr;
                }
                return false;
            });
        }


        let rowData = [];
        let totalPages = 0;
        const message = allRows.length > 0;

        if (message) {
            // Parse the numeric prefix once per SPM. Sorting remains stable for ties.
            allRows = allRows.map(row => ({
                rowIndex: row.rowIndex, number: parseInt(String(row.nomorSpm).match(/^\d+/)?.[0] || "0", 10),
            })).sort((a, b) => b.number - a.number);

            //Pagination logic
            const startIndex = (page - 1) * limit;
            const endIndex = startIndex + parseInt(limit);
            const paginatedRows = allRows.slice(startIndex, endIndex);

            //Fetch Rows with pagination
            const rowRanges = paginatedRows.map(row => `'Daftar SPM'!A${row.rowIndex}:J${row.rowIndex}`);
            if (rowRanges.length) {
                const batchGetResponse = await readRanges(sheets2, spreadsheetIdVerif, rowRanges);
                rowData = batchGetResponse.data.valueRanges.map(row => {
                    const rowValues = row.values?.[0] || [];
                    return [...rowValues, ...Array(Math.max(0, 10 - rowValues.length)).fill("")];
                });
            }
            totalPages = Math.ceil(allRows.length / limit);
            if (satkerPrefix === "" && filterKeyword === "" && searchKeyword === "" && parseInt(page) === parseInt(totalPages)) {
                rowData.pop()
            }
        }


        //Fetch PJK Count data
        let countData = null;

        // Map numeric month to Indonesian abbreviation if monthKeyword exists
        let monthAbbr = "";
        if (monthKeyword !== "") {
            const monthMap = {
                "01": "Jan", "02": "Feb", "03": "Mar", "04": "Apr",
                "05": "Mei", "06": "Jun", "07": "Jul", "08": "Agu",
                "09": "Sep", "10": "Okt", "11": "Nov", "12": "Des"
            };
            monthAbbr = monthMap[monthKeyword] || "";
        }

        if (satkerPrefix === "") {
            // Write month to G4 if monthKeyword exists, or reset to empty if not
            const monthValue = (monthKeyword !== "" && monthAbbr !== "") ? monthAbbr : "";
            await writeRange(sheets2, spreadsheetIdVerif, `'Sheet Coding'!G4`, [[monthValue]], 'RAW');

            const countResponse = await readRange(sheets2, spreadsheetIdVerif, `'Sheet Coding'!A4:E4`)
            countData = countResponse.data.values[0] || [];
        } else {
            const allKeyword = await readRange(sheets2, spreadsheetIdVerif, `'Sheet Coding'!A:A`)

            const allrows = allKeyword.data.values || [];
            let foundRow = null;

            for (let i = 0; i < allrows.length; i++) {
                if (allrows[i][0] === satkerPrefix) {
                    foundRow = i + 1 + 2; // +1 for 1-based indexing, +2 to target the data row
                    break;
                }
            }
            if (foundRow) {
                // Write month to G cell (2 rows below foundRow) if monthKeyword exists, or reset to empty if not
                const monthCellRow = foundRow;
                const monthValue = (monthKeyword !== "" && monthAbbr !== "") ? monthAbbr : "";
                await writeRange(sheets2, spreadsheetIdVerif, `'Sheet Coding'!G${monthCellRow}`, [[monthValue]], 'RAW');

                const countResponse = await readRange(sheets2, spreadsheetIdVerif, `'Sheet Coding'!A${foundRow}:E${foundRow}`)
                countData = countResponse.data.values[0] || [];
            }
        }




        res.json({ data: rowData, totalPages, countData, message: message });


    } catch (error) {
        console.error("Error fetching Data PJK", error);
    }
})

//Form-Verifikasi.jsx
app.post("/verifikasi/verifikasi-form", async (req, res) => {
    try {
        const spreadsheetIdVerif = requireSpreadsheetId(req, res, 'VERIF');
        if (!spreadsheetIdVerif) return;
        const { data, type, rowPosition } = req.body;

        data.push(getFormattedDate().fullDateTimeVerifFormat);

        //Function to generate pdf from Google Docs template
        async function generatePdf(dataArray) {
            try {
                // Check if verification APIs are initialized
                if (!driveVerif || !docsVerif) {
                    console.log('Verification Google APIs not authenticated. Skipping PDF generation.');
                    return null;
                }

                const templateDocId = process.env.DOCS_ID_VERIF;
                if (!templateDocId) {
                    console.log('Template document ID not configured. Skipping PDF generation.');
                    return null;
                }

                // Map array data to template placeholders
                const templateData = {
                    NoSPM: dataArray[0],           // noSpm
                    UnitKerja: dataArray[1],       // unitKerja  
                    TanggalUpload: dataArray[2],   // date
                    HasilVerifikasi: dataArray[3], // hasil
                    Catatan: dataArray[4],         // catatan
                    Operator: dataArray[5]         // verifikator
                };

                // Create a copy of the template
                const copyResponse = await driveVerif.files.copy({
                    fileId: templateDocId,
                    requestBody: {
                        name: `Verifikasi_${templateData.Operator}_SPM_${templateData.NoSPM}`
                    }
                });

                const newDocId = copyResponse.data.id;

                //Replace placeholders in the copied document
                const requests = [];
                
                // Replace text placeholders with actual data
                for (const [placeholder, value] of Object.entries(templateData)) {
                    requests.push({
                        replaceAllText: {
                            containsText: {
                                text: `{{${placeholder}}}`,
                                matchCase: false
                            },
                            replaceText: String(value || '')
                        }
                    });
                }

                // Execute the replacements
                if (requests.length > 0) {
                    await docsVerif.documents.batchUpdate({
                        documentId: newDocId,
                        requestBody: { requests }
                    });
                }

                //Export the document as PDF
                const pdfResponse = await driveVerif.files.export({
                    fileId: newDocId,
                    mimeType: 'application/pdf'
                });

                //Create a new PDF file in Drive
                const pdfFileName = `Verifikasi_${templateData.Operator}_SPM_${templateData.NoSPM}.pdf`;
                
                // Convert Blob to Buffer if needed
                let pdfBuffer;
                if (pdfResponse.data instanceof Buffer) {
                    pdfBuffer = pdfResponse.data;
                } else {
                    // Handle Blob data
                    const arrayBuffer = await pdfResponse.data.arrayBuffer();
                    pdfBuffer = Buffer.from(arrayBuffer);
                }
                
                const pdfFile = await driveVerif.files.create({
                    requestBody: {
                        name: pdfFileName,
                        parents: [driveFolderIdVerif]
                    },
                    media: {
                        mimeType: 'application/pdf',
                        body: stream.Readable.from(pdfBuffer)
                    }
                });

                //Make the PDF shareable and get link
                await driveVerif.permissions.create({
                    fileId: pdfFile.data.id,
                    requestBody: {
                        role: 'reader',
                        type: 'anyone'
                    }
                });

                // Get the shareable link
                const fileInfo = await driveVerif.files.get({
                    fileId: pdfFile.data.id,
                    fields: 'webViewLink, webContentLink'
                });

                //Clean up - delete the temporary doc copy
                await driveVerif.files.delete({
                    fileId: newDocId
                });

                console.log(`PDF generated successfully: ${pdfFileName}`);
                return {
                    success: true,
                    pdfId: pdfFile.data.id,
                    fileName: pdfFileName,
                    viewLink: fileInfo.data.webViewLink,
                    downloadLink: fileInfo.data.webContentLink
                };

            } catch (error) {
                console.error('PDF generation error:', error);
                return null;
            }
        }

        if (type === "filled") {
            // Generate PDF after writing data
            const pdf = await generatePdf(data);
            const pdfFileLink = pdf.viewLink;

            data.push(pdfFileLink)

            //Directly write into the row
            const writeResponse = await writeRange(
                sheets2,
                spreadsheetIdVerif,
                `'Data'!A${rowPosition}:H${rowPosition}`,
                [data],
                "RAW",
            )

        } else {
            //Get all row information
            const getAllRowsResponse = await readRange(sheets2, spreadsheetIdVerif, `'Data'!A:A`)

            const getAllRows = getAllRowsResponse.data.values || [];
            
            // Search for existing noSpm in the data
            let existingRowPosition = null;
            if (data && data[0]) {
                for (let i = 0; i < getAllRows.length; i++) {
                    const row = getAllRows[i];
                    // Check if noSpm exists in column A of this row
                    if (row && row.some(cell => cell === data[0])) {
                        existingRowPosition = i + 1; // 1-based indexing for sheets
                        break;
                    }
                }
            }
            
            if (existingRowPosition) {
                //Notify front-end that the SPM exist, and redirect to the "filled" form type.
                res.status(201).json({ message:"Nomor SPM already exist!", existingData: data[0] } );
                return;
            } else {
                const nextRow = getAllRows.length + 1;

                // Generate PDF after writing data
                const pdf = await generatePdf(data);
                const pdfFileLink = pdf.viewLink;

                data.push(pdfFileLink)

                const writeResponse = await writeRange(
                    sheets2,
                    spreadsheetIdVerif,
                    `'Data'!A${nextRow}:H${nextRow}`,
                    [data],
                    "RAW",
                )
            }

        }

        res.status(200).json({ message: "Data successfully written."})

    } catch (error) {
        console.error("Error fetching Data PJK", error);
    }
})

// Pengujian PJK: the existing sections plus an overlapping view of paid PJK needing follow-up.
app.get("/verifikasi/pengujian-pjk", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const verifFlow = AJUAN_FLOWS.verif;
        await ensurePjkMonitorColumns(spreadsheetId);

        // The gup antrian rides along so each mirror row can be labelled with the id of the
        // 'Write Antrian' row that produced it - two ranges, still one request
        const response = await readRanges(
            sheets,
            spreadsheetId,
            [
                `'${verifFlow.antrianSheet}'!A3:${verifFlow.adminPengubahColumn}`,
                `'${AJUAN_FLOWS.gup.antrianSheet}'!A:C`,
                `'${verifFlow.antrianSheet}'!${verifFlow.deadlineColumn}2:${verifFlow.adminPengubahColumn}2`,
            ],
        );

        const deadlineIndex = verifFlow.deadlineColumn.charCodeAt(0) - 65;
        const repairStatusIndex = verifFlow.repairStatusColumn.charCodeAt(0) - 65;
        const adminIndex = verifFlow.adminPengubahColumn.charCodeAt(0) - 65;
        const rawRows = (response.data.valueRanges[0].values || []).map(row => [...row]);
        const writes = missingPjkSpmWrites(rawRows, {
            sheet: verifFlow.antrianSheet, sppColumn: verifFlow.pjk.spp, spmColumn: verifFlow.pjk.spm,
        });
        rawRows.forEach(row => {
            if (filled(row[0]) && !filled(row[PJK_COLUMN.spm])) row[PJK_COLUMN.spm] = pjkSpmFromSpp(row[PJK_COLUMN.spp]);
        });
        const headers = response.data.valueRanges[2]?.values?.[0] || [];
        [[verifFlow.deadlineColumn, "Deadline Perbaikan"], [verifFlow.repairStatusColumn, "Status Perbaikan"],
            [verifFlow.repairUploadColumn, "Perbaikan PJK"], [verifFlow.adminPengubahColumn, "Admin Pengubah"]]
            .forEach(([column, label], index) => {
                if (!filled(headers[index])) writes.push({range: `'${verifFlow.antrianSheet}'!${column}2`, values: [[label]]});
            });
        // Reconcile on reads too: SP2D can be filled directly in Sheets, outside this app.
        rawRows.forEach((row, index) => {
            if (!filled(row[0]) || !monitorPjkEligible(row)) return;
            const deadline = pjkRepairDeadline(row[PJK_COLUMN.tanggalSp2d]);
            if (deadline !== null && trimmed(row[deadlineIndex]) !== trimmed(deadline)) {
                writes.push({range: `'${verifFlow.antrianSheet}'!${verifFlow.deadlineColumn}${index + 3}`, values: [[deadline]]});
                row[deadlineIndex] = deadline;
            }
        });
        if (writes.length) await writeRanges(sheets, spreadsheetId, writes, "RAW");

        const sourceIdByKey = new Map();
        for (const row of response.data.valueRanges[1].values || []) {
            sourceIdByKey.set(mirrorRowKey(row?.[1], row?.[2]), row?.[0] ?? "");
        }
        // Only GUP/PTUP have a mirror; matching every row risks a native verifikasi row
        // borrowing an id off a same-second, same-name collision
        const sourceId = row => resolveJenis(row[3])?.flow === "gup"
            ? sourceIdByKey.get(mirrorRowKey(row[1], row[2])) || ""
            : "";

        // Appended past the sheet's own columns (A..R). Tanggal Perbaikan is read but appended
        // after sourceId rather than at its own S, so no index the screen already uses shifts.
        const width = PJK_COLUMN.tanggalSp2d + 1;
        const perbaikanAt = perbaikanIndex(verifFlow);
        const serverDate = getFormattedDate().fullDateFormat;
        const rows = rawRows
            .filter(row => String(row?.[0] ?? "").trim() !== "")
            .map(row => {
                const padded = Array.from({ length: width }, (_, i) => row[i] ?? "");
                return [...padded, sourceId(padded), row[perbaikanAt] ?? "", row[subjenisIndex(verifFlow)] ?? "",
                    row[deadlineIndex] ?? "", row[repairStatusIndex] ?? "", row[verifFlow.repairUploadColumn.charCodeAt(0) - 65] ?? "",
                    isPjkRepairOverdue(row[deadlineIndex], serverDate), row[adminIndex] ?? ""];
            })
            .reverse();

        // A row belongs to one section only, tested furthest stage first so it moves along
        // as it progresses and settles in Sudah Verifikasi
        const informasi = [], sedangVerif = [], sudahVerif = [];
        for (const row of rows) {
            if (pjkSudahVerifikasi(row)) {
                sudahVerif.push(row);
            } else if (filled(row[PJK_COLUMN.mulaiVerif])) {
                sedangVerif.push(row);
            } else {
                informasi.push(row);
            }
        }

        res.json({ data: [informasi, sedangVerif, sudahVerif, rows.filter(monitorPjkEligible)], pending: [...pendingHasilVerif.keys()] });
    } catch (error) {
        console.error("Error in /verifikasi/pengujian-pjk:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }
})

app.post("/verifikasi/pengujian-pjk/sinkron-sakti", async (req, res) => {
    try {
        const { source, token, replace = [] } = req.body || {};
        if (!Array.isArray(source) || !source.length || source.length > 1000 || source.some(item =>
            !Number.isSafeInteger(item?.row) || item.row < 1 || typeof item.spp !== "string" || item.spp.length > 80
            || typeof item.date !== "string" || item.date.length > 80)
            || new Set(source.map(item => item.row)).size !== source.length) {
            throw aksiBpError("Pilih hingga 1.000 baris data dari tabel Monitoring SPP SAKTI.");
        }
        if (!Array.isArray(replace) || replace.some(key => typeof key !== "string") || replace.length > 1000) {
            throw aksiBpError("Pilihan penggantian tanggal tidak valid.");
        }
        const spreadsheetId = requireSpreadsheetId(req, res, "AJUAN");
        if (!spreadsheetId) return;
        const { antrianSheet, pjk, deadlineColumn, adminPengubahColumn } = AJUAN_FLOWS.verif;
        const saved = token !== undefined;
        const run = async () => {
            const { data } = await readRange(sheets, spreadsheetId, `'${antrianSheet}'!A3:R`,
                { valueRenderOption: "UNFORMATTED_VALUE" });
            const targets = (data.values || []).flatMap((row, index) => {
                if (!filled(row[0])) return [];
                const current = row[PJK_COLUMN.tanggalSp2d];
                return [{
                    row: index + 3, id: trimmed(row[0]), name: trimmed(row[2]), unit: trimmed(row[8]),
                    numbers: trimmed(row[PJK_COLUMN.spm]) || pjkSpmFromSpp(row[PJK_COLUMN.spp]),
                    current: periodDate(toIsoDate(current)) || trimmed(current),
                    verified: pjkSudahVerifikasi(row), repair: pjkNeedsCorrection(row),
                }];
            });
            const results = planSaktiPjkDates(source, targets);
            const revision = createHash("sha256").update(JSON.stringify([getRequestYear(req), spreadsheetId, source, results])).digest("hex");
            if (saved && revision !== token) {
                throw aksiBpError("Data berubah. Buat pratinjau baru sebelum menyimpan.", 409);
            }
            let updated = 0;
            if (saved) {
                const conflicts = new Set(results.filter(row => row.status === "conflict").map(row => row.key));
                if (replace.some(key => !conflicts.has(key))) throw aksiBpError("Pilihan tanggal sudah berubah.", 409);
                const approved = new Set(replace);
                const writes = [];
                const write = (column, row, value) => writes.push({ range: `'${antrianSheet}'!${column}${row}`, values: [[value]] });
                for (const result of results) {
                    if (result.status === "conflict" && !approved.has(result.key)) result.status = "kept";
                    if (!["ready", "conflict"].includes(result.status)) continue;
                    write(pjk.tanggalSp2d, result.row, result.date);
                    if (result.repair) write(deadlineColumn, result.row, pjkRepairDeadline(result.date));
                    if (filled(req.viewer?.name)) write(adminPengubahColumn, result.row, req.viewer.name);
                    result.status = "saved";
                    updated++;
                }
                if (writes.length) {
                    await ensurePjkMonitorColumns(spreadsheetId);
                    await writeRanges(sheets, spreadsheetId, writes, "RAW");
                    forgetPjkDrppSheets(spreadsheetId);
                }
            }
            return { rows: results, token: revision, saved, updated };
        };
        res.json(await (saved ? queueDrppWrite(req, run) : run()));
    } catch (error) {
        if (!error.statusCode) console.error("Sinkronisasi SP2D PJK:", error);
        res.status(error.statusCode || 500).json({
            message: error.statusCode ? error.message : "Gagal menyinkronkan Tanggal SP2D dari SAKTI.",
        });
    }
});

const PJK_DRPP_SHEETS_TTL_MS = 15_000;
const pjkDrppSheetsKey = spreadsheetId => `pjk-drpp-sheets|${spreadsheetId}`;
const forgetPjkDrppSheets = spreadsheetId => backendRequestCache.delete(pjkDrppSheetsKey(spreadsheetId));

function readPjkDrppSheets(spreadsheetId) {
    // The catalog and PDF requests need the same workbook data to check eligibility and links.
    return cached(pjkDrppSheetsKey(spreadsheetId), async () => {
        const { data: { valueRanges } } = await readRanges(sheets, spreadsheetId, [
            `'${AJUAN_FLOWS.verif.antrianSheet}'!A3:R`, "'Write Antrian'!A3:L",
            `${AKSI_DRPP_LINK_RANGE}3:${AJUAN_FLOWS.gup.drppLinkColumn}`, "Monitoring DRPP!B2:G",
        ]);
        return valueRanges;
    }, PJK_DRPP_SHEETS_TTL_MS);
}

const drppDownloads = new Map();

function readDrppPdf(fileId) {
    // Share concurrent downloads of the same authorized file and release the entry on completion.
    if (!drppDownloads.has(fileId)) {
        const download = driveGaji.files.get({fileId, alt: "media", supportsAllDrives: true},
            {responseType: "arraybuffer", maxContentLength: DRPP_PDF_MAX_BYTES})
            .then(({data}) => Buffer.from(data))
            .finally(() => drppDownloads.delete(fileId));
        drppDownloads.set(fileId, download);
    }
    return drppDownloads.get(fileId);
}

async function sendDrppPdf(res, fileId, tokenName, openProof) {
    if (!await requireGajiDriveReady(res, tokenName)) return;
    try {
        const pdf = await readDrppPdf(fileId);
        if (pdf.length > DRPP_PDF_MAX_BYTES || !pdf.subarray(0, 1024).includes("%PDF-")) {
            return res.status(422).json({ message: "Berkas DRPP harus berupa PDF dengan ukuran maksimal 10 MB." });
        }
        if (openProof) res.set(DRPP_OPEN_PROOF_HEADER, openProof);
        return res.set("X-Content-Type-Options", "nosniff").type("application/pdf").send(pdf);
    } catch (error) {
        console.error("Gagal membaca PDF DRPP dari Drive:", error.response?.status || error.code || error.name);
        return res.status(502).json({ message: "PDF DRPP tidak dapat diunduh dari Google Drive." });
    }
}

async function authorizedDaftarDrpp(req, res, {noAntri, fileId, openProof}, acceptOpenProof = false) {
    res.set("Cache-Control", "private, no-store");
    if (typeof noAntri !== "string" || !filled(noAntri) || typeof fileId !== "string" || !/^[\w-]+$/.test(fileId)) {
        res.status(400).json({message: "Identitas pengajuan atau PDF DRPP tidak valid."});
        return null;
    }
    const workbook = requireSpreadsheetId(req, res, "AJUAN");
    if (!workbook) return null;
    const attachment = {workbook, noAntri: trimmed(noAntri), fileId, year: getRequestYear(req),
        userId: req.viewer.id, satker: req.viewer.name};
    if (acceptOpenProof && verifyDrppOpenedProof(process.env.JWT_SECRET, attachment, openProof)) return attachment;
    const {data} = await readRange(sheets, workbook, DRPP_ANTRIAN_RANGE);
    if (!hasDaftarDrppFile(data.values || [], req.viewer, attachment.noAntri, fileId)) {
        res.status(404).json({message: "PDF DRPP tidak ditemukan pada pengajuan ini. Muat ulang daftar."});
        return null;
    }
    return attachment;
}

app.get("/bendahara/daftar-pengajuan/drpp-pdf", async (req, res) => {
    try {
        const attachment = await authorizedDaftarDrpp(req, res, req.query);
        if (!attachment) return;
        const openProof = req.viewer.role === "user" ? signDrppOpenedProof(process.env.JWT_SECRET, attachment) : undefined;
        await sendDrppPdf(res, attachment.fileId, "Token PDF DRPP Daftar Pengajuan", openProof);
    } catch (error) {
        console.error("Gagal membuka PDF DRPP Daftar Pengajuan:", error.code || error.name);
        res.status(500).json({message: "PDF DRPP gagal dibuka. Silakan coba lagi."});
    }
});

app.post("/bendahara/daftar-pengajuan/drpp-pdf/opened", async (req, res) => {
    if (req.viewer.role !== "user") return res.status(403).json({message: "Akses ditolak."});
    try {
        const attachment = await authorizedDaftarDrpp(req, res, req.body || {}, true);
        if (!attachment) return;
        await recordDrppOpened(sql, attachment);
        res.sendStatus(204);
    } catch (error) {
        console.error("Gagal menyimpan status PDF DRPP Daftar Pengajuan:", error.code || error.name);
        res.status(503).json({message: "Status sudah dibuka gagal disimpan. Silakan coba lagi."});
    }
});

app.get("/verifikasi/cek-drpp", async (req, res) => {
    const { noAntri, sourceId, fileId } = req.query;
    if (typeof noAntri !== "string" || !filled(noAntri) || typeof sourceId !== "string" || !filled(sourceId)
        || (fileId !== undefined && (typeof fileId !== "string" || !/^[\w-]+$/.test(fileId)))) {
        return res.status(400).json({ message: "Identitas pengajuan atau PDF DRPP tidak valid." });
    }
    res.set("Cache-Control", "private, no-store");
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, "AJUAN");
        if (!spreadsheetId) return;
        const valueRanges = await readPjkDrppSheets(spreadsheetId);
        const mirrors = (valueRanges[0].values || []).filter(row => trimmed(row[0]) === trimmed(noAntri));
        if (mirrors.length !== 1) return res.status(404).json({ message: "Pengajuan PJK tidak ditemukan." });
        const [mirror] = mirrors;
        const jenis = resolveJenis(mirror[3]);
        if (jenis?.flow !== "gup" || !(pjkSudahVerifikasi(mirror) || monitorPjkEligible(mirror))) {
            return res.status(403).json({ message: "Cek DRPP hanya tersedia untuk GUP/PTUP di Sudah Verifikasi atau Monitor PJK." });
        }
        const key = mirrorRowKey(mirror[1], mirror[2]);
        const originals = (valueRanges[1].values || []).flatMap((row, index) =>
            filled(row[0]) && mirrorRowKey(row[1], row[2]) === key
                && resolveJenis(row[3])?.sheetValue === jenis.sheetValue && normalizeSatker(row[11]) === normalizeSatker(mirror[8])
                ? [{row, index}] : []);
        if (key === mirrorRowKey("", "") || originals.length !== 1 || trimmed(originals[0].row[0]) !== trimmed(sourceId)) {
            return res.status(409).json({ message: "ID GUP tidak dapat dipastikan. Buka ulang pengajuan." });
        }
        const [{row, index}] = originals;
        const entries = aksiDrppLinkEntries(row[8], valueRanges[2].values?.[index]?.[0])
            .map(entry => ({ ...entry, fileId: driveFileIdFromLink(entry.url) }));
        if (!fileId) {
            const numbers = aksiSpmNumbers(row[10]);
            const monitoringRows = aksiMonitoringDrppRows(valueRanges[3].values || [], row[0]);
            let details = [];
            // Only the catalog needs these details. A sole SPM is already on Write Antrian.
            if (entries.length && (numbers.length > 1 || !monitoringRows.length)) {
                try {
                    details = await readAksiDrppSpmDetails(req, spreadsheetId, row[0], numbers);
                    const current = new Set(numbers.map(spmDigits));
                    details = details.filter(detail => current.has(spmDigits(detail.spm)));
                } catch (error) {
                    console.error("Gagal membaca pemetaan SPM Cek DRPP:", error.code || error.message);
                }
            }
            const byDrpp = new Map();
            for (const document of resolveAksiDrppRows(monitoringRows, numbers, details)) {
                const number = trimmed(document.drpp);
                if (!byDrpp.has(number)) byDrpp.set(number, []);
                byDrpp.get(number).push(document);
            }
            return res.json({ entries: entries.map(entry => {
                const document = byDrpp.get(entry.number)?.shift();
                const spm = trimmed(document?.spm ?? (numbers.length === 1 ? numbers[0] : ""));
                return {
                    ...entry,
                    spp: trimmed(document?.spp ?? (entries.length === 1 ? row[9] : "")),
                    spm,
                    spmUnresolved: Boolean(numbers.length && !spm),
                };
            }) });
        }
        if (!entries.some(entry => entry.fileId === fileId)) {
            return res.status(404).json({ message: "PDF DRPP tidak lagi terhubung ke pengajuan ini. Buka ulang pengajuan." });
        }
        return await sendDrppPdf(res, fileId, "Token Cek DRPP");
    } catch (error) {
        console.error("Gagal memuat rincian Cek DRPP:", error.code || error.message);
        return res.status(500).json({ message: "Rincian DRPP pengajuan gagal dimuat." });
    }
});

// Which rows are still generating a PDF. In memory only, so polling this costs no Sheets quota
app.get("/verifikasi/hasil-verif/pending", (req, res) => {
    res.json({ pending: [...pendingHasilVerif.keys()] });
})

// --- Hasil Verifikasi Substansi PDF -------------------------------------------
// One PDF per saved change to Substansi or Kelengkapan. Nothing is ever overwritten:
// each run counts the PDFs already tagged with this transaction and appends the next
// #N, so a later revision lands beside the earlier one under its own admin's name.

const driveFolderIdHasilVerif = process.env.DRIVE_FOLDER_ID_HASIL_VERIF;
// Kept in appProperties rather than parsed back out of the file name - Drive matches
// names by token, so an id sitting mid-string would not be found reliably
const HASIL_VERIF_KEY = "pjkHasilVerif";

// Generation runs after the save responds. Nothing waits on it - the rows still being
// generated are reported instead, so the list can label them and swap the link in later.
const pendingHasilVerif = new Map();

function trackHasilVerif(key, promise) {
    const id = String(key);
    // Only clear if this run is still the current one - a fast re-save must not have its
    // entry deleted by the promise it replaced
    const tracked = promise.finally(() => {
        if (pendingHasilVerif.get(id) === tracked) pendingHasilVerif.delete(id);
    });
    pendingHasilVerif.set(id, tracked);
}

async function nextHasilVerifSequence(transactionKey) {
    const existing = await driveVerif.files.list({
        q: `appProperties has { key='${HASIL_VERIF_KEY}' and value='${transactionKey}' } and trashed = false`,
        fields: "files(id)",
        pageSize: 1000,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
    });
    return (existing.data.files || []).length + 1;
}

async function generateHasilVerifPdf({ spreadsheetId, rowIndex, row, sourceId, operator }) {
    if (!driveVerif || !docsVerif) {
        console.log("Verifikasi Google APIs belum terautentikasi - PDF hasil verifikasi dilewati.");
        return null;
    }
    const templateDocId = process.env.DOCS_ID_HASIL_VERIF_SUBSTANSI;
    if (!templateDocId || !driveFolderIdHasilVerif) {
        console.log("DOCS_ID_HASIL_VERIF_SUBSTANSI / DRIVE_FOLDER_UD_HASIL_VERIF belum diatur - PDF hasil verifikasi dilewati.");
        return null;
    }

    // GUP/PTUP carry no Nomor SPP, so they are identified by the id of the
    // 'Write Antrian' row they mirror
    const isGup = resolveJenis(row[3])?.flow === "gup";
    const noSpp = isGup ? "" : formatNomorSpp(row[PJK_COLUMN.spp]);
    const noId = isGup ? String(sourceId ?? "").trim() : String(row[0] ?? "").trim();

    const placeholders = {
        TimestampPengajuan: row[1],
        JenisPengajuan: jenisDenganSubjenis(row[3], row[subjenisIndex(AJUAN_FLOWS.verif)]),
        UnitKerja: row[8],
        NoSPP: noSpp,
        NoID: noId,
        TanggalSelesaiPengujian: row[PJK_COLUMN.selesaiVerif],
        SubstansiPJK: row[PJK_COLUMN.substansi],
        KelengkapanPJK: row[PJK_COLUMN.kelengkapan],
        Catatan: row[PJK_COLUMN.catatan],
        Operator: operator,
    };

    const { fullDateFormat, fullDateTimeFormat } = getFormattedDate();
    const [year, month, day] = fullDateFormat.split("-");
    const stamp = `${day}-${month}-${year} ${fullDateTimeFormat.slice(11, 16)}`;
    // The copy is scratch space that gets deleted, so its name is irrelevant and the
    // sequence lookup does not have to finish first - both go out at once
    const [sequence, copyResponse] = await Promise.all([
        nextHasilVerifSequence(row[0]),
        driveVerif.files.copy({ fileId: templateDocId, fields: "id", supportsAllDrives: true }),
    ]);
    const fileName = `${safePart(operator)}_${stamp}_${safePart(placeholders.JenisPengajuan)}_${safePart(noSpp || noId)}_#${sequence}`;
    const newDocId = copyResponse.data.id;

    try {
        await docsVerif.documents.batchUpdate({
            documentId: newDocId,
            requestBody: {
                requests: Object.entries(placeholders).map(([placeholder, value]) => ({
                    replaceAllText: {
                        containsText: { text: `{{${placeholder}}}`, matchCase: false },
                        replaceText: String(value ?? ""),
                    }
                })),
            },
        });

        const pdfResponse = await driveVerif.files.export(
            { fileId: newDocId, mimeType: "application/pdf" },
            { responseType: "arraybuffer" }
        );

        const pdfFile = await driveVerif.files.create({
            requestBody: {
                name: `${fileName}.pdf`,
                parents: [driveFolderIdHasilVerif],
                appProperties: { [HASIL_VERIF_KEY]: String(row[0] ?? "") },
            },
            media: {
                mimeType: "application/pdf",
                body: stream.Readable.from(Buffer.from(pdfResponse.data)),
            },
            fields: "id, webViewLink",
            supportsAllDrives: true,
        });

        // The cell always points at the newest revision - earlier PDFs stay in Drive
        // under their own #N rather than being replaced
        const viewLink = pdfFile.data.webViewLink || "";
        await writeRange(
            sheets,
            spreadsheetId,
            `'${AJUAN_FLOWS.verif.antrianSheet}'!${AJUAN_FLOWS.verif.pjk.dokVerif}${rowIndex}`,
            [[viewLink]],
            "RAW",
        );

        console.log(`PDF hasil verifikasi dibuat: ${fileName}.pdf`);
        return { fileName: `${fileName}.pdf`, viewLink };
    } finally {
        // Cleanup runs whether or not the export got that far, but nothing waits on it
        driveVerif.files.delete({ fileId: newDocId, supportsAllDrives: true })
            .catch(error => console.error("Gagal menghapus salinan dokumen sementara:", error.message));
    }
}

app.post("/verifikasi/aksi-pjk", async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const { no_antri, mulai_verifikasi, substansi, kelengkapan, catatan,
                maju_spm, tgl_sp2d } = req.body || {};
        if (!no_antri) {
            return res.status(400).json({ message: "Invalid or missing data." });
        }

        const verifFlow = AJUAN_FLOWS.verif;
        const { pjk } = verifFlow;
        await ensurePjkMonitorColumns(spreadsheetId);

        // The whole row, not just column A: the pre-update verdicts decide whether a PDF
        // is due, and the rest of the row fills the template
        const response = await readRange(
            sheets,
            spreadsheetId,
            `'${verifFlow.antrianSheet}'!A:${verifFlow.repairUploadColumn}`,
        );

        const rows = response.data.values || [];
        const rowIndex = rows.findIndex(row => String(row?.[0] ?? "") === String(no_antri)) + 1;
        if (rowIndex === 0) {
            return res.status(400).json({ error: "Keyword not found in column A" });
        }
        const previousRow = rows[rowIndex - 1] || [];
        const repairReview = req.body.status_perbaikan;
        if (repairReview !== undefined && (!monitorPjkEligible(previousRow) || !["OK", "Tolak"].includes(repairReview))) {
            return res.status(400).json({message: "Penilaian perbaikan hanya tersedia untuk PJK yang sudah SP2D dengan status OK Catatan. Pilih OK atau Tolak."});
        }
        const colorRequests = await preparePjkRowColors(spreadsheetId, previousRow, no_antri, req.body.rowColors);

        // Stamped by the system, not typed: the date a row first reached OK/OK Catatan on both
        // verdicts. previousRow already holds it, so keeping the original costs no extra read.
        const sudahLulus = PJK_VERIFIED_VALUES.includes(trimmed(substansi))
            && PJK_VERIFIED_VALUES.includes(trimmed(kelengkapan));
        const selesaiSebelumnya = trimmed(previousRow[PJK_COLUMN.selesaiVerif]);
        const selesaiValue = sudahLulus
            ? (selesaiSebelumnya || getFormattedDate().fullDateFormat)
            : "";
        const mulaiValue = mulai_verifikasi === "TRUE" ? getFormattedDate().fullDateFormat : "";
        // Only LS may reach SPM, so a posted maju_spm on any other jenis is ignored here
        // rather than trusted from the client
        const bolehMajuSpm = !!resolveJenis(previousRow[3])?.majuSpm;
        // Reviewing a PJK must not clear a date typed directly in Sheets. Older clients
        // omit this flag and retain their existing update behavior.
        const updateSp2d = req.body.update_sp2d !== false;
        const majuValue = updateSp2d ? (bolehMajuSpm && maju_spm ? "yes" : "") : trimmed(previousRow[PJK_COLUMN.majuSpm]);
        const sp2dValue = updateSp2d ? (majuValue ? trimmed(tgl_sp2d) : "") : trimmed(previousRow[PJK_COLUMN.tanggalSp2d]);
        const updatedRow = [...previousRow];
        updatedRow[PJK_COLUMN.substansi] = substansi;
        updatedRow[PJK_COLUMN.kelengkapan] = kelengkapan;
        if (bolehMajuSpm) updatedRow[PJK_COLUMN.tanggalSp2d] = sp2dValue;
        const deadline = monitorPjkEligible(updatedRow) ? pjkRepairDeadline(updatedRow[PJK_COLUMN.tanggalSp2d]) : null;

        // Only a changed verdict or note is a new decision - opening a row and saving it untouched
        // must not mint another PDF revision, nor drop the satker's Tanggal Perbaikan
        const documentFieldChanged = [
            [previousRow[PJK_COLUMN.substansi], substansi],
            [previousRow[PJK_COLUMN.kelengkapan], kelengkapan],
            [previousRow[PJK_COLUMN.catatan], catatan],
        ].some(([before, after]) => trimmed(before) !== trimmed(after));

        const operator = req.viewer.name || "";
        const updates = [
            [`${pjk.selesaiVerif}${rowIndex}`, selesaiValue],
            [`${pjk.substansi}${rowIndex}`, substansi],
            [`${pjk.kelengkapan}${rowIndex}`, kelengkapan],
            [`${pjk.catatan}${rowIndex}`, catatan],
            // Keep the signed-in name literal in the same USER_ENTERED batch as the verdict.
            filled(operator) ? [`${verifFlow.adminPengubahColumn}${rowIndex}`, `'${operator}`] : null,
            selesaiValue === "" ? [`${pjk.mulaiVerif}${rowIndex}`, mulaiValue] : null,
            bolehMajuSpm && updateSp2d ? [`${pjk.majuSpm}${rowIndex}`, majuValue] : null,
            // A date here would be coerced to a serial by USER_ENTERED, so only the
            // clearing case rides this batch; the date itself goes below as RAW
            bolehMajuSpm && updateSp2d && sp2dValue === "" ? [`${pjk.tanggalSp2d}${rowIndex}`, ""] : null,
            // Same rule as aksi-ajuan: this desk has just decided, so any earlier repair no longer
            // answers it - but a save that only ticks Maju SPM decides nothing. Only this sheet's
            // stamp; the bendahara's verdict on 'Write Antrian' is a separate complaint.
            documentFieldChanged ? [`${verifFlow.perbaikanColumn}${rowIndex}`, ""] : null,
        ].filter(Boolean);

        const toWrite = ([cell, value]) => ({
            range: `'${verifFlow.antrianSheet}'!${cell}`,
            values: [[value ?? ""]],
        });

        if (colorRequests.length) {
            await withBackoff(() => sheets.spreadsheets.batchUpdate({
                spreadsheetId, requestBody: {requests: colorRequests},
            }));
        }
        await writeRanges(sheets, spreadsheetId, updates.map(toWrite), "USER_ENTERED");
        if (resolveJenis(previousRow[3])?.flow === "gup") forgetPjkDrppSheets(spreadsheetId);
        const rawUpdates = [];
        if (updateSp2d && sp2dValue !== "") rawUpdates.push(toWrite([`${pjk.tanggalSp2d}${rowIndex}`, sp2dValue]));
        const deadlineIndex = verifFlow.deadlineColumn.charCodeAt(0) - 65;
        if (deadline !== null && trimmed(previousRow[deadlineIndex]) !== trimmed(deadline)) {
            rawUpdates.push(toWrite([`${verifFlow.deadlineColumn}${rowIndex}`, deadline]));
        }
        if (repairReview !== undefined) rawUpdates.push(toWrite([`${verifFlow.repairStatusColumn}${rowIndex}`, repairReview]));
        if (rawUpdates.length) await writeRanges(sheets, spreadsheetId, rawUpdates, "RAW");

        if (documentFieldChanged) {
            const savedRow = [...previousRow];
            savedRow[PJK_COLUMN.substansi] = substansi ?? "";
            savedRow[PJK_COLUMN.kelengkapan] = kelengkapan ?? "";
            savedRow[PJK_COLUMN.catatan] = catatan ?? "";
            savedRow[PJK_COLUMN.selesaiVerif] = selesaiValue;

            // Deliberately not awaited - the verdict is already on the sheet, so half a
            // dozen Drive/Docs round trips have no business holding up the save. Tracked
            // by row id so the list can show the row as still being generated.
            trackHasilVerif(no_antri, (async () => {
                // Only GUP/PTUP need the mirrored id, so this read stays off the common path
                let sourceId = "";
                if (resolveJenis(savedRow[3])?.flow === "gup") {
                    const gupResponse = await readRange(sheets, spreadsheetId, `'${AJUAN_FLOWS.gup.antrianSheet}'!A:C`);
                    const key = mirrorRowKey(savedRow[1], savedRow[2]);
                    sourceId = (gupResponse.data.values || [])
                        .find(row => mirrorRowKey(row?.[1], row?.[2]) === key)?.[0] ?? "";
                }
                await generateHasilVerifPdf({ spreadsheetId, rowIndex, row: savedRow, sourceId, operator });
            })().catch(error => console.error("Gagal membuat PDF hasil verifikasi:", error)));
        }

        res.status(200).json({ message: "Data successfully written." });
    } catch (error) {
        console.error("Error in /verifikasi/aksi-pjk:", error);
        if (error.statusCode === 400 || error.statusCode === 409) {
            return res.status(error.statusCode).json({message: error.message});
        }
        res.status(500).json({ message: "Server error." });
    }
})

app.get("/verifikasi/cari-spm", async (req,res) => {
    const { searchValue } = req.query;
    try {
        const spreadsheetIdVerif = requireSpreadsheetId(req, res, 'VERIF');
        if (!spreadsheetIdVerif) return;
        const response = await readRange(sheets2, spreadsheetIdVerif, `'Data'!A:A`)
        const allRows = response.data.values || [];
        //Row index
        const rowIndex = allRows.findIndex(row => row[0].includes(searchValue));
        if (rowIndex === -1) {
            return res.status(404).json({error: "Keyword not found."});
        }
        const targetRowNumber = rowIndex + 1 //Gsheet 1 indexed

        //Fetch target row
        const result = await readRange(sheets2, spreadsheetIdVerif, `'Data'!A${targetRowNumber}:G${targetRowNumber}`)
        const targetRow = result.data.values[0] || [];
        res.json({ data: targetRow, rowNumber: targetRowNumber});

    } catch (error) {
        console.log(error);
        return res.status(500).json({ error: "Internal server error" });
    }

})

//Generate PDF
app.post("/verifikasi/generate-pdf", async (req, res) => {
    const data = req.body;

    try {
        const response = await axios.post(
            'https://script.google.com/macros/s/AKfycbz9i4yr9mBC-M62M4rummZrd_zLNHo0sN4U3XcY47zzOOptopqmQIklSDxKpSpTpcif/exec',
            data,
            {
                headers: {
                    'Content-Type': 'application/json',
                },
            }
        );
        res.status(200).json({ message: "PDF successfully generated." });
    } catch (error) {
        console.error("Error forwarding to Google Apps Script:", error.message);
        res.status(500).json({ message: "Error creating PDF", error: error.message });
    }
})

//Navbar.jsx - Notification Message
app.get('/notification', async (req, res) => {
    try{
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const { page = 1, limit = 30 } = req.query;
        // Audience comes from the verified token, never the query string - otherwise
        // anyone could read another user's notifications by editing the URL
        const { name, role } = req.viewer;

        // Which admin reads the Bendahara block rather than the Verifikasi one. A list, because
        // `name.includes('Annisa' || 'Ardi' || 'Anggun')` tested only the first: the || collapses
        // to 'Annisa' before includes() ever sees it, so the other two silently read Verifikasi.
        const ADMIN_BENDAHARA = ['Annisa', 'Ardi', 'Anggun'];

        // Filter by user role and admin division
        let findByWhat = role === 'user'
            ? name
            : (ADMIN_BENDAHARA.some(admin => name.includes(admin)) ? 'Bendahara' : 'Verifikasi');
        if (role === 'master admin') { findByWhat = 'Bendahara'; }

        // Find the correct notification column index first
        const getTypeRowsResponse = await readRange(sheets, spreadsheetId, "'Notifikasi'!A:CF");
        let typeRow = await getTypeRowsResponse.data.values || [];
        const headerRow = typeRow.length > 0 ? typeRow[0] : [];
        const columnIndex = headerRow.findIndex(columnName => columnName.includes(findByWhat));
            //Handle Error
        if (columnIndex === -1) {
            throw new Error(`Could not find column for: ${findByWhat}`);
        }

        // getColumnLetter is the module level one above the Notifikasi writer - this route used
        // to carry a byte for byte copy of it
        const columnLetter = getColumnLetter(columnIndex);

        // Get n column letter after columnIndex
        function getOffsetColumnLetter(letter, step = 2) {
            let nextLetter = '';

            let carry = step;

            for (let i = letter.length - 1; i >= 0; i--) {
                if (carry > 0) {
                    let charCode = letter.charCodeAt(i);
                    let newCharCode = charCode + carry;

                    if (newCharCode > 90) {

                        nextLetter = String.fromCharCode(newCharCode - 26) + nextLetter;
                        carry = 1;
                    } else {
                        nextLetter = String.fromCharCode(newCharCode) + nextLetter;
                        carry = 0;
                    }
                } else {
                    nextLetter = letter[i] + nextLetter;
                }
            }

            if (carry > 0) {
                nextLetter = 'A' + nextLetter;
            }
            return nextLetter;
        }
        const nextOffsetColumnLetter = getOffsetColumnLetter(columnLetter, 3);

        // Get selected column data
        const getColumnResponse = await readRange(
            sheets,
            spreadsheetId,
            `'Notifikasi'!${columnLetter}3:${nextOffsetColumnLetter}`,
        );
        let columnData = getColumnResponse.data.values || [];
        const columnRows = columnData.length;

        //Limit slice to send to FE
        const limitToTake = 30 * page
        columnData = columnData.slice(-limitToTake);
        columnData = columnData.reverse()

        //Separate read status
        let statusData = columnData.map(row => row.slice(3));

        // Send to FE
        res.status(200).json({ data: columnData, rowCount: columnRows, status: statusData, statusPosition: nextOffsetColumnLetter });

    } catch {
        res.status(500).json({ error: "Failed to fetch notification data" });
    }

})

//Notification - mark as read
app.post('/notification/mark-read', async (req, res) => {
    try {
        const spreadsheetId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!spreadsheetId) return;
        const { notifId, statusColPosition } = req.body;
        if (!notifId) {
            return res.status(400).json({ message: "Invalid notification id." })
        }

        const rowNumber = Number(notifId) + 2;
        const updateStatus = await writeRange(
            sheets,
            spreadsheetId,
            `'Notifikasi'!${statusColPosition}${rowNumber}`,
            [['yes']],
            "RAW",
        );

        if (updateStatus.status === 200) {
            return res.status(200).json({ message: "Notification status updated successfully." });
        }

    } catch (error) {
        return res.status(500).json({ error: "Failed to update notification status" });
    }
})

// --- Dokumen Perubahan Data Penghasilan Pegawai -------------------------------
// Submission form + monitoring, both under the bendahara menu. Data lives on the 'Dokumen Gaji'
// tab of the AJUAN spreadsheet, columns A:H starting at row 3:
// A No | B Tanggal Terima | C Tanggal Surat | D Nomor Surat |
// E Nama Tercantum | F Status Pegawai | G Keterangan Surat | H Link File

const driveFolderIdDokumenGaji = process.env.DRIVE_FOLDER_ID_DOKUMEN_GAJI;

// Dedicated uploader identity. The shared /auth/google token (oauth_tokens id=1)
// is overwritten by whoever authorises last, so uploads using it end up owned by
// an arbitrary account. Reuses the main OAuth app - only the redirect URI differs.
const oauth2ClientGaji = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID_GAJI || process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET_GAJI || process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI_GAJI
);
let driveGaji = null;
let gmailGaji = null;

// Both clients ride the one token: the Drive folder that stores the document and the mailbox
// that sends it are the same account, which is what lets a pemohon reply to a real address.
const bangunKlienGaji = () => {
    driveGaji = google.drive({ version: "v3", auth: oauth2ClientGaji });
    gmailGaji = google.gmail({ version: "v1", auth: oauth2ClientGaji });
};

oauth2ClientGaji.on('tokens', () => saveGajiOAuthTokens(oauth2ClientGaji.credentials));

async function saveGajiOAuthTokens(tokens) {
    try {
        await sql`
            INSERT INTO oauth_tokens_gaji (id, access_token, refresh_token, expiry_date, created_at)
            VALUES (1, ${tokens.access_token}, ${tokens.refresh_token || null}, ${tokens.expiry_date || null}, NOW())
            ON CONFLICT (id) DO UPDATE SET
                access_token = EXCLUDED.access_token,
                -- COALESCE, never EXCLUDED alone: a refresh response carries a new access
                -- token and no refresh token, and writing that null over the stored one is
                -- what leaves the next restart unable to refresh and demanding a fresh consent
                refresh_token = COALESCE(EXCLUDED.refresh_token, oauth_tokens_gaji.refresh_token),
                expiry_date = EXCLUDED.expiry_date,
                updated_at = NOW()
        `;
        console.log('Dokumen Gaji OAuth tokens saved to database');
    } catch (error) {
        console.error('Failed to save Dokumen Gaji OAuth tokens:', error);
    }
}

async function loadGajiOAuthTokens() {
    try {
        const result = await sql`SELECT access_token, refresh_token, expiry_date FROM oauth_tokens_gaji WHERE id = 1 LIMIT 1`;
        if (result.length > 0) {
            oauth2ClientGaji.setCredentials({
                access_token: result[0].access_token,
                refresh_token: result[0].refresh_token,
                expiry_date: result[0].expiry_date ? Number(result[0].expiry_date) : undefined,
            });
            bangunKlienGaji();
            console.log('Dokumen Gaji OAuth tokens loaded from database');
            return true;
        }
        return false;
    } catch (error) {
        console.error('Failed to load Dokumen Gaji OAuth tokens:', error);
        return false;
    }
}

function ensureGajiDriveReady() {
    return cached("gaji-drive-ready", async () => {
        if (!driveGaji || !oauth2ClientGaji.credentials.access_token) {
            const loaded = await loadGajiOAuthTokens();
            if (!loaded) return false;
        }
        if (oauth2ClientGaji.credentials.expiry_date && oauth2ClientGaji.credentials.expiry_date < Date.now()) {
            await oauth2ClientGaji.refreshAccessToken();
            bangunKlienGaji();
            await saveGajiOAuthTokens(oauth2ClientGaji.credentials);
        }
        return true;
    }, 0);
}

// REFACTOR: the readiness check plus its response was repeated across six routes. Both
// answer the request themselves and return false when the caller must stop, matching
// allowDokumenGajiWrite. The two differ in what the caller can do about it: the upload
// routes hand the browser a URL to re-authorise with, the rest just report unavailable.
async function requireGajiDriveAuth(req, res) {
    if (await ensureGajiDriveReady()) return true;
    console.error('Token uploader belum ada - buka /auth/google/gaji dengan akun yang dituju.');
    res.status(401).json({
        error: "Google Drive authentication required. Please authenticate first.",
        authUrl: `${req.protocol}://${req.get('host')}/auth/google/gaji`,
        redirectToAuth: true
    });
    return false;
}

async function requireGajiDriveReady(res, tokenName = "Token uploader") {
    if (await ensureGajiDriveReady()) return true;
    console.error(`${tokenName} belum ada - buka /auth/google/gaji dengan akun yang dituju.`);
    res.status(503).json({ message: "Layanan penyimpanan berkas belum siap. Hubungi admin." });
    return false;
}

// Authorise once, signed in as the intended account. Needs full `drive` scope:
// `drive.file` only ever sees files this app itself created, not existing folders.
// Asked for and checked against the same list, so the two cannot drift. Adding a scope does
// not widen a token already issued, so any change here needs one fresh consent to take effect.
const GAJI_SCOPES = [
    'https://www.googleapis.com/auth/drive',
    // Layanan Gaji mails the pemohon from this same account
    'https://www.googleapis.com/auth/gmail.send',
    // Read is what makes "Aktif" mean delivered: a send only reports that Gmail accepted the
    // message, and a dead mailbox answers minutes later as a bounce sitting in this inbox
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/userinfo.profile',
];

app.get("/auth/google/gaji", (req, res) => {
    const authUrl = oauth2ClientGaji.generateAuthUrl({
        access_type: 'offline',
        scope: GAJI_SCOPES,
        prompt: 'consent',
    });
    res.redirect(authUrl);
});

app.get("/auth/google/gaji/callback", async (req, res) => {
    const { code } = req.query;
    try {
        const { tokens } = await oauth2ClientGaji.getToken(code);

        // Google's consent screen offers each scope as its own checkbox, and one left unticked
        // comes back as a narrower grant. Storing it would replace a working token with one
        // that cannot send, and the damage only shows up hours later as "Insufficient
        // Permission" - nowhere near the screen that caused it. So a partial grant is refused
        // outright rather than saved with a warning: whatever is already stored can only be
        // better, and the fix is one more trip through this same screen with every box ticked.
        const diberikan = new Set(String(tokens.scope || "").split(" "));
        const kurang = GAJI_SCOPES.filter(scope => !diberikan.has(scope));
        if (kurang.length > 0) {
            console.error("Izin Google kurang untuk akun Gaji, token lama dipertahankan:", kurang.join(", "));
            return res.send("Izin berikut tidak dicentang: "
                + kurang.map(scope => scope.split("/").pop()).join(", ")
                + ". Token lama tetap dipakai dan tidak ada yang berubah. "
                + "Buka /auth/google/gaji lagi, lalu centang SEMUA kotak izin.");
        }

        oauth2ClientGaji.setCredentials(tokens);
        bangunKlienGaji();
        await saveGajiOAuthTokens(tokens);
        res.send("Akun Google untuk Dokumen Gaji berhasil terhubung. Halaman ini boleh ditutup.");
    } catch (error) {
        console.error('Dokumen Gaji OAuth callback error:', error);
        res.status(500).json({ error: 'Authentication failed' });
    }
});

const DOKUMEN_GAJI_SHEET = "Dokumen Gaji";
const DOKUMEN_GAJI_FIRST_ROW = 2;
const SURAT_MASUK_SHEET = "Surat Masuk";
const SURAT_MASUK_FIRST_ROW = 2;
const MEDIA_KIRIM_OPTIONS = ["Email", "Whatsapp", "Srikandi", "Lainnya"];
const JENIS_BIASA = "Biasa";
const JENIS_GAJI = "Gaji";
const STATUS_PEGAWAI_OPTIONS = ["PNS", "PPPK", "TNI/POLRI"];

// The Drive file name is derived from the form, so an edit that changes any of these
// three fields has to rename the file as well. Drive rejects "/" in names, and Status
// Pegawai "TNI/POLRI" can appear inside Keterangan.
function dokumenGajiFileName(nomorSurat, keteranganSurat, namaTercantum) {
    return `${safePart(nomorSurat)} - ${safePart(keteranganSurat)} - ${safePart(namaTercantum)}.pdf`;
}

function suratMasukFileName(nomorSurat, keterangan) {
    return `${safePart(nomorSurat)} - ${safePart(keterangan)}.pdf`;
}

function bufferToStream(buffer) {
    const bufferStream = new stream.Readable();
    bufferStream.push(buffer);
    bufferStream.push(null);
    return bufferStream;
}

// Column H holds a Drive webViewLink: https://drive.google.com/file/d/<id>/view?usp=drivesdk
function extractDriveFileId(link) {
    const value = String(link || "");
    const match = value.match(/\/d\/([-\w]+)/) || value.match(/[?&]id=([-\w]+)/);
    return match ? match[1] : null;
}

// Sheets returns a date cell as a serial number when it parsed the input as a date and
// as plain text when it did not. <input type="date"> needs yyyy-mm-dd either way.
function toDateInputValue(value) {
    if (typeof value === "number") {
        // Sheets counts days from 1899-12-30
        return new Date(Math.round(value * 86400000) + Date.UTC(1899, 11, 30))
            .toISOString().slice(0, 10);
    }
    return trimmed(value);
}

// Only the roles that may open the input form may change or remove a document.
// Answers the request itself and returns false when the caller must stop.
function allowDokumenGajiWrite(req, res) {
    let role = "";
    try {
        role = jwt.verify(req.cookies.auth_token, process.env.JWT_SECRET).role || "";
    } catch {
        res.status(401).json({ message: "Sesi tidak valid, silakan login ulang." });
        return false;
    }
    if (role !== "admin_gaji" && role !== "master admin") {
        res.status(403).json({ message: "Akses ditolak, hanya admin gaji yang bisa." });
        return false;
    }
    return true;
}

// Row numbers are only stable until somebody deletes a row above them, so every row
// targeted call carries the No. and Nomor Surat the client saw and they are re-checked
// here before anything is read back or written. Answers the request and returns null
// when the row is gone or no longer the one the client meant.
async function loadDokumenGajiRow(req, res, spreadsheetId, { unformatted = false } = {}) {
    const rowNumber = parseInt(req.params.rowNumber, 10);
    if (!Number.isInteger(rowNumber) || rowNumber < DOKUMEN_GAJI_FIRST_ROW) {
        res.status(400).json({ message: "Baris tidak valid." });
        return null;
    }

    const response = await readRange(sheets2, spreadsheetId,
        `'${DOKUMEN_GAJI_SHEET}'!A${rowNumber}:H${rowNumber}`,
        unformatted ? { valueRenderOption: "UNFORMATTED_VALUE" } : {},
    );

    const rawRow = (response.data.values || [])[0];
    if (!rawRow || rawRow.every(cell => String(cell ?? "").trim() === "")) {
        res.status(404).json({ message: "Data tidak ditemukan, muat ulang halaman." });
        return null;
    }
    const row = Array.from({ length: 8 }, (_, i) => rawRow[i] ?? "");

    const source = { ...req.query, ...(req.body || {}) };
    const expectedNo = trimmed(source.expectedNo);
    const expectedNomorSurat = trimmed(source.expectedNomorSurat);
    if ((expectedNo && trimmed(row[0]) !== expectedNo) ||
        (expectedNomorSurat && trimmed(row[3]) !== expectedNomorSurat)) {
        res.status(409).json({ message: "Data sudah berubah, muat ulang halaman." });
        return null;
    }

    return { rowNumber, row };
}

async function loadSuratMasukRow(req, res, spreadsheetId, { unformatted = false } = {}) {
    const rowNumber = parseInt(req.params.rowNumber, 10);
    if (!Number.isInteger(rowNumber) || rowNumber < SURAT_MASUK_FIRST_ROW) {
        res.status(400).json({ message: "Baris tidak valid." });
        return null;
    }
    const response = await readRange(sheets2, spreadsheetId,
        `'${SURAT_MASUK_SHEET}'!A${rowNumber}:H${rowNumber}`,
        unformatted ? { valueRenderOption: "UNFORMATTED_VALUE" } : {},
    );
    const rawRow = (response.data.values || [])[0];
    if (!rawRow || rawRow.every(cell => String(cell ?? "").trim() === "")) {
        res.status(404).json({ message: "Data tidak ditemukan, muat ulang halaman." });
        return null;
    }
    const row = Array.from({ length: 8 }, (_, i) => rawRow[i] ?? "");
    const source = { ...req.query, ...(req.body || {}) };
    const expectedNo = trimmed(source.expectedNo);
    const expectedNomorSurat = trimmed(source.expectedNomorSurat);
    if ((expectedNo && trimmed(row[0]) !== expectedNo) ||
        (expectedNomorSurat && trimmed(row[3]) !== expectedNomorSurat)) {
        res.status(409).json({ message: "Data sudah berubah, muat ulang halaman." });
        return null;
    }
    return { rowNumber, row };
}

async function findCorrespondingRow(spreadsheetId, sheetName, firstRow, nomorSurat) {
    const response = await readRange(sheets2, spreadsheetId, `'${sheetName}'!A${firstRow}:H`);
    const rows = response.data.values || [];
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i] || [];
        if (trimmed(row[3]) === nomorSurat) {
            return { rowNumber: firstRow + i, row: Array.from({ length: 8 }, (_, j) => row[j] ?? "") };
        }
    }
    return null;
}

async function deleteSheetRow(spreadsheetId, sheetName, firstRow, rowNumber, fileLink) {
    const fileId = extractDriveFileId(fileLink);
    if (fileId) {
        if (!await ensureGajiDriveReady()) return false;
        try {
            await driveGaji.files.delete({ fileId, supportsAllDrives: true });
        } catch (error) {
            if (error.code !== 404 && error.response?.status !== 404) throw error;
        }
    }

    const sheetInfo = await withBackoff(() => sheets2.spreadsheets.get({
        spreadsheetId, fields: "sheets.properties(sheetId,title)",
    }));
    const sheetId = sheetInfo.data.sheets
        .find(s => s.properties.title === sheetName)?.properties.sheetId;
    if (sheetId === undefined) return false;

    await withBackoff(() => sheets2.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
            requests: [{ deleteDimension: {
                range: { sheetId, dimension: "ROWS", startIndex: rowNumber - 1, endIndex: rowNumber }
            }}]
        }
    }));

    const remaining = await readRange(sheets2, spreadsheetId, `'${sheetName}'!A${firstRow}:A`, {
        valueRenderOption: "UNFORMATTED_VALUE",
    });
    const numbering = renumberSheetRows(sheetName, firstRow, remaining.data.values || []);
    if (numbering) await writeRange(sheets2, spreadsheetId, numbering.range, numbering.values, "RAW");
    return true;
}

function appendDokumenRows(spreadsheetId, entries) {
    return queuePembayaranBpWrite(`dokumen-gaji|${spreadsheetId}`, () => appendNumberedSheetRows(entries,
        async ranges => (await readRanges(sheets2, spreadsheetId, ranges)).data.valueRanges,
        updates => writeRanges(sheets2, spreadsheetId, updates, "USER_ENTERED"),
    ));
}

// Separate from the shared `upload` so existing routes keep their unrestricted storage
const uploadDokumenGaji = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype !== "application/pdf") {
            return cb(new Error("Berkas harus berformat PDF."));
        }
        cb(null, true);
    }
});

// Multer rejects by throwing into the middleware chain, which would surface as a 500
function handleDokumenGajiUpload(req, res, next) {
    uploadDokumenGaji.single("file")(req, res, (err) => {
        if (err) {
            const message = err.code === "LIMIT_FILE_SIZE"
                ? "Ukuran berkas melebihi 10 MB."
                : (err.message || "Berkas tidak valid.");
            return res.status(400).json({ message });
        }
        return scopeRequestYear(req, res, next);
    });
}

// Submit handler for the Kirim Dokumen Gaji form
app.post("/dokumen-gaji/kirim", handleDokumenGajiUpload, async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const tanggalSurat = String(req.body.tanggalSurat || "").trim();
        const nomorSurat = String(req.body.nomorSurat || "").trim();
        const namaTercantum = String(req.body.namaTercantum || "").trim();
        const statusPegawai = String(req.body.statusPegawai || "").trim();
        const keteranganSurat = String(req.body.keteranganSurat || "").trim();
        const mediaKirim = String(req.body.mediaKirim || "").trim();

        // Re-check server side - the route has no auth of its own
        if (!tanggalSurat || !nomorSurat || !namaTercantum || !statusPegawai || !keteranganSurat || !mediaKirim) {
            return res.status(400).json({ message: "Semua kolom wajib diisi." });
        }
        if (!STATUS_PEGAWAI_OPTIONS.includes(statusPegawai)) {
            return res.status(400).json({ message: "Status Pegawai tidak valid." });
        }
        if (!MEDIA_KIRIM_OPTIONS.includes(mediaKirim)) {
            return res.status(400).json({ message: "Media Kirim tidak valid." });
        }
        if (!req.file) {
            return res.status(400).json({ message: "Berkas PDF wajib diunggah." });
        }

        // Fail loudly rather than dropping the file in the Drive root, where it would
        // inherit no sharing. Read at startup, so restart the server after editing .env.
        if (!driveFolderIdDokumenGaji) {
            console.error("DRIVE_FOLDER_ID_DOKUMEN_GAJI belum diatur - upload dibatalkan.");
            return res.status(503).json({ message: "Folder penyimpanan belum dikonfigurasi. Hubungi admin." });
        }

        if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;

        const fileName = dokumenGajiFileName(nomorSurat, keteranganSurat, namaTercantum);

        const driveResponse = await driveGaji.files.create({
            requestBody: {
                name: fileName,
                parents: [driveFolderIdDokumenGaji],
            },
            media: { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) },
            fields: "webViewLink",
            supportsAllDrives: true,
        });
        const fileLink = driveResponse.data.webViewLink || "";

        const { fullDateTimeFormat, fullDateFormat } = getFormattedDate();
        await appendDokumenRows(spreadsheetId, [
            { sheet: DOKUMEN_GAJI_SHEET, firstRow: DOKUMEN_GAJI_FIRST_ROW,
                cells: [fullDateTimeFormat, tanggalSurat, nomorSurat, namaTercantum,
                    statusPegawai, keteranganSurat, fileLink] },
            { sheet: SURAT_MASUK_SHEET, firstRow: SURAT_MASUK_FIRST_ROW,
                cells: [fullDateFormat, tanggalSurat, nomorSurat, keteranganSurat, mediaKirim, JENIS_GAJI, fileLink] },
        ]);

        return res.status(200).json({ message: "Dokumen Berhasil Dikirim" });

    } catch (error) {
        console.error("Error in /dokumen-gaji/kirim:", error);
        return res.status(500).json({ message: "Pengiriman Gagal, Coba Lagi" });
    }
});

// Submit handler for the Kirim Surat Masuk form
app.post("/surat-masuk/kirim", handleDokumenGajiUpload, async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const tanggalSurat = trimmed(req.body.tanggalSurat);
        const nomorSurat = trimmed(req.body.nomorSurat);
        const keterangan = trimmed(req.body.keterangan);
        const mediaKirim = trimmed(req.body.mediaKirim);

        if (!tanggalSurat || !nomorSurat || !keterangan || !mediaKirim) {
            return res.status(400).json({ message: "Semua kolom wajib diisi." });
        }
        if (!MEDIA_KIRIM_OPTIONS.includes(mediaKirim)) {
            return res.status(400).json({ message: "Media Kirim tidak valid." });
        }
        if (!req.file) {
            return res.status(400).json({ message: "Berkas PDF wajib diunggah." });
        }

        if (!driveFolderIdDokumenGaji) {
            console.error("DRIVE_FOLDER_ID_DOKUMEN_GAJI belum diatur - upload dibatalkan.");
            return res.status(503).json({ message: "Folder penyimpanan belum dikonfigurasi. Hubungi admin." });
        }

        if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;

        const fileName = suratMasukFileName(nomorSurat, keterangan);

        const driveResponse = await driveGaji.files.create({
            requestBody: {
                name: fileName,
                parents: [driveFolderIdDokumenGaji],
            },
            media: { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) },
            fields: "webViewLink",
            supportsAllDrives: true,
        });
        const fileLink = driveResponse.data.webViewLink || "";

        await appendDokumenRows(spreadsheetId, [{
            sheet: SURAT_MASUK_SHEET, firstRow: SURAT_MASUK_FIRST_ROW,
            cells: [getFormattedDate().fullDateFormat, tanggalSurat, nomorSurat, keterangan,
                mediaKirim, JENIS_BIASA, fileLink],
        }]);

        return res.status(200).json({ message: "Surat Masuk Berhasil Dikirim" });

    } catch (error) {
        console.error("Error in /surat-masuk/kirim:", error);
        return res.status(500).json({ message: "Pengiriman Gagal, Coba Lagi" });
    }
});

// Monitor Data Gaji - Tab Surat Gaji
app.get("/bendahara/monitor-perubahan-gaji", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const { page = 1, limit = 10, month = "", statusPegawai = "" } = req.query;

        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const rowsPerPage = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 25);

        const response = await readRange(sheets2, spreadsheetId, `'${DOKUMEN_GAJI_SHEET}'!A${DOKUMEN_GAJI_FIRST_ROW}:H`);
        const rows = response.data.values || [];

        // Pad to 8 cells so the table never sees undefined. Index 8 is the sheet row
        // number, appended past the columns the table renders so edit/delete can name
        // the row they act on - the sort below scrambles the display order.
        let data = rows
            .map((row, index) => ({ row: row || [], rowNumber: DOKUMEN_GAJI_FIRST_ROW + index }))
            .filter(({ row }) => row.some(cell => String(cell || "").trim() !== ""))
            .map(({ row, rowNumber }) => [
                ...Array.from({ length: 8 }, (_, i) => row[i] || ""),
                rowNumber,
            ]);

        // Filter on Tanggal Terima (column B) - the date the document was received
        if (month) {
            data = data.filter(row => {
                const received = String(row[1] || "");
                // Stored as "yyyy-mm-dd hh:mm:ss"
                return received.slice(5, 7) === month;
            });
        }
        if (statusPegawai) {
            data = data.filter(row => String(row[5] || "").trim() === statusPegawai);
        }

        // Newest first
        data.reverse();

        const totalRows = data.length;
        const startIndex = (pageNumber - 1) * rowsPerPage;
        const pagedData = data.slice(startIndex, startIndex + rowsPerPage);

        return res.status(200).json({ data: pagedData, totalRows, rowsPerPage });

    } catch (error) {
        console.error("Error in /bendahara/monitor-perubahan-gaji:", error);
        return res.status(500).json({ error: "Failed to fetch dokumen gaji data" });
    }
});

// Monitor Data Gaji - Tab Surat Masuk Keuangan
app.get("/bendahara/monitor-surat-masuk", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const { page = 1, limit = 10, month = "" } = req.query;
        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        const rowsPerPage = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 25);

        const response = await readRange(sheets2, spreadsheetId,
            `'${SURAT_MASUK_SHEET}'!A${SURAT_MASUK_FIRST_ROW}:H`);
        const rows = response.data.values || [];

        let data = rows
            .map((row, index) => ({ row: row || [], rowNumber: SURAT_MASUK_FIRST_ROW + index }))
            .filter(({ row }) => row.some(cell => trimmed(cell) !== ""))
            .map(({ row, rowNumber }) => [
                ...Array.from({ length: 8 }, (_, i) => row[i] || ""), rowNumber,
            ]);

        if (month) {
            data = data.filter(row => String(row[1] || "").slice(5, 7) === month);
        }

        data.reverse();
        const totalRows = data.length;
        const startIndex = (pageNumber - 1) * rowsPerPage;
        return res.status(200).json({
            data: data.slice(startIndex, startIndex + rowsPerPage), totalRows, rowsPerPage,
        });
    } catch (error) {
        console.error("Error in /bendahara/monitor-surat-masuk:", error);
        return res.status(500).json({ error: "Failed to fetch surat masuk data" });
    }
});

// One row, read back for the edit form.
app.get("/dokumen-gaji/:rowNumber", async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const target = await loadDokumenGajiRow(req, res, spreadsheetId, { unformatted: true });
        if (!target) return;

        const { rowNumber, row } = target;
        let mediaKirim = "";
        const smMatch = await findCorrespondingRow(
            spreadsheetId, SURAT_MASUK_SHEET, SURAT_MASUK_FIRST_ROW,
            String(row[3] ?? "").trim()
        );
        if (smMatch) {
            mediaKirim = trimmed(smMatch.row[5]);
        }

        return res.status(200).json({
            rowNumber,
            no: String(row[0] ?? "").trim(),
            tanggalSurat: toDateInputValue(row[2]),
            nomorSurat: String(row[3] ?? "").trim(),
            namaTercantum: String(row[4] ?? "").trim(),
            statusPegawai: String(row[5] ?? "").trim(),
            keteranganSurat: String(row[6] ?? "").trim(),
            mediaKirim,
            fileLink: String(row[7] ?? "").trim(),
        });

    } catch (error) {
        console.error("Error in GET /dokumen-gaji/:rowNumber:", error);
        return res.status(500).json({ message: "Gagal memuat data, coba lagi." });
    }
});

app.get("/surat-masuk/:rowNumber", async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const target = await loadSuratMasukRow(req, res, spreadsheetId, { unformatted: true });
        if (!target) return;

        const { rowNumber, row } = target;
        return res.status(200).json({
            rowNumber,
            no: trimmed(row[0]),
            tanggalSurat: toDateInputValue(row[2]),
            nomorSurat: trimmed(row[3]),
            keterangan: trimmed(row[4]),
            mediaKirim: trimmed(row[5]),
            jenisSurat: trimmed(row[6]) || JENIS_BIASA,
            fileLink: trimmed(row[7]),
        });
    } catch (error) {
        console.error("Error in GET /surat-masuk/:rowNumber:", error);
        return res.status(500).json({ message: "Gagal memuat data, coba lagi." });
    }
});

// Edit. The Drive file keeps its id - the content is replaced in place when a new PDF is
// attached and the name is always rewritten, so the link already on the sheet stays valid.
app.put("/dokumen-gaji/:rowNumber", handleDokumenGajiUpload, async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const tanggalSurat = String(req.body.tanggalSurat || "").trim();
        const nomorSurat = String(req.body.nomorSurat || "").trim();
        const namaTercantum = String(req.body.namaTercantum || "").trim();
        const statusPegawai = String(req.body.statusPegawai || "").trim();
        const keteranganSurat = String(req.body.keteranganSurat || "").trim();
        const mediaKirim = String(req.body.mediaKirim || "").trim();

        if (!tanggalSurat || !nomorSurat || !namaTercantum || !statusPegawai || !keteranganSurat || !mediaKirim) {
            return res.status(400).json({ message: "Semua kolom wajib diisi." });
        }
        if (!STATUS_PEGAWAI_OPTIONS.includes(statusPegawai)) {
            return res.status(400).json({ message: "Status Pegawai tidak valid." });
        }
        if (!MEDIA_KIRIM_OPTIONS.includes(mediaKirim)) {
            return res.status(400).json({ message: "Media Kirim tidak valid." });
        }

        const target = await loadDokumenGajiRow(req, res, spreadsheetId, {});
        if (!target) return;
        const { rowNumber, row } = target;
        const originalNomorSurat = trimmed(row[3]);

        if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;

        const fileName = dokumenGajiFileName(nomorSurat, keteranganSurat, namaTercantum);
        const media = req.file
            ? { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) }
            : undefined;

        // Uploading a replacement for a row that never got a link needs the folder id,
        // the same way a fresh submission does
        async function uploadReplacement() {
            if (!driveFolderIdDokumenGaji) {
                throw new Error("DRIVE_FOLDER_ID_DOKUMEN_GAJI belum diatur - upload dibatalkan.");
            }
            const created = await driveGaji.files.create({
                requestBody: { name: fileName, parents: [driveFolderIdDokumenGaji] },
                media: { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) },
                fields: "webViewLink",
                supportsAllDrives: true,
            });
            return created.data.webViewLink || "";
        }

        let fileLink = String(row[7] || "").trim();
        const fileId = extractDriveFileId(fileLink);
        if (fileId) {
            try {
                const updated = await driveGaji.files.update({
                    fileId,
                    requestBody: { name: fileName },
                    ...(media ? { media } : {}),
                    fields: "webViewLink",
                    supportsAllDrives: true,
                });
                fileLink = updated.data.webViewLink || fileLink;
            } catch (error) {
                // The file may have been removed from Drive by hand. A replacement was
                // attached, so upload it fresh instead of failing the whole edit.
                if (!req.file) throw error;
                console.error("Gagal memperbarui berkas Drive, mengunggah ulang:", error.message);
                fileLink = await uploadReplacement();
            }
        } else if (req.file) {
            fileLink = await uploadReplacement();
        }

        // A No. (column A) and Tanggal Terima (column B) are not the user's to change
        await writeRange(
            sheets2,
            spreadsheetId,
            `'${DOKUMEN_GAJI_SHEET}'!C${rowNumber}:H${rowNumber}`,
            [[
                tanggalSurat,
                nomorSurat,
                namaTercantum,
                statusPegawai,
                keteranganSurat,
                fileLink,
            ]],
            "USER_ENTERED",
        );

        // Cascade to Surat Masuk: find by original nomorSurat
        const smMatch = await findCorrespondingRow(
            spreadsheetId, SURAT_MASUK_SHEET, SURAT_MASUK_FIRST_ROW,
            originalNomorSurat
        );
        if (smMatch) {
            await writeRange(sheets2, spreadsheetId,
                `'${SURAT_MASUK_SHEET}'!C${smMatch.rowNumber}:H${smMatch.rowNumber}`,
                [[tanggalSurat, nomorSurat, keteranganSurat, mediaKirim || smMatch.row[5], JENIS_GAJI, fileLink]],
                "USER_ENTERED");
        }

        return res.status(200).json({ message: "Dokumen Berhasil Diperbarui" });

    } catch (error) {
        console.error("Error in PUT /dokumen-gaji/:rowNumber:", error);
        return res.status(500).json({ message: "Perubahan Gagal, Coba Lagi" });
    }
});

app.put("/surat-masuk/:rowNumber", handleDokumenGajiUpload, async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const tanggalSurat = trimmed(req.body.tanggalSurat);
        const nomorSurat = trimmed(req.body.nomorSurat);
        const keterangan = trimmed(req.body.keterangan);
        const mediaKirim = trimmed(req.body.mediaKirim);

        if (!tanggalSurat || !nomorSurat || !keterangan || !mediaKirim) {
            return res.status(400).json({ message: "Semua kolom wajib diisi." });
        }
        if (!MEDIA_KIRIM_OPTIONS.includes(mediaKirim)) {
            return res.status(400).json({ message: "Media Kirim tidak valid." });
        }

        const target = await loadSuratMasukRow(req, res, spreadsheetId, {});
        if (!target) return;
        const { rowNumber, row } = target;
        const originalNomorSurat = trimmed(row[3]);
        const jenisSurat = trimmed(row[6]) || JENIS_BIASA;

        if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;

        const fileName = suratMasukFileName(nomorSurat, keterangan);
        const media = req.file
            ? { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) }
            : undefined;

        async function uploadReplacement() {
            if (!driveFolderIdDokumenGaji) {
                throw new Error("DRIVE_FOLDER_ID_DOKUMEN_GAJI belum diatur - upload dibatalkan.");
            }
            const created = await driveGaji.files.create({
                requestBody: { name: fileName, parents: [driveFolderIdDokumenGaji] },
                media: { mimeType: req.file.mimetype, body: bufferToStream(req.file.buffer) },
                fields: "webViewLink",
                supportsAllDrives: true,
            });
            return created.data.webViewLink || "";
        }

        let fileLink = String(row[7] || "").trim();
        const fileId = extractDriveFileId(fileLink);
        if (fileId) {
            try {
                const updated = await driveGaji.files.update({
                    fileId,
                    requestBody: { name: fileName },
                    ...(media ? { media } : {}),
                    fields: "webViewLink",
                    supportsAllDrives: true,
                });
                fileLink = updated.data.webViewLink || fileLink;
            } catch (error) {
                if (!req.file) throw error;
                console.error("Gagal memperbarui berkas Drive, mengunggah ulang:", error.message);
                fileLink = await uploadReplacement();
            }
        } else if (req.file) {
            fileLink = await uploadReplacement();
        }

        // Update Surat Masuk row (columns C to H)
        await writeRange(
            sheets2,
            spreadsheetId,
            `'${SURAT_MASUK_SHEET}'!C${rowNumber}:H${rowNumber}`,
            [[
                tanggalSurat,
                nomorSurat,
                keterangan,
                mediaKirim,
                jenisSurat,
                fileLink,
            ]],
            "USER_ENTERED",
        );

        // If jenisSurat === JENIS_GAJI, cascade to Dokumen Gaji
        if (jenisSurat === JENIS_GAJI) {
            const dgMatch = await findCorrespondingRow(
                spreadsheetId, DOKUMEN_GAJI_SHEET, DOKUMEN_GAJI_FIRST_ROW,
                originalNomorSurat
            );
            if (dgMatch) {
                await writeRange(sheets2, spreadsheetId,
                    `'${DOKUMEN_GAJI_SHEET}'!C${dgMatch.rowNumber}:H${dgMatch.rowNumber}`,
                    [[tanggalSurat, nomorSurat, dgMatch.row[4], dgMatch.row[5], keterangan, fileLink]],
                    "USER_ENTERED");
            }
        }

        return res.status(200).json({ message: "Surat Masuk Berhasil Diperbarui" });

    } catch (error) {
        console.error("Error in PUT /surat-masuk/:rowNumber:", error);
        return res.status(500).json({ message: "Perubahan Gagal, Coba Lagi" });
    }
});

// Delete. Drive first: a stray file left behind is harmless, a row pointing at a file
// that is already gone is not, so nothing is removed from the sheet until the file is.
app.delete("/dokumen-gaji/:rowNumber", async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const target = await loadDokumenGajiRow(req, res, spreadsheetId, {});
        if (!target) return;
        const { rowNumber, row } = target;
        const originalNomorSurat = trimmed(row[3]);
        const fileLink = trimmed(row[7]);

        if (fileLink && extractDriveFileId(fileLink)) {
            if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;
        }

        const success = await deleteSheetRow(spreadsheetId, DOKUMEN_GAJI_SHEET, DOKUMEN_GAJI_FIRST_ROW, rowNumber, fileLink);
        if (!success) {
            return res.status(500).json({ message: `Tab '${DOKUMEN_GAJI_SHEET}' tidak ditemukan.` });
        }

        // Cascade delete in Surat Masuk if corresponding row exists (Drive file already deleted, pass null)
        const smMatch = await findCorrespondingRow(spreadsheetId, SURAT_MASUK_SHEET, SURAT_MASUK_FIRST_ROW, originalNomorSurat);
        if (smMatch) {
            await deleteSheetRow(spreadsheetId, SURAT_MASUK_SHEET, SURAT_MASUK_FIRST_ROW, smMatch.rowNumber, null);
        }

        return res.status(200).json({ message: "Dokumen Berhasil Dihapus" });

    } catch (error) {
        console.error("Error in DELETE /dokumen-gaji/:rowNumber:", error);
        return res.status(500).json({ message: "Penghapusan Gagal, Coba Lagi" });
    }
});

app.delete("/surat-masuk/:rowNumber", async (req, res) => {
    try {
        if (!allowDokumenGajiWrite(req, res)) return;

        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const target = await loadSuratMasukRow(req, res, spreadsheetId, {});
        if (!target) return;
        const { rowNumber, row } = target;
        const originalNomorSurat = trimmed(row[3]);
        const jenisSurat = trimmed(row[6]) || JENIS_BIASA;
        const fileLink = trimmed(row[7]);

        if (fileLink && extractDriveFileId(fileLink)) {
            if (!await requireGajiDriveReady(res, "Token Dokumen Gaji")) return;
        }

        const success = await deleteSheetRow(spreadsheetId, SURAT_MASUK_SHEET, SURAT_MASUK_FIRST_ROW, rowNumber, fileLink);
        if (!success) {
            return res.status(500).json({ message: `Tab '${SURAT_MASUK_SHEET}' tidak ditemukan.` });
        }

        // Cascade delete in Dokumen Gaji if Jenis === "Gaji" (Drive file already deleted, pass null)
        if (jenisSurat === JENIS_GAJI) {
            const dgMatch = await findCorrespondingRow(spreadsheetId, DOKUMEN_GAJI_SHEET, DOKUMEN_GAJI_FIRST_ROW, originalNomorSurat);
            if (dgMatch) {
                await deleteSheetRow(spreadsheetId, DOKUMEN_GAJI_SHEET, DOKUMEN_GAJI_FIRST_ROW, dgMatch.rowNumber, null);
            }
        }

        return res.status(200).json({ message: "Surat Masuk Berhasil Dihapus" });

    } catch (error) {
        console.error("Error in DELETE /surat-masuk/:rowNumber:", error);
        return res.status(500).json({ message: "Penghapusan Gagal, Coba Lagi" });
    }
});

// --- Home dashboard and shared financial helpers -----------------------------

const DATABASE_SPM_SHEET = "Database SPM";

// 'Database SPM' column positions. Row 1 is the header, data starts on row 2.
// The range is read from column A so these indices line up with the sheet letters.
const SPM_COLUMN = {
    jenisSpm: 1,      // B
    unitKerja: 12,    // M
};

// Sheet labels and account names are maintained by hand, so "Dit Latihan", "DIT LATIHAN " and
// "Dit  Latihan" have to resolve to one satker instead of three.
function normalizeSatker(value) {
    return String(value ?? "").trim().replace(/\s+/g, " ").toUpperCase();
}

// Accepts "100000000", "Rp 100.000.000", "(50000)" and "". Anything holding no
// digit at all returns NaN rather than 0, so a typo cannot pass as zero rupiah.
// Callers validate decimal input separately when whole rupiah is required.
function parseRupiah(value) {
    const raw = String(value ?? "").trim();
    if (raw === "") return 0;
    const isNegative = raw.startsWith("-") || /^\(.*\)$/.test(raw);
    const digits = raw.replace(/[^0-9]/g, "");
    if (digits === "") return NaN;
    return isNegative ? -Number(digits) : Number(digits);
}

// SPM rows use short unit names; match them to full account names for viewer scoping.
const UNIT_KERJA_ALIAS = {
    "BIRO SARPRAS": "Biro Sarana dan Prasarana",
    "BIRO RENCANA": "Biro Perencanaan",
    "DIT DATIN": "Dit Data dan Informasi",
    "DIT KERMA": "Dit Kerja Sama",
    "DIT OPSLA": "Dit Operasi Laut",
    "DIT OPSUD": "Dit Operasi Udara",
    "KPIML": "Puskodal",
    "UPH": "Unit Penindakan Hukum",
    "ZONA BARAT": "Zona Maritim Barat",
    "ZONA TENGAH": "Zona Maritim Tengah",
    "ZONA TIMUR": "Zona Maritim Timur",
};

// Unit Kerja as written on the SPM sheet -> normalized account name
function resolveSatkerKey(unitKerja) {
    const key = normalizeSatker(unitKerja);
    const alias = UNIT_KERJA_ALIAS[key];
    return alias ? normalizeSatker(alias) : key;
}

// Home dashboard counters. Both sheets each need one batchGet - the antrian pair and
// 'Database SPM' live in different spreadsheets behind different service accounts.
const SPM_UP_JENIS = ["GUP", "GUP-KKP", "PTUP"];
const SPM_NON_LS_JENIS = [...SPM_UP_JENIS, "PEMBAYARAN RPATA", "UP", "TUP", "GUP NIHIL"];

app.get("/home/dashboard", async (req, res) => {
    try {
        const viewer = req.viewer;
        const isAdminViewer = ["admin", "master admin", "admin_gaji"].includes(viewer.role);
        const viewerKey = normalizeSatker(viewer.name);

        const verifFlow = AJUAN_FLOWS.verif;
        const spreadsheetId = requireSpreadsheetId(req, res, "AJUAN");
        if (!spreadsheetId) return;
        const spmSpreadsheetId = getSpreadsheetId(req, 'VERIFSPM');

        const [antrianResponse, spmResponse] = await Promise.all([
            readRanges(
                sheets,
                spreadsheetId,
                [
                    `'${verifFlow.antrianSheet}'!A3:${verifFlow.pjk.selesaiVerif}`,
                    `'${AJUAN_FLOWS.gup.antrianSheet}'!A:P`,
                ],
            ),
            spmSpreadsheetId
                ? readRange(sheets2, spmSpreadsheetId, `'${DATABASE_SPM_SHEET}'!A2:M`)
                : null,
        ]);

        // GUP/PTUP carry a second verification on their 'Write Antrian' original, so the
        // mirror alone does not say whether the pengajuan is done
        const gupByKey = new Map();
        for (const row of antrianResponse.data.valueRanges[1].values || []) {
            gupByKey.set(mirrorRowKey(row?.[1], row?.[2]), row);
        }

        const pengajuan = { belum: 0, sedang: 0, sudah: 0 };
        for (const row of antrianResponse.data.valueRanges[0].values || []) {
            if (!filled(row?.[0])) continue;
            if (!isAdminViewer && normalizeSatker(row[verifFlow.antrianMap[ANTRIAN_UNIT_KERJA_INDEX]]) !== viewerKey) continue;

            const mulai = [row[PJK_COLUMN.mulaiVerif]];
            const selesai = [row[PJK_COLUMN.selesaiVerif]];
            if (resolveJenis(row[3])?.flow === "gup") {
                const origin = gupByKey.get(mirrorRowKey(row[1], row[2]));
                mulai.push(origin?.[14]);
                selesai.push(origin?.[15]);
            }

            if (selesai.every(filled)) pengajuan.sudah++;
            else if (mulai.some(filled)) pengajuan.sedang++;
            else pengajuan.belum++;
        }

        const spm = { total: 0, up: 0, ls: 0 };
        for (const row of spmResponse?.data.values || []) {
            const jenis = normalizeSatker(row?.[SPM_COLUMN.jenisSpm]);
            if (jenis === "") continue;
            if (!isAdminViewer && resolveSatkerKey(row?.[SPM_COLUMN.unitKerja]) !== viewerKey) continue;

            spm.total++;
            if (SPM_UP_JENIS.includes(jenis)) spm.up++;
            else if (!SPM_NON_LS_JENIS.includes(jenis)) spm.ls++;
        }

        return res.status(200).json({ pengajuan, spm });

    } catch (error) {
        console.error("Error in /home/dashboard:", error);
        return res.status(500).json({ error: "Failed to fetch dashboard data." });
    }
})

// --- Anggaran -----------------------------------------------------------------
// The budget tree: Unit Kerja -> MAK -> Akun Belanja, in Postgres rather than a sheet,
// with pagu stored at each level of the hierarchy.
//
// Pagu is stored at every level. A MAK routinely carries a ceiling before its akun are
// detailed. The matching rule - that
// children must not sum ABOVE their parent - cannot be a CHECK (it spans rows) or a
// trigger (it would fire part way through the copy-forward insert, on a half built tree),
// so it is enforced once, here, in the upload preview. That is sound only because the
// Excel upload is the sole write path: there is no manual cell editing.
//
// History is full snapshots, not an edit log. Every upload is a revisi and reads filter to
// the active one, so "pagu awal vs revisi 3" is a plain query. Adding manual editing later
// breaks that and would need an append-only anggaran_riwayat beside it.

const ANGGARAN_KOLOM = {
    unitKerja: 0, paguUnit: 1,
    kodeMak: 2, uraianMak: 3, paguMak: 4,
    kodeAkun: 5, paguAkun: 6,
};
const ANGGARAN_JUDUL = [
    "Unit Kerja", "Pagu Unit Kerja", "Kode MAK", "Uraian MAK", "Pagu MAK",
    "Akun Belanja", "Pagu Akun",
];
const ANGGARAN_MAX_FILE_MB = 10;
// Excel writes six leading-zero-safe digits as a number once a column is formatted as one,
// so "533111" can arrive as 533111. Padded back rather than rejected.
const normalisasiAkun = (nilai) => {
    const teks = trimmed(nilai);
    return /^\d{1,6}$/.test(teks) ? teks.padStart(6, "0") : teks;
};

// postgres.js hands BIGINT back as a string so no precision is lost in the driver. Rupiah
// totals stay far below 2^53 even summed across every satker, so Number is safe here.
const angkaPagu = (nilai) => Number(nilai ?? 0);

const uploadAnggaran = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: ANGGARAN_MAX_FILE_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        // Checked on the extension as well as the mimetype: browsers hand .xlsx over as
        // application/octet-stream often enough that the mimetype alone rejects real files.
        if (!/\.xlsx$/i.test(file.originalname || "")) return cb(new Error("Berkas harus berformat .xlsx."));
        cb(null, true);
    },
});

const handleAnggaranUpload = (req, res, next) => uploadAnggaran.single("berkas")(req, res, (err) => {
    if (!err) return scopeRequestYear(req, res, next);
    return res.status(400).json({
        message: err.code === "LIMIT_FILE_SIZE"
            ? `Ukuran berkas melebihi ${ANGGARAN_MAX_FILE_MB} MB.`
            : (err.message || "Berkas tidak valid."),
    });
});

// read-excel-file 9.x always answers with [{ sheet, data }], for a Buffer and a path alike,
// where older majors handed back the rows directly. Unwrapped defensively so a version
// bump cannot quietly turn every row into undefined.
async function bacaBarisExcel(buffer) {
    const hasil = await readXlsxFile(buffer);
    const pertama = Array.isArray(hasil) ? hasil[0] : null;
    return pertama && !Array.isArray(pertama) && Array.isArray(pertama.data) ? pertama.data : (hasil || []);
}

// Rupiah cell -> whole rupiah. parseRupiah returns NaN for a value holding no digit at all,
// which is what separates "typo" from "deliberately blank" here.
//
// Fractions are rejected rather than parsed, at both gates below, because parseRupiah strips
// every non-digit: 1000000.5 would come back as 10000005, a tenfold overstatement with
// nothing to show for it. Rupiah here is always whole - a fraction means the cell is wrong.
function paguDariSel(nilai, label, baris, masalah) {
    const pecahan = () => {
        masalah.push({ baris, pesan: `${label} "${nilai}" mengandung pecahan - anggaran harus rupiah bulat.` });
        return 0;
    };

    // An Excel cell formatted as a number arrives as a JS number, so a fraction is
    // unambiguous here and never a thousands separator
    if (typeof nilai === "number") {
        if (!Number.isFinite(nilai) || !Number.isInteger(nilai)) return pecahan();
        if (nilai < 0) {
            masalah.push({ baris, pesan: `${label} "${nilai}" tidak boleh negatif.` });
            return 0;
        }
        return nilai;
    }

    const teks = trimmed(nilai);
    if (teks === "") return 0;
    // "100.000.000" is Indonesian thousands and must pass, but a separator followed by only
    // one or two final digits can only be a decimal - groups of thousands are always three.
    if (/[.,]\d{1,2}$/.test(teks)) return pecahan();

    const nominal = parseRupiah(teks);
    if (Number.isNaN(nominal) || !Number.isInteger(nominal) || nominal < 0) {
        masalah.push({ baris, pesan: `${label} "${teks}" bukan angka rupiah yang sah.` });
        return 0;
    }
    return nominal;
}

// A repeated parent cell that disagrees with itself is a mistake in the file, never a
// last-one-wins: silently taking either value would post a budget nobody typed. A blank or
// zero on a later row is not a disagreement, it just repeats what the first row already said.
const paguKosong = (nilai) => nilai === undefined || nilai === null || nilai === "" || nilai === 0;

function tetapkanSekali(induk, kunci, nilai, label, baris, masalah, jalur) {
    if (paguKosong(nilai)) return;
    if (paguKosong(induk[kunci])) { induk[kunci] = nilai; return; }
    if (induk[kunci] !== nilai) {
        masalah.push({ baris, pesan: `${label} untuk ${jalur} berbeda antar baris: "${induk[kunci]}" lalu "${nilai}".` });
    }
}

// One flat row per Akun Belanja with the parent columns repeated - the shape a DIPA export
// already has. A row may stop at MAK (a ceiling with no detail yet) or at Unit Kerja.
function susunPohonDariExcel(baris, unitDikenal) {
    const masalah = [];
    const peringatan = [];
    const units = new Map();

    if (baris.length === 0) {
        masalah.push({ baris: 0, pesan: "Berkas kosong." });
        return { units, masalah, peringatan };
    }
    const judul = (baris[0] || []).map(sel => trimmed(sel).toLowerCase());
    if (judul[0] !== ANGGARAN_JUDUL[0].toLowerCase()) {
        masalah.push({ baris: 1, pesan: `Baris pertama harus berisi judul kolom, dimulai "${ANGGARAN_JUDUL[0]}".` });
        return { units, masalah, peringatan };
    }

    baris.slice(1).forEach((row, index) => {
        const nomorBaris = index + 2;   // 1-based, and row 1 is the header
        const namaUnit = trimmed(row?.[ANGGARAN_KOLOM.unitKerja]);
        const kodeMak = trimmed(row?.[ANGGARAN_KOLOM.kodeMak]);
        const kodeAkun = normalisasiAkun(row?.[ANGGARAN_KOLOM.kodeAkun]);

        // A range read trails blank rows; one with nothing in it at all is not an error
        if (namaUnit === "" && kodeMak === "" && kodeAkun === "") return;
        if (namaUnit === "") {
            masalah.push({ baris: nomorBaris, pesan: "Unit Kerja kosong." });
            return;
        }

        const kunci = normalizeSatker(namaUnit);
        const dikenal = unitDikenal.get(kunci);
        if (!dikenal) {
            // Ranked by how much of the name actually matches, not just the first word:
            // "Biro Ummum" should suggest "Biro Umum" ahead of "Biro Perencanaan"
            const samaDepan = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
            const mirip = [...unitDikenal.values()]
                .map(u => ({ nama: u.nama, skor: samaDepan(u.nama_kunci, kunci) }))
                .filter(u => u.skor >= 3)
                .sort((a, b) => b.skor - a.skor)
                .slice(0, 3).map(u => u.nama);
            masalah.push({
                baris: nomorBaris,
                pesan: `Unit Kerja "${namaUnit}" tidak dikenal.${mirip.length ? ` Mungkin maksud Anda: ${mirip.join(", ")}.` : ""}`,
            });
            return;
        }

        let unit = units.get(kunci);
        if (!unit) {
            unit = { unitKerjaId: dikenal.id, nama: dikenal.nama, pagu: 0, baris: nomorBaris, mak: new Map() };
            units.set(kunci, unit);
        }
        tetapkanSekali(unit, "pagu",
            paguDariSel(row?.[ANGGARAN_KOLOM.paguUnit], "Pagu Unit Kerja", nomorBaris, masalah),
            "Pagu Unit Kerja", nomorBaris, masalah, dikenal.nama);

        if (kodeMak === "") {
            if (kodeAkun !== "") {
                masalah.push({ baris: nomorBaris, pesan: `Akun Belanja "${kodeAkun}" diisi tanpa Kode MAK.` });
            }
            return;   // a unit kerja row with a pagu and no MAK yet
        }

        let mak = unit.mak.get(kodeMak);
        if (!mak) {
            mak = { kode: kodeMak, uraian: "", pagu: 0, baris: nomorBaris, akun: new Map() };
            unit.mak.set(kodeMak, mak);
        }
        tetapkanSekali(mak, "uraian", trimmed(row?.[ANGGARAN_KOLOM.uraianMak]),
            "Uraian MAK", nomorBaris, masalah, kodeMak);
        tetapkanSekali(mak, "pagu",
            paguDariSel(row?.[ANGGARAN_KOLOM.paguMak], "Pagu MAK", nomorBaris, masalah),
            "Pagu MAK", nomorBaris, masalah, kodeMak);

        if (kodeAkun === "") return;   // a MAK row with a ceiling and no detail yet
        if (!/^\d{6}$/.test(kodeAkun)) {
            masalah.push({ baris: nomorBaris, pesan: `Akun Belanja "${kodeAkun}" harus enam angka.` });
            return;
        }
        if (mak.akun.has(kodeAkun)) {
            masalah.push({ baris: nomorBaris, pesan: `Akun Belanja ${kodeAkun} muncul dua kali pada MAK ${kodeMak}.` });
            return;
        }
        mak.akun.set(kodeAkun, {
            kode: kodeAkun,
            pagu: paguDariSel(row?.[ANGGARAN_KOLOM.paguAkun], "Pagu Akun", nomorBaris, masalah),
            baris: nomorBaris,
        });
    });

    return { units, masalah, peringatan };
}

// Only for message text - the frontend does its own formatting
const formatRupiahServer = (nominal) => `Rp${Number(nominal || 0).toLocaleString("id-ID")}`;

// Children may sum below their parent; only allocations above the parent are rejected.
// Summing above it is always an error: it is a budget that cannot be executed.
//
// Run against the MERGED tree, not the uploaded file, and restricted to the unit kerja the
// file actually touched. In tambahan mode the file alone carries blank parents - a one line
// akun upload states no Pagu MAK - so checking the file by itself would report every such
// upload as busting a ceiling of zero. Untouched unit kerja are skipped because they were
// already checked when they were uploaded, and an unrelated file must not be blocked by them.
function periksaJumlahAnak(units, masalah, peringatan, kunciDisentuh = null) {
    for (const [kunci, unit] of units) {
        if (kunciDisentuh && !kunciDisentuh.has(kunci)) continue;
        let totalMak = 0;
        for (const mak of unit.mak.values()) {
            let totalAkun = 0;
            for (const akun of mak.akun.values()) totalAkun += akun.pagu;
            if (totalAkun > mak.pagu) {
                masalah.push({
                    baris: mak.baris,
                    pesan: `MAK ${mak.kode} (${unit.nama}): jumlah Akun Belanja ${formatRupiahServer(totalAkun)} melebihi pagu MAK ${formatRupiahServer(mak.pagu)}.`,
                });
            }
            if (mak.pagu === 0) {
                peringatan.push({ baris: mak.baris, pesan: `MAK ${mak.kode} (${unit.nama}) berpagu nol.` });
            }
            totalMak += mak.pagu;
        }
        if (unit.pagu === 0) {
            peringatan.push({ baris: unit.baris, pesan: `${unit.nama} berpagu nol.` });
        }
        if (totalMak > unit.pagu) {
            masalah.push({
                baris: unit.baris,
                pesan: `${unit.nama}: jumlah MAK ${formatRupiahServer(totalMak)} melebihi pagu unit kerja ${formatRupiahServer(unit.pagu)}.`,
            });
        }
    }
}

async function bacaUnitDikenal() {
    const rows = await sql`SELECT id, nama, nama_kunci FROM anggaran_unit_kerja WHERE aktif ORDER BY nama`;
    return new Map(rows.map(row => [row.nama_kunci, row]));
}

async function bacaRevisiAktif(tahun, db = sql) {
    const [row] = await db`
        SELECT id, tahun, nomor_revisi, catatan, status, nama_berkas, dibuat_oleh, dibuat_pada, aktif_pada
        FROM anggaran_revisi WHERE tahun = ${tahun} AND status = 'aktif' LIMIT 1`;
    return row || null;
}

// The whole tree of one revisi in the same Map shape susunPohonDariExcel produces, so the
// diff below never has to care which side came from a spreadsheet.
async function bacaPohonRevisi(revisiId, db = sql) {
    const units = new Map();
    if (!revisiId) return units;
    const rows = await db`
        SELECT uk.id   AS unit_kerja_id, uk.nama, uk.nama_kunci,
               au.pagu AS pagu_unit,
               am.kode AS kode_mak, am.uraian AS uraian_mak, am.pagu AS pagu_mak,
               aa.kode AS kode_akun, aa.pagu AS pagu_akun
        FROM anggaran_unit au
        JOIN anggaran_unit_kerja uk ON uk.id = au.unit_kerja_id
        LEFT JOIN anggaran_mak  am ON am.anggaran_unit_id = au.id
        LEFT JOIN anggaran_akun aa ON aa.anggaran_mak_id = am.id
        WHERE au.revisi_id = ${revisiId}
        ORDER BY uk.nama, am.kode, aa.kode`;

    for (const row of rows) {
        let unit = units.get(row.nama_kunci);
        if (!unit) {
            unit = { unitKerjaId: row.unit_kerja_id, nama: row.nama, pagu: angkaPagu(row.pagu_unit), baris: 0, mak: new Map() };
            units.set(row.nama_kunci, unit);
        }
        if (!row.kode_mak) continue;
        let mak = unit.mak.get(row.kode_mak);
        if (!mak) {
            mak = { kode: row.kode_mak, uraian: row.uraian_mak || "", pagu: angkaPagu(row.pagu_mak), baris: 0, akun: new Map() };
            unit.mak.set(row.kode_mak, mak);
        }
        if (!row.kode_akun) continue;
        mak.akun.set(row.kode_akun, {
            kode: row.kode_akun, pagu: angkaPagu(row.pagu_akun), baris: 0,
        });
    }
    return units;
}

// How an uploaded file is folded into the anggaran that is already there. Three modes,
// because the two useful workflows pull in opposite directions: correcting one akun should
// not require restating a unit's whole tree, and replacing a unit's tree must be able to
// drop the rows the new file leaves out.
//
//   tambahan - merge. Rows in the file are added or updated at their own level and NOTHING
//              is ever removed, so a one line file changes exactly one akun. A blank pagu
//              means "leave as it is", which is why the parser keeps blank and zero apart.
//              Deleting a row is impossible in this mode - that is what perUnit is for.
//   perUnit  - a unit kerja named in the file is replaced wholesale, one not named is
//              carried over untouched. The default, and the only mode that can delete a MAK
//              or akun without touching other unit kerja.
//   seluruh  - the file becomes the entire anggaran; unit kerja missing from it are dropped.
const MODE_TAMBAHAN = "tambahan";
const MODE_PER_UNIT = "perUnit";
const MODE_SELURUH = "seluruh";
const ANGGARAN_MODE = [MODE_TAMBAHAN, MODE_PER_UNIT, MODE_SELURUH];

// Rebuilt rather than edited in place: `lama` is still needed intact to diff against, and a
// merge that mutated it would report every change as no change.
function gabungMak(makLama, makBaru) {
    const akun = new Map(makLama.akun);
    for (const [kode, item] of makBaru.akun) akun.set(kode, item);
    return {
        ...makLama,
        uraian: makBaru.uraian || makLama.uraian,
        pagu: paguKosong(makBaru.pagu) ? makLama.pagu : makBaru.pagu,
        akun,
    };
}

function gabungUnit(unitLama, unitBaru) {
    const mak = new Map();
    for (const [kode, item] of unitLama.mak) mak.set(kode, {...item, akun: new Map(item.akun)});
    for (const [kode, item] of unitBaru.mak) {
        const sebelum = mak.get(kode);
        mak.set(kode, sebelum ? gabungMak(sebelum, item) : {...item, akun: new Map(item.akun)});
    }
    return {
        ...unitLama,
        pagu: paguKosong(unitBaru.pagu) ? unitLama.pagu : unitBaru.pagu,
        mak,
    };
}

function gabungPohon(lama, dariExcel, mode) {
    if (mode === MODE_SELURUH) return new Map(dariExcel);

    const baru = new Map(lama);
    for (const [kunci, unit] of dariExcel) {
        const sebelum = baru.get(kunci);
        baru.set(kunci, mode === MODE_TAMBAHAN && sebelum ? gabungUnit(sebelum, unit) : unit);
    }
    return baru;
}

// Flattened so the frontend can render one list and the admin can read it top to bottom
function hitungSelisih(lama, baru) {
    const perubahan = [];
    const kunciSemua = new Set([...lama.keys(), ...baru.keys()]);
    let tidakBerubah = 0;

    const catat = (aksi, tingkat, unitKerja, kodeMak, kodeAkun, sebelum, sesudah) => {
        const paguLama = sebelum ? sebelum.pagu : null;
        const paguBaru = sesudah ? sesudah.pagu : null;
        perubahan.push({
            aksi, tingkat, unitKerja, kodeMak: kodeMak || "", kodeAkun: kodeAkun || "",
            uraianLama: sebelum ? (sebelum.uraian ?? "") : "", uraianBaru: sesudah ? (sesudah.uraian ?? "") : "",
            paguLama, paguBaru,
            selisih: (paguBaru ?? 0) - (paguLama ?? 0),
        });
    };

    for (const kunci of kunciSemua) {
        const unitLama = lama.get(kunci);
        const unitBaru = baru.get(kunci);
        const nama = (unitBaru || unitLama).nama;

        if (!unitLama) catat("tambah", "unit", nama, "", "", null, unitBaru);
        else if (!unitBaru) { catat("hapus", "unit", nama, "", "", unitLama, null); continue; }
        else if (unitLama.pagu !== unitBaru.pagu) catat("ubah", "unit", nama, "", "", unitLama, unitBaru);
        else tidakBerubah++;

        const makLama = unitLama ? unitLama.mak : new Map();
        const makBaru = unitBaru ? unitBaru.mak : new Map();
        for (const kodeMak of new Set([...makLama.keys(), ...makBaru.keys()])) {
            const ml = makLama.get(kodeMak);
            const mb = makBaru.get(kodeMak);
            if (!ml) catat("tambah", "mak", nama, kodeMak, "", null, mb);
            else if (!mb) { catat("hapus", "mak", nama, kodeMak, "", ml, null); continue; }
            else if (ml.pagu !== mb.pagu || ml.uraian !== mb.uraian) catat("ubah", "mak", nama, kodeMak, "", ml, mb);
            else tidakBerubah++;

            const akunLama = ml ? ml.akun : new Map();
            const akunBaru = mb ? mb.akun : new Map();
            for (const kodeAkun of new Set([...akunLama.keys(), ...akunBaru.keys()])) {
                const al = akunLama.get(kodeAkun);
                const ab = akunBaru.get(kodeAkun);
                if (!al) catat("tambah", "akun", nama, kodeMak, kodeAkun, null, ab);
                else if (!ab) catat("hapus", "akun", nama, kodeMak, kodeAkun, al, null);
                else if (al.pagu !== ab.pagu) catat("ubah", "akun", nama, kodeMak, kodeAkun, al, ab);
                else tidakBerubah++;
            }
        }
    }

    return {
        perubahan,
        ringkasan: {
            tambah: perubahan.filter(p => p.aksi === "tambah").length,
            ubah: perubahan.filter(p => p.aksi === "ubah").length,
            hapus: perubahan.filter(p => p.aksi === "hapus").length,
            tidakBerubah,
        },
    };
}

// Writes the whole tree of a draft revisi. Inside the caller's transaction, so a failure
// part way leaves no half built revisi behind.
async function tulisPohonRevisi(trx, revisiId, units) {
    for (const unit of units.values()) {
        const [barisUnit] = await trx`
            INSERT INTO anggaran_unit (revisi_id, unit_kerja_id, pagu)
            VALUES (${revisiId}, ${unit.unitKerjaId}, ${unit.pagu})
            RETURNING id`;

        const daftarMak = [...unit.mak.values()];
        if (daftarMak.length === 0) continue;

        // Bulk inserted per unit rather than a statement per row: a full DIPA runs to
        // thousands of akun, and one round trip each would take the upload from seconds to
        // minutes inside an open transaction. RETURNING kode pairs the new ids back up.
        const barisMak = await trx`
            INSERT INTO anggaran_mak ${trx(daftarMak.map(mak => ({
                anggaran_unit_id: barisUnit.id, kode: mak.kode, uraian: mak.uraian, pagu: mak.pagu,
            })), "anggaran_unit_id", "kode", "uraian", "pagu")}
            RETURNING id, kode`;

        const idMak = new Map(barisMak.map(row => [row.kode, row.id]));
        const semuaAkun = daftarMak.flatMap(mak =>
            [...mak.akun.values()].map(akun => ({
                anggaran_mak_id: idMak.get(mak.kode), kode: akun.kode, pagu: akun.pagu,
            })));
        if (semuaAkun.length === 0) continue;

        await trx`
            INSERT INTO anggaran_akun ${trx(semuaAkun, "anggaran_mak_id", "kode", "pagu")}`;
    }
}

// --- Anggaran: realisasi ------------------------------------------------------
// The spending side. Line items already carry a Kode MAK and a Nilai Tagihan on the two
// table sheets but no unit kerja - that and the status sit on the antrian row the block's
// TRANS_ID marker points back to, so both pairs have to be read together.

const REALISASI_TTL_MS = 5 * 60 * 1000;
const STATUS_REALISASI = "SUDAH SP2D";
const STATUS_REALISASI_VERIF = new Set([
    "VERIFIKASI OK", "VERIFIKASI OK DENGAN CATATAN", "SIAP MAJU SPM", STATUS_REALISASI,
]);
const masukRealisasi = (alur, status) => alur === "gup"
    ? normalizeSatker(status) === STATUS_REALISASI
    : alur === "verif" && STATUS_REALISASI_VERIF.has(normalizeSatker(status).replace(/\s+/g, " "));
const MAK_KOLOM = 1;        // column C on both table sheets, both reads starting at B
const TANGGAL_SP2D_KOLOM = 17; // column R on both antrian sheets

// Nama and Nomor SPP are already inside the antrian ranges the rebuild reads, so naming the
// pengajuan behind a flagged claim costs no extra call.
const REALISASI_SUMBER = [
    {
        alur: "gup", antrian: "'Write Antrian'!A:R", kolomStatus: 7, kolomUnit: 11,
        kolomNama: 2, kolomSpp: 9, kolomSpm: 10,
        tabel: "'Write Table'!B:E", trans: "'Write Table'!X:X", kolomNilai: 3,
    },
    {
        // Read to R on both: column R is Tanggal SP2D on either sheet
        alur: "verif", antrian: "'Write Antrian Verif'!A:R", kolomStatus: 5, kolomUnit: 8,
        kolomNama: 2, kolomSpp: 6, kolomSpm: 7,
        tabel: "'Write Table Verif'!B:D", trans: "'Write Table Verif'!X:X", kolomNilai: 2,
    },
];

// The sheet cell carries MAK and Akun Belanja concatenated: "5734.EBA.994.001.0A.511111".
// Users drop the leading zero on the "0A" segment often enough that both spellings have to
// collapse to one key - no legitimate MAK segment is a single character, which is what
// makes padding every one of them safe. A leading WA/BN kewenangan prefix is stripped
// because users never type it and a DIPA export sometimes carries it.
function normalisasiKodeMak(nilai) {
    const bagian = String(nilai ?? "").toUpperCase().replace(/\s+/g, "").split(".").filter(Boolean);
    if (bagian.length === 0) return { kodeMak: "", kodeAkun: "" };
    if (/^[A-Z]{1,2}$/.test(bagian[0])) bagian.shift();
    const kodeAkun = bagian.length > 1 && /^\d{6}$/.test(bagian[bagian.length - 1]) ? bagian.pop() : "";
    return { kodeMak: bagian.map(seg => seg.length === 1 ? `0${seg}` : seg).join("."), kodeAkun };
}

const kunciRealisasi = (unit, kodeMak, kodeAkun) => `${unit}|${kodeMak}|${kodeAkun}`;

// Walks both table sheets the way transIdsFromWriteTable does: a header row opens each
// block and carries its TRANS_ID in X, its data rows follow until the next header.
async function hitungBelanja(spreadsheetId) {
    const ranges = REALISASI_SUMBER.flatMap(sumber => [sumber.antrian, sumber.tabel, sumber.trans]);
    const response = await readRanges(sheets, spreadsheetId, ranges);
    const nilai = response.data.valueRanges.map(range => range.values || []);

    const semua = [];
    let dilewati = 0;
    const peringatan = {tanpaInduk: 0, makKosong: 0, nominalTidakValid: 0, identitasGanda: 0};

    REALISASI_SUMBER.forEach((sumber, urutan) => {
        const [antrian, tabel, trans] = nilai.slice(urutan * 3, urutan * 3 + 3);

        const indukPerId = new Map();
        const seen = new Set(), ambiguous = new Set();
        for (const [index, row] of antrian.entries()) {
            const id = trimmed(row?.[0]);
            if (id) {
                indukPerId.set(id, {
                    unit: normalizeSatker(row?.[sumber.kolomUnit]),
                    status: normalizeSatker(row?.[sumber.kolomStatus]),
                    nama: trimmed(row?.[sumber.kolomNama]),
                    nomorSpp: trimmed(row?.[sumber.kolomSpp]),
                    nomorSpm: trimmed(row?.[sumber.kolomSpm]),
                    jenis: trimmed(row?.[3]), statusAsli: trimmed(row?.[sumber.kolomStatus]),
                    // SP2D where there is one, otherwise the antrian timestamp: everything
                    // still in the queue counts toward Terpakai and needs a date too
                    tanggal: toIsoDate(row?.[TANGGAL_SP2D_KOLOM]) || toIsoDate(row?.[1]),
                    tanggalPengakuan: periodDate(sumber.alur === 'gup' ? toIsoDate(row?.[TANGGAL_SP2D_KOLOM])
                        : toIsoDate(trimmed(row?.[12]).split(' ')[0]) || toIsoDate(row?.[TANGGAL_SP2D_KOLOM])) || '',
                });
                // A1/A2 are headers/counters, not competing pengajuan identities.
                if (index >= 2) {
                    if (seen.has(id)) ambiguous.add(id);
                    seen.add(id);
                }
            }
        }
        peringatan.identitasGanda += ambiguous.size;

        let transId = null;
        for (let i = 0; i < tabel.length; i++) {
            if (trimmed(tabel[i]?.[MAK_KOLOM]) === "Kode MAK") {
                transId = (trimmed(trans[i]?.[0]).match(/TRANS_ID:(\d+)/) || [])[1] || null;
                continue;
            }
            const induk = transId ? indukPerId.get(transId) : null;
            if (!induk) {
                if (filled(tabel[i]?.[MAK_KOLOM])) peringatan.tanpaInduk++;
                continue;
            }

            const { kodeMak, kodeAkun } = normalisasiKodeMak(tabel[i]?.[MAK_KOLOM]);
            if (!kodeMak) {
                if (filled(tabel[i]?.[sumber.kolomNilai])) peringatan.makKosong++;
                continue;
            }

            const nominal = parseRupiah(tabel[i]?.[sumber.kolomNilai]);
            if (!Number.isFinite(nominal) || nominal <= 0) {
                dilewati++;
                peringatan.nominalTidakValid++;
                continue;
            }

            semua.push({
                transId, alur: sumber.alur, unitKerjaKunci: induk.unit,
                nama: induk.nama, nomorSpp: induk.nomorSpp, tanggal: induk.tanggal,
                tanggalPengakuan: induk.tanggalPengakuan,
                nomorSpm: ambiguous.has(transId) ? '' : induk.nomorSpm,
                jenis: induk.jenis, status: induk.statusAsli, sumberAmbigu: ambiguous.has(transId),
                kodeMak, kodeAkun, nominal, diakuiRealisasi: masukRealisasi(sumber.alur, induk.status),
            });
        }
    });

    return { baris: semua, barisSumber: semua.length + dilewati, dilewati, peringatan };
}

async function segarkanRealisasi(tahun, paksa) {
    const spreadsheetId = getSpreadsheetIdForYear(tahun, "AJUAN");
    if (!spreadsheetId) throw new Error(`Spreadsheet AJUAN untuk tahun ${tahun} belum dikonfigurasi.`);
    return kunciRealisasiTahun(sql, tahun, async trx => {
        // Another instance may have refreshed this year while we waited for the lock.
        if (!paksa) {
            const sinkron = await bacaSinkronRealisasi(tahun, trx);
            if (realisasiSegar(sinkron)) return sinkron;
        }

        const mulai = Date.now();
        const { baris, barisSumber, dilewati, peringatan } = await hitungBelanja(spreadsheetId);
        const durasi = Date.now() - mulai;
        await sinkronkanBarisRealisasi(trx, tahun, baris.map(row => ({
            tahun,
            trans_id: row.transId,
            alur: row.alur,
            unit_kerja_kunci: row.unitKerjaKunci,
            nama: row.nama,
            nomor_spp: row.nomorSpp,
            nomor_spm: row.nomorSpm, jenis_pengajuan: row.jenis,
            status_pengajuan: row.status, sumber_ambigu: row.sumberAmbigu,
            tanggal: row.tanggal,
            tanggal_pengakuan: row.tanggalPengakuan,
            kode_mak: row.kodeMak,
            kode_akun: row.kodeAkun,
            nominal: row.nominal,
            // Legacy storage name: now the flow-specific realization eligibility flag.
            sudah_sp2d: row.diakuiRealisasi,
        })));
        return simpanSinkronRealisasi(trx, tahun, { barisSumber, dilewati, durasi, detailVersi: SPM_DETAIL_VERSION, peringatan });
    });
}

// De-duplicates concurrent rebuilds the way trackHasilVerif does: several readers arriving
// on a stale year would otherwise each pay for the same Sheets read.
const realisasiBerjalan = new Map();
function segarkanSekali(tahun, paksa = false) {
    const kunci = `${tahun}|${paksa}`;
    let janji = realisasiBerjalan.get(kunci);
    if (!janji) {
        janji = segarkanRealisasi(tahun, paksa).finally(() => realisasiBerjalan.delete(kunci));
        realisasiBerjalan.set(kunci, janji);
    }
    return janji;
}

// Kode MAK sits in column C on both table sheets, so index 2 of a tabledata row, which
// starts at column A.
const MAK_KOLOM_TABEL = 2;
// Warns about a Kode MAK that is not the submitting unit's, and never blocks: the same code
// is legitimately missing whenever the DIPA revisi upload lags behind, and a bendahara has
// no override. Returns null when there is nothing to say.
async function periksaMakUnit(tahun, unitKerja, tabledata) {
    const kunci = normalizeSatker(unitKerja);
    if (!tahun || !kunci || !Array.isArray(tabledata) || tabledata.length < 2) return null;

    const revisi = await bacaRevisiAktif(tahun);
    if (!revisi) return null;
    const units = await bacaPohonRevisi(revisi.id);
    const unit = units.get(kunci);
    if (!unit) return null;

    const milikSendiri = new Set([...unit.mak.values()].map(item => normalisasiKodeMak(item.kode).kodeMak));
    const { pemilik } = indeksMak(units);

    // Row 0 is the header the form prepends, so sheet row n is tabledata[n]
    const asing = tabledata.slice(1)
        .map((row, index) => ({ baris: index + 1, ...normalisasiKodeMak(row?.[MAK_KOLOM_TABEL]) }))
        .filter(item => item.kodeMak && !milikSendiri.has(item.kodeMak))
        .map(item => {
            const punya = (pemilik.get(item.kodeMak) || []).map(p => p.nama);
            return punya.length > 0
                ? `baris ${item.baris} (${item.kodeMak}) milik ${punya.join(", ")}`
                : `baris ${item.baris} (${item.kodeMak}) tidak ada di anggaran ${tahun}`;
        });

    return asing.length > 0
        ? `Kode MAK berikut bukan milik ${unit.nama}: ${asing.join("; ")}.`
        : null;
}

// Never allowed to fail a submission that has already been written to the sheet
async function peringatanMakAman(tahun, unitKerja, tabledata) {
    try {
        return await periksaMakUnit(tahun, unitKerja, tabledata);
    } catch (error) {
        console.error("Gagal memeriksa Kode MAK terhadap anggaran:", error);
        return null;
    }
}

const MAK_INDEKS_TTL_MS = 60 * 1000;

const indeksMakTahun = (tahun) => cached(`mak-unit|${tahun}`, async () => {
    const revisi = await bacaRevisiAktif(tahun);
    return revisi ? indeksMak(await bacaPohonRevisi(revisi.id)) : null;
}, MAK_INDEKS_TTL_MS);

// Keyed by the Kode MAK cell exactly as it was typed, not by row position: the verdict
// depends only on that text, so two rows sharing it share an answer and the caller cannot
// misalign them. Derived on read against the active revisi rather than stamped onto the
// sheet at submit, so a later revisi clears the mark on its own.
async function tandaiMak(req, rows) {
    const unit = normalizeSatker(req.query.unitKerja);
    const tahun = anggaranTahun(req);
    if (!unit || !tahun || !Array.isArray(rows) || rows.length === 0) return null;
    try {
        const indeks = await indeksMakTahun(tahun);
        if (!indeks) return null;
        const tanda = {};
        for (const row of rows) {
            const teks = trimmed(row?.[MAK_KOLOM_TABEL]);
            if (!teks || teks in tanda) continue;
            const { kodeMak, kodeAkun } = normalisasiKodeMak(teks);
            if (!kodeMak) continue;
            const mak = indeks.node.get(`${unit}|${kodeMak}`);
            if (!mak) {
                const pemilik = (indeks.pemilik.get(kodeMak) || []).map(item => item.nama);
                tanda[teks] = { sebab: pemilik.length > 0 ? SEBAB_UNIT_LAIN : SEBAB_MAK_HILANG, pemilik };
            } else if (kodeAkun && !mak.akun.has(kodeAkun)) {
                tanda[teks] = { sebab: SEBAB_AKUN_BARU, pemilik: [] };
            } else {
                tanda[teks] = { sebab: SEBAB_COCOK, pemilik: [] };
            }
        }
        return Object.keys(tanda).length > 0 ? tanda : null;
    } catch (error) {
        console.error("Gagal memeriksa Kode MAK pada data transaksi:", error);
        return null;
    }
}

// The stored baseline in the Map shape susunPohonDariExcel produces, so gabungPohon and
// periksaJumlahAnak work on it unchanged. Rows whose unit kerja was since deactivated are
// dropped: they can no longer be merged against or displayed.
function pohonDariOverride(override, unitDikenal) {
    const units = new Map();
    for (const row of override?.baris || []) {
        const dikenal = unitDikenal.get(row.unit_kerja_kunci);
        if (!dikenal) continue;
        let unit = units.get(row.unit_kerja_kunci);
        if (!unit) {
            unit = { unitKerjaId: dikenal.id, nama: dikenal.nama, pagu: 0, baris: 0, mak: new Map() };
            units.set(row.unit_kerja_kunci, unit);
        }
        let mak = unit.mak.get(row.kode_mak);
        if (!mak) {
            mak = { kode: row.kode_mak, uraian: "", pagu: 0, baris: 0, akun: new Map() };
            unit.mak.set(row.kode_mak, mak);
        }
        // Every level holds the total beneath it, the same way a parsed Excel tree does, so
        // ratakanOverride can take a MAK's own figure back out as the part its akun leave over
        const nominal = Number(row.nominal);
        if (row.kode_akun !== "") mak.akun.set(row.kode_akun, { kode: row.kode_akun, pagu: nominal, baris: 0 });
        mak.pagu += nominal;
        unit.pagu += nominal;
    }
    return units;
}

// Tree -> stored rows. A MAK's own figure is whatever its akun do not account for, so the
// two never double count when bacaAgregatRealisasi adds them to the same slot.
function ratakanOverride(tahun, units) {
    const rows = [];
    for (const [unitKerjaKunci, unit] of units) {
        for (const mak of unit.mak.values()) {
            const kodeMak = normalisasiKodeMak(mak.kode).kodeMak;
            if (!kodeMak) continue;
            let terinci = 0;
            for (const akun of mak.akun.values()) {
                if (akun.pagu <= 0) continue;
                terinci += akun.pagu;
                rows.push({ tahun, unit_kerja_kunci: unitKerjaKunci, kode_mak: kodeMak,
                    kode_akun: akun.kode, nominal: akun.pagu });
            }
            const sisa = mak.pagu - terinci;
            if (sisa > 0) {
                rows.push({ tahun, unit_kerja_kunci: unitKerjaKunci, kode_mak: kodeMak,
                    kode_akun: "", nominal: sisa });
            }
        }
    }
    return rows;
}

async function bacaOverrideRealisasi(tahun, db = sql) {
    const [meta] = await db`
        SELECT tanggal_batas, nama_berkas, dibuat_oleh, dibuat_pada
        FROM anggaran_realisasi_awal_meta WHERE tahun = ${tahun}`;
    if (!meta) return null;
    const baris = await db`
        SELECT unit_kerja_kunci, kode_mak, kode_akun, nominal
        FROM anggaran_realisasi_awal WHERE tahun = ${tahun}`;
    return { ...meta, baris };
}

// Everything up to and including the cutoff comes from the uploaded baseline, everything
// after it from the pengajuan. Applied here rather than during the rebuild so moving the
// cutoff takes effect on the next read.
async function bacaAgregatRealisasi(tahun, override, db = sql) {
    const batas = override?.tanggal_batas || null;
    // tanggal = '' means neither the SP2D cell nor the timestamp parsed. Kept rather than
    // dropped: a row nobody can date is still money, and losing it silently is worse than
    // the small chance it belongs before the cutoff.
    const rows = await db`
        SELECT unit_kerja_kunci, kode_mak, kode_akun,
               COALESCE(SUM(nominal) FILTER (WHERE sudah_sp2d), 0)     AS realisasi,
               COALESCE(SUM(nominal) FILTER (WHERE NOT sudah_sp2d), 0) AS komitmen,
               COUNT(*) AS baris
        FROM anggaran_realisasi_baris
        WHERE tahun = ${tahun}
              AND (${batas}::text IS NULL OR NOT sudah_sp2d OR tanggal = '' OR tanggal > ${batas})
        GROUP BY unit_kerja_kunci, kode_mak, kode_akun`;

    const total = new Map();
    const tambah = (unitKerjaKunci, kodeMak, kodeAkun, komitmen, realisasi, baris, dariAwal = 0) => {
        const kunci = kunciRealisasi(unitKerjaKunci, kodeMak, kodeAkun);
        const catatan = total.get(kunci)
            || { unitKerjaKunci, kodeMak, kodeAkun, komitmen: 0, realisasi: 0, baris: 0, dariAwal: 0 };
        catatan.komitmen += komitmen;
        catatan.realisasi += realisasi;
        catatan.baris += baris;
        catatan.dariAwal += dariAwal;
        total.set(kunci, catatan);
    };
    for (const row of rows) {
        tambah(row.unit_kerja_kunci, row.kode_mak, row.kode_akun,
            Number(row.komitmen), Number(row.realisasi), Number(row.baris));
    }
    // The baseline is money already disbursed, so it lands on the realisasi side. dariAwal
    // is carried alongside so a problem the upload alone created can be told apart from one
    // an actual pengajuan created.
    for (const row of override?.baris || []) {
        const nominal = Number(row.nominal);
        tambah(row.unit_kerja_kunci, row.kode_mak, row.kode_akun, 0, nominal, 0, nominal);
    }
    return [...total.values()];
}

// The pengajuan behind each flagged claim. A second query rather than pulling every line
// item into the main read: it only fires when something was actually flagged, and it is
// scoped to the few units that were.
async function rinciKlaim(tahun, klaim, override) {
    if (klaim.length === 0) return [];
    const batas = override?.tanggal_batas || null;
    const unitKerja = [...new Set(klaim.map(row => row.unitKerjaKunci))];
    const perKunci = new Map(klaim.map(row =>
        [kunciRealisasi(row.unitKerjaKunci, row.kodeMak, row.kodeAkun), row]));

    // Same cutoff the tree uses: without it the panel lists pengajuan from before the
    // override whose amounts are no longer counted anywhere.
    const rows = await sql`
        SELECT unit_kerja_kunci, kode_mak, kode_akun, trans_id, alur, nama, nomor_spp,
               COALESCE(SUM(nominal) FILTER (WHERE sudah_sp2d), 0)     AS realisasi,
               COALESCE(SUM(nominal) FILTER (WHERE NOT sudah_sp2d), 0) AS komitmen
        FROM anggaran_realisasi_baris
        WHERE tahun = ${tahun} AND unit_kerja_kunci IN ${sql(unitKerja)}
              AND (${batas}::text IS NULL OR NOT sudah_sp2d OR tanggal = '' OR tanggal > ${batas})
        GROUP BY unit_kerja_kunci, kode_mak, kode_akun, trans_id, alur, nama, nomor_spp`;

    const rinci = [];
    const terpakai = new Set();
    for (const row of rows) {
        const kunci = kunciRealisasi(row.unit_kerja_kunci, row.kode_mak, row.kode_akun);
        const induk = perKunci.get(kunci);
        if (!induk) continue;
        terpakai.add(kunci);
        rinci.push({
            unitKerja: induk.unitKerja, kodeMak: row.kode_mak, kodeAkun: row.kode_akun,
            pemilik: induk.pemilik, transId: row.trans_id, alur: row.alur,
            nama: row.nama, nomorSpp: row.nomor_spp,
            terpakai: Number(row.realisasi) + Number(row.komitmen),
        });
    }
    // A claim carried by the uploaded baseline has no line item to name, so it would vanish
    // from the panel while the tree still counted it. Listed as what it is instead.
    for (const [kunci, row] of perKunci) {
        if (terpakai.has(kunci)) continue;
        rinci.push({
            unitKerja: row.unitKerja, kodeMak: row.kodeMak, kodeAkun: row.kodeAkun,
            pemilik: row.pemilik, transId: "", alur: "awal", nama: "", nomorSpp: "",
            terpakai: row.komitmen + row.realisasi,
        });
    }
    return rinci.sort((a, b) => b.terpakai - a.terpakai);
}

async function bacaSinkronRealisasi(tahun, db = sql) {
    const [row] = await db`
        SELECT disegarkan_pada, baris_sumber, dilewati, durasi_ms, detail_versi, detail_peringatan
        FROM anggaran_realisasi_sinkron WHERE tahun = ${tahun}`;
    return row || null;
}

// Correctness rests on this, not on invalidation: status alone is written from three
// separate routes, and a list that long rots the first time a fourth is added.
const realisasiSegar = (sinkron) =>
    sinkron?.detail_versi === SPM_DETAIL_VERSION && sinkron.disegarkan_pada
    && Date.now() - new Date(sinkron.disegarkan_pada).getTime() <= REALISASI_TTL_MS;

// Marks the year for a rebuild on the next read. A convenience so a bendahara sees their
// own submission at once, never the mechanism that keeps the numbers right.
async function tandaiRealisasiUsang(tahun) {
    if (!tahun) return;
    try {
        await kunciRealisasiTahun(sql, tahun, async trx => {
            await trx`UPDATE anggaran_realisasi_sinkron SET disegarkan_pada = NULL
                WHERE tahun = ${tahun} AND disegarkan_pada IS NOT NULL`;
        });
    } catch (error) {
        if (error.code !== UNDEFINED_TABLE) console.error("Gagal menandai realisasi usang:", error);
    }
}

// Spending that matches no akun in the active revisi has four different causes needing four
// different answers, and only one of them is a faulty claim. A MAK found under another unit
// kerja is not by itself a violation - codes like "...994.001" plausibly sit under every unit
// with their own pagu - so what makes it one is being absent from the submitting unit.
const SEBAB_COCOK = "cocok";
const SEBAB_AKUN_BARU = "akun-belum-dirinci";
const SEBAB_UNIT_LAIN = "klaim-unit-lain";
const SEBAB_MAK_HILANG = "mak-tidak-ada";
const SEBAB_UNIT_ASING = "unit-tidak-dikenal";

// Every MAK in the year indexed twice: by normalised code to the units holding it, so an
// unmatched code can be told apart from one that simply belongs to somebody else, and by
// "unit|code" to the node, so classifying a row never re-normalises the whole tree.
function indeksMak(units) {
    const pemilik = new Map();
    const node = new Map();
    for (const [namaKunci, unit] of units) {
        for (const item of unit.mak.values()) {
            const kode = normalisasiKodeMak(item.kode).kodeMak;
            if (!pemilik.has(kode)) pemilik.set(kode, []);
            pemilik.get(kode).push({ kunci: namaKunci, nama: unit.nama });
            node.set(`${namaKunci}|${kode}`, item);
        }
    }
    return { pemilik, node };
}

// Takes the UNFILTERED tree: deciding that a MAK belongs to nobody means looking in every
// unit, so scoping to one satker before this runs would report a unit's own MAK as missing.
function klasifikasiBelanja(units, agregat) {
    const { pemilik, node } = indeksMak(units);
    const hasil = new Map();
    for (const row of agregat) {
        const unit = units.get(row.unitKerjaKunci);
        const mak = node.get(`${row.unitKerjaKunci}|${row.kodeMak}`);
        const punya = pemilik.get(row.kodeMak) || [];
        const cocokAkun = (item) => row.kodeAkun === "" || item.akun.has(row.kodeAkun);

        let sebab = null;
        let dibebankanKe = row.unitKerjaKunci;
        if (!unit) {
            sebab = SEBAB_UNIT_ASING;
            dibebankanKe = null;
        } else if (!mak) {
            sebab = punya.length > 0 ? SEBAB_UNIT_LAIN : SEBAB_MAK_HILANG;
            // A claim draws down the MAK's real ceiling, so it is charged to the unit that
            // owns it. Only when exactly one does: two units holding the same code cannot be
            // told apart, and charging the wrong one is worse than charging neither - the
            // same rule matchMirrorAntrianRow follows.
            const satuPemilik = sebab === SEBAB_UNIT_LAIN && punya.length === 1 ? punya[0] : null;
            const makPemilik = satuPemilik && node.get(`${satuPemilik.kunci}|${row.kodeMak}`);
            dibebankanKe = makPemilik && cocokAkun(makPemilik) ? satuPemilik.kunci : null;
        } else if (!cocokAkun(mak)) {
            // Shown under its MAK but counted nowhere: the DIPA has not said this akun exists
            sebab = SEBAB_AKUN_BARU;
            dibebankanKe = null;
        }

        hasil.set(kunciRealisasi(row.unitKerjaKunci, row.kodeMak, row.kodeAkun), {
            ...row, sebab, dibebankanKe,
            // Nothing but the uploaded baseline sits behind this, so there is no pengajuan to
            // go and fix - it is pre-cutoff history the admin already signed off on
            hanyaAwal: (row.dariAwal || 0) > 0 && row.komitmen + row.realisasi === row.dariAwal,
            pemilik: punya.map(item => item.nama),
            unitKerja: unit?.nama || row.unitKerjaKunci,
        });
    }
    return hasil;
}

// Map tree + spending -> the nested JSON the screen renders. Pagu is stored at each
// level; Sisa subtracts recognized realization, with Outstanding shown separately.
const rincianBelanja = (realisasi = 0, outstanding = 0) => ({realisasi, outstanding, terpakai: realisasi + outstanding});
const totalBelanja = rows => rows.reduce((sum, row) => rincianBelanja(
    sum.realisasi + row.realisasi, sum.outstanding + (row.outstanding ?? row.komitmen ?? 0),
), rincianBelanja());

function susunTampilan(units, belanja) {
    // What each (unit, mak, akun) slot is actually charged: its own spending, plus any
    // single-owner claim another unit made against it. Rows charged to nobody - an akun the
    // DIPA has not detailed, an unknown MAK, an ambiguous claim - never reach this map.
    const beban = new Map();
    const akunBaruPerMak = new Map();
    const klaimPerUnit = new Map();
    const diklaimPerMak = new Map();
    for (const row of belanja.values()) {
        if (row.dibebankanKe) {
            const kunci = kunciRealisasi(row.dibebankanKe, row.kodeMak, row.kodeAkun);
            const sebelumnya = beban.get(kunci) || rincianBelanja();
            beban.set(kunci, rincianBelanja(sebelumnya.realisasi + row.realisasi, sebelumnya.outstanding + row.komitmen));
        }
        if (row.hanyaAwal) continue;
        if (row.sebab === SEBAB_AKUN_BARU) {
            const kunci = `${row.unitKerjaKunci}|${row.kodeMak}`;
            if (!akunBaruPerMak.has(kunci)) akunBaruPerMak.set(kunci, []);
            akunBaruPerMak.get(kunci).push(row);
        } else if (row.sebab === SEBAB_UNIT_LAIN) {
            if (!klaimPerUnit.has(row.unitKerjaKunci)) klaimPerUnit.set(row.unitKerjaKunci, new Map());
            const perMak = klaimPerUnit.get(row.unitKerjaKunci);
            if (!perMak.has(row.kodeMak)) perMak.set(row.kodeMak, { pemilik: row.pemilik, baris: [] });
            perMak.get(row.kodeMak).baris.push(row);
            if (row.dibebankanKe) {
                const kunci = `${row.dibebankanKe}|${row.kodeMak}`;
                if (!diklaimPerMak.has(kunci)) diklaimPerMak.set(kunci, new Set());
                diklaimPerMak.get(kunci).add(row.unitKerja);
            }
        }
    }
    const ambil = (unit, kodeMak, kodeAkun) => beban.get(kunciRealisasi(unit, kodeMak, kodeAkun)) || rincianBelanja();

    // A claimed MAK has no row in the claiming unit's tree - it is somebody else's - so it is
    // rebuilt here with no pagu at any level and kept out of that unit's roll-up: the amount
    // is charged to the owner instead, and counting it twice would overstate the year.
    const makDiklaim = (namaKunci) => [...(klaimPerUnit.get(namaKunci) || new Map()).entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([kode, { pemilik, baris }]) => ({
            kode, uraian: "", pagu: null, sisa: null,
            luarPagu: true, pemilik, akunTakDirinci: 0,
            ...totalBelanja(baris),
            akun: baris.filter(row => row.kodeAkun !== "")
                .sort((a, b) => a.kodeAkun.localeCompare(b.kodeAkun))
                .map(row => ({
                    kode: row.kodeAkun, pagu: null, sisa: null, luarPagu: true,
                    ...rincianBelanja(row.realisasi, row.komitmen),
                })),
        }));

    const anggaran = [...units.entries()]
        .sort(([, a], [, b]) => a.nama.localeCompare(b.nama))
        .map(([namaKunci, unit]) => {
            const mak = [...unit.mak.values()]
                .sort((a, b) => a.kode.localeCompare(b.kode))
                .map(item => {
                    // anggaran_mak stores the code exactly as the Excel spelled it, so it is
                    // normalised here to meet the sheet keys rather than on the way in.
                    const kodeMak = normalisasiKodeMak(item.kode).kodeMak;
                    const akun = [...item.akun.values()].sort((a, b) => a.kode.localeCompare(b.kode))
                        .map(a => {
                            const nilai = ambil(namaKunci, kodeMak, a.kode);
                            return { kode: a.kode, pagu: a.pagu, ...nilai, sisa: a.pagu - nilai.realisasi };
                        });
                    // Shown so the gap is visible, never added to terpakai: the DIPA has not
                    // said this akun exists, so there is nothing here it may draw down.
                    for (const row of akunBaruPerMak.get(`${namaKunci}|${kodeMak}`) || []) {
                        akun.push({
                            kode: row.kodeAkun, pagu: null, sisa: null, takDirinci: true,
                            ...rincianBelanja(row.realisasi, row.komitmen),
                        });
                    }
                    const nilai = totalBelanja([ambil(namaKunci, kodeMak, ""), ...akun.filter(a => !a.takDirinci)]);
                    return {
                        kode: item.kode, uraian: item.uraian, pagu: item.pagu,
                        akunTakDirinci: akun.filter(a => a.takDirinci).length,
                        diklaimOleh: [...(diklaimPerMak.get(`${namaKunci}|${kodeMak}`) || [])],
                        ...nilai, sisa: item.pagu - nilai.realisasi, akun,
                    };
                });
            const nilai = totalBelanja(mak);
            const diklaim = makDiklaim(namaKunci);
            return {
                unitKerja: unit.nama, pagu: unit.pagu,
                akunTakDirinci: mak.reduce((sum, m) => sum + m.akunTakDirinci, 0),
                makDiklaimOlehLain: mak.filter(m => m.diklaimOleh.length > 0).length,
                ...nilai, sisa: unit.pagu - nilai.realisasi,
                klaimUnitLain: diklaim.reduce((sum, m) => sum + m.terpakai, 0),
                makDiklaim: diklaim.length,
                akunDiklaim: diklaim.reduce((sum, m) => sum + m.akun.length, 0),
                mak: [...mak, ...diklaim],
            };
        });

    const berat = (row) => row.komitmen + row.realisasi;
    const bermasalah = [...belanja.values()].filter(row => row.sebab);
    const panel = bermasalah.filter(row => !row.hanyaAwal)
        .sort((a, b) => berat(b) - berat(a))
        .map(row => ({ ...row, terpakai: berat(row) }));
    return {
        anggaran,
        klaimUnitLain: panel.filter(row => row.sebab === SEBAB_UNIT_LAIN),
        tidakDikenal: panel.filter(row => row.sebab === SEBAB_MAK_HILANG || row.sebab === SEBAB_UNIT_ASING),
        // Reported once on the upload card rather than dropped: it is still money, it just has
        // no pengajuan behind it and nothing on the tree it can be attributed to.
        awalTakCocok: bermasalah.reduce((sum, row) => sum + (row.dariAwal || 0), 0),
    };
}

const anggaranTahun = (req) => Number(getRequestYear(req));

// Migrations here are applied by hand and will lag a deploy, so a missing table says so
// instead of surfacing as a 500 - the same degradation readBatasGup does for migration 004.
const anggaranBelumSiap = (error, res) => {
    if (error.code !== UNDEFINED_TABLE) return false;
    console.error("Tabel anggaran belum ada - terapkan migrasi 005 dan 006.", error);
    res.status(500).json({ message: "Tabel anggaran belum tersedia di database." });
    return true;
};

registerAnggaranPeriod(app, {sql, yearOf: anggaranTahun, today: () => getFormattedDate().fullDateFormat,
    readActive: bacaRevisiAktif, readTree: bacaPohonRevisi, readOverride: bacaOverrideRealisasi,
    readSync: bacaSinkronRealisasi, classify: klasifikasiBelanja, renderTree: susunTampilan,
    normalizeMak: value => normalisasiKodeMak(value).kodeMak,
    refresh: async req => {
        const tahun = anggaranTahun(req);
        const sync = await bacaSinkronRealisasi(tahun);
        if (!realisasiSegar(sync) && getSpreadsheetIdForYear(tahun, "AJUAN"))
            await segarkanSekali(tahun);
    }});

app.get("/anggaran", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });

        const revisi = await bacaRevisiAktif(tahun);
        if (!revisi) {
            return res.status(200).json({
                tahun, revisi: null, anggaran: [], klaimUnitLain: [], tidakDikenal: [], sinkron: null,
            });
        }
        const semuaUnit = await bacaPohonRevisi(revisi.id);

        // The pagu tree is worth serving on its own, so a realisasi that cannot be read or
        // rebuilt - migration 007 not applied yet, or Sheets refusing - leaves the spending
        // columns at zero instead of taking the whole screen down with it.
        let sinkron = null;
        let agregat = [];
        let override = null;
        try {
            sinkron = await bacaSinkronRealisasi(tahun);
            if (!realisasiSegar(sinkron) && getSpreadsheetIdForYear(tahun, "AJUAN")) {
                sinkron = await segarkanSekali(tahun);
            }
            override = await bacaOverrideRealisasi(tahun);
            agregat = await bacaAgregatRealisasi(tahun, override);
        } catch (error) {
            console.error("Realisasi tidak tersedia:", error);
        }

        // Classified against the whole tree before any scoping: deciding a MAK belongs to
        // nobody means looking in every unit, and a tree already cut down to one satker
        // would report that satker's own MAK as missing.
        let belanja = klasifikasiBelanja(semuaUnit, agregat);

        // Scoped the way GET /home/dashboard scopes itself: a "user" only ever sees its own
        // satker, and the identity comes from the verified JWT, never from the query string.
        let units = semuaUnit;
        if (req.viewer.role === "user") {
            const kunci = normalizeSatker(req.viewer.name);
            units = new Map([...semuaUnit].filter(([namaKunci]) => namaKunci === kunci));
            belanja = new Map([...belanja].filter(([, row]) =>
                row.unitKerjaKunci === kunci || row.dibebankanKe === kunci));
        }

        const { anggaran, klaimUnitLain, tidakDikenal, awalTakCocok } = susunTampilan(units, belanja);
        return res.status(200).json({
            tahun,
            revisi: { id: revisi.id, nomorRevisi: revisi.nomor_revisi, catatan: revisi.catatan, aktifPada: revisi.aktif_pada },
            anggaran,
            spmSnapshot: anggaranSpmSnapshot(tahun, revisi, sinkron, override),
            klaimUnitLain: await rinciKlaim(tahun, klaimUnitLain, override),
            tidakDikenal,
            sinkron: sinkron && {
                disegarkanPada: sinkron.disegarkan_pada, barisSumber: sinkron.baris_sumber,
                dilewati: sinkron.dilewati, durasiMs: sinkron.durasi_ms,
            },
            override: override && {
                tanggalBatas: override.tanggal_batas, namaBerkas: override.nama_berkas,
                dibuatOleh: override.dibuat_oleh, dibuatPada: override.dibuat_pada,
                baris: override.baris.length, takCocok: awalTakCocok,
            },
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in GET /anggaran:", error);
        return res.status(500).json({ message: "Gagal memuat anggaran." });
    }
});

app.get("/anggaran/rincian-spm", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) throw spmDetailError('Tahun tidak valid.');
        const options = parseSpmDetailQuery(req.query);
        const result = await sql.begin('isolation level repeatable read read only', async db => {
            const revisi = await bacaRevisiAktif(tahun, db);
            const sinkron = await bacaSinkronRealisasi(tahun, db);
            const override = await bacaOverrideRealisasi(tahun, db);
            const snapshot = anggaranSpmSnapshot(tahun, revisi, sinkron, override);
            if (!snapshot || snapshot !== req.query.snapshot) {
                throw spmDetailError('Data anggaran berubah atau rincian belum siap. Muat ulang Anggaran untuk melihat rincian yang sesuai.', 409);
            }
            const units = await bacaPohonRevisi(revisi.id, db);
            const agregat = await bacaAgregatRealisasi(tahun, override, db);
            const belanja = klasifikasiBelanja(units, agregat);
            const {anggaran} = susunTampilan(units, belanja);
            const scope = pilihLingkupSpm({anggaran, belanja, viewer: req.viewer,
                unitKerja: req.query.unitKerja, kodeMak: normalisasiKodeMak(req.query.kodeMak || '').kodeMak,
                kodeAkun: options.kodeAkun, normalizeMak: value => normalisasiKodeMak(value).kodeMak});
            const detail = await bacaRincianSpm(db, {...options, tahun, keys: scope.keys,
                cutoff: override?.tanggal_batas || null});
            return {...detail, snapshot, scope: {unitKerja: scope.unitKerja, kodeMak: scope.kodeMak,
                kodeAkun: scope.kodeAkun, mode: scope.mode}, totals: scope.totals,
            warnings: sinkron.detail_peringatan || {}, disegarkanPada: sinkron.disegarkan_pada,
            rows: detail.rows.map(row => ({...row,
                unitKerjaPengaju: units.get(row.unit_kerja_kunci)?.nama || row.unit_kerja_kunci,
                key: `${tahun}|${row.alur}|${row.trans_id}|${row.unit_kerja_kunci}`}))};
        });
        return res.status(200).json(result);
    } catch (error) {
        if (!error.statusCode) console.error('Error in GET /anggaran/rincian-spm:', error);
        return res.status(error.statusCode || 500).json({message: error.statusCode ? error.message : 'Gagal memuat rincian SPM.'});
    }
});

app.get("/anggaran/revisi", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        const rows = await sql`
            SELECT id, nomor_revisi, catatan, status, nama_berkas, dibuat_oleh, dibuat_pada, aktif_pada
            FROM anggaran_revisi WHERE tahun = ${tahun}
            ORDER BY status = 'draf' DESC, nomor_revisi DESC NULLS FIRST, dibuat_pada DESC`;
        return res.status(200).json({
            tahun,
            revisi: rows.map(row => ({
                id: row.id, nomorRevisi: row.nomor_revisi, catatan: row.catatan, status: row.status,
                namaBerkas: row.nama_berkas, dibuatOleh: row.dibuat_oleh, dibuatPada: row.dibuat_pada,
                aktifPada: row.aktif_pada,
            })),
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in GET /anggaran/revisi:", error);
        return res.status(500).json({ message: "Gagal memuat daftar revisi." });
    }
});

// Preview. The parsed file is persisted straight away as a revisi with status 'draf' rather
// than cached behind a token: what the admin approves is then literally the rows that get
// activated, activation is a single status flip, and a restart in between loses nothing.
app.post("/anggaran/unggah", handleAnggaranUpload, async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        if (!req.file) return res.status(400).json({ message: "Berkas belum dipilih." });
        const mode = ANGGARAN_MODE.includes(req.body?.mode) ? req.body.mode : MODE_PER_UNIT;

        const unitDikenal = await bacaUnitDikenal();
        if (unitDikenal.size === 0) {
            return res.status(500).json({ message: "Daftar unit kerja kosong - terapkan migrasi 005." });
        }

        let baris;
        try {
            baris = await bacaBarisExcel(req.file.buffer);
        } catch (error) {
            console.error("Gagal membaca berkas anggaran:", error);
            return res.status(400).json({ message: "Berkas tidak dapat dibaca sebagai .xlsx." });
        }

        const { units: dariExcel, masalah, peringatan } = susunPohonDariExcel(baris, unitDikenal);
        // Returned before the sums are checked: a row whose pagu did not parse counts as 0,
        // and checking totals against that reports a second, invented ceiling breach on top
        // of the real error. Nothing is written either way, so there is no draft to clean up.
        if (masalah.length > 0) {
            return res.status(400).json({ message: "Berkas belum dapat diproses.", masalah, peringatan });
        }
        if (dariExcel.size === 0) {
            return res.status(400).json({ message: "Berkas tidak memuat satu pun baris anggaran." });
        }

        const revisiLama = await bacaRevisiAktif(tahun);
        const pohonLama = await bacaPohonRevisi(revisiLama?.id);
        const pohonBaru = gabungPohon(pohonLama, dariExcel, mode);

        // Checked on the merged result, because in tambahan mode the file on its own carries
        // blank parents and would look like it busts a ceiling of zero every time
        periksaJumlahAnak(pohonBaru, masalah, peringatan, new Set(dariExcel.keys()));
        if (masalah.length > 0) {
            return res.status(400).json({ message: "Berkas belum dapat diproses.", masalah, peringatan });
        }

        const { perubahan, ringkasan } = hitungSelisih(pohonLama, pohonBaru);

        const draf = await sql.begin(async trx => {
            const [revisi] = await trx`
                INSERT INTO anggaran_revisi (tahun, status, nama_berkas, catatan, dibuat_oleh)
                VALUES (${tahun}, 'draf', ${req.file.originalname || ""}, ${trimmed(req.body?.catatan)}, ${req.viewer.name})
                RETURNING id, dibuat_pada`;
            await tulisPohonRevisi(trx, revisi.id, pohonBaru);
            return revisi;
        });

        return res.status(200).json({
            revisiId: draf.id,
            tahun,
            namaBerkas: req.file.originalname || "",
            mode,
            ringkasan: { ...ringkasan, unitDisentuh: dariExcel.size },
            perubahan,
            masalah: [],
            peringatan,
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in POST /anggaran/unggah:", error);
        return res.status(500).json({ message: "Gagal memproses berkas anggaran." });
    }
});

// Activation. In one transaction because the three writes are only correct together: a
// half applied flip would leave two active revisi for the year and double every pagu.
// The partial unique index anggaran_revisi_satu_aktif is the backstop if it ever does.
app.post("/anggaran/unggah/terapkan", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        const revisiId = parseInt(req.body?.revisiId, 10);
        if (!Number.isInteger(revisiId)) return res.status(400).json({ message: "Revisi tidak valid." });

        const hasil = await sql.begin(async trx => {
            // Two drafts of the same year applied at once would lock different rows and so
            // would not block each other, then both compute the same nomor_revisi. The
            // unique constraints would reject the loser, but as a 500 rather than a queue -
            // an advisory lock on the year serialises the whole activation instead.
            await trx`SELECT pg_advisory_xact_lock(${tahun})`;
            const [draf] = await trx`
                SELECT id, tahun, status FROM anggaran_revisi
                WHERE id = ${revisiId} FOR UPDATE`;
            if (!draf) return { gagal: "Revisi tidak ditemukan." };
            if (draf.tahun !== tahun) return { gagal: "Revisi berasal dari tahun yang berbeda." };
            if (draf.status !== "draf") return { gagal: "Revisi ini sudah diterapkan atau sudah tidak berlaku." };

            // Assigned here rather than at upload, so two admins previewing at once cannot
            // both have claimed revisi 3 before either of them applied
            const [{ berikutnya }] = await trx`
                SELECT COALESCE(MAX(nomor_revisi) + 1, 0) AS berikutnya
                FROM anggaran_revisi WHERE tahun = ${tahun} AND nomor_revisi IS NOT NULL`;

            await trx`UPDATE anggaran_revisi SET status = 'lama' WHERE tahun = ${tahun} AND status = 'aktif'`;
            const [aktif] = await trx`
                UPDATE anggaran_revisi
                SET status = 'aktif', nomor_revisi = ${berikutnya}, aktif_pada = NOW()
                WHERE id = ${revisiId}
                RETURNING id, nomor_revisi, aktif_pada`;
            return { aktif };
        });

        if (hasil.gagal) return res.status(409).json({ message: hasil.gagal });
        return res.status(200).json({
            tahun,
            revisiId: hasil.aktif.id,
            nomorRevisi: hasil.aktif.nomor_revisi,
            aktifPada: hasil.aktif.aktif_pada,
            message: `Revisi ${hasil.aktif.nomor_revisi} berhasil diterapkan.`,
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in POST /anggaran/unggah/terapkan:", error);
        return res.status(500).json({ message: "Gagal menerapkan revisi anggaran." });
    }
});

// Discarding a preview. Only ever a draft: an applied revisi is history and stays.
// The revisi row is the only delete - the tree below it goes by ON DELETE CASCADE.
app.delete("/anggaran/unggah", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        const revisiId = parseInt(req.query.revisiId, 10);
        if (!Number.isInteger(revisiId)) return res.status(400).json({ message: "Revisi tidak valid." });
        const dihapus = await sql`DELETE FROM anggaran_revisi
            WHERE id = ${revisiId} AND tahun = ${tahun} AND status = 'draf' RETURNING id`;
        if (dihapus.length === 0) {
            return res.status(409).json({ message: "Draf tidak ditemukan atau sudah diterapkan." });
        }
        return res.status(200).json({ revisiId, message: "Draf dibatalkan." });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in DELETE /anggaran/unggah:", error);
        return res.status(500).json({ message: "Gagal membatalkan draf." });
    }
});

app.post("/anggaran/realisasi/segarkan", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!requireSpreadsheetId(req, res, "AJUAN")) return;
        const sinkron = await segarkanSekali(tahun, true);
        return res.status(200).json({
            tahun,
            sinkron: sinkron && {
                disegarkanPada: sinkron.disegarkan_pada, barisSumber: sinkron.baris_sumber,
                dilewati: sinkron.dilewati, durasiMs: sinkron.durasi_ms,
            },
            message: "Realisasi disegarkan.",
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in POST /anggaran/realisasi/segarkan:", error);
        return res.status(500).json({ message: "Gagal menyegarkan realisasi." });
    }
});

// The baseline already booked before Poriku started recording. Same Excel template as
// Unggah Anggaran and the same three merge modes, because an admin uploading one unit's
// figures must not blank the other seventeen; the pagu columns are read as realisasi.
app.post("/anggaran/realisasi/override", handleAnggaranUpload, async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        if (!req.file) return res.status(400).json({ message: "Berkas belum dipilih." });
        const tanggalBatas = trimmed(req.body?.tanggalBatas);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(tanggalBatas)) {
            return res.status(400).json({ message: "Tanggal batas wajib diisi (YYYY-MM-DD)." });
        }
        if (Number(tanggalBatas.slice(0, 4)) !== tahun) {
            return res.status(400).json({ message: `Tanggal batas harus di dalam tahun ${tahun}.` });
        }
        const mode = ANGGARAN_MODE.includes(req.body?.mode) ? req.body.mode : MODE_PER_UNIT;

        const unitDikenal = await bacaUnitDikenal();
        if (unitDikenal.size === 0) {
            return res.status(500).json({ message: "Daftar unit kerja kosong - terapkan migrasi 005." });
        }

        let baris;
        try {
            baris = await bacaBarisExcel(req.file.buffer);
        } catch (error) {
            console.error("Gagal membaca berkas realisasi awal:", error);
            return res.status(400).json({ message: "Berkas tidak dapat dibaca sebagai .xlsx." });
        }

        const { units: dariExcel, masalah, peringatan } = susunPohonDariExcel(baris, unitDikenal);
        if (masalah.length > 0) {
            return res.status(400).json({ message: "Berkas belum dapat diproses.", masalah, peringatan });
        }
        if (dariExcel.size === 0) {
            return res.status(400).json({ message: "Berkas tidak memuat satu pun baris realisasi." });
        }

        const lama = await bacaOverrideRealisasi(tahun);
        const pohonLama = pohonDariOverride(lama, unitDikenal);
        const pohonBaru = gabungPohon(pohonLama, dariExcel, mode);
        periksaJumlahAnak(pohonBaru, masalah, peringatan, new Set(dariExcel.keys()));
        if (masalah.length > 0) {
            return res.status(400).json({ message: "Berkas belum dapat diproses.", masalah, peringatan });
        }

        const rows = ratakanOverride(tahun, pohonBaru);
        await sql.begin(async trx => {
            await trx`SELECT pg_advisory_xact_lock(${REALISASI_LOCK}, ${tahun})`;
            await trx`DELETE FROM anggaran_realisasi_awal WHERE tahun = ${tahun}`;
            for (let i = 0; i < rows.length; i += 1000) {
                await trx`INSERT INTO anggaran_realisasi_awal ${trx(rows.slice(i, i + 1000),
                    "tahun", "unit_kerja_kunci", "kode_mak", "kode_akun", "nominal")}`;
            }
            await trx`
                INSERT INTO anggaran_realisasi_awal_meta (tahun, tanggal_batas, nama_berkas, dibuat_oleh)
                VALUES (${tahun}, ${tanggalBatas}, ${req.file.originalname || ""}, ${req.viewer.name || ""})
                ON CONFLICT (tahun) DO UPDATE SET tanggal_batas = ${tanggalBatas},
                    nama_berkas = ${req.file.originalname || ""}, dibuat_oleh = ${req.viewer.name || ""},
                    dibuat_pada = NOW()`;
        });

        return res.status(200).json({
            tahun, tanggalBatas, mode, baris: rows.length, peringatan,
            message: `Realisasi awal sampai ${tanggalBatas} disimpan.`,
        });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in POST /anggaran/realisasi/override:", error);
        return res.status(500).json({ message: "Gagal menyimpan realisasi awal." });
    }
});

app.delete("/anggaran/realisasi/override", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        await sql.begin(async trx => {
            await trx`DELETE FROM anggaran_realisasi_awal WHERE tahun = ${tahun}`;
            await trx`DELETE FROM anggaran_realisasi_awal_meta WHERE tahun = ${tahun}`;
        });
        return res.status(200).json({ tahun, message: "Realisasi awal dihapus." });
    } catch (error) {
        if (anggaranBelumSiap(error, res)) return;
        console.error("Error in DELETE /anggaran/realisasi/override:", error);
        return res.status(500).json({ message: "Gagal menghapus realisasi awal." });
    }
});

// --- Kelola KKP: Standar Biaya Masukan ----------------------------------------
// The SBM reference the two kalkulator on Kelola KKP look up: airfare per Kota Asal/Kota
// Tujuan pair, and hotel tariff per Provinsi across four golongan. In Postgres because the
// calculators price a whole itinerary as it is typed, and a Sheets read per lookup would
// hit the rate limiter long before the screen felt usable.
//
// Both tables arrive in one .xlsx as two sheets, matched by POSITION: read-excel-file 9.x
// hands back every sheet, but the tab name is whatever the admin's Excel called it.
//
// The upload is previewed before it takes effect, so the parsed file is persisted straight
// away as a 'draf' and Terapkan is a single status flip - what the admin approved is
// literally what activates. Unlike anggaran there is no revisi history and no merge modes:
// SBM is reissued whole each year rather than edited incrementally, so Terapkan drops the
// year's previous unggahan outright.
//
// The year is the one apiClient injects into every request, read by anggaranTahun above.

const SBM_JUDUL_TIKET = ["Kota Asal", "Kota Tujuan", "Bisnis", "Ekonomi"];
const SBM_JUDUL_HOTEL = [
    "Provinsi", "Eselon I", "Eselon II", "Eselon III/Golongan IV", "Eselon IV/Golongan III/II/I",
];
const SBM_JUDUL_UANG_HARIAN = ["Provinsi", "Luar Kota", "Dalam Kota Lebih Dari 8 Jam", "Diklat"];
const SBM_JUDUL_TRANSPORTASI = ["Provinsi", "Besaran"];

// Column order in sbm_hotel. The four are fixed by the SBM regulation - a fifth golongan
// would be a new regulation, and a migration either way. The same holds for the three
// jenis of uang harian below.
const SBM_GOLONGAN = ["eselon_1", "eselon_2", "eselon_3", "eselon_4"];
const SBM_JENIS_HARIAN = ["luar_kota", "dalam_kota", "diklat"];
const SBM_KOLOM_TRANSPORTASI = ["besaran"];

// The sheets the template carries, in the order the parser matches them by
const SBM_JUMLAH_SHEET = 4;

const sbmBelumSiap = (error, res) => {
    if (error.code !== UNDEFINED_TABLE) return false;
    console.error("Tabel SBM belum ada - terapkan migrasi 009 dan 010.", error);
    res.status(500).json({ message: "Tabel SBM belum tersedia di database." });
    return true;
};

// bacaBarisExcel takes the first sheet only; the SBM template needs both, in order
async function bacaSheetExcel(buffer) {
    const hasil = await readXlsxFile(buffer);
    if (!Array.isArray(hasil)) return [];
    return hasil.map(item => Array.isArray(item?.data) ? item.data : (Array.isArray(item) ? item : []));
}

function sbmJudulCocok(baris, judul, sheet, masalah) {
    const kepala = (baris[0] || []).map(sel => trimmed(sel).toLowerCase());
    if (kepala[0] === judul[0].toLowerCase()) return true;
    masalah.push({ baris: 1, pesan: `${sheet}: baris pertama harus berisi judul kolom, dimulai "${judul[0]}".` });
    return false;
}

// A repeated key that disagrees with itself is a mistake in the file, never a last-one-wins:
// two fares for one rute would have the calculator quoting whichever row was read last.
// An identical repeat is harmless and stays silent.
function sbmTambah(peta, kunci, baru, nominal, sheet, label, nomorBaris, masalah) {
    const lama = peta.get(kunci);
    if (!lama) { peta.set(kunci, baru); return; }
    if (nominal.some(field => lama[field] !== baru[field])) {
        masalah.push({ baris: nomorBaris, pesan: `${sheet}: ${label} muncul lebih dari sekali dengan nominal berbeda.` });
    }
}

// One row per rute. A city repeats across rows by design - the key is the ordered pair,
// so Jakarta-Surabaya and Surabaya-Jakarta are two rute that may well be priced apart.
function susunTiketDariExcel(baris, masalah) {
    const sheet = "Sheet 1 (Tiket Pesawat)";
    const peta = new Map();
    if (!sbmJudulCocok(baris, SBM_JUDUL_TIKET, sheet, masalah)) return peta;

    baris.slice(1).forEach((row, index) => {
        const nomorBaris = index + 2;
        const asal = trimmed(row?.[0]);
        const tujuan = trimmed(row?.[1]);
        // A range read trails blank rows; one with nothing in it at all is not an error
        if (asal === "" && tujuan === "") return;
        if (asal === "" || tujuan === "") {
            masalah.push({ baris: nomorBaris, pesan: `${sheet}: Kota Asal dan Kota Tujuan harus terisi keduanya.` });
            return;
        }
        const asalKunci = normalizeSatker(asal);
        const tujuanKunci = normalizeSatker(tujuan);
        if (asalKunci === tujuanKunci) {
            masalah.push({ baris: nomorBaris, pesan: `${sheet}: Kota Asal dan Kota Tujuan sama ("${asal}").` });
            return;
        }
        sbmTambah(peta, `${asalKunci}>${tujuanKunci}`, {
            kota_asal: asal, kota_asal_kunci: asalKunci,
            kota_tujuan: tujuan, kota_tujuan_kunci: tujuanKunci,
            bisnis: paguDariSel(row?.[2], `${sheet}: Bisnis`, nomorBaris, masalah),
            ekonomi: paguDariSel(row?.[3], `${sheet}: Ekonomi`, nomorBaris, masalah),
        }, ["bisnis", "ekonomi"], sheet, `Rute ${asal} - ${tujuan}`, nomorBaris, masalah);
    });
    return peta;
}

// Tarif Hotel, Uang Harian and Transportasi are all "Provinsi plus N nominal columns", so
// one parser serves the three; only the header and the column names differ. Keyed on the
// normalised name, so a province spelled two ways is one row rather than two dropdown
// entries the calculator would price differently.
function susunProvinsiDariExcel(baris, judul, kolom, sheet, masalah) {
    const peta = new Map();
    if (!sbmJudulCocok(baris, judul, sheet, masalah)) return peta;

    baris.slice(1).forEach((row, index) => {
        const nomorBaris = index + 2;
        const provinsi = trimmed(row?.[0]);
        if (provinsi === "") return;
        const provinsiKunci = normalizeSatker(provinsi);
        const tarif = {};
        kolom.forEach((nama, urutan) => {
            tarif[nama] = paguDariSel(row?.[urutan + 1], `${sheet}: ${judul[urutan + 1]}`, nomorBaris, masalah);
        });
        sbmTambah(peta, provinsiKunci, { provinsi, provinsi_kunci: provinsiKunci, ...tarif },
            kolom, sheet, `Provinsi ${provinsi}`, nomorBaris, masalah);
    });
    return peta;
}

const bentukTiket = (row) => ({
    kotaAsal: row.kota_asal, kotaTujuan: row.kota_tujuan,
    tarif: { bisnis: angkaPagu(row.bisnis), ekonomi: angkaPagu(row.ekonomi) },
});
// Keyed rather than positional so the dropdown's own value indexes the tariff directly and
// a column added to the display order cannot silently re-point every price
const bentukHotel = (row) => ({
    provinsi: row.provinsi,
    tarif: Object.fromEntries(SBM_GOLONGAN.map(kolom => [kolom, angkaPagu(row[kolom])])),
});
const bentukUangHarian = (row) => ({
    provinsi: row.provinsi,
    tarif: Object.fromEntries(SBM_JENIS_HARIAN.map(kolom => [kolom, angkaPagu(row[kolom])])),
});
// Priced per orang per kali, so a single figure rather than a keyed tarif
const bentukTransportasi = (row) => ({ provinsi: row.provinsi, besaran: angkaPagu(row.besaran) });

async function bacaSbmAktif(tahun) {
    const [aktif] = await sql`
        SELECT id, nama_berkas, dibuat_oleh, aktif_pada
        FROM sbm_unggahan WHERE tahun = ${tahun} AND status = 'aktif'`;
    if (!aktif) return null;
    const [tiket, hotel, uangHarian, transportasi] = await Promise.all([
        sql`SELECT kota_asal, kota_tujuan, bisnis, ekonomi FROM sbm_tiket
            WHERE unggahan_id = ${aktif.id} ORDER BY kota_asal, kota_tujuan`,
        sql`SELECT provinsi, eselon_1, eselon_2, eselon_3, eselon_4 FROM sbm_hotel
            WHERE unggahan_id = ${aktif.id} ORDER BY provinsi`,
        sql`SELECT provinsi, luar_kota, dalam_kota, diklat FROM sbm_uang_harian
            WHERE unggahan_id = ${aktif.id} ORDER BY provinsi`,
        sql`SELECT provinsi, besaran FROM sbm_transportasi
            WHERE unggahan_id = ${aktif.id} ORDER BY provinsi`,
    ]);
    return {
        aktif,
        tiket: tiket.map(bentukTiket),
        hotel: hotel.map(bentukHotel),
        uangHarian: uangHarian.map(bentukUangHarian),
        transportasi: transportasi.map(bentukTransportasi),
    };
}

app.get("/kkp/sbm", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });

        const data = await bacaSbmAktif(tahun);
        if (!data) {
            return res.status(200).json({
                tahun, unggahan: null, tiket: [], hotel: [], uangHarian: [], transportasi: [],
            });
        }
        return res.status(200).json({
            tahun,
            unggahan: {
                namaBerkas: data.aktif.nama_berkas, dibuatOleh: data.aktif.dibuat_oleh,
                aktifPada: data.aktif.aktif_pada,
            },
            tiket: data.tiket,
            hotel: data.hotel,
            uangHarian: data.uangHarian,
            transportasi: data.transportasi,
        });
    } catch (error) {
        if (sbmBelumSiap(error, res)) return;
        console.error("Error in GET /kkp/sbm:", error);
        return res.status(500).json({ message: "Gagal memuat data SBM." });
    }
});

// Preview. Shares the anggaran multer - same field name, same .xlsx filter, same 10 MB cap.
app.post("/kkp/sbm/unggah", handleAnggaranUpload, async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        if (!req.file) return res.status(400).json({ message: "Berkas belum dipilih." });

        let sheets;
        try {
            sheets = await bacaSheetExcel(req.file.buffer);
        } catch (error) {
            console.error("Gagal membaca berkas SBM:", error);
            return res.status(400).json({ message: "Berkas tidak dapat dibaca sebagai .xlsx." });
        }
        if (sheets.length < SBM_JUMLAH_SHEET) {
            return res.status(400).json({
                message: "Berkas harus memuat empat sheet, berurutan: Tiket Pesawat, Tarif Hotel, "
                    + "Uang Harian, lalu Transportasi. Gunakan Unduh Template.",
            });
        }

        const masalah = [];
        const tiket = susunTiketDariExcel(sheets[0], masalah);
        const hotel = susunProvinsiDariExcel(sheets[1], SBM_JUDUL_HOTEL, SBM_GOLONGAN,
            "Sheet 2 (Tarif Hotel)", masalah);
        const uangHarian = susunProvinsiDariExcel(sheets[2], SBM_JUDUL_UANG_HARIAN, SBM_JENIS_HARIAN,
            "Sheet 3 (Uang Harian)", masalah);
        const transportasi = susunProvinsiDariExcel(sheets[3], SBM_JUDUL_TRANSPORTASI, SBM_KOLOM_TRANSPORTASI,
            "Sheet 4 (Transportasi)", masalah);
        // Nothing is written when the file is rejected, so there is no draft to clean up
        if (masalah.length > 0) return res.status(400).json({ message: "Berkas belum dapat diproses.", masalah });
        if (tiket.size === 0 && hotel.size === 0 && uangHarian.size === 0 && transportasi.size === 0) {
            return res.status(400).json({ message: "Berkas tidak memuat satu pun baris SBM." });
        }

        const draf = await sql.begin(async trx => {
            const [unggahan] = await trx`
                INSERT INTO sbm_unggahan (tahun, status, nama_berkas, dibuat_oleh)
                VALUES (${tahun}, 'draf', ${req.file.originalname || ""}, ${req.viewer.name})
                RETURNING id`;
            if (tiket.size > 0) {
                await trx`INSERT INTO sbm_tiket ${trx([...tiket.values()].map(row => ({ unggahan_id: unggahan.id, ...row })),
                    "unggahan_id", "kota_asal", "kota_asal_kunci", "kota_tujuan", "kota_tujuan_kunci", "bisnis", "ekonomi")}`;
            }
            if (hotel.size > 0) {
                await trx`INSERT INTO sbm_hotel ${trx([...hotel.values()].map(row => ({ unggahan_id: unggahan.id, ...row })),
                    "unggahan_id", "provinsi", "provinsi_kunci", ...SBM_GOLONGAN)}`;
            }
            if (uangHarian.size > 0) {
                await trx`INSERT INTO sbm_uang_harian ${trx([...uangHarian.values()].map(row => ({ unggahan_id: unggahan.id, ...row })),
                    "unggahan_id", "provinsi", "provinsi_kunci", ...SBM_JENIS_HARIAN)}`;
            }
            if (transportasi.size > 0) {
                await trx`INSERT INTO sbm_transportasi ${trx([...transportasi.values()].map(row => ({ unggahan_id: unggahan.id, ...row })),
                    "unggahan_id", "provinsi", "provinsi_kunci", ...SBM_KOLOM_TRANSPORTASI)}`;
            }
            return unggahan;
        });

        // The parsed tables come back so the preview shows the prices themselves, not just
        // a count: a mis-shifted column is only obvious once the numbers are on screen.
        return res.status(200).json({
            unggahanId: draf.id,
            tahun,
            namaBerkas: req.file.originalname || "",
            ringkasan: {
                tiket: tiket.size, hotel: hotel.size,
                uangHarian: uangHarian.size, transportasi: transportasi.size,
            },
            tiket: [...tiket.values()].map(bentukTiket),
            hotel: [...hotel.values()].map(bentukHotel),
            uangHarian: [...uangHarian.values()].map(bentukUangHarian),
            transportasi: [...transportasi.values()].map(bentukTransportasi),
            masalah: [],
        });
    } catch (error) {
        if (sbmBelumSiap(error, res)) return;
        console.error("Error in POST /kkp/sbm/unggah:", error);
        return res.status(500).json({ message: "Gagal memproses berkas SBM." });
    }
});

app.post("/kkp/sbm/unggah/terapkan", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        if (!tahun) return res.status(400).json({ message: "Tahun tidak valid." });
        const unggahanId = parseInt(req.body?.unggahanId, 10);
        if (!Number.isInteger(unggahanId)) return res.status(400).json({ message: "Unggahan tidak valid." });

        const hasil = await sql.begin(async trx => {
            // Two admins applying at once would lock different rows and so would not block
            // each other, then both try to be the year's single active upload. The two-key
            // form keeps this out of the anggaran lock space, which uses the bigint form.
            await trx`SELECT pg_advisory_xact_lock(9, ${tahun})`;
            const [draf] = await trx`SELECT id, tahun, status FROM sbm_unggahan WHERE id = ${unggahanId} FOR UPDATE`;
            if (!draf) return { gagal: "Unggahan tidak ditemukan." };
            if (draf.tahun !== tahun) return { gagal: "Unggahan berasal dari tahun yang berbeda." };
            if (draf.status !== "draf") return { gagal: "Unggahan ini sudah diterapkan." };

            // SBM is reissued whole, so the year's previous table goes rather than being
            // kept as history; sbm_tiket and sbm_hotel follow it by ON DELETE CASCADE.
            await trx`DELETE FROM sbm_unggahan WHERE tahun = ${tahun} AND status = 'aktif'`;
            const [aktif] = await trx`
                UPDATE sbm_unggahan SET status = 'aktif', aktif_pada = NOW()
                WHERE id = ${unggahanId} RETURNING id, aktif_pada`;
            return { aktif };
        });

        if (hasil.gagal) return res.status(409).json({ message: hasil.gagal });
        return res.status(200).json({
            tahun, unggahanId: hasil.aktif.id, aktifPada: hasil.aktif.aktif_pada,
            message: "Data SBM berhasil diterapkan.",
        });
    } catch (error) {
        if (sbmBelumSiap(error, res)) return;
        console.error("Error in POST /kkp/sbm/unggah/terapkan:", error);
        return res.status(500).json({ message: "Gagal menerapkan data SBM." });
    }
});

// Discarding a preview. Only ever a draft - an applied upload is the live table.
app.delete("/kkp/sbm/unggah", async (req, res) => {
    try {
        const tahun = anggaranTahun(req);
        const unggahanId = parseInt(req.query.unggahanId, 10);
        if (!Number.isInteger(unggahanId)) return res.status(400).json({ message: "Unggahan tidak valid." });
        const dihapus = await sql`DELETE FROM sbm_unggahan
            WHERE id = ${unggahanId} AND tahun = ${tahun} AND status = 'draf' RETURNING id`;
        if (dihapus.length === 0) return res.status(409).json({ message: "Draf tidak ditemukan atau sudah diterapkan." });
        return res.status(200).json({ unggahanId, message: "Draf dibatalkan." });
    } catch (error) {
        if (sbmBelumSiap(error, res)) return;
        console.error("Error in DELETE /kkp/sbm/unggah:", error);
        return res.status(500).json({ message: "Gagal membatalkan draf." });
    }
});

// --- Pembayaran BP ------------------------------------------------------------
// Values pass through as the text the sheet shows; only the month is parsed. Column O
// is a date column holding "WITHDRAWAL" on one row, so parsing could only lose data.

const PEMBAYARAN_BP_SHEET_PREFIX = "PEMBAYARAN BP";
const PEMBAYARAN_BP_FIRST_ROW = 5;   // row 4 is the header, rows 1-3 are the title block
const PEMBAYARAN_BP_RANGE = "B5:U";  // read starts at B, so index 0 below is column B

// index is the offset from column B. I, J, L, R and T fall inside the read but are
// deliberately not returned.
const PEMBAYARAN_BP_COLUMNS = [
    { index: 0,  key: "no",                     label: "No" },                          // B
    { index: 1,  key: "tanggalSp2d",            label: "Tanggal SP2D" },                // C, dd-mm-yyyy, drives the month filter
    { index: 2,  key: "nomorSpm",               label: "Nomor SPM" },                   // D, zero padded, stays text
    { index: 3,  key: "jenis",                  label: "Jenis" },                       // E
    { index: 4,  key: "va",                     label: "VA" },                          // F
    { index: 5,  key: "unitKerja",              label: "Unit Kerja" },                  // G
    { index: 6,  key: "nilaiSp2d",              label: "Nilai SP2D" },                  // H
    { index: 9,  key: "kodeBniDirect",          label: "Kode BNI Direct" },             // K
    { index: 11, key: "buktiBayar",             label: "Bukti Bayar", link: true },     // M
    { index: 12, key: "statusBayarPenerima",    label: "Status Bayar Penerima" },       // N
    { index: 13, key: "tanggalBayarPenerima",   label: "Tanggal Bayar Penerima" },      // O
    { index: 14, key: "statusPajak",            label: "Status Pajak" },                // P
    { index: 15, key: "tanggalTrxPajak",        label: "Tanggal Trx Pajak" },           // Q
    { index: 17, key: "buktiBayarDepositPajak", label: "Bukti Bayar Deposit Pajak", link: true }, // S
    { index: 19, key: "keterangan",              label: "Keterangan" },                  // U
];

// Guards the month filter: a cell that is not dd-mm-yyyy cannot match a month.
const PEMBAYARAN_BP_DATE = /^\d{2}-\d{2}-\d{4}$/;
const monthOfSheetDate = (value) => PEMBAYARAN_BP_DATE.test(value) ? value.slice(3, 5) : null;
const sheetDateKey = (value) => PEMBAYARAN_BP_DATE.test(value)
    ? `${value.slice(6)}${value.slice(3, 5)}${value.slice(0, 2)}` : "";

function pembayaranBpSpreadsheet(req, res) {
    const spreadsheetId = getSpreadsheetId(req, 'PEMBAYARAN_BP');
    if (!spreadsheetId) {
        res.status(400).json({ message: "Spreadsheet Pembayaran BP untuk tahun ini belum dikonfigurasi." });
        return null;
    }
    return spreadsheetId;
}

// The tab name carries the year, so it must follow the year the id was resolved with.
const pembayaranBpSheetName = (req) => `${PEMBAYARAN_BP_SHEET_PREFIX} ${getRequestYear(req)}`;

// M and S hold file drop attachments: plain string cells with a cell level hyperlink,
// not smart chips, so values.get would return the name with no way back to the file.
// Cells typed by hand ("WITHDRAWAL") have no hyperlink, so url comes back empty.
const pembayaranBpLink = (cell) => ({
    nama: String(cell?.formattedValue ?? "").trim(),
    url: String(cell?.hyperlink ?? "").trim(),
});

// Column M already accepts plain text alongside links, so the waiver stays with
// its payment row when the sheet is sorted, copied, or edited.
const PEMBAYARAN_BP_TANPA_BUKTI = "TIDAK ADA BUKTI BAYAR";
const pembayaranBpTanpaBukti = ({ nama, url }) => !url && nama === PEMBAYARAN_BP_TANPA_BUKTI;

const STATUS_BAYAR_SELESAI = ["SELESAI", "WITHDRAWAL"];
const PEMBAYARAN_BP_STATUS_BARU = "DANA BELUM MASUK";
const STATUS_PAJAK_TANPA_DEPOSIT = "NON PAJAK";

const bayarSelesai = (status) => STATUS_BAYAR_SELESAI.includes(normalizeSatker(status));

// Keep existing sheet entries such as "WITHDRAWAL" and "sisa dana" readable.
const pembayaranBpBerkasKurang = (record) => ({
    buktiBayar: !record.buktiBayar.nama && !record.tidakAdaBuktiBayar,
    buktiBayarDepositPajak: !record.buktiBayarDepositPajak.nama
        && normalizeSatker(record.statusPajak) !== STATUS_PAJAK_TANPA_DEPOSIT,
});

function pembayaranBpToRecord(cells, rowNumber) {
    const record = { rowNumber };
    for (const column of PEMBAYARAN_BP_COLUMNS) {
        const cell = cells?.[column.index];
        record[column.key] = column.link
            ? pembayaranBpLink(cell)
            : String(cell?.formattedValue ?? "").trim();
    }
    record.tidakAdaBuktiBayar = pembayaranBpTanpaBukti(record.buktiBayar);
    if (record.tidakAdaBuktiBayar) record.buktiBayar = { nama: "", url: "" };
    record.berkasKurang = pembayaranBpBerkasKurang(record);
    return record;
}

const kurangBerkas = (record, which) => which === "any"
    ? record.berkasKurang.buktiBayar || record.berkasKurang.buktiBayarDepositPajak
    : Boolean(record.berkasKurang[which]);

// Jenis values that name a family rather than one cell: KKP spending is spelled per card
// ("GUP KKP 01"), so asking for all of it at once cannot be an exact match.
const PEMBAYARAN_BP_JENIS_GRUP = ["GUP KKP"];
const jenisGrup = (value) => PEMBAYARAN_BP_JENIS_GRUP
    .some(grup => normalizeSatker(grup) === normalizeSatker(value));

const cocokJenis = (nilai, dipilih) => jenisGrup(dipilih)
    ? normalizeSatker(nilai).includes(normalizeSatker(dipilih))
    : normalizeSatker(nilai) === normalizeSatker(dipilih);

// Distinct values as spelled in the data, so the filters cannot drift from it.
function pembayaranBpOptions(records) {
    const collect = (key) => [...new Set(records.map(record => record[key]).filter(Boolean))]
        .sort().map(value => ({ value, label: value }));

    const jenis = collect("jenis");
    // A grup is only offered once the data holds a member it does not already spell out,
    // so a year without KKP spending shows no dead option and a lone exact match no twin.
    const grup = PEMBAYARAN_BP_JENIS_GRUP
        .filter(item => jenis.some(({ value }) =>
            cocokJenis(value, item) && normalizeSatker(value) !== normalizeSatker(item)))
        .map(item => ({ value: item, label: `${item} (Semua)` }));

    return {
        unitKerja: collect("unitKerja"),
        jenis: [...grup, ...jenis],
        statusBayar: collect("statusBayarPenerima"),
        statusPajak: collect("statusPajak"),
    };
}

// Grid data, not values.get: the only read carrying the hyperlinks in M and S. Not
// trimmed like values.get either, so the blank tail is dropped on No.
const pembayaranBpRecordsFromGrid = (rowData = []) => rowData
    .map((row, index) => pembayaranBpToRecord(row.values, PEMBAYARAN_BP_FIRST_ROW + index))
    .filter(record => record.no !== "");

async function readPembayaranBpGrid(spreadsheetId, sheetName, includeNotes = false) {
    const response = await withBackoff(() => sheets.spreadsheets.get({
        spreadsheetId,
        includeGridData: true,
        ranges: [`'${sheetName}'!${PEMBAYARAN_BP_RANGE}`],
        fields: includeNotes
            ? "sheets(properties(sheetId),data(rowData(values(formattedValue,hyperlink,note))))"
            : "sheets(data(rowData(values(formattedValue,hyperlink))))",
    }));
    return response.data.sheets?.[0];
}

async function readPembayaranBpRecords(spreadsheetId, sheetName) {
    const sheet = await readPembayaranBpGrid(spreadsheetId, sheetName);
    return pembayaranBpRecordsFromGrid(sheet?.data?.[0]?.rowData);
}

app.get("/bendahara/pembayaran-bp", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const { page = 1, limit = 10, unitKerja = "", jenis = "", statusBayar = "",
            belumSelesai = "", statusPajak = "", cari = "", berkas = "" } = req.query;
        const pageNumber = Math.max(parseInt(page, 10) || 1, 1);
        // Both Pembayaran BP and the SPM Bendahara watchlist paginate in the browser
        // with limit=all. Keep the cap for clients requesting individual pages.
        const unpaged = limit === "all";
        const rowsPerPage = Math.min(Math.max(parseInt(limit, 10) || 10, 1), 100);

        const records = pembayaranBpVisibleTo(
            await readPembayaranBpRecords(spreadsheetId, sheetName), req.viewer);

        const options = pembayaranBpOptions(records);

        // Absent bulan = no opinion, so use the current Jakarta month and echo it back.
        // An empty bulan is an explicit request for every month.
        const askedForMonth = req.query.bulan !== undefined;
        let bulan = askedForMonth ? String(req.query.bulan).trim() : getFormattedDate().MonthDateFormat.slice(5, 7);

        const applyFilters = (month) => records.filter(record => {
            if (month && monthOfSheetDate(record.tanggalSp2d) !== month) return false;
            if (unitKerja && normalizeSatker(record.unitKerja) !== normalizeSatker(unitKerja)) return false;
            if (jenis && !cocokJenis(record.jenis, jenis)) return false;
            if (statusBayar && normalizeSatker(record.statusBayarPenerima) !== normalizeSatker(statusBayar)) return false;
            if (belumSelesai && bayarSelesai(record.statusBayarPenerima)) return false;
            if (statusPajak && normalizeSatker(record.statusPajak) !== normalizeSatker(statusPajak)) return false;
            if (cari && !record.nomorSpm.toLowerCase().includes(String(cari).trim().toLowerCase())) return false;
            return true;
        });

        // Berkas sits outside applyFilters so the warning below can be read off the wider
        // set - asking the filtered rows would always say yes once the filter is on.
        const byBerkas = (rows) => berkas ? rows.filter(record => kurangBerkas(record, berkas)) : rows;

        let scoped = applyFilters(bulan);
        let filtered = byBerkas(scoped);
        // Opening in a month the sheet has not reached yet would show an empty table
        if (!askedForMonth && filtered.length === 0) {
            bulan = "";
            scoped = applyFilters(bulan);
            filtered = byBerkas(scoped);
        }

        // Only whether anything is outstanding: the screen shows a warning, not a tally
        const adaBerkasKurang = scoped.some(record => kurangBerkas(record, "any"));

        if (unpaged && belumSelesai) {
            filtered.reverse();
        } else {
            filtered.sort((a, b) => sheetDateKey(b.tanggalSp2d).localeCompare(sheetDateKey(a.tanggalSp2d))
                || NUMERIC_TEXT_COLLATOR.compare(b.nomorSpm, a.nomorSpm));
        }

        const totalRows = filtered.length;
        const startIndex = (pageNumber - 1) * rowsPerPage;

        return res.status(200).json({
            data: unpaged ? filtered : filtered.slice(startIndex, startIndex + rowsPerPage),
            totalRows,
            rowsPerPage: unpaged ? totalRows : rowsPerPage,
            bulan,
            adaBerkasKurang,
            options,
        });
    } catch (error) {
        // A new year needs a new tab; that shows up as a range parse error
        if (String(error?.message || "").includes("Unable to parse range")) {
            console.error(`Tab '${sheetName}' tidak ditemukan pada spreadsheet Pembayaran BP.`);
            return res.status(400).json({ message: `Tab "${sheetName}" tidak ditemukan di spreadsheet Pembayaran BP.` });
        }
        console.error("Error in GET /bendahara/pembayaran-bp:", error);
        return res.status(500).json({ message: "Gagal memuat data Pembayaran BP." });
    }
});

// --- Pembayaran BP: writing ---------------------------------------------------
// A, B, G, K, R and T are formulas a write must never touch. B above all: it is one
// spilling =SEQUENCE(COUNTA(C5:C2013)) in B5, so writing any cell of B turns the whole
// column into #REF!. A new row's No simply appears once its Tanggal SP2D is filled in.

const PEMBAYARAN_BP_MAX_FILE_MB = 10;
const driveFolderIdPembayaranBp = process.env.DRIVE_FOLDER_ID_PEMBAYARAN_BP;

// Column letter -> 0 based sheet column
const columnIndexOf = (letter) => letter.charCodeAt(0) - 65;

// Keyed by the column each field lands in. Unit Kerja is absent on purpose: G derives
// it from the VA in F, so the form offers unit names and writes back only the code.
const PEMBAYARAN_BP_FIELDS = [
    { key: "tanggalSp2d",            column: "C", type: "date",  required: true, label: "Tanggal SP2D" },
    { key: "nomorSpm",               column: "D", type: "spm",   required: true, label: "Nomor SPM" },
    { key: "jenis",                  column: "E", type: "enum",  required: true, label: "Jenis", source: "jenis" },
    { key: "va",                     column: "F", type: "enum",  required: true, label: "Unit Kerja", source: "va" },
    { key: "nilaiSp2d",              column: "H", type: "money", required: true, label: "Nilai SP2D" },
    { key: "buktiBayar",             column: "M", type: "link",  label: "Bukti Bayar" },
    { key: "statusBayarPenerima",    column: "N", type: "enum",  label: "Status Bayar Penerima", source: "statusBayar" },
    { key: "tanggalBayarPenerima",   column: "O", type: "date",  label: "Tanggal Bayar Penerima" },
    { key: "statusPajak",            column: "P", type: "enum",  label: "Status Pajak", source: "statusPajak" },
    { key: "tanggalTrxPajak",        column: "Q", type: "date",  label: "Tanggal Trx Pajak" },
    { key: "buktiBayarDepositPajak", column: "S", type: "link",  label: "Bukti Bayar Deposit Pajak" },
    { key: "keterangan",             column: "U", type: "text",  label: "Keterangan" },
];
const PEMBAYARAN_BP_FIELD_AT = new Map(PEMBAYARAN_BP_FIELDS.map(field => [columnIndexOf(field.column), field]));

// Runs of columns a write may cover, cut so the formula columns fall in the gaps.
// Create blanks I, J and L, which the copy below would otherwise leave holding the
// template row's values; edit steps around them so whatever a human put there survives.
const PEMBAYARAN_BP_RUNS_CREATE = [["C", "F"], ["H", "J"], ["L", "Q"], ["S", "S"], ["U", "U"]];
const PEMBAYARAN_BP_RUNS_EDIT = [["C", "F"], ["H", "H"], ["M", "Q"], ["S", "S"], ["U", "U"]];

// Inverse of toDateInputValue. Writing the serial rather than "26-01-2026" keeps the
// value a real date whatever the spreadsheet's locale does with text.
const SHEETS_EPOCH_UTC = Date.UTC(1899, 11, 30);
function toSheetSerial(value) {
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? "").trim());
    if (!parts) return null;
    const [, year, month, day] = parts;
    if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) return null;
    return Math.round((Date.UTC(Number(year), Number(month) - 1, Number(day)) - SHEETS_EPOCH_UTC) / 86400000);
}

// The form asks for these every time the panel opens, so cache them per spreadsheet +
// tab rather than making three Google round trips each time.
const PEMBAYARAN_BP_CACHE_TTL_MS = 5 * 60 * 1000;
// Keys identify the workflow and, for Sheets reads, the workbook or tab.
const backendRequestCache = new Map();

function cached(key, produce, ttl = PEMBAYARAN_BP_CACHE_TTL_MS) {
    return cachedRequest(backendRequestCache, key, produce, ttl);
}

function pembayaranBpSheetId(spreadsheetId, sheetName) {
    return cached(`id|${spreadsheetId}|${sheetName}`, async () => {
        const response = await withBackoff(() => sheets.spreadsheets.get({
            spreadsheetId, fields: "sheets.properties(sheetId,title)",
        }));
        const match = (response.data.sheets || []).find(sheet => sheet.properties?.title === sheetName);
        if (!match) throw new Error(`Tab "${sheetName}" tidak ditemukan.`);
        return match.properties.sheetId;
    });
}

// The lists the sheet enforces, not what happens to be in the data. Three live on
// DROPDOWNBASE; Status Bayar Penerima is a literal list on column N's validation rule.
function pembayaranBpFormOptions(spreadsheetId, sheetName) {
    return cached(`options|${spreadsheetId}|${sheetName}`, async () => {
        const [lists, validation] = await Promise.all([
            // Unformatted: VA codes are mixed types ("0" and "00" text, 1..19 numbers)
            withBackoff(() => sheets.spreadsheets.values.batchGet({
                spreadsheetId,
                valueRenderOption: "UNFORMATTED_VALUE",
                ranges: [
                    "DROPDOWNBASE!B5:C25",  // VA -> Unit Kerja
                    "DROPDOWNBASE!E5:E17",  // Jenis
                    "DROPDOWNBASE!I5:I7",   // Status Pajak
                ],
            })),
            withBackoff(() => sheets.spreadsheets.get({
                spreadsheetId,
                includeGridData: true,
                ranges: [`'${sheetName}'!N${PEMBAYARAN_BP_FIRST_ROW}`],
                fields: "sheets(data(rowData(values(dataValidation(condition(values(userEnteredValue)))))))",
            })),
        ]);

        const ranges = lists.data.valueRanges || [];
        const flat = (index) => (ranges[index]?.values || [])
            .map(row => String(row?.[0] ?? "").trim()).filter(Boolean);

        return {
            va: (ranges[0]?.values || [])
                .filter(row => String(row?.[0] ?? "").trim() !== "")
                // raw is the code as the sheet stores it; kode is how it is shown
                .map(row => ({ kode: String(row[0]).trim(), raw: row[0], unitKerja: String(row[1] ?? "").trim() })),
            jenis: flat(1),
            statusPajak: flat(2),
            statusBayar: (validation.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values?.[0]
                ?.dataValidation?.condition?.values || [])
                .map(item => String(item.userEnteredValue ?? "").trim()).filter(Boolean),
        };
    });
}

// label is what the form sends, value what the cell must hold. They differ for VA: G
// resolves Unit Kerja with FILTER(DROPDOWNBASE!B:B = F), which never matches across
// types, so a code stored as 17 cannot be written back as "17".
const allowedOptions = (options, source) =>
    source === "va"
        ? options.va.map(item => ({ label: item.kode, value: item.raw }))
        : (options[source] || []).map(item => ({ label: item, value: item }));

// Returns CellData for updateCells. An empty object clears the cell.
function pembayaranBpCell(field, raw, options) {
    const value = String(raw ?? "").trim();
    if (field.type === "link") {
        const nama = String(raw?.nama ?? "").trim();
        if (!nama) return { ok: true, cell: {} };
        const url = String(raw?.url ?? "").trim();
        return { ok: true, cell: {
            userEnteredValue: { stringValue: nama },
            // Same shape as the sheet's own file drop attachments. =HYPERLINK cannot be
            // used: this locale separates arguments with ";" so the comma form errors.
            ...(url ? { textFormatRuns: [{ startIndex: 0, format: { link: { uri: url } } }] } : {}),
        }};
    }
    if (value === "") {
        if (field.required) return { ok: false, message: `${field.label} wajib diisi.` };
        return { ok: true, cell: {} };
    }
    switch (field.type) {
        case "date": {
            const serial = toSheetSerial(value);
            if (serial === null) return { ok: false, message: `${field.label} bukan tanggal yang sah.` };
            return { ok: true, cell: { userEnteredValue: { numberValue: serial } } };
        }
        case "money": {
            const nominal = parseRupiah(value);
            if (Number.isNaN(nominal)) return { ok: false, message: `${field.label} bukan angka.` };
            if (nominal < 0) return { ok: false, message: `${field.label} tidak boleh negatif.` };
            return { ok: true, cell: { userEnteredValue: { numberValue: nominal } } };
        }
        case "spm": {
            // String, not a number: a number drops the leading zeros K reads back
            const digits = value.replace(/\D/g, "");
            if (!digits) return { ok: false, message: `${field.label} harus berupa angka.` };
            return { ok: true, cell: { userEnteredValue: { stringValue: digits.padStart(5, "0") } } };
        }
        case "enum": {
            const match = allowedOptions(options, field.source)
                .find(option => normalizeSatker(option.label) === normalizeSatker(value));
            if (!match) return { ok: false, message: `${field.label} "${value}" tidak dikenal di spreadsheet.` };
            return { ok: true, cell: { userEnteredValue: typeof match.value === "number"
                ? { numberValue: match.value }
                : { stringValue: String(match.value) } } };
        }
        default:
            return { ok: true, cell: { userEnteredValue: { stringValue: value } } };
    }
}

function pembayaranBpCells(body, links, options) {
    const cells = {};
    for (const field of PEMBAYARAN_BP_FIELDS) {
        const raw = field.type === "link" ? links[field.key] : body?.[field.key];
        const result = pembayaranBpCell(field, raw, options);
        if (!result.ok) return result;
        cells[field.key] = result.cell;
    }
    return { ok: true, cells };
}

// One updateCells per run. fields names only the value and its link, so the number
// format and validation the copy brought down survive.
function pembayaranBpWriteRequests(sheetId, row, runs, cells) {
    return runs.map(([from, to]) => {
        const start = columnIndexOf(from);
        const end = columnIndexOf(to);
        const values = [];
        for (let column = start; column <= end; column++) {
            const field = PEMBAYARAN_BP_FIELD_AT.get(column);
            values.push(field ? cells[field.key] : {});
        }
        return { updateCells: {
            range: { sheetId, startRowIndex: row - 1, endRowIndex: row, startColumnIndex: start, endColumnIndex: end + 1 },
            rows: [{ values }],
            fields: "userEnteredValue,textFormatRuns",
        }};
    });
}

// Stamps the new row from the first data row so it inherits the A, G, K, R and T
// formulas, number formats and validation, rather than restating them here where they
// would rot. The template is the first row, not the row above: the pre-filled helpers
// stop at different depths (K at 316, T at 360) and hand-filled rows can be missing A
// or K, so copying the neighbour propagates its gaps. Relative refs adjust on paste.
// Column B is skipped - it is a spill from B5 and pasting over it would block the spill.
const pembayaranBpCopyRow = (sheetId, sourceRow, targetRow) =>
    [[0, 1], [2, 21]].map(([startColumnIndex, endColumnIndex]) => ({
        copyPaste: {
            source: { sheetId, startRowIndex: sourceRow - 1, endRowIndex: sourceRow, startColumnIndex, endColumnIndex },
            destination: { sheetId, startRowIndex: targetRow - 1, endRowIndex: targetRow, startColumnIndex, endColumnIndex },
            pasteType: "PASTE_NORMAL",
        },
    }));

const uploadPembayaranBp = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: PEMBAYARAN_BP_MAX_FILE_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        if (file.mimetype !== "application/pdf") return cb(new Error("Berkas harus berformat PDF."));
        cb(null, true);
    },
});

const pembayaranBpUploadError = (err) => err.code === "LIMIT_FILE_SIZE"
    ? `Ukuran berkas melebihi ${PEMBAYARAN_BP_MAX_FILE_MB} MB.`
    : (err.message || "Berkas tidak valid.");

const runPembayaranBpUpload = (accept) => (req, res, next) => accept(req, res, (err) => {
    if (err) return res.status(400).json({ message: pembayaranBpUploadError(err) });
    return scopeRequestYear(req, res, next);
});

const handlePembayaranBpUpload = runPembayaranBpUpload(uploadPembayaranBp.fields([
    { name: "buktiBayar", maxCount: 1 },
    { name: "buktiBayarDepositPajak", maxCount: 1 },
]));

const handleRekKoranUpload = runPembayaranBpUpload(uploadPembayaranBp.single("berkas"));

// Named as the sheet already does: "00022.pdf", "P 00060.pdf". Takes the padded SPM.
const pembayaranBpFileName = (key, nomorSpm) =>
    `${key === "buktiBayarDepositPajak" ? "P " : ""}${safePart(nomorSpm) || "Tanpa Nomor SPM"}.pdf`;

// The validator's padded form, so an upload is never named "571.pdf"
const paddedNomorSpm = (built) => built.cells?.nomorSpm?.userEnteredValue?.stringValue ?? "";

// A column with no new file keeps what the row had, so editing without re-picking does
// not wipe the link. Old Drive files are never deleted: links on older rows point at
// file drop attachments this app did not create and does not own.
async function pembayaranBpLinks(req, res, nomorSpm, current = {}) {
    const links = { buktiBayar: current.buktiBayar || {}, buktiBayarDepositPajak: current.buktiBayarDepositPajak || {} };
    const tanpaBukti = req.body.tidakAdaBuktiBayar;
    const existingWaiver = pembayaranBpTanpaBukti(links.buktiBayar);
    if (tanpaBukti === "true") {
        if (req.files?.buktiBayar?.[0] || (!existingWaiver && (links.buktiBayar.nama || links.buktiBayar.url))) {
            res.status(400).json({ message: "Tidak Ada Bukti Bayar hanya dapat dipilih saat kolom Bukti Bayar kosong." });
            return null;
        }
        links.buktiBayar = { nama: PEMBAYARAN_BP_TANPA_BUKTI };
    } else if (tanpaBukti === "false" && existingWaiver) {
        links.buktiBayar = {};
    }
    const incoming = Object.keys(links).filter(key => req.files?.[key]?.[0]);
    if (incoming.length === 0) return links;

    if (!driveFolderIdPembayaranBp) {
        console.error("DRIVE_FOLDER_ID_PEMBAYARAN_BP belum diatur - upload dibatalkan.");
        res.status(503).json({ message: "Folder penyimpanan belum dikonfigurasi. Hubungi admin." });
        return null;
    }
    if (!await requireGajiDriveReady(res, "Token Pembayaran BP")) return null;

    for (const key of incoming) {
        const file = req.files[key][0];
        const nama = pembayaranBpFileName(key, nomorSpm);
        links[key] = { nama, url: await replaceDriveAttachment(file, driveFolderIdPembayaranBp, links[key].url, nama) };
    }
    return links;
}

// TUP reads cell notes in addition to the shared payment snapshot.
const forgetPembayaranBpRows = (spreadsheetId, sheetName) => {
    backendRequestCache.delete(`rows|${spreadsheetId}|${sheetName}`);
    backendRequestCache.delete(`tup|${spreadsheetId}|${sheetName}`);
};

// Serialises anything that moves rows: two creates would target the same last row, and
// a delete shifts every row below. Per spreadsheet, in-process only.
const pembayaranBpWrites = new Map();
function queuePembayaranBpWrite(spreadsheetId, task) {
    const previous = pembayaranBpWrites.get(spreadsheetId) || Promise.resolve();
    const next = previous.then(task, task);
    pembayaranBpWrites.set(spreadsheetId, next.then(() => {}, () => {}));
    return next;
}

// Financial read/modify/write operations also coordinate across backend instances.
// The other consumers of the existing in-process queue keep their original behavior.
const queuePembayaranBpFinance=(spreadsheetId,task)=>queuePembayaranBpWrite(spreadsheetId,()=>sql.begin(async db=>{
    await db`SET LOCAL lock_timeout='20s'`;
    await db`SELECT pg_advisory_xact_lock(8871,hashtext(${spreadsheetId}))`;
    return task();
}));

// Only files in the app's own folder: older links point at file drop attachments it
// did not create and does not own.
async function deleteOwnedDriveFiles(urls, folderId) {
    if (!folderId || !await ensureGajiDriveReady()) return;
    for (const url of urls.filter(Boolean)) {
        const fileId = driveFileIdFromLink(url);
        if (!fileId) continue;
        try {
            const file = await driveGaji.files.get({ fileId, fields: "parents", supportsAllDrives: true });
            if ((file.data.parents || []).includes(folderId)) {
                await driveGaji.files.delete({ fileId, supportsAllDrives: true });
            }
        } catch (error) {
            // Best effort: an unreadable file must not block deleting the row
            const status = error?.code || error?.response?.status;
            if (status !== 404 && status !== 410) {
                console.error(`Gagal menghapus berkas Drive ${fileId}:`, error?.message || error);
            }
        }
    }
}

// Optimistic guard plus the row's link cells. Answers the request and returns null
// when the caller must stop.
async function loadPembayaranBpRow(req, res, spreadsheetId, sheetName, rowNumber, expected) {
    const snapshot = await withBackoff(() => sheets.spreadsheets.get({
        spreadsheetId,
        includeGridData: true,
        ranges: [`'${sheetName}'!B${rowNumber}:S${rowNumber}`],
        fields: "sheets(data(rowData(values(formattedValue,hyperlink))))",
    }));
    const cells = snapshot.data.sheets?.[0]?.data?.[0]?.rowData?.[0]?.values || [];
    const at = (index) => String(cells[index]?.formattedValue ?? "").trim();

    if (at(0) === "" && at(2) === "") {
        res.status(404).json({ message: "Data tidak ditemukan, muat ulang halaman." });
        return null;
    }
    // B is a positional SEQUENCE, so a row inserted above renumbers everything below
    if ((expected.no && at(0) !== expected.no) || (expected.nomorSpm && at(2) !== expected.nomorSpm)) {
        res.status(409).json({ message: "Data sudah berubah, muat ulang halaman." });
        return null;
    }
    return {
        nomorSpm:at(2),
        links: {
            buktiBayar: { nama: at(11), url: String(cells[11]?.hyperlink ?? "").trim() },
            buktiBayarDepositPajak: { nama: at(17), url: String(cells[17]?.hyperlink ?? "").trim() },
        },
    };
}

// Account name -> Unit Kerja as the Pembayaran BP sheet spells it. UNIT_KERJA_ALIAS
// cannot be reused: it maps the 'Database SPM' short forms, which differ.
const SATKER_UNIT_KERJA = {
    "BIRO UMUM": "BIRO UMUM",
    "BIRO UMUM TU RUMGA": "DOM",
    "BIRO SARANA DAN PRASARANA": "SARPRAS",
    "BIRO PERENCANAAN": "PERENCANAAN",
    "DIT DATA DAN INFORMASI": "DATIN",
    "DIT HUKUM": "HUKUM",
    "DIT KEBIJAKAN": "KEBIJAKAN",
    "DIT KERJA SAMA": "KERJASAMA",
    "DIT LATIHAN": "LATIHAN",
    "DIT LITBANG": "LITBANG",
    "DIT OPERASI LAUT": "OPSLA",
    "DIT OPERASI UDARA": "OPSUD",
    "DIT STRATEGI": "STRATEGI",
    "INSPEKTORAT": "INSPEKTORAT",
    "PUSKODAL": "PUSKODAL",
    "UNIT PENINDAKAN HUKUM": "UPH",
    "ZONA MARITIM BARAT": "ZONA BARAT",
    "ZONA MARITIM TENGAH": "ZONA TENGAH",
    "ZONA MARITIM TIMUR": "ZONA TIMUR",
};

// A user only ever sees their own satker's rows; admins see the whole sheet. An
// unmapped account matches nothing rather than everything - the safe direction. The
// matcher differs per tab: Pembayaran BP holds the Unit Kerja on its own, REK KORAN
// mixes it into a longer label ("BPG 049 ZONA TENGAH").
// REK KORAN labels this unit's rekening "RUMGA" where the Pembayaran BP tab writes
// "DOM", so one account needs a different needle per tab. It sits beside the map rather
// than replacing the value: Pembayaran BP still has to match on "DOM".
const REK_KORAN_UNIT_KERJA = {
    "BIRO UMUM TU RUMGA": "RUMGA",
};

function scopeToSatker(rows, viewer, matches, ejaanTab = {}) {
    if (viewer.role !== "user") return rows;
    const kunci = normalizeSatker(viewer.name);
    const unitKerja = ejaanTab[kunci] ?? SATKER_UNIT_KERJA[kunci];
    if (!unitKerja) {
        console.error(`Satker "${viewer.name}" tidak dikenal - data Pembayaran BP dikosongkan.`);
        return [];
    }
    return rows.filter(row => matches(row, normalizeSatker(unitKerja)));
}

const pembayaranBpVisibleTo = (records, viewer) =>
    scopeToSatker(records, viewer, (record, satker) => normalizeSatker(record.unitKerja) === satker);

// Matched on a fragment of the antrian's Unit Kerja, which spells these differently
// from the satker names SATKER_UNIT_KERJA keys on
const UNIT_KERJA_AJUAN_ALIAS = { "TU RUMGA": "DOM" };

function aksiUnitKerja(satker) {
    const name = normalizeSatker(satker);
    const alias = Object.keys(UNIT_KERJA_AJUAN_ALIAS).find(fragment => name.includes(fragment));
    return alias ? UNIT_KERJA_AJUAN_ALIAS[alias] : SATKER_UNIT_KERJA[name];
}

const saktiValue = (sheet, column, row, value) => ({ range: `${sheet}!${column}${row}`, values: [[value]] });
const saktiStoredDate = value => periodDate(toIsoDate(value)) || trimmed(value);
const saktiSpmsEqual = (left, right) => left.join(",") === right.join(",");

function kelolaPjkDateTargets(rows, offsets, minRow) {
    return offsets.flatMap(offset => {
        const row = rows[offset] || [];
        if (!filled(row[0]) || filled(row[17])
            || !["Sudah Diterbitkan DRPP", ...STATUS_SUDAH_MAJU].includes(trimmed(row[7]))) return [];
        const spms = saktiSpmKeys(row[10]);
        const unit = normalizeSatker(row[11]);
        return spms.length && unit ? [{ id: trimmed(row[0]), number: minRow + offset, spms, unit }] : [];
    });
}

function indexKelolaPjkDates(rows) {
    const distinct = new Map();
    for (const row of rows.slice(2)) {
        const rawDate = row[PJK_COLUMN.tanggalSp2d];
        const unit = normalizeSatker(row[8]);
        if (!filled(row[0]) || !unit || !filled(rawDate) || !pjkSudahVerifikasi(row)) continue;
        const spms = saktiSpmKeys(trimmed(row[PJK_COLUMN.spm]) || pjkSpmFromSpp(row[PJK_COLUMN.spp]));
        const date = periodDate(toIsoDate(rawDate));
        for (const spm of spms) distinct.set(JSON.stringify([spm, unit, date]), { spm, unit, date });
    }
    return indexSaktiPayments(distinct.values());
}

function pjkDateConsistentWithBp(spms, unit, date, payments) {
    const bpUnit = normalizeSatker(aksiUnitKerja(unit));
    return !bpUnit || spms.every(spm => {
        const payment = saktiPaymentDate([spm], bpUnit, payments);
        return payment.status !== "review" && (!payment.date || payment.date === date);
    });
}

async function syncKelolaPjkDates(req, spreadsheetId, { rows, offsets, minRow, rowRange, mirrorRange, mirrors }) {
    const targets = kelolaPjkDateTargets(rows, offsets, minRow);
    if (!targets.length) return rows;
    const options = { valueRenderOption: "UNFORMATTED_VALUE" };
    try {
        const pjkRows = mirrors ?? (await readRange(sheets, spreadsheetId, mirrorRange, options)).data.values ?? [];
        const pjkDates = indexKelolaPjkDates(pjkRows);
        // Avoid taking the write lock unless a verified PJK row could supply a missing date.
        if (!targets.some(({ spms, unit }) => saktiPaymentDate(spms, unit, pjkDates).date)) return rows;

        return await queueDrppWrite(req, async () => {
            const { data: { valueRanges } } = await readRanges(sheets, spreadsheetId, [rowRange, mirrorRange], options);
            const [currentRows, currentPjk] = valueRanges.map(range => range.values || []);
            const currentDates = indexKelolaPjkDates(currentPjk);
            const targetIds = new Map(targets.map(({ number, id }) => [number, id]));
            const matches = kelolaPjkDateTargets(currentRows, offsets, minRow).flatMap(target => {
                if (targetIds.get(target.number) !== target.id) return [];
                const { date } = saktiPaymentDate(target.spms, target.unit, currentDates);
                return date ? [{ ...target, date }] : [];
            });
            if (matches.length) {
                const payments = await readSaktiPayments(req);
                const writes = matches.flatMap(({ number, spms, unit, date }) =>
                    pjkDateConsistentWithBp(spms, unit, date, payments)
                        ? [saktiValue(SAKTI_ANTRIAN, AJUAN_FLOWS.gup.tanggalSp2dColumn, number, date)] : []);
                if (writes.length) await writeRanges(sheets, spreadsheetId, writes);
            }
            // Read the formatted status again, including when another refresh synced it first.
            return (await readRange(sheets, spreadsheetId, rowRange)).data.values || [];
        });
    } catch (error) {
        console.error("Sinkronisasi Tanggal SP2D dari Pengujian PJK:", error);
        return rows;
    }
}

async function readSaktiPayments(req) {
    const bpId = getSpreadsheetId(req, "PEMBAYARAN_BP");
    if (!bpId) return new Map();
    const response = await readRange(sheets, bpId,
        `'${pembayaranBpSheetName(req)}'!C${PEMBAYARAN_BP_FIRST_ROW}:G`);
    return indexSaktiPayments((response.data.values || []).flatMap(([date, spm, , , unit]) => {
        const key = saktiSpmKey(spm);
        return key ? [{ spm: key, unit: normalizeSatker(unit), date: periodDate(toIsoDate(date)) }] : [];
    }));
}

function saktiAjuanDate(row, mirrorRow, link, spms, payments) {
    const result = saktiPaymentDate(spms, normalizeSatker(aksiUnitKerja(row[11])), payments);
    if (!result.date) return result;
    const dates = [saktiStoredDate(row[17]), saktiStoredDate(mirrorRow?.[17])];
    if (dates.some(date => date && date !== result.date && date !== link?.date)) {
        return { status: "review", reason: "Tanggal SP2D yang sudah tersimpan berbeda. Periksa Aksi Pengajuan dan Pembayaran BP." };
    }
    return result;
}

function saktiDateWrites(writes, row, rowNumber, mirror, mirrorRows, date, ownedDate) {
    if (date === undefined) return;
    const update = (sheet, column, index, value) => {
        const stored = saktiStoredDate(value);
        if (stored !== date && (ownedDate === undefined || stored === ownedDate)) {
            writes.push(saktiValue(sheet, column, index, date));
        }
    };
    update(SAKTI_ANTRIAN, AJUAN_FLOWS.gup.tanggalSp2dColumn, rowNumber, row[17]);
    if (mirror) update(SAKTI_MIRROR, AJUAN_FLOWS.verif.pjk.tanggalSp2d, mirror.row, mirrorRows[mirror.row - 1]?.[17]);
}

async function planSaktiImport(req, source) {
    const year = getRequestYear(req);
    const spreadsheetId = getSpreadsheetId(req, "AJUAN");
    if (!spreadsheetId) throw aksiBpError(`Spreadsheet AJUAN untuk tahun ${year} belum dikonfigurasi.`, 503);
    const results = parseSaktiDrpp(source, year);
    if (!results.length || results.length > 200) throw aksiBpError("Tempel 1 sampai 200 baris DRPP dari SAKTI.");
    const { data: { valueRanges } } = await readRanges(sheets, spreadsheetId,
        [SAKTI_ANTRIAN, SAKTI_MIRROR, "'Monitoring DRPP'!B2:G"]);
    const [antrian, mirrorRows, monitoring] = valueRanges.map(range => range.values || []);
    const ajuanById = new Map();
    for (const [index, row] of antrian.entries()) {
        const id = trimmed(row[0]);
        if (index < 2 || !id) continue;
        ajuanById.set(id, ajuanById.has(id) ? null : { row, number: index + 1 });
    }
    const monitoringByDrpp = new Map();
    const monitoringByAjuan = new Map();
    for (const [index, row] of monitoring.entries()) {
        const id = trimmed(row[0]);
        if (!id || !trimmed(row[3])) continue;
        const key = saktiDrppKey(row[3], year);
        const detail = { row, id, key, document: saktiDrppDocument(row[3]), number: index + 2 };
        if (!monitoringByAjuan.has(id)) monitoringByAjuan.set(id, []);
        monitoringByAjuan.get(id).push(detail);
        if (!key) continue;
        if (!monitoringByDrpp.has(key)) monitoringByDrpp.set(key, []);
        monitoringByDrpp.get(key).push(detail);
    }

    const matchedByAjuan = new Map();
    for (const result of results) {
        if (result.issue) continue;
        const document = saktiDrppDocument(result.drpp);
        const [match, duplicate] = (monitoringByDrpp.get(result.key) || [])
            .filter(detail => !detail.document || detail.document === document);
        const ajuan = ajuanById.get(match?.id);
        if (!match) result.issue = "DRPP belum ditemukan di Monitoring DRPP.";
        else if (duplicate || !ajuan) result.issue = "DRPP atau nomor antrian ditemukan lebih dari sekali atau tidak lengkap.";
        else if (trimmed(ajuan.row[8]).split(",").some(value => {
            const storedDocument = saktiDrppDocument(value);
            return storedDocument && saktiDrppKey(value, year) === result.key && storedDocument !== document;
        })) result.issue = "Nomor lengkap DRPP di pengajuan berbeda dengan data SAKTI.";
        else if (!["gup", "ptup"].includes(trimmed(ajuan.row[3]).toLowerCase())
            || normalizeSatker(ajuan.row[11]) !== normalizeSatker(match.row[2])) {
            result.issue = "Jenis pengajuan atau Unit Kerja tidak sesuai dengan Monitoring DRPP.";
        } else if (saktiAmount(match.row[5]) !== result.amount) {
            result.issue = "Jumlah SAKTI berbeda dengan Nominal DRPP di Poriku.";
        } else {
            result.ajuan = match.id;
            if (!matchedByAjuan.has(match.id)) matchedByAjuan.set(match.id, new Map());
            matchedByAjuan.get(match.id).set(match.number, result);
        }
    }

    const payments = matchedByAjuan.size ? await readSaktiPayments(req) : new Map();
    const pjkDates = indexKelolaPjkDates(mirrorRows);
    const mirrorIndex = matchedByAjuan.size > 1 ? indexMirrorAntrianRows(mirrorRows) : undefined;
    const plans = [...matchedByAjuan].map(([id, matches]) => {
        const { row, number } = ajuanById.get(id);
        return planSaktiAjuan({ id, row, number, matches, details: monitoringByAjuan.get(id),
            year, mirrorRows, mirrorIndex, payments, pjkDates, adminName: req.viewer?.name });
    });
    const token = createHash("sha256").update(JSON.stringify({ year, spreadsheetId, results, plans })).digest("hex");
    return { spreadsheetId, results, plans, token,
        needsLinkColumn: !antrian.some(row => row.length > saktiLinkIndex) };
}

function planSaktiAjuan({ id, row, number, matches, details, year, mirrorRows, mirrorIndex, payments, pjkDates, adminName }) {
    const mirrorMatches = findMirrorAntrianMatches(mirrorRows, row, mirrorIndex);
    const [mirror] = mirrorMatches;
    const mirrorRow = mirror && mirrorRows[mirror.row - 1];
    const link = readSaktiLink(row[saktiLinkIndex]);
    const summaryDrpps = trimmed(row[8]).split(",").map(value => saktiDrppKey(value, year));
    const group = { id, name: trimmed(row[2]), unit: trimmed(row[11]),
        current: { spp: trimmed(row[9]), spm: trimmed(row[10]) } };
    let issue;
    if (mirrorMatches.length > 1) issue = "Pengajuan memiliki lebih dari satu pasangan di Verifikasi PJK.";
    else if (filled(row[saktiLinkIndex]) && !link) issue = "Kolom tautan SAKTI sudah berisi data lain.";
    else if (summaryDrpps.length !== details.length || new Set(summaryDrpps).size !== details.length
        || details.some(detail => !detail.key || !summaryDrpps.includes(detail.key))) {
        issue = "Daftar DRPP di pengajuan dan Monitoring DRPP berbeda.";
    }

    const proposedSpps = details.map(detail => matches.get(detail.number)?.spp || trimmed(detail.row[4]));
    const spp = [...new Set(proposedSpps.filter(Boolean).map(value => {
        const key = saktiSpmKey(value);
        return key ? `${key}T` : value;
    }))].join(", ");
    const spm = pjkSpmFromSpp(spp);
    const summarySpms = saktiSpmKeys(spm);
    group.proposed = { spp, spm };

    // When a DRPP outside this upload has no usable SPP, an old summary number
    // that cannot be assigned to any DRPP may belong to that omitted document.
    const knownKeys = new Set([...summarySpms, ...details.map(detail => saktiSpmKey(detail.row[4]))]);
    const incomplete = proposedSpps.some(value => !saktiSpmKey(value));
    const storedSummaries = [row[9], row[10], mirror?.canonical[9], mirror?.canonical[10]].filter(filled);
    if (!issue && incomplete && storedSummaries.some(value => {
        const keys = saktiSpmKeys(value);
        return !keys.length || keys.some(key => !knownKeys.has(key));
    })) issue = "Sertakan DRPP lain dalam pengajuan ini sebelum mengganti nomor yang sudah tersimpan.";
    if (!issue && !summarySpms.length) issue = "Periksa Nomor SPP pada DRPP lain dalam pengajuan ini.";
    if (issue) return { group: { ...group, status: "blocked", issue }, writes: [] };

    const writes = [];
    const checks = [];
    const update = (sheet, column, index, previous, value) => {
        if (trimmed(previous) !== value) writes.push(saktiValue(sheet, column, index, value));
    };
    const compare = (label, field, sheet, column, index, previous, value) => {
        const state = saktiNumberComparison(previous, value, field === "SPP" ? "T" : "A");
        checks.push({ label, field, current: trimmed(previous), value, state });
        if (state !== "equal") update(sheet, column, index, previous, value);
        return state;
    };
    const mainSpp = compare("Pengajuan", "SPP", SAKTI_ANTRIAN, "J", number, row[9], spp);
    const mainSpm = compare("Pengajuan", "SPM", SAKTI_ANTRIAN, "K", number, row[10], spm);
    if (mirror) {
        const { pjk } = AJUAN_FLOWS.verif;
        compare("Verifikasi PJK", "SPP", SAKTI_MIRROR, pjk.spp, mirror.row, mirror.canonical[9], spp);
        compare("Verifikasi PJK", "SPM", SAKTI_MIRROR, pjk.spm, mirror.row, mirror.canonical[10], spm);
        update(SAKTI_MIRROR, pjk.majuSpm, mirror.row, mirrorRow[16], "yes");
    }
    for (const detail of details) {
        const imported = matches.get(detail.number);
        if (imported) compare(`DRPP ${trimmed(detail.row[3])}`, "SPP", "'Monitoring DRPP'", "F",
            detail.number, detail.row[4], imported.spp);
    }
    const conflicts = checks.filter(check => check.state === "different");
    const spms = incomplete ? [] : summarySpms;
    const previousDate = saktiStoredDate(row[17]);
    const mirrorDate = saktiStoredDate(mirrorRow?.[17]);
    // A confirmed replacement of the SPM invalidates the date attached to the old numbers.
    // Pure formatting changes and SPP-only corrections keep the existing date protection.
    const changesPayment = mainSpm === "different" && !saktiSpmsEqual(saktiSpmKeys(row[10]), summarySpms);
    const date = changesPayment
        ? saktiPaymentDate(spms, normalizeSatker(aksiUnitKerja(row[11])), payments)
        : saktiAjuanDate(row, mirrorRow, link, spms, payments);
    const clearOwnedDate = link?.date && !saktiSpmsEqual(link.spms, spms) && !date.date && !changesPayment;
    const targetDate = date.date ?? (changesPayment || clearOwnedDate ? "" : undefined);
    const nextLink = writeSaktiLink(spms, targetDate ?? link?.date ?? "");
    update(SAKTI_ANTRIAN, AJUAN_FLOWS.gup.saktiLinkColumn, number, row[saktiLinkIndex], nextLink);
    saktiDateWrites(writes, row, number, mirror, mirrorRows, targetDate, clearOwnedDate ? link.date : undefined);
    const unit = normalizeSatker(row[11]);
    const pjkDate = !previousDate && targetDate === undefined
        ? saktiPaymentDate(spms, unit, pjkDates).date : undefined;
    const usePjkDate = pjkDate && (!mirrorDate || mirrorDate === pjkDate)
        && pjkDateConsistentWithBp(spms, unit, pjkDate, payments);
    // The SAKTI link tracks dates managed by Pembayaran BP. A PJK date belongs only on the target row.
    if (usePjkDate) saktiDateWrites(writes, row, number, null, mirrorRows, pjkDate);
    if (writes.length && adminName) {
        update(SAKTI_ANTRIAN, AJUAN_FLOWS.gup.adminPengubahColumn, number, row[21], adminName);
    }
    group.status = conflicts.length ? "conflict" : mainSpp === "equal" && mainSpm === "equal" ? "correct" : "update";
    group.numberStatus = { spp: mainSpp, spm: mainSpm };
    group.conflicts = conflicts;
    group.date = usePjkDate ? pjkDate : clearOwnedDate && previousDate !== link.date ? previousDate : targetDate ?? previousDate;
    group.dateReason = usePjkDate ? "Tanggal SP2D dari Pengujian PJK." : date.reason;
    group.resetsDate = changesPayment && Boolean(previousDate || mirrorDate);
    group.changed = Boolean(writes.length);
    return { group, writes, currentState: { checks, previousDate, mirrorDate, link } };
}

async function ensureSaktiLinkColumn(spreadsheetId) {
    const response = await withBackoff(() => sheets.spreadsheets.get({
        spreadsheetId, fields: "sheets(properties(sheetId,title,gridProperties(columnCount)))",
    }));
    const sheet = response.data.sheets?.find(item => item.properties.title === AJUAN_FLOWS.gup.antrianSheet)?.properties;
    const count = sheet?.gridProperties?.columnCount;
    if (!count) throw aksiBpError("Tab Write Antrian tidak ditemukan.", 409);
    if (count > saktiLinkIndex) return;
    await withBackoff(() => sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ appendDimension: {
            sheetId: sheet.sheetId, dimension: "COLUMNS", length: saktiLinkIndex + 1 - count,
        }}] },
    }));
}

app.post("/bendahara/kelola-ajuan/impor-sakti", async (req, res) => {
    try {
        const { source, token, replace = [] } = req.body || {};
        if (typeof source !== "string" || !source.trim() || source.length > 50000) {
            throw aksiBpError("Tempel data DRPP dari SAKTI (maksimal 50.000 karakter).");
        }
        if (!Array.isArray(replace) || replace.length > 200 || replace.some(id => typeof id !== "string")) {
            throw aksiBpError("Pilihan penggantian SPP dan SPM tidak valid.");
        }
        const run = async () => {
            const plan = await planSaktiImport(req, source);
            const saved = token !== undefined;
            const groups = plan.plans.map(({ group }) => group);
            let updated = 0;
            if (saved) {
                if (token !== plan.token) throw aksiBpError("Data berubah. Periksa pratinjau terbaru sebelum menyimpan.", 409);
                const approved = new Set(replace);
                if (replace.some(id => !groups.some(group => group.id === id && group.status === "conflict"))) {
                    throw aksiBpError("Pilihan penggantian SPP dan SPM tidak sesuai dengan pratinjau.", 409);
                }
                const writes = [];
                for (const { group, writes: pending } of plan.plans) {
                    if (group.status === "conflict" && !approved.has(group.id)) {
                        group.outcome = "kept";
                    } else if (pending.length) {
                        group.outcome = "saved";
                        updated++;
                        writes.push(...pending);
                    }
                }
                if (writes.length) {
                    if (plan.needsLinkColumn) await ensureSaktiLinkColumn(plan.spreadsheetId);
                    await writeRanges(sheets, plan.spreadsheetId, writes);
                    forgetPjkDrppSheets(plan.spreadsheetId);
                }
            }
            return { rows: plan.results, groups, token: plan.token, saved, updated };
        };
        res.json(await (token === undefined ? run() : queueDrppWrite(req, run)));
    } catch (error) {
        if (!error.statusCode) console.error("Impor DRPP SAKTI:", error);
        res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Gagal memproses impor DRPP SAKTI." });
    }
});

// The Pembayaran BP save already holds the same lock used by the SAKTI import.
async function syncSaktiDatesAfterPayment(req, ...nomorSpm) {
    const keys = new Set(nomorSpm.map(saktiSpmKey).filter(Boolean));
    const spreadsheetId = getSpreadsheetId(req, "AJUAN");
    if (!keys.size || !spreadsheetId) return "";
    try {
        const source = await readRange(sheets, spreadsheetId, SAKTI_ANTRIAN);
        const candidates = (source.data.values || []).flatMap((row, index) => {
            const link = readSaktiLink(row[saktiLinkIndex]);
            return index >= 2 && filled(row[0]) && link?.spms.some(spm => keys.has(spm))
                && saktiSpmsEqual(link.spms, saktiSpmKeys(row[10])) ? [{ row, number: index + 1, link }] : [];
        });
        if (!candidates.length) return "";
        const [payments, mirrorResponse] = await Promise.all([
            readSaktiPayments(req),
            readRange(sheets, spreadsheetId, SAKTI_MIRROR),
        ]);
        const mirrorRows = mirrorResponse.data.values || [];
        const mirrorIndex = candidates.length > 1 ? indexMirrorAntrianRows(mirrorRows) : undefined;
        const writes = [];
        let needsReview = false;
        for (const { row, number, link } of candidates) {
            const mirrors = findMirrorAntrianMatches(mirrorRows, row, mirrorIndex);
            if (mirrors.length > 1) {
                needsReview = true;
                continue;
            }
            const [mirror] = mirrors;
            const result = saktiAjuanDate(row, mirror && mirrorRows[mirror.row - 1], link, link.spms, payments);
            needsReview ||= result.status === "review";
            const clearDate = result.status === "waiting" && Boolean(link.date);
            const date = result.date ?? (clearDate ? "" : undefined);
            saktiDateWrites(writes, row, number, mirror, mirrorRows, date, clearDate ? link.date : undefined);
            if (date !== undefined && date !== link.date) {
                writes.push(saktiValue(SAKTI_ANTRIAN, AJUAN_FLOWS.gup.saktiLinkColumn, number, writeSaktiLink(link.spms, date)));
            }
        }
        if (writes.length) {
            await writeRanges(sheets, spreadsheetId, writes);
            forgetPjkDrppSheets(spreadsheetId);
        }
        return needsReview ? " Periksa kecocokan Tanggal SP2D di Sinkron dari SAKTI." : "";
    } catch (error) {
        console.error("Sinkronisasi Tanggal SP2D SAKTI:", error);
        return " Sinkronisasi Tanggal SP2D gagal. Periksa kembali di Sinkron dari SAKTI.";
    }
}

const spmDigits = (value) => String(value ?? "").replace(/\D/g, "").replace(/^0+/, "");

// Aksi-Pengajuan only ever serves the gup flow, and the sheet's Jenis list has no PTUP.
const PEMBAYARAN_BP_JENIS_AJUAN = { gup: "GUP", ptup: "GTUP NIHIL" };

// One Pembayaran BP row per Nomor SPM, its Nilai SP2D the sum of every DRPP row carrying
// that SPM. Blank SPM rows are not a transaction yet.
function groupAksiRowsBySpm(rows) {
    const groups = new Map();
    for (const row of rows || []) {
        if (trimmed(row?.spm) && !/^\d+\s*[AT]?$/i.test(trimmed(row.spm)))
            return {error:'Isi satu Nomor SPM pada setiap baris rincian DRPP.'};
        const spm = spmDigits(row?.spm);
        if (!spm) continue;
        const raw=String(row?.nominal ?? '').trim().replace(/^Rp\s*/i,'');
        if (raw && !/^(?:\d+|\d{1,3}(?:\.\d{3})+|\d{1,3}(?:,\d{3})+)$/.test(raw))
            return {error:`Nominal "${row?.nominal}" harus berupa rupiah bulat yang tidak negatif.`};
        const nominal = parseRupiah(row?.nominal);
        if (!Number.isSafeInteger(nominal) || nominal<0) return { error: `Nominal "${row?.nominal}" harus berupa rupiah bulat yang tidak negatif.` };
        groups.set(spm, (groups.get(spm) || 0) + nominal);
        if (!Number.isSafeInteger(groups.get(spm))) return {error:'Total nominal SPM melebihi batas ketelitian aplikasi.'};
    }
    return { groups };
}

// Fresh values for preview/save. The hidden log is in the same workbook so a financial
// update and its recorded contribution can commit in one Sheets batch.
async function readAksiBpSnapshot(spreadsheetId,sheetName) {
    const info=await withBackoff(()=>sheets.spreadsheets.get({spreadsheetId,fields:'sheets.properties(sheetId,title)'}));
    const properties=(info.data.sheets || []).map(s=>s.properties);
    const payment=properties.find(s=>s.title===sheetName);
    if (!payment) throw aksiBpError(`Tab "${sheetName}" tidak ditemukan.`,409);
    const tracking=properties.find(s=>s.title===AKSI_BP_LOG_SHEET);
    const ranges=[`'${sheetName}'!C${PEMBAYARAN_BP_FIRST_ROW}:C`,`'${sheetName}'!D${PEMBAYARAN_BP_FIRST_ROW}:H`,...(tracking ? [`'${AKSI_BP_LOG_SHEET}'!A:E`] : [])];
    const response=await readRanges(sheets,spreadsheetId,ranges,{valueRenderOption:'UNFORMATTED_VALUE',dateTimeRenderOption:'FORMATTED_STRING'});
    const dates=response.data.valueRanges[0].values || [];
    const values=response.data.valueRanges[1].values || [];
    const trackingValues=tracking ? response.data.valueRanges[2].values || [] : [];
    const payments=values.flatMap((row,i)=>spmDigits(row[0]) ? [{row:i+PEMBAYARAN_BP_FIRST_ROW,
        spm:spmDigits(row[0]),tanggalSp2d:trimmed(dates[i]?.[0]),nominal:parseRupiah(row[4]),va:String(row[2] ?? '').trim()}] : []);
    let appendRow=PEMBAYARAN_BP_FIRST_ROW;
    values.forEach((row,i)=>{if (filled(dates[i]?.[0]) || filled(row[0])) appendRow=i+PEMBAYARAN_BP_FIRST_ROW+1;});
    return {sheetId:payment.sheetId,trackingId:tracking?.sheetId ?? null,
        log:parseAksiBpLog(trackingValues,tracking?.sheetId),logNextRow:Math.max(2,trackingValues.length+1),
        payments,appendRow,sheetIds:new Set(properties.map(s=>s.sheetId))};
}

const publicAksiBpPreview=prepared=>({token:prepared.plan?.token || null,
    additions:prepared.plan?.additions || [],warning:prepared.warning || ''});

async function prepareAksiPembayaranBp(req,sourceRow,monitoringRows) {
    const rows=req.body.drppProcess===false ? [] : req.body.documentData;
    if (!Array.isArray(rows)) throw aksiBpError('Rincian DRPP belum dimuat. Muat ulang sebelum menyimpan.');
    if (rows.some(row=>!row || typeof row!=='object')) throw aksiBpError('Rincian DRPP tidak valid.');
    if (rows.some(row=>row.spmUnresolved && !trimmed(row.spm))) throw aksiBpError('Isi Nomor SPM pada rincian DRPP yang belum dapat dipastikan sebelum menyimpan.');
    const {groups,error}=groupAksiRowsBySpm(rows);
    if (error) throw aksiBpError(error);
    const tanggalSp2d=trimmed(req.body.tanggalSp2d);
    if (groups.size && !tanggalSp2d) return {warning:'Tanggal SP2D belum diisi, transaksi tidak dicatat di Pembayaran BP.'};
    if (groups.size && !periodDate(tanggalSp2d)) throw aksiBpError('Tanggal SP2D tidak valid.');
    const spreadsheetId=getSpreadsheetId(req,'PEMBAYARAN_BP');
    if (!spreadsheetId) return {warning:'Spreadsheet Pembayaran BP untuk tahun ini belum dikonfigurasi.'};
    const sheetName=pembayaranBpSheetName(req), snapshot=await readAksiBpSnapshot(spreadsheetId,sheetName);
    const source=aksiBpSource(getRequestYear(req),getSpreadsheetId(req,'AJUAN'),sourceRow[0]);
    const own=snapshot.log.filter(r=>r.source===source && r.sheetId===snapshot.sheetId);
    const oldSpms=String(sourceRow[10] || '').split(/[,&]/).map(spmDigits).filter(Boolean);
    let legacy=new Map();
    if (oldSpms.some(spm=>!own.some(r=>r.spm===spm) && snapshot.payments.some(p=>p.spm===spm))) {
        const oldRows=monitoringRows.filter(row=>String(row[0]).trim()===String(sourceRow[0]).trim())
            .map(row=>({spp:row[4],nominal:row[5]}));
        legacy=aksiLegacyGroups(sourceRow[10],Boolean(toIsoDate(sourceRow[17])),oldRows,parseRupiah);
    }
    const details=new Map();
    for (const row of rows) {
        const key=spmDigits(row.spm);
        if (!key) continue;
        if (!details.has(key)) details.set(key,[]);
        details.get(key).push({drpp:trimmed(row.drpp),spp:trimmed(row.spp),spm:trimmed(row.spm),nominal:trimmed(row.nominal)});
    }
    const plan=planAksiBp({source,sheetId:snapshot.sheetId,groups,legacy,payments:snapshot.payments,
        log:snapshot.log,logNextRow:snapshot.logNextRow,tanggalSp2d,details});
    const options=plan.changes.some(row=>!row.row || row.nominal>row.previous)
        ? await pembayaranBpFormOptions(spreadsheetId,sheetName) : null;
    const jenis=PEMBAYARAN_BP_JENIS_AJUAN[String(sourceRow[3] || '').trim().toLowerCase()];
    const unitKerja=aksiUnitKerja(sourceRow[11]);
    const va=options?.va.find(item=>normalizeSatker(item.unitKerja)===normalizeSatker(unitKerja));
    const changes=plan.changes.map(change=>{
        if (change.row) {
            const known=snapshot.payments.find(p=>p.row===change.row);
            if (change.nominal>change.previous && (!va || known.va!==String(va.raw).trim()))
                throw aksiBpError(`SPM ${change.spm.padStart(5,'0')} di Pembayaran BP memiliki Unit Kerja/VA berbeda. Periksa data terlebih dahulu.`,409);
            return change;
        }
        if (!jenis || !va) throw aksiBpError('Jenis atau VA Unit Kerja tidak ditemukan pada pilihan Pembayaran BP.');
        const built=pembayaranBpCells({tanggalSp2d,nomorSpm:change.spm,jenis,va:va.kode,nilaiSp2d:String(change.nominal),
            statusBayarPenerima:PEMBAYARAN_BP_STATUS_BARU},{buktiBayar:{},buktiBayarDepositPajak:{}},options);
        if (!built.ok) throw aksiBpError(built.message);
        return {...change,cells:built.cells};
    });
    return {spreadsheetId,sheetName,snapshot,source,plan:{...plan,changes},warning:null};
}

// Persist zero/legacy contributions before the source sheets change. A failure after
// saving the antrian cannot make the retry mistake a never-applied amount for a legacy one.
async function registerAksiBpContributions(prepared) {
    if (!prepared.plan?.registrations.length) return;
    const {snapshot,plan,spreadsheetId}=prepared;
    const requests=[];
    if (snapshot.trackingId===null) {
        let id;
        do {id=randomInt(1,2147483647);} while(snapshot.sheetIds.has(id));
        snapshot.trackingId=id;
        requests.push({addSheet:{properties:{sheetId:id,title:AKSI_BP_LOG_SHEET,hidden:true}}});
        requests.push({updateCells:{range:{sheetId:id,startRowIndex:0,endRowIndex:1,startColumnIndex:0,endColumnIndex:5},
            rows:[{values:AKSI_BP_LOG_HEAD.map(head=>({userEnteredValue:{stringValue:head}}))}],fields:'userEnteredValue'}});
    }
    requests.push(...aksiBpLogRequests(snapshot.trackingId,plan.registrations));
    try {
        await withBackoff(()=>sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests}}));
    } catch(error) {
        const current=await readAksiBpSnapshot(spreadsheetId,prepared.sheetName);
        if (!plan.registrations.every(r=>current.log.some(v=>v.source===r.source && v.sheetId===r.sheetId && v.spm===r.spm && v.nominal===r.nominal))) throw error;
        snapshot.trackingId=current.trackingId;
    }
}

async function syncPembayaranBpFromAksi(prepared) {
    if (!prepared.plan) return prepared.warning;
    const {spreadsheetId,sheetName,snapshot,plan}=prepared;
    const requests=[];
    let appendRow=snapshot.appendRow;
    for (const change of plan.changes) {
        if (change.row) requests.push({updateCells:{range:{sheetId:snapshot.sheetId,startRowIndex:change.row-1,endRowIndex:change.row,
            startColumnIndex:7,endColumnIndex:8},rows:[{values:[{userEnteredValue:{numberValue:change.nominal}}]}],fields:'userEnteredValue'}});
        else {
            if (appendRow>PEMBAYARAN_BP_FIRST_ROW) requests.push(...pembayaranBpCopyRow(snapshot.sheetId,PEMBAYARAN_BP_FIRST_ROW,appendRow));
            requests.push(...pembayaranBpWriteRequests(snapshot.sheetId,appendRow,PEMBAYARAN_BP_RUNS_CREATE,change.cells));
            appendRow++;
        }
    }
    requests.push(...aksiBpLogRequests(snapshot.trackingId,plan.contributions));
    if (!requests.length) return null;
    try {
        await withBackoff(()=>sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests}}));
    } catch(error) {
        const current=await readAksiBpSnapshot(spreadsheetId,sheetName);
        const recorded=plan.contributions.every(r=>current.log.some(v=>v.source===r.source && v.sheetId===r.sheetId && v.spm===r.spm && v.nominal===r.nominal && JSON.stringify(v.details)===JSON.stringify(r.details)));
        const amounts=plan.changes.every(r=>current.payments.filter(v=>v.spm===r.spm).length===1 && current.payments.find(v=>v.spm===r.spm).nominal===r.nominal);
        if (!recorded || !amounts) throw error;
    } finally {forgetPembayaranBpRows(spreadsheetId,sheetName);}
    return null;
}

app.post('/bendahara/aksi-ajuan/pembayaran-bp-preview',async(req,res)=>{
    try {
        if (!trimmed(req.body.transId)) throw aksiBpError('Identitas pengajuan wajib diisi.');
        const sourceId = requireSpreadsheetId(req, res, 'AJUAN');
        if (!sourceId) return;
        const response=await readRanges(sheets,sourceId,[SAKTI_ANTRIAN,"'Monitoring DRPP'!B:I"]);
        const source=(response.data.valueRanges[0].values || []).slice(2)
            .find(row=>String(row[0]).trim()===String(req.body.transId || '').trim());
        if (!source) throw aksiBpError('Pengajuan tidak ditemukan. Muat ulang halaman.',404);
        if (readSaktiLink(source[saktiLinkIndex])) return res.json(publicAksiBpPreview({}));
        const load=()=>prepareAksiPembayaranBp(req,source,response.data.valueRanges[1].values || []);
        const bpId=getSpreadsheetId(req,'PEMBAYARAN_BP');
        const prepared=bpId ? await queuePembayaranBpFinance(bpId,load) : await load();
        res.json(publicAksiBpPreview(prepared));
    } catch(error) {
        if (!error.statusCode) console.error('Preview Pembayaran BP:',error.code || error.message);
        res.status(error.statusCode || 500).json({message:error.statusCode ? error.message : 'Gagal memeriksa SPM di Pembayaran BP. Coba lagi sebelum menyimpan.'});
    }
});

// Looking up a handful of numbers in a row should not re-read the sheet each time
const PEMBAYARAN_BP_SEARCH_TTL_MS = 60 * 1000;

app.get("/bendahara/pembayaran-bp/cari", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const wanted = spmDigits(req.query.spm);
        if (!wanted) return res.status(400).json({ message: "Nomor SPM wajib diisi." });

        const records = await cached(`rows|${spreadsheetId}|${sheetName}`,
            () => readPembayaranBpRecords(spreadsheetId, sheetName), PEMBAYARAN_BP_SEARCH_TTL_MS);

        const matches = pembayaranBpVisibleTo(records, req.viewer)
            .filter(record => spmDigits(record.nomorSpm) === wanted);

        return res.status(200).json({
            data: matches.map(({ tanggalSp2d, nomorSpm, jenis, unitKerja, nilaiSp2d,
                                 buktiBayar, tanggalBayarPenerima, statusBayarPenerima }) => ({
                tanggalSp2d, nomorSpm, jenis, unitKerja, nilaiSp2d,
                buktiBayar, tanggalBayarPenerima, statusBayarPenerima,
            })),
        });
    } catch (error) {
        console.error("Error in GET /bendahara/pembayaran-bp/cari:", error);
        return res.status(500).json({ message: "Gagal mencari data SPM." });
    }
});

// REK KORAN carries no year in its tab name - the year is already in the spreadsheet id.
// Row 6 is the month header, so the data starts at row 7 and index 0 below is column C.
const REK_KORAN_SHEET = "REK KORAN";
const REK_KORAN_RANGE = `'${REK_KORAN_SHEET}'!C7:Q`;
const REK_KORAN_FIRST_ROW = 7;
const REK_KORAN_FIRST_MONTH = 3;   // F, the first of twelve monthly berkas
const REK_KORAN_MONTHS = 12;
const REK_KORAN_MONTH_NAMES = ["JANUARI", "FEBRUARI", "MARET", "APRIL", "MEI", "JUNI",
    "JULI", "AGUSTUS", "SEPTEMBER", "OKTOBER", "NOVEMBER", "DESEMBER"];
const driveFolderIdRekKoran = process.env.DRIVE_FOLDER_ID_REK_KORAN;

const rekKoranMonthColumn = (month) => columnIndexOf("F") + month;

// Named as the sheet already does: "BPP 001_AGUSTUS_2026.pdf". The account number sits
// in a different place per shape - BPP rows end with theirs ("BPP 018 BAKAMLA 1" is
// account 001), BPG rows carry theirs right after the prefix ("BPG 049 ZONA TENGAH").
function rekKoranKode(namaRekening) {
    const nama = normalizeSatker(namaRekening);
    const numbers = nama.match(/\d+/g) || [];
    if (nama.startsWith("RKK")) return "RKK OPS";
    if (numbers.length === 0) return namaRekening;
    if (nama.startsWith("BPP")) return `BPP ${numbers[numbers.length - 1].padStart(3, "0")}`;
    if (nama.startsWith("BPG")) return `BPG ${numbers[0].padStart(3, "0")}`;
    return namaRekening;
}

const rekKoranFileName = (namaRekening, month, year) =>
    `${safePart(rekKoranKode(namaRekening))}_${REK_KORAN_MONTH_NAMES[month]}_${year}.pdf`;

// The two REKENING INDUK rows share one vertically merged block of month cells, so only
// the top row of a merge can be written. Merge coordinates are absolute and zero based.
const rekKoranMergeFollower = (merges, rowNumber, month) => {
    const rowIndex = rowNumber - 1;
    const columnIndex = rekKoranMonthColumn(month);
    return (merges || []).some(merge => {
        const top = merge.startRowIndex ?? 0;
        const left = merge.startColumnIndex ?? 0;
        return rowIndex >= top && rowIndex < merge.endRowIndex
            && columnIndex >= left && columnIndex < merge.endColumnIndex
            && (rowIndex !== top || columnIndex !== left);
    });
};

const rekKoranToRow = (cells, rowNumber, merges) => ({
    rowNumber,
    satker: String(cells?.[0]?.formattedValue ?? "").trim(),
    namaRekening: String(cells?.[1]?.formattedValue ?? "").trim(),
    berkas: Array.from({ length: REK_KORAN_MONTHS }, (_, month) => ({
        ...pembayaranBpLink(cells?.[REK_KORAN_FIRST_MONTH + month]),
        bisaUnggah: !rekKoranMergeFollower(merges, rowNumber, month),
    })),
});

app.get("/bendahara/pembayaran-bp/rek-koran", async (req, res) => {
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        // F:Q hold file drop attachments, so this needs the hyperlinks a grid read carries
        const rows = await cached(`rek-koran|${spreadsheetId}`, async () => {
            const response = await withBackoff(() => sheets.spreadsheets.get({
                spreadsheetId,
                includeGridData: true,
                ranges: [REK_KORAN_RANGE],
                fields: "sheets(merges,data(rowData(values(formattedValue,hyperlink))))",
            }));
            const sheet = response.data.sheets?.[0];
            return (sheet?.data?.[0]?.rowData || [])
                .map((row, index) => rekKoranToRow(row.values, REK_KORAN_FIRST_ROW + index, sheet?.merges))
                .filter(row => row.satker !== "");   // drops the footnote rows below the table
        });

        return res.status(200).json({
            data: scopeToSatker(rows, req.viewer,
                (row, satker) => normalizeSatker(row.satker).includes(satker),
                REK_KORAN_UNIT_KERJA),
        });
    } catch (error) {
        console.error("Error in GET /bendahara/pembayaran-bp/rek-koran:", error);
        return res.status(500).json({ message: "Gagal memuat data Rekening Koran." });
    }
});

// One cell, written in the shape the sheet's own file drop attachments have, so a
// berkas uploaded here is indistinguishable from one dropped into Sheets by hand.
app.patch("/bendahara/pembayaran-bp/rek-koran", handleRekKoranUpload, async (req, res) => {
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = parseInt(req.body.rowNumber, 10);
        const month = parseInt(req.body.bulan, 10);
        if (!Number.isInteger(rowNumber) || rowNumber < REK_KORAN_FIRST_ROW) {
            return res.status(400).json({ message: "Baris tidak valid." });
        }
        if (!Number.isInteger(month) || month < 0 || month >= REK_KORAN_MONTHS) {
            return res.status(400).json({ message: "Bulan tidak valid." });
        }
        if (!req.file) return res.status(400).json({ message: "Berkas wajib diunggah." });

        if (!driveFolderIdRekKoran) {
            console.error("DRIVE_FOLDER_ID_REK_KORAN belum diatur - upload dibatalkan.");
            return res.status(503).json({ message: "Folder penyimpanan belum dikonfigurasi. Hubungi admin." });
        }
        if (!await requireGajiDriveReady(res, "Token Rekening Koran")) return;

        const saved = await queuePembayaranBpFinance(spreadsheetId, async () => {
            const snapshot = await withBackoff(() => sheets.spreadsheets.get({
                spreadsheetId,
                includeGridData: true,
                ranges: [`'${REK_KORAN_SHEET}'!C${rowNumber}:Q${rowNumber}`],
                fields: "sheets(properties(sheetId),merges,data(rowData(values(formattedValue,hyperlink,userEnteredValue(stringValue),textFormatRuns(startIndex,format(link(uri)))))))",
            }));
            const sheet = snapshot.data.sheets?.[0];
            const cells = sheet?.data?.[0]?.rowData?.[0]?.values;
            const target = rekKoranToRow(cells, rowNumber, sheet?.merges);

            if (!target.satker) return { status: 404, message: "Baris tidak ditemukan, muat ulang halaman." };
            // Rows are addressed by position, so a row inserted above would move the target
            if (normalizeSatker(target.satker) !== normalizeSatker(req.body.expectedSatker)
                || normalizeSatker(target.namaRekening) !== normalizeSatker(req.body.expectedNamaRekening)) {
                return { status: 409, message: "Data sudah berubah, muat ulang halaman." };
            }
            if (!target.berkas[month].bisaUnggah) {
                return { status: 409, message: "Sel ini digabung dengan baris di atasnya." };
            }

            const nama = rekKoranFileName(target.namaRekening, month, getRequestYear(req));
            const oldUrl = target.berkas[month].url;
            const url = await replaceDriveAttachment(req.file, driveFolderIdRekKoran, oldUrl, nama);
            if (url === oldUrl && hasAttachmentCellValue(cells?.[REK_KORAN_FIRST_MONTH + month], nama, url)) {
                backendRequestCache.delete(`rek-koran|${spreadsheetId}`);
                return { nama, url };
            }

            const sheetId = sheet.properties.sheetId;
            const columnIndex = rekKoranMonthColumn(month);
            await withBackoff(() => sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: { requests: [{ updateCells: {
                    range: { sheetId, startRowIndex: rowNumber - 1, endRowIndex: rowNumber,
                        startColumnIndex: columnIndex, endColumnIndex: columnIndex + 1 },
                    rows: [{ values: [{
                        userEnteredValue: { stringValue: nama },
                        textFormatRuns: [{ startIndex: 0, format: { link: { uri: url } } }],
                    }] }],
                    fields: "userEnteredValue,textFormatRuns",
                }}] },
            }));

            backendRequestCache.delete(`rek-koran|${spreadsheetId}`);
            // Best effort: the cell already points at the new berkas, so a leftover old file
            // must not turn a successful upload into an error
            if (oldUrl !== url) {
                await deleteOwnedDriveFiles([oldUrl], driveFolderIdRekKoran)
                    .catch(error => console.error("Gagal menghapus berkas Rekening Koran lama:", error?.message || error));
            }

            return { nama, url };
        });
        if (saved.status) return res.status(saved.status).json({ message: saved.message });
        return res.status(200).json({ message: `${saved.nama} berhasil diunggah.`, berkas: saved });
    } catch (error) {
        console.error("Error in PATCH /bendahara/pembayaran-bp/rek-koran:", error);
        return res.status(500).json({ message: "Gagal mengunggah berkas Rekening Koran." });
    }
});

app.get("/bendahara/pembayaran-bp/bukti-setor", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const records = await cached(`rows|${spreadsheetId}|${sheetName}`,
            () => readPembayaranBpRecords(spreadsheetId, sheetName), PEMBAYARAN_BP_SEARCH_TTL_MS);

        const wanted = spmDigits(req.query.spm);
        const includeEmpty = req.query.includeEmpty === "true";
        const data = {};
        for (const record of records) {
            const spm = spmDigits(record.nomorSpm);
            if (!spm || data[spm]?.ada || data[spm]?.tidakPerlu || (wanted && spm !== wanted)) continue;
            const ada = Boolean(record.buktiBayarDepositPajak.nama);
            const tidakPerlu = normalizeSatker(record.statusPajak) === STATUS_PAJAK_TANPA_DEPOSIT;
            if (ada || tidakPerlu || includeEmpty) data[spm] = { ada, tidakPerlu, url: record.buktiBayarDepositPajak.url };
        }

        return res.status(200).json({ data });
    } catch (error) {
        console.error("Error in GET /bendahara/pembayaran-bp/bukti-setor:", error);
        return res.status(500).json({ message: "Gagal memuat status Bukti Setor." });
    }
});

const TUP_JENIS_MULAI = "TUP";
const TUP_JENIS_BELANJA = "GTUP NIHIL";
const TUP_JENIS_TUTUP = "PENGEMBALIAN TUP";
const TUP_JENIS = [TUP_JENIS_MULAI, TUP_JENIS_BELANJA, TUP_JENIS_TUTUP];
const TUP_JENIS_COLUMN = columnIndexOf("E");

// Store force closure in a note on the opening row's Jenis cell. Binding the marker
// to its SPM prevents a note copied from the sheet's template row closing a new TUP.
const tupClosePrefix = (nomorSpm) => `[PORIKU_TUP:${encodeURIComponent(nomorSpm)}]`;
const tupCloseDate = (note, nomorSpm) => {
    const prefix = tupClosePrefix(nomorSpm);
    return note?.split("\n")
        .filter(line => line.startsWith(prefix))
        .map(line => line.slice(prefix.length))
        .find(date => PEMBAYARAN_BP_DATE.test(date)) || "";
};

async function readPembayaranTup(spreadsheetId, sheetName) {
    const sheet = await readPembayaranBpGrid(spreadsheetId, sheetName, true);
    const rows = sheet?.data?.[0]?.rowData || [];
    const notes = new Map(rows.flatMap((row, index) => {
        // The grid starts in B, so E is at offset 3.
        const note = row.values?.[TUP_JENIS_COLUMN - 1]?.note;
        return note ? [[PEMBAYARAN_BP_FIRST_ROW + index, note]] : [];
    }));
    return {
        sheetId: sheet?.properties?.sheetId,
        notes,
        cycles: buildTupCycles(pembayaranBpRecordsFromGrid(rows), notes),
    };
}

// Each group still runs from one opening TUP to the next. Evaluate its final balance
// so a temporary zero followed by more spending does not close an overdrawn cycle.
function buildTupCycles(records, notes) {
    const ordered = records
        .filter(record => TUP_JENIS.includes(normalizeSatker(record.jenis)))
        .sort((a, b) => sheetDateKey(a.tanggalSp2d).localeCompare(sheetDateKey(b.tanggalSp2d))
            || a.rowNumber - b.rowNumber);

    const cycles = [];
    for (const record of ordered) {
        const jenis = normalizeSatker(record.jenis);
        if (jenis === TUP_JENIS_MULAI || cycles.length === 0) {
            cycles.push({ nomor: cycles.length + 1, rows: [] });
        }
        const cycle = cycles[cycles.length - 1];
        cycle.rows.push(record);
    }

    return cycles.map(cycle => {
        const nilai = (jenis) => cycle.rows
            .filter(row => normalizeSatker(row.jenis) === jenis)
            .reduce((sum, row) => sum + (parseRupiah(row.nilaiSp2d) || 0), 0);
        const tanggal = cycle.rows.map(row => row.tanggalSp2d).filter(Boolean);
        const masuk = nilai(TUP_JENIS_MULAI);
        const sisa = masuk - nilai(TUP_JENIS_BELANJA) - nilai(TUP_JENIS_TUTUP);
        const adaPengembalian = cycle.rows.some(row => normalizeSatker(row.jenis) === TUP_JENIS_TUTUP);
        const pembuka = cycle.rows[0];
        const tanggalTutupPaksa = tupCloseDate(notes.get(pembuka.rowNumber), pembuka.nomorSpm);
        const selesai = Boolean(tanggalTutupPaksa) || (sisa >= 0 && (adaPengembalian || (masuk > 0 && sisa === 0)));
        return {
            ...cycle,
            selesai,
            sisa,
            ditutupPaksa: Boolean(tanggalTutupPaksa),
            tanggalMulai: tanggal[0] || "",
            tanggalSelesai: tanggalTutupPaksa || (selesai ? tanggal.at(-1) || "" : ""),
        };
    });
}

function ringkasPengeluaranTup(rows) {
    const perSatker = new Map();
    for (const row of rows) {
        if (normalizeSatker(row.jenis) !== TUP_JENIS_BELANJA) continue;
        const key = normalizeSatker(row.unitKerja);
        const group = perSatker.get(key) ?? {
            key,
            unitKerja: String(row.unitKerja ?? "").trim().replace(/\s+/g, " "),
            total: 0,
        };
        group.total += parseRupiah(row.nilaiSp2d) || 0;
        perSatker.set(key, group);
    }
    return [...perSatker.values()].sort((a, b) => a.unitKerja.localeCompare(b.unitKerja, "id"));
}

app.get("/bendahara/pembayaran-bp/tup", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const { cycles } = await cached(`tup|${spreadsheetId}|${sheetName}`,
            () => readPembayaranTup(spreadsheetId, sheetName), PEMBAYARAN_BP_SEARCH_TTL_MS);

        // Older unresolved cycles remain in Riwayat TUP.
        const last = cycles[cycles.length - 1];
        const aktif = last && !last.selesai ? last : null;

        return res.status(200).json({
            cycles,
            year: getRequestYear(req),
            pengeluaranPerSatker: ringkasPengeluaranTup(aktif?.rows ?? []),
            aktif: aktif ? aktif.nomor : null,
            sisa: aktif ? aktif.sisa : 0,
        });
    } catch (error) {
        console.error("Error in GET /bendahara/pembayaran-bp/tup:", error);
        return res.status(500).json({ message: "Gagal memuat data TUP." });
    }
});

app.post("/bendahara/pembayaran-bp/tup/tutup-paksa", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const { rowNumber, nomorSpm, tanggalSp2d, expectedSisa, expectedYear } = req.body;
        if (!Number.isInteger(rowNumber) || rowNumber < PEMBAYARAN_BP_FIRST_ROW
            || typeof nomorSpm !== "string" || typeof tanggalSp2d !== "string" || !Number.isFinite(expectedSisa)) {
            return res.status(400).json({ message: "Data siklus TUP tidak valid." });
        }
        const changed = () => res.status(409).json({ message: "Data TUP sudah berubah. Periksa kembali sisa TUP." });
        if (expectedYear !== getRequestYear(req)) return changed();

        const saved = await queuePembayaranBpFinance(spreadsheetId, async () => {
            const { cycles, sheetId, notes } = await readPembayaranTup(spreadsheetId, sheetName);
            const cycle = cycles.find(({ rows: [first] }) =>
                first.rowNumber === rowNumber && first.nomorSpm === nomorSpm && first.tanggalSp2d === tanggalSp2d);
            if (!cycle) return false;
            if (cycle.ditutupPaksa) return true;
            if (cycle.selesai || cycle.sisa >= 0 || cycle.sisa !== expectedSisa) return false;

            const tanggal = getFormattedDate().fullDateFormat.split("-").reverse().join("-");
            const marker = `${tupClosePrefix(nomorSpm)}${tanggal}`;
            const note = [notes.get(rowNumber), marker].filter(Boolean).join("\n");
            await withBackoff(() => sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: { requests: [{ updateCells: {
                    start: { sheetId, rowIndex: rowNumber - 1, columnIndex: TUP_JENIS_COLUMN },
                    rows: [{ values: [{ note }] }],
                    fields: "note",
                } }] },
            }));
            return true;
        });
        if (!saved) return changed();
        forgetPembayaranBpRows(spreadsheetId, sheetName);
        return res.status(200).json({ message: "Siklus TUP berhasil ditutup paksa." });
    } catch (error) {
        console.error("Error in POST /bendahara/pembayaran-bp/tup/tutup-paksa:", error);
        return res.status(500).json({ message: "Gagal menutup paksa siklus TUP." });
    }
});

app.get("/bendahara/pembayaran-bp/options", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;
        return res.status(200).json(await pembayaranBpFormOptions(spreadsheetId, sheetName));
    } catch (error) {
        console.error("Error in GET /bendahara/pembayaran-bp/options:", error);
        return res.status(500).json({ message: "Gagal memuat pilihan Pembayaran BP." });
    }
});

app.post("/bendahara/pembayaran-bp", handlePembayaranBpUpload, async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const options = await pembayaranBpFormOptions(spreadsheetId, sheetName);
        // Validated before uploading, so a rejected form leaves no orphan in Drive
        const dry = pembayaranBpCells(req.body, { buktiBayar: {}, buktiBayarDepositPajak: {} }, options);
        if (!dry.ok) return res.status(400).json({ message: dry.message });

        const nomorSpm = paddedNomorSpm(dry);
        const spm = spmDigits(nomorSpm) || "0";
        const year = getRequestYear(req);
        const saved = await queuePembayaranBpFinance(spreadsheetId, async () => {
            const { data } = await readRange(sheets, spreadsheetId, `'${sheetName}'!C${PEMBAYARAN_BP_FIRST_ROW}:D`);
            const rows = data.values || [];
            const matches = rows.flatMap(([, value], index) => {
                const existingSpm = String(value ?? "").replace(/\D/g, "").replace(/^0+(?=\d)/, "");
                return existingSpm === spm
                    ? [PEMBAYARAN_BP_FIRST_ROW + index] : [];
            });
            if (matches.length > 1) {
                res.status(409).json({
                    message: `Nomor SPM ${nomorSpm} sudah ada di beberapa baris. Periksa data ganda sebelum menyimpan.`,
                });
                return null;
            }

            const [existingRow] = matches;
            let current;
            if (req.body.overrideRowNumber !== undefined) {
                if (!existingRow || String(existingRow) !== req.body.overrideRowNumber || year !== req.body.overrideYear) {
                    res.status(409).json({ message: "Data Pembayaran BP sudah berubah. Klik Simpan untuk memeriksa ulang." });
                    return null;
                }
                current = await loadPembayaranBpRow(req, res, spreadsheetId, sheetName, existingRow, {
                    nomorSpm: String(rows[existingRow - PEMBAYARAN_BP_FIRST_ROW][1]).trim(),
                });
                if (!current) return null;
            } else if (existingRow) {
                const details = await readRange(sheets, spreadsheetId, `'${sheetName}'!E${existingRow}:H${existingRow}`);
                const [jenis, , unitKerja, nilaiSp2d] = details.data.values?.[0] || [];
                res.status(409).json({
                    code: "DUPLICATE_NOMOR_SPM",
                    message: `Nomor SPM ${nomorSpm} sudah ada di Pembayaran BP.`,
                    nomorSpm, rowNumber: existingRow, year,
                    jenis: trimmed(jenis),
                    unitKerja: trimmed(unitKerja),
                    nilaiSp2d: trimmed(nilaiSp2d),
                });
                return null;
            }

            const links = await pembayaranBpLinks(req, res, nomorSpm, current?.links);
            if (!links) return null;
            const built = pembayaranBpCells(req.body, links, options);
            if (!built.ok) {
                res.status(400).json({ message: built.message });
                return null;
            }

            const sheetId = await pembayaranBpSheetId(spreadsheetId, sheetName);
            const row = existingRow ?? PEMBAYARAN_BP_FIRST_ROW + rows.length;
            const runs = existingRow ? PEMBAYARAN_BP_RUNS_EDIT : PEMBAYARAN_BP_RUNS_CREATE;

            await withBackoff(() => sheets.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: { requests: [
                    ...(!existingRow && row > PEMBAYARAN_BP_FIRST_ROW
                        ? pembayaranBpCopyRow(sheetId, PEMBAYARAN_BP_FIRST_ROW, row) : []),
                    ...pembayaranBpWriteRequests(sheetId, row, runs, built.cells),
                ]},
            }));
            const warning = await syncSaktiDatesAfterPayment(req, nomorSpm);
            return { row, warning, replaced: Boolean(existingRow) };
        });
        if (!saved) return;
        forgetPembayaranBpRows(spreadsheetId, sheetName);

        const message = saved.replaced ? "Data berhasil ditimpa." : "Data berhasil disimpan.";
        return res.status(saved.replaced ? 200 : 201).json({ message: message + saved.warning, rowNumber: saved.row });
    } catch (error) {
        console.error("Error in POST /bendahara/pembayaran-bp:", error);
        return res.status(500).json({ message: "Gagal menyimpan data Pembayaran BP." });
    }
});

app.delete("/bendahara/pembayaran-bp", async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = parseInt(req.query.rowNumber, 10);
        if (!Number.isInteger(rowNumber) || rowNumber < PEMBAYARAN_BP_FIRST_ROW) {
            return res.status(400).json({ message: "Baris tidak valid." });
        }

        const target=await queuePembayaranBpFinance(spreadsheetId,async()=>{
            const current=await loadPembayaranBpRow(req,res,spreadsheetId,sheetName,rowNumber,{
                no:String(req.query.expectedNo ?? '').trim(),nomorSpm:String(req.query.expectedNomorSpm ?? '').trim(),
            });
            if (!current) return null;
            const snapshot=await readAksiBpSnapshot(spreadsheetId,sheetName);
            const spm=spmDigits(current.nomorSpm);
            const reset=snapshot.payments.filter(p=>p.spm===spm).length===1 ? aksiBpMoveLog(snapshot,spm) : [];
            // A dimension deletion must not be replayed after an ambiguous network failure.
            await sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests:[
                ...reset,{deleteDimension:{range:{sheetId:snapshot.sheetId,dimension:'ROWS',startIndex:rowNumber-1,endIndex:rowNumber}}},
            ]}});
            return { ...current, warning: await syncSaktiDatesAfterPayment(req, current.nomorSpm) };
        });
        if (!target) return;

        forgetPembayaranBpRows(spreadsheetId, sheetName);

        // After the row is gone, so a failed delete keeps the files too
        await deleteOwnedDriveFiles([target.links.buktiBayar.url, target.links.buktiBayarDepositPajak.url],
            driveFolderIdPembayaranBp);

        return res.status(200).json({ message: "Data berhasil dihapus." + target.warning });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({message:error.message});
        console.error("Error in DELETE /bendahara/pembayaran-bp:", error);
        return res.status(500).json({ message: "Gagal menghapus data Pembayaran BP." });
    }
});

app.patch("/bendahara/pembayaran-bp", handlePembayaranBpUpload, async (req, res) => {
    const sheetName = pembayaranBpSheetName(req);
    try {
        const spreadsheetId = pembayaranBpSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = parseInt(req.body.rowNumber, 10);
        if (!Number.isInteger(rowNumber) || rowNumber < PEMBAYARAN_BP_FIRST_ROW) {
            return res.status(400).json({ message: "Baris tidak valid." });
        }

        const options = await pembayaranBpFormOptions(spreadsheetId, sheetName);
        const dry = pembayaranBpCells(req.body, { buktiBayar: {}, buktiBayarDepositPajak: {} }, options);
        if (!dry.ok) return res.status(400).json({ message: dry.message });

        const saved=await queuePembayaranBpFinance(spreadsheetId,async()=>{
            const target=await loadPembayaranBpRow(req,res,spreadsheetId,sheetName,rowNumber,{
                no:String(req.body.expectedNo ?? '').trim(),nomorSpm:String(req.body.expectedNomorSpm ?? '').trim(),
            });
            if (!target) return false;
            const oldSpm=spmDigits(target.nomorSpm),newSpm=spmDigits(paddedNomorSpm(dry));
            const move=oldSpm!==newSpm ? aksiBpMoveLog(await readAksiBpSnapshot(spreadsheetId,sheetName),oldSpm,newSpm) : [];
            const links=await pembayaranBpLinks(req,res,paddedNomorSpm(dry),target.links);
            if (!links) return false;
            const built=pembayaranBpCells(req.body,links,options);
            if (!built.ok) {res.status(400).json({message:built.message});return false;}
            const sheetId=await pembayaranBpSheetId(spreadsheetId,sheetName);
            await withBackoff(()=>sheets.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests:[
                ...pembayaranBpWriteRequests(sheetId,rowNumber,PEMBAYARAN_BP_RUNS_EDIT,built.cells),...move,
            ]}}));
            return { warning: await syncSaktiDatesAfterPayment(req, target.nomorSpm, paddedNomorSpm(built)) };
        });
        if (!saved) return;
        forgetPembayaranBpRows(spreadsheetId, sheetName);

        return res.status(200).json({ message: "Data berhasil diperbarui." + saved.warning, rowNumber });
    } catch (error) {
        if (error.statusCode) return res.status(error.statusCode).json({message:error.message});
        console.error("Error in PATCH /bendahara/pembayaran-bp:", error);
        return res.status(500).json({ message: "Gagal memperbarui data Pembayaran BP." });
    }
});

// --- Kelola KKP: transaksi ----------------------------------------------------
// The KKP register, on its own tab of the Pembayaran BP spreadsheet. The tab name carries
// no year - the year is already in the spreadsheet id, the same arrangement REK KORAN
// uses. Sitting beside PEMBAYARAN BP is what makes Status derivable rather than typed:
// once a Kode's rows carry a Nomor SPM, the payment sheet already says whether it was
// paid, so nothing here has to be kept in step by hand.

const DATABASE_KKP_SHEET = "Database KKP";
const DATABASE_KKP_FIRST_ROW = 2;   // row 1 is the header

// Spelled as the sheet spells them: a different wording there is a change here only.
const KKP_BELUM = "Belum Terbayarkan";
const KKP_SUDAH = "Sudah Terbayarkan";

// index is the sheet column, 0 based - unlike Pembayaran BP the read starts at A.
const KKP_COLUMNS = [
    { index: 0,  key: "no" },                                // A
    { index: 1,  key: "timestamp" },                         // B
    { index: 2,  key: "tanggalTransaksi" },                  // C
    { index: 3,  key: "namaPic" },                           // D
    { index: 4,  key: "namaPejalan" },                       // E
    { index: 5,  key: "unitKerja" },                         // F
    { index: 6,  key: "keterangan" },                        // G
    { index: 7,  key: "transaksiVia" },                      // H
    { index: 8,  key: "nominal" },                           // I
    { index: 9,  key: "kode" },                              // J
    { index: 10, key: "status" },                            // K
    { index: 11, key: "nomorSpm" },                          // L
    { index: 12, key: "buktiTransaksi", link: true },        // M
];
const KKP_RANGE = `'${DATABASE_KKP_SHEET}'!A${DATABASE_KKP_FIRST_ROW}:M`;

const KKP_TRANSAKSI_VIA = ["Traveloka", "Tiket.com", "Payment Link", "EDC", "Shopee",
    "Tokopedia", "Gojek/Grab", "KAI Access", "Pembelian Lisensi"];

const KKP_LABEL = {
    namaPic: "Nama PIC", namaPejalan: "Nama Pejalan", unitKerja: "Unit Kerja",
    keterangan: "Keterangan Penggunaan KKP",
};

// Curated where slicing reads badly or would collide; everything else follows the rule
// below. Keyed on normalizeSatker of anggaran_unit_kerja.nama - SATKER_UNIT_KERJA cannot
// be reused, it keys on the account names, which are spelled differently.
const KKP_KODE_PREFIX = {
    "BIRO SARANA DAN PRASARANA": "SARPRAS",
    "BIRO UMUM TU RUMGA": "DOM",   // the spelling UNIT_KERJA_AJUAN_ALIAS already uses
    "DIT DATA DAN INFORMASI": "DATIN",
    "DIT OPERASI LAUT": "OPSLA",
    "DIT OPERASI UDARA": "OPSUD",
    "UNIT PENINDAKAN HUKUM": "UPH",
};
// Words that say what kind of unit it is rather than which one, so they carry nothing
// into a code: dropping them is what keeps ZONA MARITIM BARAT and TENGAH apart.
const KKP_KATA_UMUM = new Set(["BIRO", "DIT", "DIREKTORAT", "UNIT", "PUSAT", "MARITIM", "DAN"]);
// Long enough for PERENCANAAN and INSPEKTORAT, which are one word and cannot be shortened
// without a curated entry above; every registered unit kerja is distinct within it.
const KKP_PREFIX_MAKS = 12;

function kkpPrefix(nama) {
    const kunci = normalizeSatker(nama);
    if (KKP_KODE_PREFIX[kunci]) return KKP_KODE_PREFIX[kunci];
    const sisa = kunci.split(" ").filter(kata => !KKP_KATA_UMUM.has(kata)).join("");
    return sisa.replace(/[^A-Z]/g, "").slice(0, KKP_PREFIX_MAKS) || "KKP";
}

function kkpToRecord(cells, rowNumber) {
    const record = { rowNumber };
    for (const column of KKP_COLUMNS) {
        const cell = cells?.[column.index];
        // Column M is a file drop attachment, exactly like Pembayaran BP's M and S
        record[column.key] = column.link ? pembayaranBpLink(cell) : trimmed(cell?.formattedValue);
    }
    return record;
}

// The payment sheet's verdict per SPM. Either answer means the money moved: a finished
// Status Bayar Penerima, or a Bukti Bayar file on a row whose status is not filled in yet.
// Also carries the Nilai SP2D, summed because one SPM can occupy more than one row there.
function kkpRingkasSpm(records) {
    const ringkas = new Map();
    for (const record of records) {
        const spm = spmDigits(record.nomorSpm);
        if (!spm) continue;
        const item = ringkas.get(spm) || { lunas: false, nilai: 0 };
        if (bayarSelesai(record.statusBayarPenerima) || record.buktiBayar.nama) item.lunas = true;
        const nilai = parseRupiah(record.nilaiSp2d);
        if (!Number.isNaN(nilai)) item.nilai += nilai;
        ringkas.set(spm, item);
    }
    return ringkas;
}

// One entry per Kode - a Kode is one SPM, so its rows share a single verdict. Rows with no
// Kode still group, under "", so a hand-edited sheet never hides a row from the screen.
function kkpGrup(baris, ringkasSpm) {
    const grup = new Map();
    for (const row of baris) {
        const kunci = normalizeSatker(row.kode);
        let item = grup.get(kunci);
        if (!item) {
            item = { kode: row.kode, unitKerja: row.unitKerja, nomorSpm: "", total: 0, baris: [] };
            grup.set(kunci, item);
        }
        if (!item.nomorSpm && row.nomorSpm) item.nomorSpm = row.nomorSpm;
        if (!item.unitKerja) item.unitKerja = row.unitKerja;
        const nominal = parseRupiah(row.nominal);
        item.total += Number.isNaN(nominal) ? 0 : nominal;
        item.baris.push(row);
    }
    for (const item of grup.values()) {
        const bayar = item.kode && item.nomorSpm ? ringkasSpm.get(spmDigits(item.nomorSpm)) : null;
        item.lunas = Boolean(bayar?.lunas);
        item.status = item.lunas ? KKP_SUDAH : KKP_BELUM;
        // The SP2D paid what the payment sheet says, not what the register adds up to, so a
        // gap means one of the two is wrong. The status still flips - the money did move -
        // and the difference is reported beside it rather than silently swallowed.
        item.nilaiSpm = bayar ? bayar.nilai : null;
        item.selisih = item.lunas ? item.total - bayar.nilai : 0;
    }
    return grup;
}

const unitKkpUntukPencocokan = (unit) => normalizeSatker(aksiUnitKerja(unit) || unit);

function cocokkanSpmKkp({ baris, grup, pembayaran, ringkasSpm }) {
    const spmTerpakai = new Set(baris.map(row => spmDigits(row.nomorSpm)).filter(Boolean));
    const menurutNominal = new Map();
    for (const item of grup.values()) {
        if (!item.kode || item.lunas || item.nomorSpm || !Number.isSafeInteger(item.total) || item.total <= 0) continue;
        const kelompok = menurutNominal.get(item.total) || { kode: [], spm: new Map() };
        kelompok.kode.push(item);
        menurutNominal.set(item.total, kelompok);
    }
    for (const record of pembayaran) {
        if (!cocokJenis(record.jenis, "GUP KKP") || !/^\d+$/.test(record.nomorSpm)) continue;
        const spm = spmDigits(record.nomorSpm);
        const nilai = parseRupiah(record.nilaiSp2d);
        const kelompok = menurutNominal.get(nilai);
        // A shared SPM can span several payment rows. An individual amount must also
        // cover that SPM's full value before we link an entire KKP group to it.
        if (!spm || spmTerpakai.has(spm) || !kelompok || ringkasSpm.get(spm)?.nilai !== nilai) continue;
        const calon = kelompok.spm.get(spm) || { nomorSpm: record.nomorSpm.padStart(5, "0"), unit: new Set() };
        calon.unit.add(unitKkpUntukPencocokan(record.unitKerja));
        kelompok.spm.set(spm, calon);
    }

    const pasangan = [];
    for (const { kode, spm } of menurutNominal.values()) {
        const calon = [...spm.values()];
        if (!calon.length) continue;
        if (kode.length === 1 && calon.length === 1) {
            pasangan.push({ item: kode[0], nomorSpm: calon[0].nomorSpm });
            continue;
        }
        const unitKode = kode.map(item => ({ item, unit: unitKkpUntukPencocokan(item.unitKerja) }));
        for (const { item, unit } of unitKode) {
            if (!unit || unitKode.filter(kandidat => kandidat.unit === unit).length !== 1) continue;
            const pilihan = calon.filter(kandidat => kandidat.unit.has(unit));
            if (pilihan.length !== 1) continue;
            if (unitKode.filter(kandidat => kandidat.unit && pilihan[0].unit.has(kandidat.unit)).length !== 1) continue;
            pasangan.push({ item, nomorSpm: pilihan[0].nomorSpm });
        }
    }
    return pasangan;
}

async function isiSpmOtomatisKkp(spreadsheetId, konteks) {
    const pasangan = cocokkanSpmKkp(konteks);
    if (!pasangan.length) return konteks.grup;

    const perubahan = pasangan.flatMap(({ item, nomorSpm }) => {
        const status = konteks.ringkasSpm.get(spmDigits(nomorSpm)).lunas ? KKP_SUDAH : KKP_BELUM;
        return item.baris.map(row => ({ row, status, nomorSpm }));
    });
    const data = perubahan.map(({ row, status, nomorSpm }) => ({
        range: `'${DATABASE_KKP_SHEET}'!K${row.rowNumber}:L${row.rowNumber}`,
        values: [[status, nomorSpm]],
    }));
    await writeRanges(sheets, spreadsheetId, data, "RAW");

    for (const { row, status, nomorSpm } of perubahan) Object.assign(row, { nomorSpm, status });
    return kkpGrup(konteks.baris, konteks.ringkasSpm);
}

// Correcting column K is a courtesy to whoever opens the spreadsheet itself - the response
// already carries the derived status, so a failed write must not fail the read.
async function selaraskanStatusKkp(spreadsheetId, grup) {
    const data = [];
    for (const item of grup.values()) {
        for (const row of item.baris) {
            if (row.status === item.status) continue;
            data.push({ range: `'${DATABASE_KKP_SHEET}'!K${row.rowNumber}`, values: [[item.status]] });
        }
    }
    if (data.length === 0) return;
    try {
        await writeRanges(sheets, spreadsheetId, data);
    } catch (error) {
        console.error("Gagal menyelaraskan Status di Database KKP:", error?.message || error);
    }
}

const nominalKkp = (nilai) => {
    const angka = parseRupiah(nilai);
    return Number.isNaN(angka) ? 0 : angka;
};

const bentukTransaksiKkp = (row) => ({
    rowNumber: row.rowNumber, no: row.no, timestamp: row.timestamp,
    tanggalTransaksi: row.tanggalTransaksi, namaPic: row.namaPic, namaPejalan: row.namaPejalan,
    unitKerja: row.unitKerja, keterangan: row.keterangan, transaksiVia: row.transaksiVia,
    nominal: nominalKkp(row.nominal), kode: row.kode, nomorSpm: row.nomorSpm,
    buktiTransaksi: row.buktiTransaksi,
});

// dd-mm-yyyy, as every other date on this spreadsheet is written. Text rather than a
// serial: the tab is plain, with no number format for a serial to render through.
function kkpTanggal(nilai) {
    const cocok = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed(nilai));
    if (!cocok) return null;
    const [, tahun, bulan, hari] = cocok;
    if (Number(bulan) < 1 || Number(bulan) > 12 || Number(hari) < 1 || Number(hari) > 31) return null;
    return `${hari}-${bulan}-${tahun}`;
}

const selTeksKkp = (nilai) => ({ userEnteredValue: { stringValue: String(nilai) } });
const selAngkaKkp = (nilai) => ({ userEnteredValue: { numberValue: nilai } });
// Same shape as the sheet's own file drop attachments, the reason pembayaranBpLink can
// read it back. =HYPERLINK cannot be used: this locale separates arguments with ";".
const selTautanKkp = (link) => link?.nama
    ? {
        userEnteredValue: { stringValue: link.nama },
        ...(link.url ? { textFormatRuns: [{ startIndex: 0, format: { link: { uri: link.url } } }] } : {}),
    }
    : {};

function periksaTransaksiKkp(body) {
    const tanggal = kkpTanggal(body?.tanggalTransaksi);
    if (!tanggal) return { message: "Tanggal Transaksi bukan tanggal yang sah." };

    const teks = {};
    for (const key of Object.keys(KKP_LABEL)) {
        teks[key] = trimmed(body?.[key]);
        if (!teks[key]) return { message: `${KKP_LABEL[key]} wajib diisi.` };
    }

    const via = KKP_TRANSAKSI_VIA.find(item => normalizeSatker(item) === normalizeSatker(body?.transaksiVia));
    if (!via) return { message: `Transaksi Via "${trimmed(body?.transaksiVia)}" tidak dikenal.` };

    // A negative nominal is a refund, so only a value holding no digit at all is refused.
    // Zero is refused too: a transaksi that moved nothing is a typo, not a record.
    const nominal = parseRupiah(body?.nominal);
    if (Number.isNaN(nominal)) return { message: "Nominal bukan angka." };
    if (nominal === 0) return { message: "Nominal tidak boleh nol." };

    return { nilai: { tanggal, ...teks, via, nominal } };
}

// A-M in one go. Unlike Pembayaran BP this tab holds no formulas, so there are no runs to
// step around and the whole row is written at once.
const kkpBarisSel = (nilai, { no, timestamp, kode, status, nomorSpm, bukti }) => [
    selAngkaKkp(no),
    selTeksKkp(timestamp),
    selTeksKkp(nilai.tanggal),
    selTeksKkp(nilai.namaPic),
    selTeksKkp(nilai.namaPejalan),
    selTeksKkp(nilai.unitKerja),
    selTeksKkp(nilai.keterangan),
    selTeksKkp(nilai.via),
    selAngkaKkp(nilai.nominal),
    selTeksKkp(kode),
    selTeksKkp(status),
    nomorSpm ? selTeksKkp(nomorSpm) : {},
    selTautanKkp(bukti),
];

const kkpTulisBaris = (sheetId, row, values, mulai = 0) => ({
    updateCells: {
        range: {
            sheetId, startRowIndex: row - 1, endRowIndex: row,
            startColumnIndex: mulai, endColumnIndex: mulai + values.length,
        },
        rows: [{ values }],
        fields: "userEnteredValue,textFormatRuns",
    },
});

const driveFolderIdBuktiKkp = process.env.DRIVE_FOLDER_ID_BUKTI_KKP;
const uploadKkp = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: PEMBAYARAN_BP_MAX_FILE_MB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const tipe = file.mimetype === "application/octet-stream" ? mime.lookup(file.originalname) : file.mimetype;
        if (tipe !== "application/pdf" && !/^image\/[a-z0-9][a-z0-9.+-]*$/i.test(tipe)) {
            return cb(new Error("Berkas harus berformat PDF atau gambar."));
        }
        file.mimetype = tipe;
        cb(null, true);
    },
});
const handleKkpUpload = runPembayaranBpUpload(uploadKkp.single("buktiTransaksi"));

// Named by the Kode and the moment, so two receipts on one Kode never collide and the
// folder stays browsable. Returns null once it has already answered the request.
async function unggahBuktiKkp(req, res, kode) {
    if (!req.file) return {};
    if (!driveFolderIdBuktiKkp) {
        console.error("DRIVE_FOLDER_ID_BUKTI_KKP belum diatur - upload dibatalkan.");
        res.status(503).json({ message: "Folder penyimpanan Bukti Transaksi belum dikonfigurasi." });
        return null;
    }
    if (!await requireGajiDriveReady(res, "Token Bukti Transaksi KKP")) return null;
    const { mimetype } = req.file;
    const ekstensi = mime.extension(mimetype) || /^image\/(?:[a-z0-9]+[.-])*([a-z0-9]+)(?:\+[a-z0-9]+)?$/i.exec(mimetype)?.[1];
    const timestamp = getFormattedDate().fullDateTimeFormat.replace(/\D/g, "");
    const nama = `${safePart(kode) || "KKP"} ${timestamp}${ekstensi ? `.${ekstensi}` : ""}`;
    return { nama, url: await uploadToDriveFolder(req.file, driveFolderIdBuktiKkp, nama) };
}

// Fetch both tabs together inside the write queue so a refresh uses current amounts
// and cannot assign an SPM using stale KKP row positions.
async function konteksKkp(req, spreadsheetId) {
    const sheetName = pembayaranBpSheetName(req);
    const response = await withBackoff(() => sheets.spreadsheets.get({
        spreadsheetId,
        includeGridData: true,
        ranges: [KKP_RANGE, `'${sheetName}'!${PEMBAYARAN_BP_RANGE}`],
        fields: "sheets(properties(sheetId,title),data(rowData(values(formattedValue,hyperlink))))",
    }));
    const tabs = response.data.sheets || [];
    const kkp = tabs.find(tab => tab.properties.title === DATABASE_KKP_SHEET);
    const bp = tabs.find(tab => tab.properties.title === sheetName);
    if (!kkp || !bp) throw new Error("Tab transaksi KKP atau Pembayaran BP tidak ditemukan.");
    const baris = (kkp.data?.[0]?.rowData || [])
        .map((row, index) => kkpToRecord(row.values, DATABASE_KKP_FIRST_ROW + index))
        .filter(record => record.no !== "" || record.kode !== "" || record.namaPejalan !== "");
    const pembayaran = pembayaranBpRecordsFromGrid(bp.data?.[0]?.rowData);
    const ringkasSpm = kkpRingkasSpm(pembayaran);
    return { sheetId: kkp.properties.sheetId, baris, pembayaran, ringkasSpm, grup: kkpGrup(baris, ringkasSpm) };
}

const antrikanTransaksiKkp = (handler) => (req, res) => {
    const spreadsheetId = pembayaranBpSpreadsheet(req, res);
    if (!spreadsheetId) return;
    return queuePembayaranBpWrite(spreadsheetId, () => handler(req, res, spreadsheetId));
};

// A paid Kode is an SPM already settled, so nothing may be added to it or changed inside
// it - the money is out and the sheet is the record of what it paid for.
function grupTerkunci(grup, kode) {
    const item = grup.get(normalizeSatker(kode));
    return item?.lunas ? `Kode ${item.kode} sudah terbayarkan dan tidak dapat diubah.` : null;
}

app.get("/kkp/transaksi", antrikanTransaksiKkp(async (req, res, spreadsheetId) => {
    try {
        res.set("Cache-Control", "no-store");
        const konteks = await konteksKkp(req, spreadsheetId);
        const { baris } = konteks;
        const grup = await isiSpmOtomatisKkp(spreadsheetId, konteks);
        await selaraskanStatusKkp(spreadsheetId, grup);

        // A missing anggaran table must not take the register down with it; the form just
        // has no unit kerja to offer until migration 005 is applied.
        let unitDikenal = [];
        try {
            unitDikenal = [...(await bacaUnitDikenal()).values()];
        } catch (error) {
            console.error("Daftar unit kerja tidak tersedia untuk Kelola KKP:", error?.message || error);
        }
        const nomorKode = indexKkpCodeNumbers(baris);

        return res.status(200).json({
            tahun: getRequestYear(req),
            transaksiVia: KKP_TRANSAKSI_VIA,
            unitKerja: unitDikenal.map(unit => {
                const prefix = kkpPrefix(unit.nama);
                return { nama: unit.nama, prefix, kodeBaru: nextKkpCode(prefix, nomorKode) };
            }),
            grup: [...grup.values()]
                .sort((a, b) => a.kode.localeCompare(b.kode, "id"))
                .map(item => ({
                    kode: item.kode, unitKerja: item.unitKerja, status: item.status,
                    lunas: item.lunas, nomorSpm: item.nomorSpm, total: item.total,
                    nilaiSpm: item.nilaiSpm, selisih: item.selisih,
                    jumlahBaris: item.baris.length,
                    baris: item.baris.map(bentukTransaksiKkp),
                })),
        });
    } catch (error) {
        if (String(error?.message || "").includes("Unable to parse range")) {
            console.error(`Tab '${DATABASE_KKP_SHEET}' tidak ditemukan pada spreadsheet Pembayaran BP.`);
            return res.status(400).json({ message: `Tab "${DATABASE_KKP_SHEET}" tidak ditemukan di spreadsheet Pembayaran BP.` });
        }
        console.error("Error in GET /kkp/transaksi:", error);
        return res.status(500).json({ message: "Gagal memuat data transaksi KKP." });
    }
}));

app.post("/kkp/transaksi", handleKkpUpload, antrikanTransaksiKkp(async (req, res, spreadsheetId) => {
    try {
        const { sheetId, baris, grup } = await konteksKkp(req, spreadsheetId);

        const diperiksa = periksaTransaksiKkp(req.body);
        if (diperiksa.message) return res.status(400).json({ message: diperiksa.message });
        const nilai = diperiksa.nilai;

        // Blank means "start a new one" - the form sends a Kode only to join an open group
        const diminta = trimmed(req.body?.kode);
        let kode;
        if (diminta) {
            const item = grup.get(normalizeSatker(diminta));
            if (!item || !item.kode) return res.status(400).json({ message: `Kode "${diminta}" tidak dikenal.` });
            if (item.lunas) return res.status(409).json({ message: grupTerkunci(grup, diminta) });
            kode = item.kode;
        } else {
            kode = nextKkpCode(kkpPrefix(nilai.unitKerja), indexKkpCodeNumbers(baris));
        }

        // Uploaded only once the form has passed, so a rejected entry leaves no orphan
        const bukti = await unggahBuktiKkp(req, res, kode);
        if (!bukti) return;

        const nomorSpm = grup.get(normalizeSatker(kode))?.nomorSpm || "";
        const kolom = await readRange(sheets, spreadsheetId,
            `'${DATABASE_KKP_SHEET}'!A${DATABASE_KKP_FIRST_ROW}:A`);
        const nomor = (kolom.data.values || []).map(row => parseInt(row?.[0], 10))
            .filter(Number.isInteger);
        const row = DATABASE_KKP_FIRST_ROW + (kolom.data.values || []).length;
        // max + 1, not count + 1: a deleted row leaves a gap rather than a duplicate
        const no = nomor.length === 0 ? 1 : Math.max(...nomor) + 1;

        const values = kkpBarisSel(nilai, {
            no, timestamp: getFormattedDate().fullDateTimeFormat,
            kode, status: KKP_BELUM, nomorSpm, bukti,
        });
        await withBackoff(() => sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests: [kkpTulisBaris(sheetId, row, values)] },
        }));

        return res.status(201).json({
            message: `Transaksi tersimpan dengan Kode ${kode}.`, kode, rowNumber: row, no,
        });
    } catch (error) {
        console.error("Error in POST /kkp/transaksi:", error);
        return res.status(500).json({ message: "Gagal menyimpan transaksi KKP." });
    }
}));

app.patch("/kkp/transaksi", handleKkpUpload, antrikanTransaksiKkp(async (req, res, spreadsheetId) => {
    try {
        const { sheetId, baris, grup } = await konteksKkp(req, spreadsheetId);

        const rowNumber = parseInt(req.body?.rowNumber, 10);
        const lama = baris.find(row => row.rowNumber === rowNumber);
        if (!lama) return res.status(404).json({ message: "Data tidak ditemukan, muat ulang halaman." });
        // The row may have moved since the form was opened.
        if (trimmed(req.body?.expectedNo) && trimmed(req.body.expectedNo) !== lama.no) {
            return res.status(409).json({ message: "Data sudah berubah, muat ulang halaman." });
        }
        const terkunci = grupTerkunci(grup, lama.kode);
        if (terkunci) return res.status(409).json({ message: terkunci });

        const diperiksa = periksaTransaksiKkp(req.body);
        if (diperiksa.message) return res.status(400).json({ message: diperiksa.message });

        // No new file keeps the link the row already has, so an edit never wipes it
        const bukti = req.file ? await unggahBuktiKkp(req, res, lama.kode) : lama.buktiTransaksi;
        if (!bukti) return;

        const values = kkpBarisSel(diperiksa.nilai, {
            no: 0, timestamp: lama.timestamp || getFormattedDate().fullDateTimeFormat,
            kode: lama.kode, status: lama.status || KKP_BELUM, nomorSpm: lama.nomorSpm, bukti,
        }).slice(1);   // A holds the id and is never rewritten

        await withBackoff(() => sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests: [kkpTulisBaris(sheetId, rowNumber, values, 1)] },
        }));

        // The old file is only ours to delete once the row no longer points at it
        if (req.file && lama.buktiTransaksi.url) {
            await deleteOwnedDriveFiles([lama.buktiTransaksi.url], driveFolderIdBuktiKkp)
                .catch(error => console.error("Gagal menghapus Bukti Transaksi lama:", error?.message || error));
        }

        return res.status(200).json({ message: "Transaksi berhasil diperbarui.", rowNumber });
    } catch (error) {
        console.error("Error in PATCH /kkp/transaksi:", error);
        return res.status(500).json({ message: "Gagal memperbarui transaksi KKP." });
    }
}));

app.delete("/kkp/transaksi", antrikanTransaksiKkp(async (req, res, spreadsheetId) => {
    try {
        const { sheetId, baris, grup } = await konteksKkp(req, spreadsheetId);

        const rowNumber = parseInt(req.query.rowNumber, 10);
        const lama = baris.find(row => row.rowNumber === rowNumber);
        if (!lama) return res.status(404).json({ message: "Data tidak ditemukan, muat ulang halaman." });
        if (trimmed(req.query.expectedNo) && trimmed(req.query.expectedNo) !== lama.no) {
            return res.status(409).json({ message: "Data sudah berubah, muat ulang halaman." });
        }
        const terkunci = grupTerkunci(grup, lama.kode);
        if (terkunci) return res.status(409).json({ message: terkunci });

        // Removed rather than blanked, so the tab holds no hole for a later read to trip on.
        // No is a literal we wrote, so the rows below keep the numbers they already have.
        await withBackoff(() => sheets.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests: [{ deleteDimension: {
                range: { sheetId, dimension: "ROWS", startIndex: rowNumber - 1, endIndex: rowNumber },
            }}]},
        }));

        // After the row is gone, so a failed delete keeps the berkas too
        await deleteOwnedDriveFiles([lama.buktiTransaksi.url], driveFolderIdBuktiKkp);

        return res.status(200).json({ message: "Transaksi berhasil dihapus." });
    } catch (error) {
        console.error("Error in DELETE /kkp/transaksi:", error);
        return res.status(500).json({ message: "Gagal menghapus transaksi KKP." });
    }
}));

// One Kode is one SPM, so the number is given to the whole group at once rather than typed
// per row - which is also what lets the status derive itself from the payment sheet.
app.post("/kkp/transaksi/spm", antrikanTransaksiKkp(async (req, res, spreadsheetId) => {
    try {
        const { grup } = await konteksKkp(req, spreadsheetId);

        const item = grup.get(normalizeSatker(req.body?.kode));
        if (!item || !item.kode) return res.status(404).json({ message: "Kode tidak dikenal." });
        if (item.lunas) return res.status(409).json({ message: grupTerkunci(grup, item.kode) });

        // Padded like column D of PEMBAYARAN BP, so the two spell one SPM the same way
        const digits = trimmed(req.body?.nomorSpm).replace(/\D/g, "");
        if (!digits) return res.status(400).json({ message: "Nomor SPM harus berupa angka." });
        const nomorSpm = digits.padStart(5, "0");

        await writeRanges(sheets, spreadsheetId, item.baris.map(row => ({
            range: `'${DATABASE_KKP_SHEET}'!L${row.rowNumber}`, values: [[nomorSpm]],
        })));

        return res.status(200).json({
            message: `Nomor SPM ${nomorSpm} diterapkan pada ${item.baris.length} transaksi Kode ${item.kode}.`,
        });
    } catch (error) {
        console.error("Error in POST /kkp/transaksi/spm:", error);
        return res.status(500).json({ message: "Gagal menyimpan Nomor SPM." });
    }
}));

// --- Layanan Gaji: surat elektronik --------------------------------------------------
// Sent through the Gaji OAuth account, the same identity that owns the Drive folder, so the
// document and the mail carrying it come from one mailbox.
//
// The address is configured, never asked for: gmail.send is write only, and every call that
// would report the account back - users.getProfile included - needs a Gmail read scope this
// app has no business holding. Gmail stamps From with the authenticated account anyway, so
// the env var only decides the display name; left unset, the header is omitted and Gmail
// fills the whole thing in.
const EMAIL_POLA = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_NAMA_PENGIRIM = "Perbendaharaan Bakamla RI";
const EMAIL_ALAMAT_PENGIRIM = process.env.EMAIL_LAYANAN_GAJI || "";
const EMAIL_BATAS_MS = 20_000;

// RFC 2047. A header carrying a non ASCII character is illegal raw, and Indonesian names
// reach these two through Nama Lengkap and the file name built from it.
const kepalaUtf8 = (teks) => /^[\x20-\x7E]*$/.test(teks) ? teks
    : `=?UTF-8?B?${Buffer.from(teks, "utf8").toString("base64")}?=`;
const potongBase64 = (data) => data.toString("base64").replace(/(.{76})/g, "$1\r\n");

function susunSurat({ dari, ke, subjek, teks, lampiran, referensi }) {
    const kepala = [
        ...(dari ? [`From: ${kepalaUtf8(EMAIL_NAMA_PENGIRIM)} <${dari}>`] : []),
        `To: ${ke}`,
        `Subject: ${kepalaUtf8(subjek)}`,
        `${REPLY_REFERENCE_HEADER}: ${referensi}`,
        "MIME-Version: 1.0",
    ];
    const badan = [
        'Content-Type: text/plain; charset="UTF-8"',
        "Content-Transfer-Encoding: base64",
        "",
        potongBase64(Buffer.from(teks, "utf8")),
    ];
    const berkas = lampiran || [];
    if (berkas.length === 0) return [...kepala, ...badan].join("\r\n");

    const batas = `poriku-${Date.now().toString(36)}`;
    return [
        ...kepala,
        `Content-Type: multipart/mixed; boundary="${batas}"`,
        "",
        `--${batas}`,
        ...badan,
        "",
        ...berkas.flatMap(item => [
            `--${batas}`,
            `Content-Type: application/pdf; name="${kepalaUtf8(item.nama)}"`,
            // filename* carries the real name; the quoted filename is the ASCII fallback for
            // clients that do not read the extended form
            `Content-Disposition: attachment; filename="${kepalaUtf8(item.nama)}"; `
                + `filename*=UTF-8''${encodeURIComponent(item.nama)}`,
            "Content-Transfer-Encoding: base64",
            "",
            potongBase64(item.isi),
            "",
        ]),
        `--${batas}--`,
    ].join("\r\n");
}

// Nothing here may hang a caller: the form route sends inside the write queue, so a stalled
// Gmail call would hold every other submission behind it.
async function dalamBatas(janji, ms) {
    let timer;
    try {
        return await Promise.race([janji, new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Pengiriman e-mail melebihi batas waktu.")), ms).unref();
        })]);
    } finally {
        clearTimeout(timer);
    }
}

// An MX lookup catches the typo class the send cannot: a domain that does not exist, or one
// that accepts no mail at all. It says nothing about the name in front of the @ - that only
// ever surfaces as a bounce, which sapuPantulan picks up afterwards. A DNS failure of any
// other kind lets the submission through: a resolver hiccup must not refuse a valid form.
async function domainMenerimaSurat(email) {
    const domain = email.split("@")[1];
    try {
        const mx = await dns.resolveMx(domain);
        return mx.length > 0;
    } catch (error) {
        return !["ENOTFOUND", "ENODATA"].includes(error.code);
    }
}

// Gmail refuses a message past ~25 MB and answers with something unreadable, so the total is
// checked here where the reason can be said plainly. Per file, multer already caps at 10 MB.
const EMAIL_BATAS_TOTAL = 20 * 1024 * 1024;

async function kirimSurat(surat, domainDiperiksa) {
    const {ke, lampiran} = surat;
    if (!await ensureGajiDriveReady()) throw new Error("Akun pengirim e-mail belum terhubung.");
    const total = (lampiran || []).reduce((jumlah, item) => jumlah + item.isi.length, 0);
    if (total > EMAIL_BATAS_TOTAL) {
        throw new Error(`Total lampiran ${Math.round(total / 1048576)} MB melebihi batas `
            + `${EMAIL_BATAS_TOTAL / 1048576} MB untuk satu e-mail. Kirim sebagian dahulu.`);
    }
    // Checked here rather than only on the public form, so an address corrected by hand or a
    // domain that has since lapsed is caught before a send that could only bounce
    if (!domainDiperiksa && !await domainMenerimaSurat(ke)) throw new Error(`Domain alamat "${ke}" tidak menerima e-mail.`);
    const mime = susunSurat({ ...surat, dari: EMAIL_ALAMAT_PENGIRIM });
    // media upload, not a raw request body: a 10 MB attachment is base64 past the cap for a
    // plain JSON send, and the failure mode there is a 413 rather than anything readable
    await dalamBatas(gmailGaji.users.messages.send({
        userId: "me",
        media: { mimeType: "message/rfc822", body: mime },
    }), EMAIL_BATAS_MS);
}

// Never throws: every caller records the outcome in the sheet and carries on, because the
// permintaan and the uploaded document are both valid whether or not the mail left.
async function cobaKirimSurat(surat, { domainDiperiksa = false } = {}) {
    try {
        await kirimSurat(surat, domainDiperiksa);
        return { berhasil: true, pesan: "" };
    } catch (error) {
        console.error("Gagal mengirim e-mail Layanan Gaji:", error);
        const sebab = error?.errors?.[0]?.message || error?.response?.data?.error?.message || error.message;
        // The one failure an admin can fix themselves, and Google words it as "insufficient
        // authentication scopes", which says nothing about what to do next
        const pesan = /insufficient authentication scopes|insufficientPermissions/i.test(String(sebab))
            ? "Akun pengirim belum diizinkan mengirim e-mail. Buka /auth/google/gaji dan setujui akses Gmail."
            : String(sebab);
        return { berhasil: false, pesan: pesan.slice(0, 300) };
    }
}

const TANDA_TANGAN = "Jika ada pertanyaan lebih lanjut, Anda dapat membalas e-mail ini.\n\n"
    + "Hormat kami,\nBagian Keuangan\nBadan Keamanan Laut Republik Indonesia";

const suratAntrian = (spreadsheetId, baris) => ({
    ke: baris.email,
    referensi: replyRequestKey(spreadsheetId, baris),
    subjek: `[Pelayanan Gaji] Permintaan ${baris.jenisPermintaan} - Nomor Antrian ${baris.no}`,
    teks: `Yth. ${baris.namaLengkap},\n\n`
        + "Permintaan dokumen Anda telah kami terima dan sedang diproses.\n\n"
        + `Nomor Antrian    : ${baris.no}\n`
        + `Jenis Permintaan : ${baris.jenisPermintaan}\n`
        + `Detail Dokumen   : ${baris.detailDokumen}\n`
        + `Unit Kerja       : ${baris.unitKerja}\n`
        + `Waktu Permintaan : ${baris.timestamp}\n\n`
        + "Dokumen akan kami kirimkan ke alamat surat elektronik ini setelah selesai diproses. "
        + "Untuk hardcopy dapat diambil di Bagian Keuangan pada hari dan jam kerja.\n\n"
        + TANDA_TANGAN,
});

// lampiran is what this message carries, which after a partial upload is not everything the
// permintaan asked for - so the list names the documents actually attached, not the jenis.
const suratDokumen = (spreadsheetId, record, lampiran) => ({
    ke: record.email,
    referensi: replyRequestKey(spreadsheetId, record),
    subjek: `[Pelayanan Gaji] Dokumen Gaji - Nomor Antrian ${record.no}`,
    teks: `Yth. ${record.namaLengkap},\n\n`
        + "Dokumen yang Anda minta telah selesai diproses dan terlampir pada surat elektronik ini.\n\n"
        + `Nomor Antrian    : ${record.no}\n`
        + `Berkas           : ${lampiran.map(item => item.nama).join("\n                   ")}\n\n`
        + TANDA_TANGAN,
    lampiran,
});

// --- Layanan Gaji: antrian ----------------------------------------------------
// Permintaan dokumen gaji from Bakamla staff, on the 'Database Antrian' tab of its own
// spreadsheet. That spreadsheet lives on the verifikasi account, so every call here goes
// through sheets2 - the pengajuan service account is not shared on it and would 403.
// The rows are entered elsewhere (the public form comes later); this screen only reads
// them and attaches the finished document. Borrows Pembayaran BP's multer and cache and
// the KKP cell builders: R holds a file drop attachment exactly as those sheets do, so
// writing and reading one back is the same problem, not a similar one.

const LAYANAN_GAJI_SHEET = "Database Antrian";
const LAYANAN_GAJI_FIRST_ROW = 2;   // row 1 is the header
// The highest No ever issued, kept off to the side of A:T so no read or write of the table
// touches it. Deleting a row must not hand its number to the next pemohon - that number is in
// the confirmation e-mail the pemohon already has, and on the public queue they check it
// against. Same device as the pengajuan flows' counterCell, and read the same way: never
// below the highest number actually present, so a row typed in by hand still counts.
const LAYANAN_GAJI_COUNTER_CELL = "Z1";

// Only two states, and a blank Status cell is the first of them: a permintaan is in hand the
// moment the form is submitted, which is what the confirmation e-mail tells the pemohon. So a
// row nobody has opened yet still reads as being worked on, never as unknown or as waiting.
const LAYANAN_GAJI_PROSES = "Sedang Diproses";
const LAYANAN_GAJI_SELESAI = "Selesai";
// The document is on Drive and the row is finished, but the pemohon has not received it.
// A state of its own rather than a flag, because it is the desk's queue of work left to do.
const LAYANAN_GAJI_GAGAL_EMAIL = "Gagal Kirim Email File";

// Column S is a verdict on the address in column E, not a log of one send. Every attempt
// keeps it current - the antrian mail, the document mail and each retry - so a corrected
// address is re-tested by the very next send rather than staying unknown until a bounce.
// Blank means untested. Aktif is what the evidence supports at the time: Gmail accepted the
// message and no bounce has come back for it, which the sweep downgrades the moment one does.
const LAYANAN_GAJI_EMAIL_AKTIF = "Aktif";
const LAYANAN_GAJI_EMAIL_MATI = "Tidak Aktif";
// Sending to a proven dead address only manufactures another bounce: Gmail accepts anything
// on a live domain, so the send would report success while the document went nowhere.
// Correcting the address blanks S, which is what lifts this.
// Rows written while S recorded a single send still carry that wording. Translated on read
// so the pill and the send block treat them alike, and the next send rewrites the cell - a
// migration nobody has to run, over a column that heals itself.
const LAYANAN_GAJI_EMAIL_LAMA = { Berhasil: LAYANAN_GAJI_EMAIL_AKTIF, Gagal: LAYANAN_GAJI_EMAIL_MATI };

const LAYANAN_GAJI_ALAMAT_GAGAL =
    "Alamat e-mail ini terbukti tidak aktif. Perbaiki alamatnya, lalu kirim ulang.";

// index is the sheet column, 0 based - the read starts at A.
const LAYANAN_GAJI_COLUMNS = [
    { index: 0,  key: "no" },                        // A
    { index: 1,  key: "timestamp" },                 // B
    { index: 2,  key: "namaLengkap" },               // C
    { index: 3,  key: "nip" },                       // D
    { index: 4,  key: "email" },                     // E
    { index: 5,  key: "jenisPegawai" },              // F
    { index: 6,  key: "pangkat" },                   // G
    { index: 7,  key: "golongan" },                  // H
    { index: 8,  key: "jabatan" },                   // I
    { index: 9,  key: "kelasJabatan" },              // J
    { index: 10, key: "eselon" },                    // K
    { index: 11, key: "unitKerja" },                 // L
    { index: 12, key: "jenisPermintaan" },           // M
    { index: 13, key: "detailDokumen" },             // N
    { index: 14, key: "tujuanDokumen" },             // O
    { index: 15, key: "status" },                    // P
    { index: 16, key: "petugas" },                   // Q
    { index: 17, key: "lampiran", berkas: true },     // R
    { index: 18, key: "statusEmail" },               // S
    { index: 19, key: "keterangan" },                // T
];
const LAYANAN_GAJI_RANGE = `'${LAYANAN_GAJI_SHEET}'!A${LAYANAN_GAJI_FIRST_ROW}:T`;

// P, Q and R are adjacent, which is why finishing a row is one updateCells rather than three
const LAYANAN_GAJI_SELESAI_COLUMN = 15;
// T, the reason the last e-mail failed. Not adjacent to P:R because S records the antrian
// mail and must survive an upload, so a finished row is two ranges in one batchUpdate.
const LAYANAN_GAJI_KETERANGAN_COLUMN = 19;
// S, the antrian e-mail. Adjacent to T, so a bounce writes the pair as one range.
const LAYANAN_GAJI_EMAIL_COLUMN = 18;
// E, the pemohon's address - the one cell of their half the desk may correct
const LAYANAN_GAJI_EMAIL_ISIAN_COLUMN = 4;

// No bare SPREADSHEET_ID_LAYANAN_GAJI exists, so getSpreadsheetId returns nothing for a
// year that was never configured. Failing here beats reading an unrelated spreadsheet.
function layananGajiSpreadsheet(req, res) {
    const spreadsheetId = getSpreadsheetId(req, 'LAYANAN_GAJI');
    if (!spreadsheetId) {
        res.status(400).json({ message: "Spreadsheet Layanan Gaji untuk tahun ini belum dikonfigurasi." });
        return null;
    }
    return spreadsheetId;
}

// The tab is resolved rather than assumed: updateCells addresses a sheetId, not a name.
const layananGajiSheetId = (spreadsheetId) =>
    cached(`id|${spreadsheetId}|${LAYANAN_GAJI_SHEET}`, async () => {
        const response = await withBackoff(() => sheets2.spreadsheets.get({
            spreadsheetId, fields: "sheets.properties(sheetId,title)",
        }));
        const match = (response.data.sheets || []).find(sheet => sheet.properties?.title === LAYANAN_GAJI_SHEET);
        if (!match) throw new Error(`Tab "${LAYANAN_GAJI_SHEET}" tidak ditemukan.`);
        return match.properties.sheetId;
    });

// One permintaan may ask for several documents, so M holds one jenis per line and R one file
// name per line beside it. Newline rather than a comma: a jenis label may contain one, and
// Sheets stacks the lines in the cell without any parsing of its own.
const LAYANAN_GAJI_PEMISAH = "\n";
const pecahBaris = (teks) => trimmed(teks).split(/\r?\n/).map(item => item.trim()).filter(Boolean);

// A cell holding several attachments carries one textFormatRun per file rather than the single
// cell level hyperlink a one file cell has, and values.get returns neither - hence the grid
// read. The hyperlink fallback is what keeps rows written before this change readable.
function berkasDariSel(cell) {
    const teks = String(cell?.formattedValue ?? "");
    if (!teks.trim()) return [];
    const runs = cell?.textFormatRuns || [];
    let posisi = 0;
    return teks.split(/\r?\n/).map(nama => {
        const jalan = runs.filter(run => (run.startIndex || 0) <= posisi).pop();
        posisi += nama.length + 1;
        return { nama: nama.trim(), url: jalan?.format?.link?.uri || cell?.hyperlink || "" };
    }).filter(item => item.nama);
}

// The reverse: names stacked in the cell, each carrying its own link run
const selBerkasGaji = (daftar) => {
    if (daftar.length === 0) return {};
    const runs = [];
    let posisi = 0;
    for (const berkas of daftar) {
        if (berkas.url) runs.push({ startIndex: posisi, format: { link: { uri: berkas.url } } });
        posisi += berkas.nama.length + 1;
    }
    return {
        userEnteredValue: { stringValue: daftar.map(berkas => berkas.nama).join(LAYANAN_GAJI_PEMISAH) },
        ...(runs.length > 0 ? { textFormatRuns: runs } : {}),
    };
};

function layananGajiToRecord(cells, rowNumber) {
    const record = { rowNumber };
    for (const column of LAYANAN_GAJI_COLUMNS) {
        const cell = cells?.[column.index];
        record[column.key] = column.berkas ? berkasDariSel(cell) : trimmed(cell?.formattedValue);
    }
    record.daftarJenis = pecahBaris(record.jenisPermintaan);
    if (!record.status) record.status = LAYANAN_GAJI_PROSES;
    record.statusEmail = LAYANAN_GAJI_EMAIL_LAMA[record.statusEmail] || record.statusEmail;
    return record;
}

// Grid data, not values.get: the hyperlink in R comes back no other way.
async function readLayananGajiRecords(spreadsheetId) {
    const response = await withBackoff(() => sheets2.spreadsheets.get({
        spreadsheetId,
        includeGridData: true,
        ranges: [LAYANAN_GAJI_RANGE],
        fields: "sheets(data(rowData(values(formattedValue,hyperlink,textFormatRuns))))",
    }));
    return (response.data.sheets?.[0]?.data?.[0]?.rowData || [])
        .map((row, index) => layananGajiToRecord(row.values, LAYANAN_GAJI_FIRST_ROW + index))
        .filter(record => record.namaLengkap !== "" || record.no !== "");
}

// One Sheets read per minute however many admins have the screen open, and the whole list
// goes to the browser at once - paging on the client costs nothing, paging here would cost
// a read per page. Same TTL the Pembayaran BP snapshot uses.
const layananGajiRowsKey = (spreadsheetId) => `layanan-gaji|${spreadsheetId}`;
const bacaLayananGaji = (spreadsheetId) => cached(layananGajiRowsKey(spreadsheetId),
    () => readLayananGajiRecords(spreadsheetId), PEMBAYARAN_BP_SEARCH_TTL_MS);
const forgetLayananGajiRows = (spreadsheetId) => backendRequestCache.delete(layananGajiRowsKey(spreadsheetId));

const balasanLayananGaji = createLayananGajiReplies({
    sql,
    async getGmail() {
        if (!await ensureGajiDriveReady()) throw new Error("Akun e-mail Layanan Gaji belum terhubung.");
        return gmailGaji;
    },
    async loadRecords() {
        const spreadsheetIds = [...new Set(Object.keys(process.env)
            .filter(key => /^SPREADSHEET_ID_LAYANAN_GAJI(?:_\d{4})?$/.test(key))
            .map(key => process.env[key]).filter(Boolean))];
        const rows = await Promise.all(spreadsheetIds.map(async spreadsheetId =>
            (await bacaLayananGaji(spreadsheetId)).map(record => ({spreadsheetId, record}))));
        return rows.flat();
    },
});

async function denganBalasanLayananGaji(spreadsheetId, baris) {
    try {
        return await balasanLayananGaji.read(spreadsheetId, baris);
    } catch (error) {
        console.error("Gagal memuat balasan e-mail Layanan Gaji:", error.message);
        return baris;
    }
}

app.post("/layanan-gaji/periksa-balasan", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const result = await balasanLayananGaji.check({spreadsheetId});
        if (!result) return res.status(409).json({message: "Balasan e-mail sedang diperiksa. Coba lagi sebentar."});
        const baris = await bacaLayananGaji(spreadsheetId);
        return res.status(200).json({
            message: result.changed ? `${result.changed} permintaan memiliki balasan baru.` : "Belum ada balasan e-mail baru.",
            data: await balasanLayananGaji.read(spreadsheetId, baris),
        });
    } catch (error) {
        console.error("Gagal memeriksa balasan e-mail Layanan Gaji:", error.message);
        return res.status(502).json({message: "Gagal memeriksa balasan e-mail. Coba lagi nanti."});
    }
});

// --- Layanan Gaji: pantulan ---------------------------------------------------------
// A send reports that Gmail accepted the message, never that it arrived; a mailbox that does
// not exist answers minutes later with a bounce into the sender's own inbox. So delivery is
// established by reading that inbox back, not by anything the send returned.

const PANTULAN_JENDELA = "newer_than:7d";
const PANTULAN_TTL_MS = 5 * 60 * 1000;
// id -> the bounce already read, so a sweep re-fetches nothing. Deliberately not a record of
// what has been *applied*: a bounce that matched no row must stay available, or one sweep
// against a stale snapshot swallows it and the row keeps claiming the mail arrived.
const pantulanDibaca = new Map();

// Metadata rather than the whole message, which would drag the original attachment back down.
// X-Failed-Recipients is the test as well as the source: Gmail sets it on a permanent failure
// and omits it on a Delay notice, whose text names the same address while Gmail is still
// retrying for another day. Reading the address out of that text would fail a row that is
// still on its way.
async function bacaPantulan(id) {
    const pesan = await withBackoff(() => gmailGaji.users.messages.get({
        userId: "me", id, format: "metadata", metadataHeaders: ["X-Failed-Recipients"],
    }));
    const gagal = (pesan.data.payload?.headers || [])
        .find(item => item.name.toLowerCase() === "x-failed-recipients")?.value;
    return {
        alamat: (gagal || "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean),
        snippet: String(pesan.data.snippet || ""),
    };
}

// One list call per window however many admins have the screen open, and one metadata call per
// bounce it has never seen. Never throws: the antrian read must not fail because a sweep did.
async function cariPantulan() {
    try {
        if (!await ensureGajiDriveReady()) return [];
        const daftar = await withBackoff(() => gmailGaji.users.messages.list({
            userId: "me", q: `from:mailer-daemon ${PANTULAN_JENDELA}`, maxResults: 50,
        }));
        const ids = (daftar.data.messages || []).map(pesan => pesan.id);
        const ditemukan = new Set(ids);
        for (const id of ids) {
            if (!pantulanDibaca.has(id)) pantulanDibaca.set(id, await bacaPantulan(id));
        }
        // Rebuilt from the listing, so an id that has aged out of the window is dropped too
        for (const id of pantulanDibaca.keys()) {
            if (!ditemukan.has(id)) pantulanDibaca.delete(id);
        }
        return ids.map(id => pantulanDibaca.get(id)).filter(item => item.alamat.length > 0);
    } catch (error) {
        console.error("Gagal membaca pantulan e-mail:", error);
        return [];
    }
}

// Matching runs against the current rows on every sweep, never once against whatever snapshot
// happened to be loaded when the bounce first appeared. Only rows that disagree are written,
// so a bounce already recorded costs nothing the next time round.
//
// One bounce marks one row: each send produces its own, so an address that submitted three
// times and failed three times gets three bounces and three rows - matching every row to
// every bounce would instead fail a delivery that had already succeeded. The newest unmarked
// row is the one claimed, because rows are only ever appended.
async function selaraskanPantulan(spreadsheetId, baris) {
    const pantulan = await cariPantulan();
    if (pantulan.length === 0) return false;

    const requests = [];
    const sheetId = await layananGajiSheetId(spreadsheetId);
    const sel = (record, mulai, values) => requests.push({ updateCells: {
        range: {
            sheetId, startRowIndex: record.rowNumber - 1, endRowIndex: record.rowNumber,
            startColumnIndex: mulai, endColumnIndex: mulai + values.length,
        },
        rows: [{ values }],
        fields: "userEnteredValue",
    } });

    for (const item of pantulan) {
        for (const alamat of item.alamat) {
            const record = [...baris].reverse().find(row =>
                row.email.toLowerCase() === alamat && row.statusEmail !== LAYANAN_GAJI_EMAIL_MATI);
            if (!record) continue;

            record.statusEmail = LAYANAN_GAJI_EMAIL_MATI;
            record.keterangan = `E-mail dipantulkan: ${item.snippet}`.slice(0, 300);
            sel(record, LAYANAN_GAJI_EMAIL_COLUMN,
                [selTeksKkp(record.statusEmail), selTeksKkp(record.keterangan)]);
            // The attachment demonstrably did not arrive, and this status is what puts the
            // retry button on the row
            if (record.status === LAYANAN_GAJI_SELESAI) {
                record.status = LAYANAN_GAJI_GAGAL_EMAIL;
                sel(record, LAYANAN_GAJI_SELESAI_COLUMN, [selTeksKkp(record.status)]);
            }
        }
    }
    if (requests.length === 0) return false;

    await withBackoff(() => sheets2.spreadsheets.batchUpdate({ spreadsheetId, requestBody: { requests } }));
    return true;
}

// The timed sweep answers within five minutes, but a bounce can take a minute or two to come
// back and the desk is often watching for one it has just caused. This is the same sweep with
// the interval taken off, so nobody has to reload and wait it out.
app.post("/layanan-gaji/periksa-email", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const baris = await bacaLayananGaji(spreadsheetId);
        const jumlah = baris.filter(row => row.statusEmail === LAYANAN_GAJI_EMAIL_MATI).length;
        if (await selaraskanPantulan(spreadsheetId, baris)) forgetLayananGajiRows(spreadsheetId);
        // Dropped so the timed sweep does not answer from a window this check has overtaken
        backendRequestCache.delete(`pantulan|${spreadsheetId}`);

        const baru = baris.filter(row => row.statusEmail === LAYANAN_GAJI_EMAIL_MATI).length - jumlah;
        return res.status(200).json({
            message: baru > 0
                ? `${baru} alamat e-mail ditandai tidak aktif.`
                : "Belum ada pantulan baru. Coba lagi beberapa menit lagi.",
            data: await denganBalasanLayananGaji(spreadsheetId, baris),
        });
    } catch (error) {
        console.error("Error in POST /layanan-gaji/periksa-email:", error);
        return res.status(500).json({ message: "Gagal memeriksa status e-mail." });
    }
});

// --- Layanan Gaji: sakelar sistem ----------------------------------------------------
// The public page can be sent back to the Google Form and the old 'Sheet1' queue without a
// deploy. There is no staging server, so this is the rollback: the pre-existing path is kept
// alive behind the switch rather than deleted, exactly as the pilot flags elsewhere are.

const TABEL_HILANG = "42P01";  // migration 011 not applied yet

// True when the table is missing, so a server that has not run the migration behaves as it
// does today rather than falling back to a Google Form nobody is watching any more.
async function pakaiSistemBaru() {
    try {
        const [row] = await sql`SELECT pakai_sistem_baru FROM layanan_gaji_pengaturan WHERE id = 1`;
        return row ? row.pakai_sistem_baru : true;
    } catch (error) {
        if (error.code === TABEL_HILANG) return true;
        throw error;
    }
}

const PENGUMUMAN_GAJI_METADATA = "poriku_pengumuman_gaji_aktif";
const pengumumanGajiKey = (spreadsheetId) => `layanan-gaji-pengumuman|${spreadsheetId}`;

async function bacaPengumumanGaji(spreadsheetId, sertakanIsi = true) {
    const metadataFields = "properties(sheetId),developerMetadata(metadataId,metadataKey,metadataValue)";
    const { data } = await withBackoff(() => sheets2.spreadsheets.get({
        spreadsheetId,
        ranges: [sertakanIsi ? "'Pengumuman'!A:C" : "'Pengumuman'!A1"],
        fields: sertakanIsi
            ? `sheets(${metadataFields},data(rowData(values(effectiveValue))))`
            : `sheets(${metadataFields})`,
    }, sheetsTransportOptions));
    const sheet = data.sheets[0];
    const metadata = sheet.developerMetadata?.find(item => item.metadataKey === PENGUMUMAN_GAJI_METADATA);
    let terakhir = null;
    let nomor = 0;
    const baris = sheet.data?.[0]?.rowData || [];
    for (let i = 1; i < baris.length; i++) {
        const [no, judul, isi] = (baris[i].values || []).map(cell => {
            const value = cell.effectiveValue;
            return trimmed(value?.stringValue ?? value?.numberValue);
        });
        const angka = Number(no);
        if (Number.isSafeInteger(angka)) nomor = Math.max(nomor, angka);
        if (judul && isi) terakhir = { judul, isi };
    }
    return { sheetId: sheet.properties.sheetId, metadata, aktif: metadata?.metadataValue === "true", terakhir, nomor };
}

async function muatPengaturanGaji(spreadsheetId) {
    const [sistemBaru, pengumuman] = await Promise.all([
        pakaiSistemBaru().catch(error => {
            console.error("Gagal membaca pengaturan sistem Layanan Gaji:", error);
            return true;
        }),
        spreadsheetId ? cached(pengumumanGajiKey(spreadsheetId), () =>
            bacaPengumumanGaji(spreadsheetId).catch(error => {
                console.error("Gagal membaca tab Pengumuman Layanan Gaji:", error);
                return null;
            }), PEMBAYARAN_BP_SEARCH_TTL_MS) : null,
    ]);
    return { sistemBaru, pengumuman };
}

app.get("/layanan-gaji/pengaturan", async (_req, res) => {
    const tahun = getFormattedDate().fullDateFormat.slice(0, 4);
    const { sistemBaru, pengumuman } = await muatPengaturanGaji(getSpreadsheetIdForYear(tahun, "LAYANAN_GAJI"));
    return res.set("Cache-Control", "no-store").json({
        sistemBaru,
        pengumuman: pengumuman?.aktif ? pengumuman.terakhir : null,
    });
});

app.get("/layanan-gaji/pengaturan/admin", async (req, res) => {
    const { sistemBaru, pengumuman } = await muatPengaturanGaji(getSpreadsheetId(req, "LAYANAN_GAJI"));
    return res.set("Cache-Control", "private, no-store").json({
        sistemBaru,
        pengumuman: pengumuman && { aktif: pengumuman.aktif, terakhir: pengumuman.terakhir },
    });
});

app.patch("/layanan-gaji/pengumuman", async (req, res) => {
    const { aktif, judul: judulInput, isi: isiInput } = req.body ?? {};
    const ubahStatus = typeof aktif === "boolean";
    const judul = typeof judulInput === "string" ? judulInput.trim() : "";
    const isi = typeof isiInput === "string" ? isiInput.trim() : "";
    if (!ubahStatus && (!judul || !isi || judul.length > 160 || isi.length > 5000)) {
        return res.status(400).json({ message: "Isi judul (maks. 160 karakter) dan pengumuman (maks. 5.000 karakter)." });
    }
    const spreadsheetId = layananGajiSpreadsheet(req, res);
    if (!spreadsheetId) return;

    try {
        const hasil = await sql.begin(async db => {
            await db`SELECT pg_advisory_xact_lock(hashtext(${PENGUMUMAN_GAJI_METADATA}), hashtext(${spreadsheetId}))`;
            const pengumuman = await bacaPengumumanGaji(spreadsheetId, !ubahStatus);
            if (!ubahStatus && !pengumuman.aktif) return null;

            const terbaru = { judul, isi };
            if (ubahStatus && aktif === pengumuman.aktif) return { aktif };
            if (!ubahStatus && judul === pengumuman.terakhir?.judul && isi === pengumuman.terakhir?.isi) {
                return { terakhir: pengumuman.terakhir };
            }

            let request;
            if (ubahStatus) {
                const developerMetadata = { metadataValue: String(aktif) };
                request = pengumuman.metadata ? { updateDeveloperMetadata: {
                    dataFilters: [{ developerMetadataLookup: { metadataId: pengumuman.metadata.metadataId } }],
                    developerMetadata,
                    fields: "metadataValue",
                } } : { createDeveloperMetadata: {
                    developerMetadata: {
                        ...developerMetadata,
                        metadataKey: PENGUMUMAN_GAJI_METADATA,
                        location: { sheetId: pengumuman.sheetId },
                        visibility: "DOCUMENT",
                    },
                } };
            } else {
                request = { appendCells: {
                    sheetId: pengumuman.sheetId,
                    rows: [{ values: [
                        { userEnteredValue: { numberValue: pengumuman.nomor + 1 } },
                        { userEnteredValue: { stringValue: judul } },
                        { userEnteredValue: { stringValue: isi } },
                    ] }],
                    fields: "userEnteredValue",
                } };
            }
            try {
                await withBackoff(() => sheets2.spreadsheets.batchUpdate({
                    spreadsheetId, requestBody: { requests: [request] },
                }, sheetsTransportOptions));
            } finally {
                backendRequestCache.delete(pengumumanGajiKey(spreadsheetId));
            }
            return ubahStatus ? { aktif } : { terakhir: terbaru };
        });
        if (!hasil) return res.status(409).json({ message: "Aktifkan Fitur Pengumuman sebelum menyimpan." });
        return res.json(hasil);
    } catch (error) {
        console.error("Gagal menyimpan pengumuman Layanan Gaji:", error);
        return res.status(500).json({ message: "Gagal menyimpan pengumuman. Silakan coba lagi." });
    }
});

app.patch("/layanan-gaji/pengaturan", async (req, res) => {
    try {
        const sistemBaru = req.body?.sistemBaru === true || req.body?.sistemBaru === "true";
        await sql`
            INSERT INTO layanan_gaji_pengaturan (id, pakai_sistem_baru, diubah_oleh, updated_at)
            VALUES (1, ${sistemBaru}, ${trimmed(req.viewer?.name)}, NOW())
            ON CONFLICT (id) DO UPDATE SET
                pakai_sistem_baru = EXCLUDED.pakai_sistem_baru,
                diubah_oleh = EXCLUDED.diubah_oleh,
                updated_at = NOW()`;
        return res.status(200).json({
            message: sistemBaru
                ? "Halaman Pelayanan Gaji kini memakai formulir dan antrian baru."
                : "Halaman Pelayanan Gaji dikembalikan ke Google Form dan antrian lama.",
            sistemBaru,
        });
    } catch (error) {
        if (error.code === TABEL_HILANG) {
            console.error("layanan_gaji_pengaturan missing - apply migration 011.");
            return res.status(503).json({ message: "Pengaturan belum tersedia. Terapkan migrasi 011 terlebih dahulu." });
        }
        console.error("Error in PATCH /layanan-gaji/pengaturan:", error);
        return res.status(500).json({ message: "Gagal mengubah pengaturan." });
    }
});

// The pre-switch queue, read from 'Sheet1' of the old GAJI spreadsheet with its hidden rows
// honoured. Untouched from before Layanan Gaji existed - restoring the old behaviour means
// restoring it exactly, not an approximation of it.
// Layanan Gaji antrian
app.get("/bendahara/antrian-gaji", async (req, res) => {
    try {
        const spreadsheetIdGaji = requireSpreadsheetId(req, res, 'GAJI');
        if (!spreadsheetIdGaji) return;
        const { page = 1, limit = 5 } = req.query;
        const pageNum = parseInt(page);
        const limitNum = parseInt(limit);

        //Get hidden rows metadata
        const metaResponse = await withBackoff(async () => {
            return await sheets.spreadsheets.get({
                spreadsheetId: spreadsheetIdGaji,
                includeGridData: false,
                ranges: ["'Sheet1'!A:C"],
                fields: 'sheets(data(rowMetadata(hiddenByUser,hiddenByFilter)))'
            })
        })

        const hiddenRowIdx = new Set();

        metaResponse.data.sheets[0].data.forEach(grid => {
            grid.rowMetadata.forEach((rowMeta, idx) => {
                if (rowMeta.hiddenByUser || rowMeta.hiddenByFilter) {
                    hiddenRowIdx.add(idx);      // row index is zero–based
                }
            });
        });

        //Get filtered values
        const valueResponse = await readRange(sheets, spreadsheetIdGaji, `'Sheet1'!A:C`);

        const visibleRows = valueResponse.data.values.filter(
            (_, idx) => !hiddenRowIdx.has(idx)
        );

        // Ensure each row has 3 columns
        const normalizedRows = visibleRows.slice(1).reverse().map(row => {
            while (row.length < 3) row.push("");
            return row;
        });

        const allRows = normalizedRows.length;

        // Apply pagination
        const startIndex = (pageNum - 1) * limitNum;
        const endIndex = startIndex + limitNum;
        const paginatedRows = normalizedRows.slice(startIndex, endIndex);

        res.json({ data: paginatedRows, rowLength: allRows });


    } catch (error) {
        console.error("Error in fetching gaji antrian data:", error);
        res.status(500).json({ error: "Failed to fetch data." });
    }

})

// --- Layanan Gaji: antrian publik ----------------------------------------------------
// The queue as an anonymous visitor sees it on /layanan-gaji: a number and a status, nothing
// else. The row it is built from holds NIP, e-mail, pangkat and jabatan for a named person,
// so this projects two fields rather than dropping the rest - a field that is never built
// cannot be leaked by a later edit here. Keterangan is deliberately not among them: the app
// writes bounce notices into it that quote the pemohon's own address.
// It reads the same 60 second snapshot the admin screen uses, so public traffic adds no
// Sheets calls at all, and it deliberately does not sweep - an anonymous request must not be
// able to drive Gmail calls.

const ANTRIAN_PUBLIK_BATAS = 25;
const ANTRIAN_PUBLIK_IP_BATAS = 120;
const ANTRIAN_PUBLIK_JENDELA_MS = 5 * 60 * 1000;

app.get("/layanan-gaji/antrian-publik", async (req, res) => {
    try {
        // The snapshot caps what this can cost Google, but not what it can cost this server
        if (!lolosJejak(`publik|${alamatPemohon(req)}`, ANTRIAN_PUBLIK_JENDELA_MS, ANTRIAN_PUBLIK_IP_BATAS)) {
            return res.status(429).json({ message: "Terlalu banyak permintaan. Silakan coba lagi nanti." });
        }
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 5, 1), ANTRIAN_PUBLIK_BATAS);
        const baris = await bacaLayananGaji(spreadsheetId);

        // Newest first: someone who has just submitted is looking for their own row
        const mulai = (page - 1) * limit;
        const data = [...baris].reverse().slice(mulai, mulai + limit)
            .map(record => [record.no, record.status]);

        return res.status(200).json({ data, rowLength: baris.length });
    } catch (error) {
        console.error("Error in GET /layanan-gaji/antrian-publik:", error);
        return res.status(500).json({ message: "Gagal memuat antrian." });
    }
});

// Swept on the admin's own read rather than on a timer: a bounce nobody is looking at can
// wait, and this way the sweep costs nothing while the screen is closed.
const sapuPantulan = (spreadsheetId, baris) => cached(`pantulan|${spreadsheetId}`, async () => {
    if (await selaraskanPantulan(spreadsheetId, baris)) forgetLayananGajiRows(spreadsheetId);
    return Date.now();
}, PANTULAN_TTL_MS);

app.get("/layanan-gaji/antrian", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const baris = await bacaLayananGaji(spreadsheetId);
        // Mutates baris in place when it finds one, so the response already carries the
        // correction that was just written rather than showing it a request later
        await sapuPantulan(spreadsheetId, baris);
        return res.status(200).json({ data: await denganBalasanLayananGaji(spreadsheetId, baris) });
    } catch (error) {
        console.error("Error in GET /layanan-gaji/antrian:", error);
        return res.status(500).json({ message: "Gagal memuat antrian Layanan Gaji." });
    }
});

const driveFolderIdSlipGaji = process.env.DRIVE_FOLDER_ID_UPLOAD_SLIP_GAJI;
// Same multer as Pembayaran BP: PDF only, same 10 MB cap
// .any(), not .single(): one permintaan may ask for several documents, and each file arrives
// under the field name "lampiran-<n>" where n indexes the jenis it answers - the pairing has
// to survive multer, which keeps files and text fields in separate bags.
const handleSlipGajiUpload = runPembayaranBpUpload(uploadPembayaranBp.any());

// The folder is on the perbendaharaan uploader account, not on the verifikasi one that
// owns the spreadsheet - the two identities are unrelated and both are needed here.
// The jenis is in the file name, which is also how an already stored file is matched back to
// the jenis it answers - the sheet has one Lampiran column and no room for a second field.
const namaBerkasGaji = (record, jenis, suffix = "") => {
    // yyyy-mm-dd hh-mm-ss: the timestamp as the sheet spells it, with the colons swapped for
    // dashes because Drive shows a colon but Windows refuses to save a file holding one
    const waktu = getFormattedDate().fullDateTimeFormat.replace(/:/g, "-");
    return `${safePart(record.namaLengkap) || "Tanpa Nama"} - ${safePart(jenis) || "Dokumen"}${suffix} ${waktu}.pdf`;
};
const berkasUntukJenis = (daftar, jenis) =>
    daftar.find(berkas => berkas.nama.includes(` - ${safePart(jenis)} `));

// Files arrive as lampiran-<n>, n indexing record.daftarJenis. Uploaded only once the row has
// been found, so a rejected request leaves no orphan in the folder.
async function unggahLampiranGaji(req, res, record) {
    if (!driveFolderIdSlipGaji) {
        console.error("DRIVE_FOLDER_ID_UPLOAD_SLIP_GAJI belum diatur - upload dibatalkan.");
        res.status(503).json({ message: "Folder penyimpanan Lampiran File belum dikonfigurasi." });
        return null;
    }
    if (!await requireGajiDriveReady(res, "Token Lampiran Layanan Gaji")) return null;

    const files = (req.files || []).map(file => ({
        file, jenis: record.daftarJenis[parseInt(String(file.fieldname).split("-")[1], 10)],
    }));
    if (files.some(({ jenis }) => !jenis)) {
        res.status(400).json({ message: "Jenis permintaan untuk berkas ini tidak dikenal." });
        return null;
    }

    const fileCounts = {};
    for (const { file } of files) {
        fileCounts[file.fieldname] = (fileCounts[file.fieldname] || 0) + 1;
    }

    const fileIndexes = {};
    const baru = [];
    for (const { file, jenis } of files) {
        
        fileIndexes[file.fieldname] = (fileIndexes[file.fieldname] || 0) + 1;
        const total = fileCounts[file.fieldname];
        const suffix = total > 1 ? ` (${fileIndexes[file.fieldname]})` : "";

        const nama = namaBerkasGaji(record, jenis, suffix);
        baru.push({ jenis, nama, isi: file.buffer, url: await uploadToDriveFolder(file, driveFolderIdSlipGaji, nama) });
    }
    return baru;
}

// Attaching the finished document is what completes the request, so Status and Petugas are
// stamped in the same write rather than left for the admin to remember. Petugas comes off
// the JWT, never off the body. A replacement upload overwrites all three; the superseded
// Drive file is left in place, as on Pembayaran BP - the row's link is what moves on.
app.post("/layanan-gaji/lampiran", handleSlipGajiUpload, async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;
        const paksaSelesai = req.body?.forceSelesai === "true";
        if (!req.files?.length && !paksaSelesai) return res.status(400).json({ message: "Berkas lampiran wajib diunggah." });

        const rowNumber = Number(trimmed(req.body?.rowNumber));
        if (!Number.isInteger(rowNumber) || rowNumber < LAYANAN_GAJI_FIRST_ROW) {
            return res.status(400).json({ message: "Baris permintaan tidak dikenal." });
        }

        // Rows are only ever appended here, so a row number from the snapshot still points
        // at the same permintaan even once the snapshot itself has gone stale.
        const baris = await bacaLayananGaji(spreadsheetId);
        const record = baris.find(row => row.rowNumber === rowNumber);
        if (!record) return res.status(404).json({ message: "Permintaan tidak ditemukan." });
        if (barisTakCocok(record, req, res)) return;

        const baru = await unggahLampiranGaji(req, res, record);
        if (!baru) return;

        // Documents are often ready at different times, so an upload adds to what is there
        // rather than replacing it - only the file answering the same jenis is superseded.
        const lampiran = [
            ...record.lampiran.filter(lama =>
                !baru.some(berkas => lama.nama.includes(` - ${safePart(berkas.jenis)} `))),
            ...baru.map(berkas => ({ nama: berkas.nama, url: berkas.url })),
        ];

        const petugas = trimmed(req.viewer?.name);
        // The document is already safe on Drive, so a bounced mail is a state to record and
        // retry rather than a failed upload: the desk keeps the file and the pemohon does not
        // have to send the permintaan again. Only what was just uploaded is attached - the rest
        // has already been sent.
        const surat = record.statusEmail === LAYANAN_GAJI_EMAIL_MATI
            ? { berhasil: false, pesan: LAYANAN_GAJI_ALAMAT_GAGAL }
            : baru.length === 0
                ? { berhasil: true, pesan: "" }
                : await cobaKirimSurat(suratDokumen(spreadsheetId, record, baru));

        // Selesai only once every jenis the pemohon asked for has a file against it: with
        // several documents in one permintaan, one upload is rarely the whole job.
        const lengkap = paksaSelesai || record.daftarJenis.every(jenis => berkasUntukJenis(lampiran, jenis));
        const status = !surat.berhasil ? LAYANAN_GAJI_GAGAL_EMAIL
            : lengkap ? LAYANAN_GAJI_SELESAI : LAYANAN_GAJI_PROSES;

        await tulisSelesaiLayananGaji(spreadsheetId, rowNumber, {
            status, petugas, lampiran, keterangan: surat.pesan,
            statusEmail: surat.berhasil ? LAYANAN_GAJI_EMAIL_AKTIF : LAYANAN_GAJI_EMAIL_MATI,
        });

        return res.status(200).json({
            message: surat.berhasil
                ? `${baru.length} lampiran untuk ${record.namaLengkap || "permintaan ini"} terkirim ke ${record.email}.`
                : `Lampiran tersimpan, tetapi e-mail gagal dikirim: ${surat.pesan}`,
            status, petugas, lampiran, keterangan: surat.pesan, emailTerkirim: surat.berhasil,
        });
    } catch (error) {
        console.error("Error in POST /layanan-gaji/lampiran:", error);
        return res.status(500).json({ message: "Gagal mengunggah lampiran." });
    }
});

// Status, Petugas, Lampiran, Status E-mail and Keterangan are P through T, one unbroken run,
// so finishing a row is a single range. S belongs in it now that every send re-tests the
// address rather than only the antrian mail claiming a verdict over it.
async function tulisSelesaiLayananGaji(spreadsheetId, rowNumber, { status, petugas, lampiran, statusEmail, keterangan }) {
    const sheetId = await layananGajiSheetId(spreadsheetId);
    await withBackoff(() => sheets2.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ updateCells: {
            range: {
                sheetId, startRowIndex: rowNumber - 1, endRowIndex: rowNumber,
                startColumnIndex: LAYANAN_GAJI_SELESAI_COLUMN,
                endColumnIndex: LAYANAN_GAJI_KETERANGAN_COLUMN + 1,
            },
            rows: [{ values: [
                selTeksKkp(status), selTeksKkp(petugas), selBerkasGaji(lampiran),
                selTeksKkp(statusEmail), selTeksKkp(keterangan),
            ] }],
            fields: "userEnteredValue,textFormatRuns",
        } }] },
    }));
    forgetLayananGajiRows(spreadsheetId);
}

// A rowNumber only means something against the snapshot it came from, and a delete shifts
// every row below it up. Timestamp is the one field two permintaan cannot share, so it is
// what proves the client is still talking about the row it thinks it is - without it, an
// upload made from a stale table could mail one pemohon's document to another.
function barisTakCocok(record, req, res) {
    const stempel = trimmed(req.body?.timestamp);
    if (!stempel || stempel === record.timestamp) return false;
    res.status(409).json({ message: "Data antrian sudah berubah. Muat ulang halaman lalu coba lagi." });
    return true;
}

// Removing a permintaan outright. Located by timestamp against a freshly read sheet rather
// than by the rowNumber the browser sent: a delete is the one operation that invalidates
// every other row number, so it must not trust one. The Drive file is deliberately left in
// place - the row can no longer reach it, but an accidental delete stays recoverable.
app.delete("/layanan-gaji/antrian", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = Number(trimmed(req.body?.rowNumber));
        const stempel = trimmed(req.body?.timestamp);
        if (!Number.isInteger(rowNumber) || rowNumber < LAYANAN_GAJI_FIRST_ROW) {
            return res.status(400).json({ message: "Baris permintaan tidak dikenal." });
        }

        const sheetId = await layananGajiSheetId(spreadsheetId);
        const terhapus = await queuePembayaranBpWrite(spreadsheetId, async () => {
            const segar = await readLayananGajiRecords(spreadsheetId);
            const record = stempel
                ? segar.find(row => row.timestamp === stempel)
                : segar.find(row => row.rowNumber === rowNumber);
            if (!record) return null;

            await withBackoff(() => sheets2.spreadsheets.batchUpdate({
                spreadsheetId,
                requestBody: { requests: [{ deleteDimension: { range: {
                    sheetId, dimension: "ROWS",
                    startIndex: record.rowNumber - 1, endIndex: record.rowNumber,
                } } }] },
            }));
            return record;
        });
        forgetLayananGajiRows(spreadsheetId);

        if (!terhapus) return res.status(404).json({ message: "Permintaan tidak ditemukan." });
        return res.status(200).json({
            message: `Permintaan No. ${terhapus.no} atas nama ${terhapus.namaLengkap || "-"} dihapus.`,
        });
    } catch (error) {
        console.error("Error in DELETE /layanan-gaji/antrian:", error);
        return res.status(500).json({ message: "Gagal menghapus permintaan." });
    }
});

// Correcting the address on a row whose e-mail bounced. Writes E, then clears S and T: both
// are the verdict on the address that has just been replaced, and leaving S at Gagal would
// block every send to the corrected address as well. The bounce itself stays in the mailbox,
// which is the real record; the sweep can mark the new address on its own evidence.
app.patch("/layanan-gaji/email", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = Number(trimmed(req.body?.rowNumber));
        const email = trimmed(req.body?.email);
        if (!EMAIL_POLA.test(email)) return res.status(400).json({ message: "Alamat e-mail tidak valid." });
        if (!await domainMenerimaSurat(email)) {
            return res.status(400).json({ message: "Domain alamat e-mail tidak ditemukan. Periksa kembali penulisannya." });
        }

        const baris = await bacaLayananGaji(spreadsheetId);
        const record = baris.find(row => row.rowNumber === rowNumber);
        if (!record) return res.status(404).json({ message: "Permintaan tidak ditemukan." });
        if (barisTakCocok(record, req, res)) return;

        const sheetId = await layananGajiSheetId(spreadsheetId);
        const sel = (mulai, values) => ({ updateCells: {
            range: {
                sheetId, startRowIndex: rowNumber - 1, endRowIndex: rowNumber,
                startColumnIndex: mulai, endColumnIndex: mulai + values.length,
            },
            rows: [{ values }],
            fields: "userEnteredValue",
        } });
        await withBackoff(() => sheets2.spreadsheets.batchUpdate({
            spreadsheetId,
            requestBody: { requests: [
                sel(LAYANAN_GAJI_EMAIL_ISIAN_COLUMN, [selTeksKkp(email)]),
                sel(LAYANAN_GAJI_EMAIL_COLUMN, [selTeksKkp(""), selTeksKkp("")]),
            ] },
        }));
        forgetLayananGajiRows(spreadsheetId);

        return res.status(200).json({ message: `Alamat e-mail diubah menjadi ${email}.`, email });
    } catch (error) {
        console.error("Error in PATCH /layanan-gaji/email:", error);
        return res.status(500).json({ message: "Gagal mengubah alamat e-mail." });
    }
});

// Retry after a bounced document e-mail. The file is fetched back from Drive rather than
// re-uploaded, so a retry costs the admin nothing and cannot land a second copy in the folder.
app.post("/layanan-gaji/kirim-ulang", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const rowNumber = Number(trimmed(req.body?.rowNumber));
        const baris = await bacaLayananGaji(spreadsheetId);
        const record = baris.find(row => row.rowNumber === rowNumber);
        if (!record) return res.status(404).json({ message: "Permintaan tidak ditemukan." });
        if (barisTakCocok(record, req, res)) return;
        if (record.lampiran.length === 0) {
            return res.status(400).json({ message: "Belum ada lampiran untuk dikirim." });
        }
        // Refused rather than attempted: a retry to the same dead address is one more bounce
        if (record.statusEmail === LAYANAN_GAJI_EMAIL_MATI) {
            return res.status(400).json({ message: LAYANAN_GAJI_ALAMAT_GAGAL });
        }
        if (!await requireGajiDriveReady(res, "Token Lampiran Layanan Gaji")) return;

        // Everything on the row, not just whatever failed last time: which files a given send
        // carried is not recorded anywhere, and re-sending one the pemohon already has costs
        // nothing next to leaving one out.
        const lampiran = [];
        for (const berkas of record.lampiran) {
            const fileId = driveFileIdFromLink(berkas.url);
            if (!fileId) return res.status(400).json({ message: `Tautan lampiran "${berkas.nama}" tidak dikenal.` });
            const isi = await driveGaji.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
            lampiran.push({ nama: berkas.nama, isi: Buffer.from(isi.data) });
        }

        const petugas = trimmed(record.petugas) || trimmed(req.viewer?.name);
        const surat = await cobaKirimSurat(suratDokumen(spreadsheetId, record, lampiran));
        const lengkap = record.daftarJenis.every(jenis => berkasUntukJenis(record.lampiran, jenis));
        const status = !surat.berhasil ? LAYANAN_GAJI_GAGAL_EMAIL
            : lengkap ? LAYANAN_GAJI_SELESAI : LAYANAN_GAJI_PROSES;

        // Q and R already hold the right values, but the range has to start at P, so both are
        // rewritten as they stand rather than read back and diffed
        await tulisSelesaiLayananGaji(spreadsheetId, rowNumber, {
            status, petugas, lampiran: record.lampiran, keterangan: surat.pesan,
            statusEmail: surat.berhasil ? LAYANAN_GAJI_EMAIL_AKTIF : LAYANAN_GAJI_EMAIL_MATI,
        });

        return res.status(surat.berhasil ? 200 : 502).json({
            message: surat.berhasil
                ? `Lampiran terkirim ke ${record.email}.`
                : `E-mail masih gagal dikirim: ${surat.pesan}`,
            status, keterangan: surat.pesan, emailTerkirim: surat.berhasil,
        });
    } catch (error) {
        console.error("Error in POST /layanan-gaji/kirim-ulang:", error);
        return res.status(500).json({ message: "Gagal mengirim ulang lampiran." });
    }
});

// --- Layanan Gaji: form permintaan --------------------------------------------------
// The public entry point: Bakamla staff hold no account, so this route is in PUBLIC_ROUTES
// and the checks below are the only thing between the internet and the sheet. It writes A:T
// in one go, leaving P:R blank - Status, Petugas and Lampiran are the gaji desk's half of the
// row, and a blank Status already reads as "Sedang Diproses".

// Kelas Jabatan and Eselon are absent on purpose: neither applies to every pegawai.
const LAYANAN_GAJI_WAJIB = ["namaLengkap", "nip", "email", "jenisPegawai", "pangkat", "golongan",
    "jabatan", "unitKerja", "jenisPermintaan", "detailDokumen", "tujuanDokumen"];
// Roomy enough for several Jenis Permintaan stacked in one cell
const LAYANAN_GAJI_BATAS_PANJANG = 500;

const LAYANAN_GAJI_IP_JENDELA_MS = 60 * 60 * 1000;
const LAYANAN_GAJI_IP_BATAS = 5;
const LAYANAN_GAJI_ULANG_MS = 10 * 60 * 1000;

// Both guards are one Map of key -> submission times, filtered to the window on every read,
// so nothing accumulates and neither costs a Sheets call. In process only: a restart forgets
// them, which is the right trade for a guard whose job is to blunt a flood, not to audit one.
const layananGajiJejak = new Map();
function lolosJejak(kunci, jendelaMs, batas) {
    const sekarang = Date.now();
    if (layananGajiJejak.size > 500) {
        for (const [lama, waktu] of layananGajiJejak) {
            if (sekarang - waktu[waktu.length - 1] > LAYANAN_GAJI_IP_JENDELA_MS) layananGajiJejak.delete(lama);
        }
    }
    const jejak = (layananGajiJejak.get(kunci) || []).filter(waktu => sekarang - waktu < jendelaMs);
    if (jejak.length >= batas) return false;
    layananGajiJejak.set(kunci, [...jejak, sekarang]);
    return true;
}

// x-forwarded-for over req.ip: the app sits behind a proxy, so req.ip is the proxy for
// everyone and would rate limit the whole of Bakamla as one visitor.
const alamatPemohon = (req) => trimmed(req.headers["x-forwarded-for"]).split(",")[0].trim() || req.ip || "?";

// C..O, the pemohon's half of the row. No and Timestamp are stamped by the server, and P..R
// belong to the gaji desk, so neither is ever taken from the body.
const LAYANAN_GAJI_ISIAN = LAYANAN_GAJI_COLUMNS.slice(2, LAYANAN_GAJI_SELESAI_COLUMN);

function periksaFormGaji(body) {
    const nilai = {};
    for (const column of LAYANAN_GAJI_ISIAN) {
        const isi = body?.[column.key];
        // Jenis Permintaan arrives as an array when the pemohon ticks more than one, and goes
        // into the cell one per line - the same shape the sheet is read back in
        nilai[column.key] = Array.isArray(isi)
            ? isi.map(item => trimmed(item)).filter(Boolean).join(LAYANAN_GAJI_PEMISAH)
            : trimmed(isi);
    }

    for (const key of LAYANAN_GAJI_WAJIB) {
        if (!nilai[key]) return { pesan: "Semua isian wajib harus diisi." };
    }
    if (Object.values(nilai).some(isi => isi.length > LAYANAN_GAJI_BATAS_PANJANG)) {
        return { pesan: `Isian melebihi ${LAYANAN_GAJI_BATAS_PANJANG} karakter.` };
    }
    if (!EMAIL_POLA.test(nilai.email)) return { pesan: "Alamat e-mail tidak valid." };
    // No shape check on NIP/NRP: the two are numbered differently, some carry letters or
    // punctuation, and refusing a real one is worse than accepting an odd one. Required and
    // length capped like every other field, nothing more.
    return { nilai };
}

app.post("/layanan-gaji/form", async (req, res) => {
    try {
        const spreadsheetId = layananGajiSpreadsheet(req, res);
        if (!spreadsheetId) return;

        const { nilai, pesan } = periksaFormGaji(req.body);
        if (pesan) return res.status(400).json({ message: pesan });
        if (!await domainMenerimaSurat(nilai.email)) {
            return res.status(400).json({ message: "Domain alamat e-mail tidak ditemukan. Periksa kembali penulisannya." });
        }

        if (!lolosJejak(`ip|${alamatPemohon(req)}`, LAYANAN_GAJI_IP_JENDELA_MS, LAYANAN_GAJI_IP_BATAS)) {
            return res.status(429).json({ message: "Terlalu banyak permintaan. Silakan coba lagi nanti." });
        }
        // Counted only once the request is otherwise sound, so a rejected form does not spend
        // the pemohon's quota on a typo they are about to fix
        if (!lolosJejak(`ulang|${nilai.nip}|${nilai.jenisPermintaan}`, LAYANAN_GAJI_ULANG_MS, 1)) {
            return res.status(409).json({ message: "Permintaan yang sama baru saja dikirim dan sedang diproses." });
        }

        // Serialised on the same queue Pembayaran BP uses: two submits would otherwise read the
        // same last row and one would overwrite the other. Column A only - the narrowest read
        // that answers both where the row goes and what number it gets.
        const hasil = await queuePembayaranBpWrite(spreadsheetId, async () => {
            // Both ranges in one batchGet: the column answers where the row goes, the counter
            // what number it gets, and neither is worth a call of its own
            const [kolom, hitungan] = (await readRanges(sheets2, spreadsheetId, [
                `'${LAYANAN_GAJI_SHEET}'!A${LAYANAN_GAJI_FIRST_ROW}:A`,
                `'${LAYANAN_GAJI_SHEET}'!${LAYANAN_GAJI_COUNTER_CELL}`,
            ])).data.valueRanges;
            const isi = kolom.values || [];
            // Never below what the counter has issued, and never below what is on the sheet:
            // the counter is authoritative for deleted rows, the rows for hand typed ones
            const terakhir = isi.reduce((max, row) => {
                const nomor = parseInt(row?.[0], 10);
                return Number.isInteger(nomor) ? Math.max(max, nomor) : max;
            }, Math.max(0, parseInt(hitungan.values?.[0]?.[0], 10) || 0));
            const berikutnya = terakhir + 1;
            const baris = { ...nilai, no: berikutnya, timestamp: getFormattedDate().fullDateTimeVerifFormat };

            // Mailed before the row is written, not after, so the outcome lands in the same
            // write as the permintaan itself - one Sheets write per submission rather than two,
            // and the row never briefly claims an e-mail that had not been attempted.
            const surat = await cobaKirimSurat(suratAntrian(spreadsheetId, baris), { domainDiperiksa: true });
            baris.statusEmail = surat.berhasil ? LAYANAN_GAJI_EMAIL_AKTIF : LAYANAN_GAJI_EMAIL_MATI;
            baris.keterangan = surat.pesan;

            const row = LAYANAN_GAJI_FIRST_ROW + isi.length;
            // Row and counter in one batchUpdate. Built from the column table so a new column
            // cannot land in the wrong cell, and RAW throughout: an 18 digit NIP would come
            // back in scientific notation once Sheets had parsed it.
            await writeRanges(sheets2, spreadsheetId, [
                {
                    range: `'${LAYANAN_GAJI_SHEET}'!A${row}:T${row}`,
                    values: [LAYANAN_GAJI_COLUMNS.map(column => baris[column.key] ?? "")],
                },
                { range: `'${LAYANAN_GAJI_SHEET}'!${LAYANAN_GAJI_COUNTER_CELL}`, values: [[berikutnya]] },
            ]);
            return { no: berikutnya, surat };
        });
        forgetLayananGajiRows(spreadsheetId);

        return res.status(201).json({
            message: `Permintaan Anda tercatat dengan nomor antrian ${hasil.no}.`,
            no: hasil.no, status: LAYANAN_GAJI_PROSES, emailTerkirim: hasil.surat.berhasil,
        });
    } catch (error) {
        console.error("Error in POST /layanan-gaji/form:", error);
        return res.status(500).json({ message: "Gagal mengirim permintaan. Silakan coba lagi." });
    }
});

// Ports
app.listen(3000, () => {
    console.log("Server is live on port 3000!")
    balasanLayananGaji.schedule();
})
