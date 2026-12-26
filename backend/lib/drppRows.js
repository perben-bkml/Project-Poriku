// monitoringRows starts at sheet row 1. Group adjacent changed rows into one range.
export function changedDrppRows(monitoringRows, firstRow, rowsToWrite, lastColumn) {
    const runs = [];
    for (const [index, row] of rowsToWrite.entries()) {
        const rowNumber = firstRow + index;
        const stored = monitoringRows[rowNumber - 1] || [];
        if (row.every((cell, column) => cell === (stored[column] ?? ""))) continue;

        const previous = runs.at(-1);
        if (previous && previous.start + previous.values.length === rowNumber) {
            previous.values.push(row);
        } else {
            runs.push({ start: rowNumber, values: [row] });
        }
    }
    return runs.map(({ start, values }) => ({
        range: `Monitoring DRPP!B${start}:${lastColumn}${start + values.length - 1}`,
        values,
    }));
}
