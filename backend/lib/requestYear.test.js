import { test } from "node:test";
import assert from "node:assert/strict";
import { getSpreadsheetIdForYear, scopeRequestYear } from "./requestYear.js";

function requestYear(req) {
    const res = { status: (status) => ({ json: () => status }) };
    return scopeRequestYear(req, res, () => req.porikuYear);
}

test("default year changes at midnight in Jakarta and keeps explicit archive selections", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T16:59:59.999Z") });
    assert.equal(requestYear({ query: {} }), "2026");
    t.mock.timers.tick(1);
    assert.equal(requestYear({ query: {} }), "2027");
    assert.equal(requestYear({ query: { year: "2026" } }), "2026");
});

test("only master admins can request the next two years", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-30T04:00:00Z") });
    for (const role of ["user", "admin", "admin_gaji", undefined]) {
        const viewer = role ? { role } : undefined;
        assert.equal(requestYear({ query: { year: "2027" }, viewer }), 403);
        assert.equal(requestYear({ query: {}, body: { year: 2027 }, viewer }), 403);
    }
    const viewer = { role: "master admin" };
    assert.equal(requestYear({ query: { year: "2027" }, viewer }), "2027");
    assert.equal(requestYear({ query: {}, body: { year: 2028 }, viewer }), "2028");
    assert.equal(requestYear({ query: { year: "2029" }, viewer }), 403);
    for (const year of ["2027x", "", ["2027", "2028"], { year: "2027" }]) {
        assert.equal(requestYear({ query: { year }, viewer }), 400);
    }
});

test("parsed upload fields are validated again without changing a request's default year", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-31T16:59:59.999Z") });
    const req = { query: {}, viewer: { role: "admin" } };
    assert.equal(requestYear(req), "2026");
    t.mock.timers.tick(1);
    assert.equal(requestYear(req), "2026");
    req.body = { year: "2028" };
    assert.equal(requestYear(req), 403);
    req.query.year = "2027";
    assert.equal(requestYear(req), "2027");
});

test("new years use their own workbook configuration and retain legacy mappings", () => {
    const env = {
        SPREADSHEET_ID_AJUAN: "legacy",
        SPREADSHEET_ID_AJUAN_2026: "archive",
        SPREADSHEET_ID_AJUAN_2027: "new",
        SPREADSHEET_ID_AJUAN_2028: " ",
        SPREADSHEET_ID_GAJI: "shared-legacy-queue",
        SPREADSHEET_ID_GAJI_2028: "new-legacy-queue",
    };
    assert.equal(getSpreadsheetIdForYear(2025, "ajuan", env), "legacy");
    assert.equal(getSpreadsheetIdForYear(2026, "AJUAN", env), "archive");
    assert.equal(getSpreadsheetIdForYear(2027, "AJUAN", env), "new");
    assert.equal(getSpreadsheetIdForYear(2028, "AJUAN", env), undefined);
    assert.equal(getSpreadsheetIdForYear(2029, "AJUAN", env), undefined);
    assert.equal(getSpreadsheetIdForYear(2027, "GAJI", env), "shared-legacy-queue");
    assert.equal(getSpreadsheetIdForYear(2028, "GAJI", env), "new-legacy-queue");
});
