import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { createLayananGajiReplies, matchReplyMessages, nextReplyCheck, replyPreview, replyRequestKey } from "./layananGajiReplies.js";

const record = {no: "42", email: "pemohon@example.com", timestamp: "27/12/2026 09:00:00"};
const spreadsheetId = "gaji-2026";
const records = [{spreadsheetId, record}];
const sentAt = Date.parse("2026-12-27T02:00:20Z");
const receivedAt = sentAt + 60_000;
const metadata = (headers) => ({headers: Object.entries(headers).map(([name, value]) => ({name, value}))});
const outgoing = {
    id: "original",
    labelIds: ["SENT"],
    internalDate: String(sentAt),
    payload: metadata({
        "To": record.email,
        "Message-ID": "<original@example.com>",
        "Subject": "[Pelayanan Gaji] Permintaan Slip Gaji - Nomor Antrian 42",
    }),
};
const incoming = {
    id: "reply",
    labelIds: ["INBOX"],
    internalDate: String(receivedAt),
    payload: metadata({
        "From": `Pemohon <${record.email}>`,
        "In-Reply-To": "<original@example.com>",
    }),
};

test("annual rollover and UTC offset keep the next check at noon WIB", () => {
    assert.equal(nextReplyCheck(new Date("2026-12-31T04:59:59Z")).toISOString(), "2026-12-31T05:00:00.000Z");
    assert.equal(nextReplyCheck(new Date("2026-12-31T05:00:00Z")).toISOString(), "2027-01-01T05:00:00.000Z");
    assert.equal(nextReplyCheck(new Date("2026-12-31T23:30:00Z")).toISOString(), "2027-01-01T05:00:00.000Z");
});

test("reply preview removes quoted mail from Gmail snippets and keeps the requester's words", () => {
    const reply = "Terima kasih.\nMohon dicek kembali.";
    assert.equal(replyPreview(`${reply} On Mon, 28 Dec 2026 at 10:15, Perbendaharaan Bakamla RI wrote: Permintaan Anda diterima.`), reply);
    assert.equal(replyPreview(`${reply} On Mon, Dec 28, 2026 at 10:15 AM, Perbendaharaan Bakamla RI wrote: Pesan lama.`), reply);
    assert.equal(replyPreview(`${reply}\nPada Sen, 28 Des 2026 pukul 10.15, Perbendaharaan Bakamla\nmenulis: Pesan lama.`), reply);
    assert.equal(replyPreview(`${reply}\n\n&gt; Pesan lama.`), reply);
    assert.equal(replyPreview(`${reply} -----Original Message----- Pesan lama.`), reply);
    assert.equal(replyPreview("On Mon, 28 Dec 2026 at 10:15, Perbendaharaan Bakamla RI wrote: Pesan lama."), "");
    assert.equal(replyPreview("On Monday I wrote: please check the document."), "On Monday I wrote: please check the document.");
});

test("the named sender identifies the quote independently of a localized date prefix", () => {
    const reply = "Terima kasih kepada Perbendaharaan Bakamla RI. Mohon cek lampiran.";
    assert.equal(replyPreview(`${reply} Perbendaharaan Bakamla RI &lt;gaji@example.com&gt; wrote: Pesan lama.`), reply);
    assert.equal(replyPreview(`${reply} 28 Desember 2026, 10.15 WIB, Perbendaharaan Bakamla menulis: Pesan lama.`), reply);
    assert.equal(replyPreview(`${reply} Pada 28 Des 2026 pukul 10.15, Perbendaharaan Bakamla RI`), reply);
    const otherSender = `${reply} On Mon, 28 Dec 2026 at 10:15, Pemohon wrote: Pesan lama.`;
    assert.equal(replyPreview(otherSender), otherSender);
    assert.equal(replyPreview("Mohon bantuan Perbendaharaan Bakamla RI"), "Mohon bantuan Perbendaharaan Bakamla RI");
});

test("reply preview recognizes Indonesian quote wording and preserves ordinary Indonesian text", () => {
    const reply = "Terima kasih.\nMohon dikirim ulang, karena lampirannya belum terbuka.";
    const quotes = [
        "Pada tanggal Sen, 28 Des 2026 pukul 10.15, Perbendaharaan Bakamla menulis: Pesan lama.",
        "Pada hari Senin, tanggal 28 Desember 2026, Perbendaharaan Bakamla RI telah menulis: Pesan lama.",
        "Pada tanggal 28/12/2026 pukul 10.15 WIB, Perbendaharaan Bakamla RI menuliskan : Pesan lama.",
        "-----Pesan Asli----- Permintaan Anda telah diterima.",
    ];
    for (const quote of quotes) {
        assert.equal(replyPreview(`${reply} ${quote}`), reply);
    }
    assert.equal(replyPreview(quotes[0]), "");
    const ordinary = "Pada hari Senin, tanggal 28 Desember 2026 saya menulis: mohon cek slip gaji saya.";
    assert.equal(replyPreview(ordinary), ordinary);
});

test("older email matches by sent confirmation, and automatic or unrelated messages are ignored", () => {
    const automatic = {...incoming, id: "automatic", payload: metadata({
        "From": record.email, "In-Reply-To": "<original@example.com>", "Auto-Submitted": "auto-replied",
    })};
    const unrelated = {...incoming, id: "unrelated", payload: metadata({
        "From": record.email, "In-Reply-To": "<unrelated@example.com>",
    })};
    const otherSender = {...incoming, id: "other-sender", payload: metadata({
        "From": "someone@example.com", "In-Reply-To": "<original@example.com>",
    })};
    const bounce = {...incoming, id: "bounce", payload: metadata({
        "From": record.email, "In-Reply-To": "<original@example.com>", "X-Failed-Recipients": record.email,
    })};
    const found = matchReplyMessages([outgoing, incoming, automatic, unrelated, otherSender, bounce],
        new Set(["reply", "automatic", "unrelated", "other-sender", "bounce"]), records);
    assert.deepEqual(found.map(item => [item.spreadsheetId, item.message.id]), [[spreadsheetId, "reply"]]);
});

test("tagged outgoing mail identifies one request even if an older spreadsheet reused its number", () => {
    const otherSheet = {spreadsheetId: "other", record: {...record}};
    const ambiguous = [...records, otherSheet];
    assert.deepEqual(matchReplyMessages([outgoing, incoming], new Set(["reply"]), ambiguous), []);
    const tagged = {...outgoing, payload: metadata({
        "To": record.email,
        "Message-ID": "<original@example.com>",
        "X-Poriku-Layanan-Gaji": replyRequestKey(otherSheet.spreadsheetId, record),
    })};
    const followup = {...incoming, payload: metadata({
        "From": record.email, "In-Reply-To": "<newer@example.com>", "References": "<original@example.com>",
    })};
    assert.deepEqual(matchReplyMessages([tagged, followup], new Set(["reply"]), ambiguous)
        .map(item => item.spreadsheetId), [otherSheet.spreadsheetId]);
});

const socket = process.env.PORIKU_TEST_POSTGRES_SOCKET;
test("reply scans persist results and deduplicate daily runs across backend instances", {
    skip: !socket && "Requires an isolated local PostgreSQL Unix socket",
}, async () => {
    assert.ok(socket.startsWith("/"), "Use a local Unix socket directory");
    const database = {host: socket, database: "postgres", ssl: false, onnotice() {}};
    const admin = postgres(database);
    const schema = `gaji_replies_${randomUUID().replaceAll("-", "")}`;
    await admin`CREATE SCHEMA ${admin(schema)}`;
    const notices = [];
    const sql = postgres({...database, max: 3, connection: {search_path: schema}, onnotice: notice => notices.push(notice)});
    const queries = [];
    let previewRequests = 0;
    let fail = false;
    const gmail = {
        users: {
            messages: {
                async list({q, pageToken}) {
                    queries.push(q);
                    if (fail) throw Error("Gmail unavailable");
                    return pageToken ? {data: {messages: [{id: "reply", threadId: "thread"}]}}
                        : {data: {nextPageToken: "page-2"}};
                },
                async get({id, fields}) {
                    assert.equal(id, "reply");
                    assert.equal(fields, "snippet,internalDate");
                    previewRequests++;
                    return {data: {
                        snippet: "Terima kasih. On Mon, 28 Dec 2026 at 10:15, Perbendaharaan Bakamla RI wrote: Pesan lama.",
                        internalDate: String(receivedAt),
                    }};
                },
            },
            threads: {
                async get({format}) {
                    assert.equal(format, "metadata");
                    return {data: {messages: [outgoing, incoming]}};
                },
            },
        },
    };
    const options = {sql, getGmail: async () => gmail, loadRecords: async () => records};
    const first = createLayananGajiReplies(options);
    const second = createLayananGajiReplies(options);
    try {
        assert.deepEqual(await first.read(spreadsheetId, [record]), [{...record, balasanEmail: null}]);
        assert.deepEqual(await first.check({spreadsheetId}), {changed: 1});
        assert.deepEqual(await second.read(spreadsheetId, [record]), [{
            ...record, balasanEmail: {threadId: "thread", receivedAt: new Date(receivedAt), preview: "Terima kasih."},
        }]);
        assert.deepEqual(notices.filter(notice => notice.code === "42P07"), []);
        const [stored] = await sql`SELECT preview FROM layanan_gaji_replies`;
        assert.equal(stored.preview, "Terima kasih.");
        await sql`UPDATE layanan_gaji_replies
            SET preview = 'Terima kasih. On Mon, 28 Dec 2026 at 10:15, Perbendaharaan Bakamla RI wrote: Pesan lama.'`;
        assert.equal((await second.read(spreadsheetId, [record]))[0].balasanEmail.preview, "Terima kasih.");
        assert.equal((await second.read("other", [record]))[0].balasanEmail, null);
        const firstAfter = Number(/after:(\d+)/.exec(queries[0])[1]);
        const day = "2026-12-28";
        const [a, b] = await Promise.all([first.check({automaticDay: day}), second.check({automaticDay: day})]);
        assert.deepEqual([a, b].filter(Boolean), [{changed: 0}]);
        assert.ok(Number(/after:(\d+)/.exec(queries[2])[1]) > firstAfter);
        assert.equal(previewRequests, 1);
        assert.equal(await first.check({automaticDay: day}), null);
        assert.equal(queries.length, 4);

        fail = true;
        await assert.rejects(first.check({automaticDay: "2026-12-29"}), /Gmail unavailable/);
        assert.equal(await second.check({automaticDay: "2026-12-29"}), null);
        fail = false;
        assert.deepEqual(await first.check({spreadsheetId}), {changed: 0});
    } finally {
        await sql.end();
        await admin`DROP SCHEMA ${admin(schema)} CASCADE`;
        await admin.end();
    }
});
