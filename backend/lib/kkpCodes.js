// Hand-entered codes that do not match the format can still group transactions, but
// they do not affect the next suggested number.
export function indexKkpCodeNumbers(rows) {
    const highest = new Map();
    for (const { kode } of rows) {
        const match = String(kode ?? "").trim().toUpperCase().match(/^([A-Z]+)(\d+)$/);
        if (!match) continue;
        const [, prefix, number] = match;
        highest.set(prefix, Math.max(highest.get(prefix) || 0, Number(number)));
    }
    return highest;
}

export function nextKkpCode(prefix, highest) {
    return `${prefix}${String((highest.get(prefix) || 0) + 1).padStart(2, "0")}`;
}
