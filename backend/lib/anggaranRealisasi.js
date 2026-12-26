import { createHash } from "node:crypto";

// Two-argument advisory locks keep realization refreshes separate from budget revisions.
export const REALISASI_LOCK = 6006;

export function kunciRealisasiTahun(sql, tahun, task) {
    return sql.begin(async trx => {
        await trx`SELECT pg_advisory_xact_lock(${REALISASI_LOCK}, ${tahun})`;
        return task(trx);
    });
}

export async function simpanSinkronRealisasi(trx, tahun, { barisSumber, dilewati, durasi, detailVersi, peringatan }) {
    const [sinkron] = await trx`
        INSERT INTO anggaran_realisasi_sinkron (tahun, disegarkan_pada, baris_sumber, dilewati, durasi_ms, detail_versi, detail_peringatan)
        VALUES (${tahun}, statement_timestamp(), ${barisSumber}, ${dilewati}, ${durasi}, ${detailVersi}, ${trx.json(peringatan)}::jsonb)
        ON CONFLICT (tahun) DO UPDATE SET disegarkan_pada = EXCLUDED.disegarkan_pada,
            baris_sumber = EXCLUDED.baris_sumber, dilewati = EXCLUDED.dilewati, durasi_ms = EXCLUDED.durasi_ms,
            detail_versi = EXCLUDED.detail_versi, detail_peringatan = EXCLUDED.detail_peringatan
        RETURNING disegarkan_pada, baris_sumber, dilewati, durasi_ms, detail_versi, detail_peringatan`;
    return sinkron;
}

const KOLOM = [
    "trans_id", "alur", "unit_kerja_kunci", "nama", "nomor_spp", "tanggal", "kode_mak",
    "kode_akun", "nominal", "sudah_sp2d", "nomor_spm", "jenis_pengajuan", "status_pengajuan",
    "sumber_ambigu", "tanggal_pengakuan",
];
const ukuranBatch = 1000;
const sha256 = value => createHash("sha256").update(value).digest("hex");
const kunciGrup = row => JSON.stringify([row.alur, row.trans_id]);

function kelompokkanBaris(baris) {
    const grup = new Map();
    for (const row of baris) {
        const kunci = kunciGrup(row);
        const bagian = grup.get(kunci);
        if (bagian) bagian.push(row);
        else grup.set(kunci, [row]);
    }
    return grup;
}

// Use the same ordered array of text values on both sides. Sorting row hashes makes
// a row move harmless while retaining duplicate line items in the group signature.
function tandaTangan(baris) {
    return sha256(baris.map(row => sha256(JSON.stringify(
        KOLOM.map(kolom => row[kolom] == null ? null : String(row[kolom])),
    ))).sort().join(""));
}

export async function sinkronkanBarisRealisasi(trx, tahun, baris) {
    const kolomTeks = KOLOM.map(kolom => kolom === "nominal"
        ? trx`trim_scale(${trx(kolom)}::numeric)::text`
        : trx`${trx(kolom)}::text`);
    const tersimpan = await trx`
        SELECT alur::text AS alur, trans_id::text AS trans_id,
            encode(sha256(convert_to(string_agg(sidik, '' ORDER BY sidik COLLATE "C"), 'UTF8')), 'hex') AS sidik
        FROM (
            SELECT alur, trans_id, encode(sha256(convert_to(
                array_to_json(ARRAY[${gabungKolom(trx, kolomTeks)}])::text, 'UTF8')), 'hex') AS sidik
            FROM anggaran_realisasi_baris WHERE tahun = ${tahun}
        ) AS sumber
        GROUP BY alur, trans_id`;

    const lokal = kelompokkanBaris(baris);
    const hapus = [];
    let adaTanpaIdentitas = false;
    for (const row of tersimpan) {
        if (row.alur === null || row.trans_id === null) {
            adaTanpaIdentitas = true;
            continue;
        }
        const kunci = kunciGrup(row);
        const input = lokal.get(kunci);
        if (input && tandaTangan(input) === row.sidik) lokal.delete(kunci);
        else hapus.push({ alur: row.alur, trans_id: row.trans_id });
    }

    if (adaTanpaIdentitas) {
        await trx`DELETE FROM anggaran_realisasi_baris
            WHERE tahun = ${tahun} AND (alur IS NULL OR trans_id IS NULL)`;
    }
    for (let i = 0; i < hapus.length; i += ukuranBatch) {
        await trx`DELETE FROM anggaran_realisasi_baris AS realisasi
            USING jsonb_to_recordset(${trx.json(hapus.slice(i, i + ukuranBatch))}::jsonb)
                AS perubahan(alur text, trans_id text)
            WHERE realisasi.tahun = ${tahun} AND realisasi.alur::text = perubahan.alur
                AND realisasi.trans_id::text = perubahan.trans_id`;
    }

    const tulis = [...lokal.values()].flat();
    for (let i = 0; i < tulis.length; i += ukuranBatch) {
        await trx`INSERT INTO anggaran_realisasi_baris ${trx(tulis.slice(i, i + ukuranBatch), "tahun", ...KOLOM)}`;
    }
}

function gabungKolom(trx, daftar) {
    return daftar.reduce((hasil, kolom) => trx`${hasil}, ${kolom}`);
}
