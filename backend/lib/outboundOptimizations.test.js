import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { google } from "googleapis";
import postgres from "postgres";
import { kunciRealisasiTahun, REALISASI_LOCK, simpanSinkronRealisasi, sinkronkanBarisRealisasi } from "./anggaranRealisasi.js";
import { driveAttachmentMatches, hasAttachmentCellValue } from "./driveAttachment.js";
import { changedDrppCells } from "./drppRows.js";
import { sheetsTransportOptions, withBackoff } from "./sheetsBackoff.js";

test("Drive only reuses a verified attachment in the expected folder", async () => {
    const upload = { mimetype: "application/pdf", buffer: Buffer.from("synthetic PDF") };
    const current = {
        name: "test.pdf", mimeType: upload.mimetype, parents: ["folder"], trashed: false,
        size: String(upload.buffer.length),
        sha256Checksum: createHash("sha256").update(upload.buffer).digest("hex"),
    };
    const drive = { files: { get: async ({ fileId, fields }, options) => {
        assert.equal(fileId, "existing");
        assert.match(fields, /sha256Checksum/);
        assert.equal(options.retry, false);
        assert.ok(options.timeout > 0);
        return { data: current };
    } } };
    const matches = name => driveAttachmentMatches(drive, "existing", "folder", upload, name);
    assert.equal(await matches("test.pdf"), true);
    assert.equal(await matches("renamed.pdf"), false);
    current.trashed = true;
    assert.equal(await matches("test.pdf"), false);
    current.trashed = false;
    current.parents = ["other-folder"];
    assert.equal(await matches("test.pdf"), false);
    current.parents = ["folder"];
    current.sha256Checksum = "different";
    assert.equal(await matches("test.pdf"), false);
    assert.equal(await driveAttachmentMatches(drive, "", "folder", upload), false);
    drive.files.get = async () => { throw new Error("Drive unavailable"); };
    assert.equal(await matches("test.pdf"), false);
});

test("only an explicitly stored full-cell attachment link can skip a Sheets write", () => {
    const name = "statement.pdf";
    const url = "https://drive.google.com/file/d/synthetic";
    const cell = {
        userEnteredValue: { stringValue: name },
        textFormatRuns: [{ format: { link: { uri: url } } }],
    };
    assert.equal(hasAttachmentCellValue(cell, name, url), true);
    assert.equal(hasAttachmentCellValue(cell, "renamed.pdf", url), false);
    assert.equal(hasAttachmentCellValue(cell, name, "https://drive.google.com/file/d/other"), false);
    assert.equal(hasAttachmentCellValue({ ...cell, textFormatRuns: [
        { startIndex: 3, format: { link: { uri: url } } },
    ] }, name, url), false);
    assert.equal(hasAttachmentCellValue({ ...cell, userEnteredValue: { formulaValue: "=HYPERLINK(...)" } }, name, url), false);
    assert.equal(hasAttachmentCellValue({ ...cell, textFormatRuns: [] }, name, url), false);
});

test("Sheets quota retries use one budget and preserve SDK retries for transient 5xx responses", async () => {
    let requests = 0;
    let status = 429;
    const auth = new google.auth.OAuth2({
        transporterOptions: {
            fetchImplementation: async () => Response.json({}, { status: ++requests === 2 && status === 500 ? 200 : status }),
        },
    });
    auth.setCredentials({ access_token: "test-token", expiry_date: Date.now() + 3_600_000 });
    const sheets = google.sheets({ version: "v4", auth });
    const send = () => sheets.spreadsheets.values.update({
        spreadsheetId: "synthetic-fixture", range: "Test!A1", valueInputOption: "RAW",
        requestBody: { values: [["synthetic row"]] },
    }, { retryConfig: { ...sheetsTransportOptions.retryConfig, retryBackoff: async () => {} } });
    await assert.rejects(withBackoff(send, { maxRetries: 2, initialDelayMs: 0, maxDelayMs: 0 }), { status: 429 });
    assert.equal(requests, 3);

    status = 500;
    requests = 0;
    assert.equal((await withBackoff(send)).status, 200);
    assert.equal(requests, 2);

    requests = 0;
    const quotaError = { response: { status: 429, headers: new Headers({ "Retry-After": "60" }) } };
    await assert.rejects(withBackoff(async () => { requests++; throw quotaError; }), error => error === quotaError);
    assert.equal(requests, 1);
});

test("retries require a quota rejection rather than a word in an ambiguous error", async () => {
    const ambiguous = Object.assign(new Error("Upstream timeout near quota check"), { code: 500 });
    const forbidden = Object.assign(new Error("Quota report access denied"), { code: 403 });
    const throttle = { response: { status: 403, data: { error: { errors: [{ reason: "rateLimitExceeded" }] } } } };
    const options = { maxRetries: 2, initialDelayMs: 0, maxDelayMs: 0 };
    for (const failure of [ambiguous, forbidden]) {
        let attempts = 0;
        await assert.rejects(withBackoff(async () => { attempts++; throw failure; }, options), error => error === failure);
        assert.equal(attempts, 1);
    }
    let attempts = 0;
    const result = await withBackoff(async () => {
        if (++attempts === 1) throw throttle;
        return "ok";
    }, options);
    assert.equal(result, "ok");
    assert.equal(attempts, 2);
});

test("DRPP skips unchanged cells at the edges and groups compatible adjacent edits", () => {
    const stored = [[], ["first", "11", "note"], ["second", "22", "note"], ["third"], ["fourth", "", "note"]];
    assert.deepEqual(changedDrppCells(stored, 4, [["third", "", ""]]), []);
    assert.deepEqual(changedDrppCells(stored, 2, [
        ["first", "10", "note"], ["second", "", "note"], ["third"], ["new", "", "updated"],
    ]), [
        { range: "Monitoring DRPP!C2:C3", values: [["10"], [""]] },
        { range: "Monitoring DRPP!B5:D5", values: [["new", "", "updated"]] },
    ]);
});

const socket = process.env.PORIKU_TEST_POSTGRES_SOCKET;

test("refresh changes only affected Anggaran groups and rolls back atomically", {
    skip: !socket && "Requires an isolated local PostgreSQL Unix socket",
}, async () => {
    assert.ok(socket.startsWith("/"), "Use a local Unix socket directory");
    const statements = [];
    const sql = postgres({
        host: socket, database: "postgres", ssl: false, max: 1,
        debug: (_, statement) => statements.push(statement),
    });
    const row = (trans_id, changes = {}) => ({
        tahun: 2026, trans_id, alur: "gup", unit_kerja_kunci: "UNIT",
        nama: "Nama é \"sintetis\" \\ \n", nomor_spp: "003T", nomor_spm: "",
        tanggal: "2026-11-15", kode_mak: "5734.EBA", kode_akun: "511111", nominal: 30,
        sudah_sp2d: true, jenis_pengajuan: "GUP", status_pengajuan: "SUDAH SP2D",
        sumber_ambigu: false, tanggal_pengakuan: "2026-11-15", ...changes,
    });
    const refresh = rows => kunciRealisasiTahun(sql, 2026, async trx => {
        await sinkronkanBarisRealisasi(trx, 2026, rows);
        return simpanSinkronRealisasi(trx, 2026, {
            barisSumber: rows.length, dilewati: 0, durasi: 10, detailVersi: 2, peringatan: { tanpaInduk: 0 },
        });
    });
    const read = () => sql`SELECT id, tahun, alur, trans_id, nominal::int FROM anggaran_realisasi_baris ORDER BY id`;
    const writes = () => statements.filter(statement => /^(INSERT INTO|DELETE FROM) anggaran_realisasi_baris/.test(statement.trim()));
    try {
        // Session-local fixture shadows the application table and disappears on disconnect.
        await sql`CREATE TEMP TABLE anggaran_realisasi_baris (
            id integer GENERATED ALWAYS AS IDENTITY, tahun integer NOT NULL,
            trans_id text NOT NULL, alur text NOT NULL, unit_kerja_kunci text, nama text,
            nomor_spp text, tanggal text, kode_mak text, kode_akun text, nominal numeric(18,2),
            sudah_sp2d boolean, nomor_spm text, jenis_pengajuan text, status_pengajuan text,
            sumber_ambigu boolean, tanggal_pengakuan text
        )`;
        await sql`CREATE TEMP TABLE anggaran_realisasi_sinkron (
            tahun integer PRIMARY KEY, disegarkan_pada timestamptz, baris_sumber integer,
            dilewati integer, durasi_ms integer, detail_versi integer, detail_peringatan jsonb
        )`;
        const original = [row("1"), row("1"), row("2"), row("2", { alur: "verif" }), row("3")];
        await sql.begin(trx => sinkronkanBarisRealisasi(trx, 2025, [row("1", { tahun: 2025 })]));
        const firstSync = await refresh(original);
        assert.equal(firstSync.baris_sumber, original.length);
        assert.deepEqual(firstSync.detail_peringatan, { tanpaInduk: 0 });
        const saved = await read();
        assert.equal(saved.length, 6);
        statements.length = 0;
        const secondSync = await refresh([...original].reverse());
        const [storedSync] = await sql`SELECT disegarkan_pada, baris_sumber, dilewati, durasi_ms, detail_versi, detail_peringatan
            FROM anggaran_realisasi_sinkron WHERE tahun = 2026`;
        assert.deepEqual(secondSync, storedSync);
        assert.equal(writes().length, 0);
        assert.deepEqual([...(await read())], [...saved]);

        statements.length = 0;
        const changed = [row("1"), row("1", { nominal: 90 }), row("2"), row("2", { alur: "verif" }), row("4")];
        await refresh(changed);
        assert.equal(writes().length, 2);
        const current = await read();
        assert.deepEqual(current.filter(item => item.trans_id === "2" || item.tahun === 2025),
            saved.filter(item => item.trans_id === "2" || item.tahun === 2025));
        assert.deepEqual(current.filter(item => item.trans_id === "1" && item.tahun === 2026).map(item => item.nominal), [30, 90]);
        assert.equal(current.some(item => item.trans_id === "3"), false);
        assert.equal(current.some(item => item.trans_id === "4"), true);

        await assert.rejects(sql.begin(async trx => {
            await sinkronkanBarisRealisasi(trx, 2026, []);
            throw new Error("rollback fixture");
        }), /rollback fixture/);
        assert.deepEqual([...(await read())], [...current]);
        await refresh([]);
        assert.deepEqual([...(await read())], saved.filter(item => item.tahun === 2025));
    } finally {
        await sql.end();
    }
});

test("Anggaran transactions share the same year lock across PostgreSQL connections", {
    skip: !socket && "Requires an isolated local PostgreSQL Unix socket",
}, async () => {
    assert.ok(socket.startsWith("/"), "Use a local Unix socket directory");
    const sql = postgres({ host: socket, database: "postgres", ssl: false, max: 2 });
    try {
        await kunciRealisasiTahun(sql, 2026, async () => {
            const [lock] = await sql.begin(trx => trx`
                SELECT pg_try_advisory_xact_lock(${REALISASI_LOCK}, 2026) AS same_year,
                    pg_try_advisory_xact_lock(${REALISASI_LOCK}, 2025) AS other_year`);
            assert.deepEqual(lock, { same_year: false, other_year: true });
        });
        const [lock] = await sql.begin(trx => trx`SELECT pg_try_advisory_xact_lock(${REALISASI_LOCK}, 2026) AS released`);
        assert.equal(lock.released, true);
    } finally {
        await sql.end();
    }
});
