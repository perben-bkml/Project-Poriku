// monitoringRows starts at sheet row 1 and covers columns B:L.
const sheetColumn = index => String.fromCharCode("B".charCodeAt(0) + index);

export function changedDrppCells(monitoringRows, firstRow, rowsToWrite) {
    const runs = [];
    for (const [index, row] of rowsToWrite.entries()) {
        const rowNumber = firstRow + index;
        const stored = monitoringRows[rowNumber - 1] || [];
        const differs = (cell, column) => cell !== (stored[column] ?? "");
        const left = row.findIndex(differs);
        if (left === -1) continue;
        const right = row.findLastIndex(differs);
        const values = row.slice(left, right + 1);

        const previous = runs.at(-1);
        if (previous && previous.start + previous.values.length === rowNumber
            && previous.left === left && previous.right === right) {
            previous.values.push(values);
        } else {
            runs.push({ start: rowNumber, left, right, values: [values] });
        }
    }
    return runs.map(({ start, left, right, values }) => ({
        range: `Monitoring DRPP!${sheetColumn(left)}${start}:${sheetColumn(right)}${start + values.length - 1}`,
        values,
    }));
}
