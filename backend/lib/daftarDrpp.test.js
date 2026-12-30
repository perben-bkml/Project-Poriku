import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import jwt from "jsonwebtoken";
import postgres from "postgres";
import { activateDrppTracking, applyDrppViewState, daftarDrppEntries, hasDaftarDrppFile,
    readDrppViewState, recordDrppOpened, signDrppOpenedProof, verifyDrppOpenedProof } from "./daftarDrpp.js";

function submission(id, unit, jenis = "gup") {
    const row = Array(23).fill("");
    row[0] = id;
    row[3] = jenis;
    row[8] = "001, 002, 003, 004";
    row[11] = unit;
    row[22] = "https://drive.google.com/file/d/first/view\n\nhttps://drive.google.com/open?id=third\nhttps://other.example/file/d/fourth/view";
    return row;
}

test("DRPP links keep their positions, ignore external URLs, and require the current Satker and submission", () => {
    const row = submission("37", "Satker A");
    assert.deepEqual(daftarDrppEntries(row), [
        {number: "001", fileId: "first"}, {number: "002", fileId: null},
        {number: "003", fileId: "third"}, {number: "004", fileId: null},
    ]);
    const viewer = {role: "user", name: "Satker A"};
    assert.equal(hasDaftarDrppFile([row], viewer, "37", "third"), true);
    assert.equal(hasDaftarDrppFile([row], {...viewer, name: "Satker B"}, "37", "third"), false);
    assert.equal(hasDaftarDrppFile([row], viewer, "38", "third"), false);
    assert.equal(hasDaftarDrppFile([row], viewer, "37", "replaced"), false);
    assert.equal(hasDaftarDrppFile([row, row], viewer, "37", "first"), false);
    assert.equal(hasDaftarDrppFile([row], {role: "admin"}, "37", "first"), true);
    assert.equal(hasDaftarDrppFile([submission("37", "Satker A", "GUP KKP")], viewer, "37", "first"), false);
});

test("DRPP state tracks each file version independently and falls back to available", () => {
    const entries = daftarDrppEntries(submission("37", "Satker A"));
    const baseline = new Set(['["37","first"]']);
    const opened = new Set(['["37","third"]']);
    assert.deepEqual(applyDrppViewState("37", entries).map(file => file.status), ["available", undefined, "available", undefined]);
    assert.deepEqual(applyDrppViewState("37", entries, {active: true, baseline, opened}).map(file => file.status),
        ["available", undefined, "opened", undefined]);
    const [file] = applyDrppViewState("37", [{number: "003", fileId: "replacement"}], {active: true, baseline, opened});
    assert.equal(file.status, "new");
});

test("DRPP opened proof is short-lived and bound to one account, Satker, workbook and file", () => {
    const secret = "fixture-session-secret";
    const context = {userId: 1, satker: "Satker A", year: "2026", workbook: "book", noAntri: "37", fileId: "file-a"};
    const proof = signDrppOpenedProof(secret, context);
    const {iat, exp, sub} = jwt.decode(proof);
    assert.match(sub, /^[\w-]{43}$/);
    assert.equal(exp - iat, 300);
    assert.equal(verifyDrppOpenedProof(secret, context, proof), true);
    for (const changed of [{userId: 2}, {satker: "Satker B"}, {year: "2025"}, {workbook: "archive"}, {noAntri: "38"}, {fileId: "file-b"}]) {
        assert.equal(verifyDrppOpenedProof(secret, {...context, ...changed}, proof), false);
    }
    assert.throws(() => jwt.verify(proof, secret), /invalid signature/);
});

const socket = process.env.PORIKU_TEST_POSTGRES_SOCKET;
test("PostgreSQL activation keeps its original baseline and receipts are account and workbook scoped", {
    skip: !socket && "Requires an isolated local PostgreSQL Unix socket",
}, async () => {
    assert.ok(socket.startsWith("/"), "Use a local Unix socket directory");
    const config = {host: socket, database: "postgres", ssl: false};
    const admin = postgres(config);
    const schema = `daftar_drpp_${randomUUID().replaceAll("-", "")}`;
    const sql = postgres({...config, connection: {search_path: schema}});
    try {
        await admin`CREATE SCHEMA ${admin(schema)}`;
        await sql`CREATE TABLE poriku_users (id INTEGER PRIMARY KEY)`;
        await sql`INSERT INTO poriku_users VALUES (1), (2)`;
        await sql.unsafe(await readFile(new URL("../migrations/015_create_daftar_drpp_tracking.sql", import.meta.url), "utf8"));
        const scope = {year: 2026, workbook: "workbook-a"};
        const oldFile = {no_antri: "37", file_id: "first"};
        assert.equal((await readDrppViewState(sql, {...scope, userId: 1, ids: ["37"]})).active, false);
        assert.equal(await activateDrppTracking(sql, {...scope, files: [oldFile, oldFile]}), true);
        assert.equal(await activateDrppTracking(sql, {...scope, files: [{...oldFile, file_id: "third"}]}), false);
        const receipt = {...scope, userId: 1, noAntri: "37", fileId: "third"};
        await Promise.all([recordDrppOpened(sql, receipt), recordDrppOpened(sql, receipt)]);
        const own = await readDrppViewState(sql, {...scope, userId: 1, ids: ["37"]});
        assert.deepEqual([...own.baseline], ['["37","first"]']);
        assert.deepEqual([...own.opened], ['["37","third"]']);
        const other = await readDrppViewState(sql, {...scope, userId: 2, ids: ["37"]});
        assert.equal(other.opened.size, 0);
        const differentWorkbook = await readDrppViewState(sql, {...scope, workbook: "workbook-b", userId: 1, ids: ["37"]});
        assert.equal(differentWorkbook.opened.size, 0);
        assert.equal(differentWorkbook.active, false);
        const differentYear = await readDrppViewState(sql, {...scope, year: 2025, userId: 1, ids: ["37"]});
        assert.equal(differentYear.opened.size, 0);
    } finally {
        await sql.end();
        await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
        await admin.end();
    }
});
