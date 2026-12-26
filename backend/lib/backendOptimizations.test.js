import assert from "node:assert/strict";
import { test } from "node:test";
import { cachedRequest } from "./requestCache.js";
import { appendNumberedSheetRows, renumberSheetRows } from "./sheetRowNumbers.js";
import { indexKkpCodeNumbers, nextKkpCode } from "./kkpCodes.js";
import { attachCumulative } from "./anggaranPeriod.js";
import { planAksiBp } from "./aksiPembayaranBp.js";
import { getFormattedDate } from "./jakartaDate.js";

test("Jakarta dates keep existing formats through the year and leap-day boundaries", () => {
    const newYear = getFormattedDate(new Date("2025-12-31T17:00:00Z"));
    assert.deepEqual(newYear, {
        fullDateFormat: "2026-01-01",
        fullDateTimeFormat: "2026-01-01 00:00:00",
        fullDateTimeVerifFormat: "01/01/2026 00:00:00",
        MonthDateFormat: "2026-01",
        PrevMonthDate: "2025-12",
    });
    const beforeMidnight = getFormattedDate(new Date("2024-02-29T16:59:59Z"));
    assert.equal(beforeMidnight.fullDateTimeFormat, "2024-02-29 23:59:59");
    assert.equal(getFormattedDate(new Date("2024-02-29T17:00:00Z")).PrevMonthDate, "2024-02");
});

test("pending reads are shared beyond their TTL without extending the completed result's lifetime", async () => {
    const cache = new Map();
    let time = 100;
    let calls = 0;
    const now = () => time;
    const { promise, resolve } = Promise.withResolvers();
    const read = () => cachedRequest(cache, "book", () => (++calls === 1 ? promise : "new"), 10, now);

    const first = read();
    time = 120;
    assert.equal(read(), first);
    resolve("old");
    assert.equal(await first, "old");
    assert.equal(await read(), "new");
    assert.equal(await read(), "new");
    assert.equal(calls, 2);
});

test("invalidation and an old rejection cannot evict a newer read", async () => {
    const cache = new Map();
    const { promise, reject } = Promise.withResolvers();
    const first = cachedRequest(cache, "book", () => promise, 1000);
    cache.delete("book");
    const second = cachedRequest(cache, "book", () => "replacement", 1000);
    reject(new Error("temporary error"));
    await assert.rejects(first, /temporary error/);
    assert.equal(await second, "replacement");
    assert.equal(cachedRequest(cache, "book", () => "unexpected", 1000), second);

    const fresh = cachedRequest(cache, "fresh", () => "first", 0);
    assert.equal(cachedRequest(cache, "fresh", () => "unexpected", 0), fresh);
    assert.equal(await fresh, "first");
    assert.equal(await cachedRequest(cache, "fresh", () => "next", 0), "next");
});

test("paired salary documents use one read and one write with independent row positions", async () => {
    const entries = [
        { sheet: "Dokumen", firstRow: 2, cells: ["stamp", "date", "ref", "name", "status", "note", "link"] },
        { sheet: "Surat Masuk", firstRow: 3, cells: ["stamp", "date", "ref", "note", "media", "Gaji", "link"] },
    ];
    let reads = 0;
    let writes = 0;
    await appendNumberedSheetRows(entries, async ranges => {
        reads++;
        assert.deepEqual(ranges, ["'Dokumen'!A2:A", "'Surat Masuk'!A3:A"]);
        return [{ values: [[1], [], [3]] }, {}];
    }, async changes => {
        writes++;
        assert.deepEqual(changes, [
            { range: "'Dokumen'!A5:H5", values: [[4, ...entries[0].cells]] },
            { range: "'Surat Masuk'!A3:H3", values: [[1, ...entries[1].cells]] },
        ]);
    });
    assert.deepEqual([reads, writes], [1, 1]);
    await assert.rejects(appendNumberedSheetRows(entries, async () => [{}], async () => assert.fail("unexpected write")),
        /did not return all append ranges/);
});

test("deleting a salary document only renumbers from the first incorrect number", () => {
    assert.equal(renumberSheetRows("Dokumen", 2, [[1], [2]]), null);
    assert.deepEqual(renumberSheetRows("Dokumen", 2, [[1], ["2"], [4]]), {
        range: "'Dokumen'!A3:A4", values: [[2], [3]],
    });
});

test("KKP suggestions preserve prefix, highest numeric suffix, and manual codes", () => {
    const codes = indexKkpCodeNumbers([
        { kode: " sarpras099 " }, { kode: "SARPRAS004" }, { kode: "SARPRAS-900" },
        { kode: "SARPRAS 900" }, { kode: "OPSLA03" }, { kode: "" }, {},
    ]);
    assert.equal(nextKkpCode("SARPRAS", codes), "SARPRAS100");
    assert.equal(nextKkpCode("OPSLA", codes), "OPSLA04");
    assert.equal(nextKkpCode("OPSUD", codes), "OPSUD01");
});

test("Anggaran cumulative lookup preserves the first matching unit, MAK, and account", () => {
    const period = [{ unitKerja: "Dit  Latihan", pagu: 100, mak: [
        { kode: "M", pagu: 100, akun: [{ kode: "A", pagu: 40 }, { kode: "B", pagu: null }] },
    ] }];
    const cumulative = [
        { unitKerja: "DIT LATIHAN", realisasi: 20, mak: [
            { kode: "M", realisasi: 20, akun: [{ kode: "A", realisasi: 8 }, { kode: "A", realisasi: 18 }] },
            { kode: "M", realisasi: 40, akun: [] },
        ] },
        { unitKerja: "Dit Latihan", realisasi: 60, mak: [] },
    ];
    const [result] = attachCumulative(period, cumulative, false);
    assert.equal(result.sisa, 80);
    assert.equal(result.mak[0].realisasiKumulatif, 20);
    assert.deepEqual(result.mak[0].akun, [
        { kode: "A", pagu: 40, realisasiKumulatif: 8, sisa: 32 },
        { kode: "B", pagu: null, realisasiKumulatif: 0, sisa: null },
    ]);
    assert.equal(attachCumulative(period, cumulative, true)[0].mak[0].akun[0].sisa, null);
});

test("Pembayaran BP indexing preserves preview tokens, amounts, and duplicate rejection", () => {
    const input = {
        source: "source", sheetId: 5, groups: new Map([["2", 30], ["1", 35]]),
        legacy: new Map(), logNextRow: 8, tanggalSp2d: "2026-11-15",
        payments: [{ spm: "2", row: 11, nominal: 90 }, { spm: "9", row: 12, nominal: 11 }, { spm: "1", row: 13, nominal: 45 }],
        log: [{ source: "source", sheetId: 5, spm: "1", nominal: 25, details: [], row: 4 }],
    };
    const result = planAksiBp(input);
    assert.equal(result.token, "d6f32754eeb73b1ea9d19bb297b444f70532dccc8c7b53ff32c6b1c8cd46008c");
    assert.deepEqual(result.changes, [
        { spm: "1", row: 13, nominal: 55, previous: 45 },
        { spm: "2", row: 11, nominal: 120, previous: 90 },
    ]);
    assert.throws(() => planAksiBp({ ...input, payments: [...input.payments, { spm: "2", row: 14, nominal: 90 }] }),
        /beberapa baris Pembayaran BP/);
    assert.throws(() => planAksiBp({ ...input, payments: input.payments.filter(payment => payment.spm !== "1") }),
        /pernah dicatat/);
});
