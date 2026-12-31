import { createHash } from "node:crypto";
import { withBackoff } from "./sheetsBackoff.js";

const DAY_MS = 86_400_000;
const OVERLAP_MS = 5 * 60_000;
const FIRST_SCAN_DAYS = 30;
const LOCK = 8872;
export const REPLY_REFERENCE_HEADER = "X-Poriku-Layanan-Gaji";
const HEADERS = [
    REPLY_REFERENCE_HEADER, "Subject", "From", "To", "Message-ID", "In-Reply-To",
    "References", "Date", "Auto-Submitted", "X-Failed-Recipients", "Precedence", "Content-Type",
];

const QUOTE_SENDER = /\bPerbendaharaan\s+Bakamla(?:\s+RI)?\b/giu;
const QUOTE_SENDER_SUFFIX = /^\s*(?:(?:<|&lt;)[^<>\s]+(?:>|&gt;)\s*)?(?:telah\s+)?(?:wrote|menulis|menuliskan)\s*:/iu;
// Once the sender is identified, remove any adjacent timestamp Gmail put before it.
const QUOTE_DATE_PREFIX = /(?:^|\s)(?:(?:On|Pada)\s+(?:hari\s+)?(?:tanggal\s+)?)?(?:[\p{L}.]+,\s+)?(?:tanggal\s+)?(?:\d{1,2}\s+[\p{L}.]+\s+\d{4}|[\p{L}.]+\s+\d{1,2},?\s+\d{4}|\d{1,4}[./-]\d{1,2}[./-]\d{2,4})(?:,?\s+(?:(?:at|pukul)\s+)?\d{1,2}[.:]\d{2}(?::\d{2})?(?:\s+(?:[AP]M|WIB|WITA|WIT))?)?,?\s*$/iu;
const REPLY_QUOTE_LINE = /(?:^|\n)[ \t]*(?:>|&gt;|&#62;)|(?:^|\s)-{2,}\s*(?:Original Message|Pesan Asli|Forwarded message|Pesan yang diteruskan)\s*-{2,}/i;

function senderQuoteStart(text) {
    for (const sender of text.matchAll(QUOTE_SENDER)) {
        const dateAt = text.slice(0, sender.index).search(QUOTE_DATE_PREFIX);
        const afterSender = text.slice(sender.index + sender[0].length);
        if (QUOTE_SENDER_SUFFIX.test(afterSender) || (dateAt >= 0 && /^\s*(?:<|&lt;|$)/i.test(afterSender))) {
            return dateAt >= 0 ? dateAt : sender.index;
        }
    }
    return -1;
}

export function replyPreview(snippet = "") {
    const text = snippet.replace(/&nbsp;|&#160;/gi, " ");
    const quoteAt = [senderQuoteStart(text), text.search(REPLY_QUOTE_LINE)]
        .filter(index => index >= 0);
    return text.slice(0, Math.min(text.length, ...quoteAt)).trim().slice(0, 400);
}

export function replyRequestKey(spreadsheetId, record) {
    return createHash("sha256").update(JSON.stringify([spreadsheetId, String(record.no), record.timestamp])).digest("hex");
}

export function nextReplyCheck(now = new Date()) {
    // 12:00 WIB is 05:00 UTC year-round.
    const noon = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 5);
    return new Date(now.getTime() < noon ? noon : noon + DAY_MS);
}

function header(message, name) {
    return message.payload?.headers?.find(item => item.name.toLowerCase() === name.toLowerCase())?.value?.trim() || "";
}

function mailbox(value) {
    return (value.match(/<([^<>]+)>\s*$/)?.[1] || value).trim().toLowerCase();
}

function messageTime(message) {
    return Number(message.internalDate) || Date.parse(header(message, "Date"));
}

function inboxReply(message) {
    const from = mailbox(header(message, "From"));
    const automatic = header(message, "Auto-Submitted").toLowerCase();
    return from && !/^(mailer-daemon|postmaster)@/i.test(from)
        && !message.labelIds?.some(label => ["SENT", "DRAFT", "SPAM", "TRASH"].includes(label))
        && !header(message, "X-Failed-Recipients")
        && !/multipart\/report/i.test(header(message, "Content-Type"))
        && !/^(bulk|junk|list|auto_reply)$/i.test(header(message, "Precedence"))
        && (!automatic || automatic === "no");
}

function requestTime(timestamp) {
    const parts = /^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}:\d{2}:\d{2}))?$/.exec(timestamp);
    return parts ? Date.parse(`${parts[3]}-${parts[2]}-${parts[1]}T${parts[4] || "00:00:00"}+07:00`) : NaN;
}

function requestIndex(records) {
    const byKey = new Map();
    const byNumber = new Map();
    for (const {spreadsheetId, record} of records) {
        if (!record.no || !record.timestamp) continue;
        const key = replyRequestKey(spreadsheetId, record);
        const entry = {key, spreadsheetId, record};
        byKey.set(key, entry);
        const entries = byNumber.get(String(record.no)) || [];
        entries.push(entry);
        byNumber.set(String(record.no), entries);
    }
    return {byKey, byNumber};
}

function matchOriginal(message, {byKey, byNumber}) {
    const key = header(message, REPLY_REFERENCE_HEADER);
    if (key) return byKey.get(key);
    const subject = /^\[Pelayanan Gaji\] (Permintaan .+|Dokumen Gaji) - Nomor Antrian (\d+)$/i.exec(header(message, "Subject"));
    if (!subject) return undefined;
    const sentAt = messageTime(message);
    const to = mailbox(header(message, "To"));
    const possible = (byNumber.get(subject[2]) || []).filter(({record}) => {
        const requestedAt = requestTime(record.timestamp);
        return mailbox(record.email) === to && requestedAt <= sentAt
            && (!subject[1].startsWith("Permintaan ") || sentAt - requestedAt <= OVERLAP_MS);
    });
    return possible.length === 1 ? possible[0] : undefined;
}

export function matchReplyMessages(messages, candidateIds, records) {
    const index = requestIndex(records);
    return matchingReplies(messages, candidateIds, index);
}

function matchingReplies(messages, candidateIds, index) {
    const originals = new Map(messages.filter(message => message.labelIds?.includes("SENT"))
        .map(message => [header(message, "Message-ID"), message]).filter(([id]) => id));
    const found = [];
    for (const message of messages) {
        if (!candidateIds.has(message.id) || !inboxReply(message)) continue;
        const from = mailbox(header(message, "From"));
        const references = [header(message, "In-Reply-To"), header(message, "References")].join(" ").match(/<[^<>]+>/g) || [];
        const matches = new Map();
        for (const id of references) {
            const original = originals.get(id);
            if (!original || mailbox(header(original, "To")) !== from) continue;
            const match = matchOriginal(original, index);
            if (match) matches.set(match.key, match);
        }
        if (matches.size !== 1) continue;
        found.push({ ...matches.values().next().value, message, receivedAt: messageTime(message) });
    }
    return found;
}

export function createLayananGajiReplies({sql, getGmail, loadRecords}) {
    let storage;
    function ensureStorage() {
        storage ??= sql.begin(async db => {
            await db`SELECT pg_advisory_xact_lock(${LOCK}, 0)`;
            // Look in the schema where an unqualified CREATE would put the objects.
            const [existing] = await db`
                SELECT to_regclass(format('%I.layanan_gaji_reply_sync', current_schema())) IS NOT NULL AS sync_exists,
                    to_regclass(format('%I.layanan_gaji_replies', current_schema())) IS NOT NULL AS replies_exist,
                    to_regclass(format('%I.layanan_gaji_replies_spreadsheet_idx', current_schema())) IS NOT NULL AS index_exists`;
            if (!existing.sync_exists) {
                await db`CREATE TABLE IF NOT EXISTS layanan_gaji_reply_sync (
                    id integer PRIMARY KEY,
                    checked_through timestamptz,
                    automatic_day date
                )`;
            }
            if (!existing.replies_exist) {
                await db`CREATE TABLE IF NOT EXISTS layanan_gaji_replies (
                    request_key text PRIMARY KEY,
                    spreadsheet_id text NOT NULL,
                    message_id text NOT NULL,
                    thread_id text NOT NULL,
                    received_at timestamptz NOT NULL,
                    preview text NOT NULL
                )`;
            }
            if (!existing.index_exists) {
                await db`CREATE INDEX IF NOT EXISTS layanan_gaji_replies_spreadsheet_idx
                    ON layanan_gaji_replies (spreadsheet_id)`;
            }
        }).catch(error => {
            storage = undefined;
            throw error;
        });
        return storage;
    }

    async function read(spreadsheetId, records) {
        if (records.length === 0) return records;
        await ensureStorage();
        const replies = await sql`SELECT request_key, thread_id, received_at, preview
            FROM layanan_gaji_replies WHERE spreadsheet_id = ${spreadsheetId}`;
        const byKey = new Map(replies.map(reply => [reply.request_key, {
            threadId: reply.thread_id, receivedAt: reply.received_at, preview: replyPreview(reply.preview),
        }]));
        return records.map(record => ({...record, balasanEmail: byKey.get(replyRequestKey(spreadsheetId, record)) || null}));
    }

    async function scan(db, checkedThrough, now, spreadsheetId) {
        const gmail = await getGmail();
        const after = Math.floor((checkedThrough ? checkedThrough.getTime() - OVERLAP_MS
            : now.getTime() - FIRST_SCAN_DAYS * DAY_MS) / 1000);
        const before = Math.floor(now.getTime() / 1000) + 1;
        const api = request => withBackoff(request, {maxRetries: 2});
        const byThread = new Map();
        let pageToken;
        do {
            const {data} = await api(() => gmail.users.messages.list({
                userId: "me", q: `subject:"Nomor Antrian" -in:sent after:${after} before:${before}`,
                maxResults: 100, pageToken, fields: "nextPageToken,messages(id,threadId)",
            }, {timeout: 15_000}));
            for (const {threadId, id} of data.messages || []) {
                const ids = byThread.get(threadId) || new Set();
                ids.add(id);
                byThread.set(threadId, ids);
            }
            pageToken = data.nextPageToken;
        } while (pageToken);

        const newest = new Map();
        if (byThread.size) {
            const index = requestIndex(await loadRecords());
            for (const [id, candidateIds] of byThread) {
                const {data} = await api(() => gmail.users.threads.get({
                    userId: "me", id, format: "metadata", metadataHeaders: HEADERS,
                    fields: "messages(id,labelIds,internalDate,payload(headers))",
                }, {timeout: 15_000})).catch(error => {
                    // A message may be deleted between listing and fetching its thread.
                    if (Number(error.response?.status ?? error.code) !== 404) throw error;
                    return {data: {}};
                });
                for (const found of matchingReplies(data.messages || [], candidateIds, index)) {
                    const previous = newest.get(found.key);
                    if (!previous || (found.receivedAt || 0) > (previous.receivedAt || 0)) {
                        newest.set(found.key, {...found, threadId: id});
                    }
                }
            }
        }

        let changed = 0;
        for (const {key, spreadsheetId: sheet, message, threadId, receivedAt} of newest.values()) {
            const [known] = await db`SELECT received_at, message_id FROM layanan_gaji_replies WHERE request_key = ${key}`;
            if (known && (known.message_id === message.id || known.received_at.getTime() >= receivedAt)) continue;
            const {data} = await api(() => gmail.users.messages.get({
                userId: "me", id: message.id, format: "full", fields: "snippet,internalDate",
            }, {timeout: 15_000})).catch(error => {
                if (Number(error.response?.status ?? error.code) !== 404) throw error;
                return {data: {}};
            });
            const timestamp = Number(data.internalDate) || receivedAt;
            if (!Number.isFinite(timestamp) || (known && known.received_at.getTime() >= timestamp)) continue;
            await db`INSERT INTO layanan_gaji_replies (request_key, spreadsheet_id, message_id, thread_id, received_at, preview)
                VALUES (${key}, ${sheet}, ${message.id}, ${threadId}, ${new Date(timestamp)}, ${replyPreview(data.snippet)})
                ON CONFLICT (request_key) DO UPDATE SET message_id = EXCLUDED.message_id,
                    thread_id = EXCLUDED.thread_id, received_at = EXCLUDED.received_at, preview = EXCLUDED.preview`;
            if (sheet === spreadsheetId) changed++;
        }
        await db`UPDATE layanan_gaji_reply_sync SET checked_through = ${now} WHERE id = 1`;
        return changed;
    }

    async function check({spreadsheetId, automaticDay} = {}) {
        await ensureStorage();
        const result = await sql.begin(async db => {
            if (automaticDay) {
                await db`SELECT pg_advisory_xact_lock(${LOCK}, 1)`;
            } else {
                const [{locked}] = await db`SELECT pg_try_advisory_xact_lock(${LOCK}, 1) AS locked`;
                if (!locked) return null;
            }
            await db`INSERT INTO layanan_gaji_reply_sync (id) VALUES (1) ON CONFLICT DO NOTHING`;
            const [state] = await db`SELECT checked_through, automatic_day::text FROM layanan_gaji_reply_sync WHERE id = 1`;
            if (!automaticDay) return {changed: await scan(db, state.checked_through, new Date(), spreadsheetId)};
            if (automaticDay === state.automatic_day) return null;
            await db`UPDATE layanan_gaji_reply_sync SET automatic_day = ${automaticDay}::date WHERE id = 1`;
            // Record the scheduled attempt once. A failed scan leaves the watermark intact for the next check.
            try {
                return {changed: await db.savepoint(trx => scan(trx, state.checked_through, new Date()))};
            } catch (error) {
                return {error};
            }
        });
        if (result?.error) throw result.error;
        return result;
    }

    function schedule() {
        const at = nextReplyCheck();
        setTimeout(() => {
            schedule();
            check({automaticDay: at.toISOString().slice(0, 10)})
                .catch(error => console.error("Gagal memeriksa balasan e-mail Layanan Gaji terjadwal:", error.message));
        }, Math.max(0, at.getTime() - Date.now())).unref();
    }

    return {check, read, schedule};
}
