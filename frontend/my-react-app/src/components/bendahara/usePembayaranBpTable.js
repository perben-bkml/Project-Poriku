import {useCallback, useEffect, useMemo, useState} from "react";
import {sortTableRows} from "../../lib/tableSort.js";
import {rowsPerPageOptions} from "./head-data.js";

const pageSizeOptions = [...rowsPerPageOptions, 50, 100];

export default function usePembayaranBpTable(rows, pageSizeKey) {
    const [currentPage, setCurrentPage] = useState(1);
    const [sort, setSort] = useState(null);
    const [rowsPerPage, setRowsPerPage] = useState(() => {
        const saved = pageSizeKey ? Number(localStorage.getItem(pageSizeKey)) : null;
        return pageSizeOptions.includes(saved) ? saved : pageSizeOptions[0];
    });

    const sortedRows = useMemo(() => {
        if (!sort) return rows;
        const readValue = row => row[sort.column]?.nama ?? row[sort.column];
        return sortTableRows(rows.map(row => ({row})), readValue, sort.type, sort.direction).map(({row}) => row);
    }, [rows, sort]);
    const totalPages = Math.max(1, Math.ceil(sortedRows.length / rowsPerPage));
    const page = Math.min(currentPage, totalPages);
    const content = useMemo(() => {
        const start = (page - 1) * rowsPerPage;
        return sortedRows.slice(start, start + rowsPerPage);
    }, [page, rowsPerPage, sortedRows]);

    useEffect(() => {
        if (currentPage > totalPages) setCurrentPage(totalPages);
    }, [currentPage, totalPages]);

    const resetPage = useCallback(() => setCurrentPage(1), []);

    function onSortChange(column, type) {
        setSort(current => {
            if (current?.column !== column) return {column, type, direction: "asc"};
            return current.direction === "asc" ? {column, type, direction: "desc"} : null;
        });
        resetPage();
    }

    return {
        resetPage,
        tableProps: {
            content, sort, onSortChange,
            pageControls: {
                page, totalPages, rowsPerPage, pageSizeOptions,
                onPageChange: (_, value) => setCurrentPage(value),
                onRowsPerPageChange: event => {
                    const value = Number(event.target.value);
                    setRowsPerPage(value);
                    resetPage();
                    if (pageSizeKey) localStorage.setItem(pageSizeKey, String(value));
                },
            },
        },
    };
}
