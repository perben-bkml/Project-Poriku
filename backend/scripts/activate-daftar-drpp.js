// From backend/: node scripts/activate-daftar-drpp.js [--year=2026] [--apply]
import 'dotenv/config';
import { google } from 'googleapis';
import postgres from 'postgres';
import { DRPP_ANTRIAN_RANGE, daftarDrppEntries, isDrppSubmission, activateDrppTracking } from '../lib/daftarDrpp.js';
import { FIRST_PORIKU_YEAR, getSpreadsheetIdForYear } from '../lib/requestYear.js';
import { sheetsTransportOptions, withBackoff } from '../lib/sheetsBackoff.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const yearFilter = args.find(arg => arg.startsWith('--year='))?.slice(7);
if (args.some(arg => arg !== '--apply' && !/^--year=\d{4}$/.test(arg))) {
    throw new Error('Gunakan --year=YYYY atau --apply.');
}

const years = yearFilter ? [Number(yearFilter)] : [...new Set([FIRST_PORIKU_YEAR, ...Object.keys(process.env)
    .filter(key => /^SPREADSHEET_ID_AJUAN_\d{4}$/.test(key)).map(key => Number(key.slice(-4)))])].sort();
const targets = years.map(year => ({year, workbook: getSpreadsheetIdForYear(year, 'AJUAN')}))
    .filter(target => target.workbook);
if (!targets.length) throw new Error('Spreadsheet AJUAN tidak dikonfigurasi.');

const db = postgres(process.env.DATABASE_URL, {ssl: 'require', max: 1, connect_timeout: 15});
const auth = new google.auth.JWT({
    email: process.env.AJUAN_CLIENT_EMAIL,
    key: process.env.AJUAN_PRIVATE_KEY,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
});
const sheets = google.sheets({version: 'v4', auth});

try {
    for (const {year, workbook} of targets) {
        const [current] = await db`SELECT 1 FROM daftar_drpp_tracking WHERE tahun = ${year} AND workbook = ${workbook}`;
        if (current) {
            console.log(`${year}: status PDF DRPP sudah aktif.`);
            continue;
        }
        const {data} = await withBackoff(() => sheets.spreadsheets.values.get({
            spreadsheetId: workbook, range: DRPP_ANTRIAN_RANGE,
        }, sheetsTransportOptions));
        const files = (data.values || []).filter(isDrppSubmission).flatMap(row =>
            daftarDrppEntries(row).filter(entry => entry.fileId)
                .map(entry => ({no_antri: String(row[0]).trim(), file_id: entry.fileId})));
        if (!apply) {
            console.log(`${year}: ${files.length} tautan lama ditemukan. Status belum diaktifkan.`);
            continue;
        }

        const activated = await activateDrppTracking(db, {year, workbook, files});
        console.log(activated ? `${year}: status PDF DRPP diaktifkan.` : `${year}: status PDF DRPP sudah aktif.`);
    }
} catch (error) {
    console.error('Aktivasi status PDF DRPP gagal.', error.response?.status || error.code || error.name);
    process.exitCode = 1;
} finally {
    await db.end();
}
