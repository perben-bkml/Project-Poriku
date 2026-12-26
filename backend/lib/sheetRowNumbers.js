// Only count entries in column A, since Sheets trims trailing blanks and includes blank
// interior rows. The caller holds the workbook write queue until both operations finish.
export async function appendNumberedSheetRows(entries, read, write) {
    const values = await read(entries.map(({ sheet, firstRow }) => `'${sheet}'!A${firstRow}:A`));
    if (!Array.isArray(values) || values.length !== entries.length || values.some(range => !range)) {
        throw new Error("Sheets did not return all append ranges.");
    }
    await write(entries.map(({ sheet, firstRow, cells }, index) => {
        const count = (values[index]?.values || []).length;
        const row = firstRow + count;
        return { range: `'${sheet}'!A${row}:H${row}`, values: [[count + 1, ...cells]] };
    }));
}

export function renumberSheetRows(sheet, firstRow, rows) {
    // The unformatted column can contain text, so compare the stored type as well as the number.
    const firstChange = rows.findIndex((row, index) => row?.[0] !== index + 1);
    if (firstChange === -1) return null;
    return {
        range: `'${sheet}'!A${firstRow + firstChange}:A${firstRow + rows.length - 1}`,
        values: Array.from({ length: rows.length - firstChange }, (_, index) => [firstChange + index + 1]),
    };
}
