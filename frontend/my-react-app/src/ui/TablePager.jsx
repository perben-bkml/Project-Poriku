import TablePagination from "@mui/material/TablePagination";

const pageLabels = {
    first: "Halaman pertama",
    last: "Halaman terakhir",
    next: "Halaman berikutnya",
    previous: "Halaman sebelumnya",
};

export default function TablePager(props) {
    return (
        <TablePagination
            {...props}
            component="div"
            labelRowsPerPage="Baris per halaman"
            labelDisplayedRows={({ from, to, count }) => `${from}–${to} dari ${count}`}
            getItemAriaLabel={type => pageLabels[type]}
        />
    );
}
