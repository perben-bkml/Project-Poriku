const collator = new Intl.Collator("id-ID", { numeric: true, sensitivity: "base" });

function dateKey(text) {
    const match = text.match(/^([\d/-]+)(?:[ T]+((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?))?$/);
    if (!match) return null;
    const [, date, time = ""] = match;
    const parts = date.split(/[-/]/);
    if (parts.length !== 3) return null;

    const [year, month, day] = parts[0].length === 4 ? parts : [...parts].reverse();
    if (!/^\d{4}$/.test(year) || !/^\d{1,2}$/.test(month) || !/^\d{1,2}$/.test(day)) return null;

    const dateOnly = [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
    const clock = time.length === 5 ? time + ":00" : time || "00:00:00";
    // Compare sheet dates and local timestamps on the same clock, independent of browser timezone.
    const parsed = new Date(`${dateOnly}T${clock}Z`);
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(dateOnly)
        ? parsed.valueOf()
        : null;
}

function sortValue(value, type) {
    if (typeof value !== "number" && typeof value !== "string") return null;
    const text = String(value).trim();
    if (!text || /^[-–—]$/.test(text)) return null;
    if (type === "date") return dateKey(text);
    if (type === "text") return text;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;

    const amount = text.replace(/^\((.+)\)$/, "-$1").replace(/^([+-]?)\s*Rp\.?\s*/i, "$1");
    if (!/^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d+)?$/.test(amount)) return null;
    const number = Number(amount.replaceAll(".", "").replace(",", "."));
    return Number.isFinite(number) ? number : null;
}

export function sortTableRows(rows, column, type, direction) {
    const sign = direction === "asc" ? 1 : -1;
    const readValue = typeof column === "function" ? column : row => row[column];
    return rows
        .map(entry => ({ entry, value: sortValue(readValue(entry.row), type) }))
        .sort(({ value: left }, { value: right }) => {
            if (left === null) return right === null ? 0 : 1;
            if (right === null) return -1;
            return sign * (type === "text" ? collator.compare(left, right) : left - right);
        })
        .map(({ entry }) => entry);
}
