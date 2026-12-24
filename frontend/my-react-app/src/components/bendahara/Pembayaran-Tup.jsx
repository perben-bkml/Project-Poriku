import { useContext, useEffect, useMemo, useState } from 'react';
import { Box, Pagination, Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import PropTypes from 'prop-types';
import apiClient from "../../lib/apiClient";
import LoadingAnimate from "../../ui/loading.jsx";
import { pembayaranBpHeadData, rowsPerPageOptions } from "./head-data.js";
import { TablePembayaranBp } from "../../ui/tables.jsx";
import ZoomTableContainer from "../../ui/ZoomTableContainer.jsx";
import { SubmitButton } from "../../ui/buttons.jsx";
import { BackgroundTaskContext } from "../../lib/BackgroundTasks.jsx";

const toRupiah = (value) => `Rp ${Math.abs(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
const rupiah = (value) => value < 0 ? `- ${toRupiah(value)}` : toRupiah(value);
const summaryHeader = {
    fontSize: "1rem",
    fontWeight: 550,
    color: "white",
    backgroundColor: "var(--theme-table-header, #00449C)",
};

function TransaksiTup({rows}) {
    const [page, setPage] = useState(1);
    const [rowsPerPage, setRowsPerPage] = useState(rowsPerPageOptions[0]);
    const totalPages = Math.max(1, Math.ceil(rows.length / rowsPerPage));
    const currentPage = Math.min(page, totalPages);
    const pageRows = useMemo(() => {
        const start = (currentPage - 1) * rowsPerPage;
        return rows.slice(start, start + rowsPerPage);
    }, [rows, currentPage, rowsPerPage]);

    useEffect(() => {
        setPage(previous => Math.min(previous, totalPages));
    }, [totalPages]);

    return (
        <>
            <TablePembayaranBp zoomId="pembayaran-tup:transaksi-aktif" header={pembayaranBpHeadData} content={pageRows}/>
            {rows.length > 0 &&
                <Box className="lihat-antri-pagination" sx={{
                    display: "grid",
                    gridTemplateColumns: {xs: "1fr", md: "1fr auto 1fr"},
                    justifyItems: "center",
                    alignItems: "center",
                    gap: 1,
                    py: 2.5,
                }}>
                    <Pagination className="pagination" count={totalPages} page={currentPage}
                                sx={{gridColumn: {md: 2}}}
                                onChange={(_, value) => setPage(value)}/>
                    <div className="rows-per-page">
                        <label htmlFor="pembayaran-tup-rows">Baris per halaman:</label>
                        <select id="pembayaran-tup-rows" value={rowsPerPage} onChange={event => {
                            setRowsPerPage(Number(event.target.value));
                            setPage(1);
                        }}>
                            {rowsPerPageOptions.map(option => (
                                <option key={option} value={option}>{option}</option>
                            ))}
                        </select>
                    </div>
                </Box>}
        </>
    );
}

TransaksiTup.propTypes = {
    rows: PropTypes.array.isRequired,
};

export default function PembayaranTup(props) {
    const [cycles, setCycles] = useState([]);
    const [pengeluaran, setPengeluaran] = useState([]);
    const [aktif, setAktif] = useState(null);
    const [sisa, setSisa] = useState(0);
    const [isLoading, setIsLoading] = useState(true);
    const [openCycle, setOpenCycle] = useState(null);
    const {lastCompleted} = useContext(BackgroundTaskContext);

    // lastCompleted covers a Pembayaran BP save that was still running when this opened
    useEffect(() => {
        apiClient.get('/bendahara/pembayaran-bp/tup')
            .then(response => {
                setCycles(response.data.cycles || []);
                setPengeluaran(response.data.pengeluaranPerSatker || []);
                setAktif(response.data.aktif);
                setSisa(response.data.sisa || 0);
            })
            .catch(error => console.log("Failed fetching data TUP.", error))
            .finally(() => setIsLoading(false));
    }, [lastCompleted]);

    const cycleAktif = cycles.find(cycle => cycle.nomor === aktif);
    const riwayat = cycles.filter(cycle => cycle.nomor !== aktif);

    return (
        <div className='kelola-container'>
            <div className='bg-card wide-card'>
                <h2 className='wide-card-title'>Sisa TUP Berjalan</h2>
                <div className='wide-card-content tup-sisa'>
                    {isLoading ? <LoadingAnimate/> : <>
                        <span className='tup-sisa-nilai'>{rupiah(sisa)}</span>
                        {cycleAktif
                            ? <span className='tup-sisa-info'>TUP {cycleAktif.nomor} sejak {cycleAktif.tanggalMulai || "-"}</span>
                            : <span className='tup-sisa-info'>Tidak ada TUP yang sedang berjalan</span>}
                    </>}
                </div>
            </div>

            <div className='bg-card wide-card'>
                <h2 id='pengeluaran-per-satker' className='wide-card-title'>Pengeluaran per Satker</h2>
                <div className='wide-card-content'>
                    {isLoading ? <LoadingAnimate/> : pengeluaran.length === 0
                        ? <p className='tup-kosong'>Belum ada pengeluaran TUP.</p>
                        : <ZoomTableContainer zoomId="pembayaran-tup:pengeluaran-satker" className="table-scroll-x"
                                          sx={{maxWidth: "96%", margin: "auto", borderRadius: "10px", border: "0.8px solid var(--theme-border, rgb(236, 236, 236))"}}>
                            <Table aria-labelledby="pengeluaran-per-satker">
                                <TableHead>
                                    <TableRow>
                                        <TableCell sx={summaryHeader}>Unit Kerja</TableCell>
                                        <TableCell sx={summaryHeader} align="right">Total Pengeluaran</TableCell>
                                    </TableRow>
                                </TableHead>
                                <TableBody>
                                    {pengeluaran.map(row => (
                                        <TableRow key={row.key} hover>
                                            <TableCell>{row.unitKerja || "Tanpa Unit Kerja"}</TableCell>
                                            <TableCell align="right" sx={{whiteSpace: "nowrap"}}>
                                                {rupiah(row.total)}
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </ZoomTableContainer>}
                </div>
            </div>

            <div className='bg-card wide-card'>
                <h2 className='wide-card-title'>
                    {cycleAktif ? `Transaksi TUP ${cycleAktif.nomor}` : "Transaksi TUP Berjalan"}
                </h2>
                <div className='wide-card-content'>
                    {isLoading ? <LoadingAnimate/> : cycleAktif
                        ? <TransaksiTup key={cycleAktif.nomor} rows={cycleAktif.rows}/>
                        : <p className='tup-kosong'>Belum ada TUP yang sedang berjalan.</p>}
                </div>
            </div>

            <div className='bg-card wide-card'>
                <h2 className='wide-card-title'>Riwayat TUP</h2>
                <div className='wide-card-content'>
                    {isLoading ? <LoadingAnimate/> : riwayat.length === 0
                        ? <p className='tup-kosong'>Belum ada riwayat TUP.</p>
                        : riwayat.map(cycle => (
                            <div key={cycle.nomor} className='tup-riwayat'>
                                <button type='button' className='tup-riwayat-judul'
                                        onClick={() => setOpenCycle(openCycle === cycle.nomor ? null : cycle.nomor)}>
                                    <span>TUP {cycle.nomor}</span>
                                    <span className='tup-riwayat-tanggal'>
                                        {cycle.tanggalMulai || "-"} s.d. {cycle.tanggalSelesai || "belum ditutup"}
                                    </span>
                                    <span>Sisa: {rupiah(cycle.sisa)}</span>
                                </button>
                                {openCycle === cycle.nomor &&
                                    <div className='tup-riwayat-isi'>
                                        <TablePembayaranBp zoomId="pembayaran-tup:riwayat-transaksi" header={pembayaranBpHeadData} content={cycle.rows}/>
                                    </div>}
                            </div>
                        ))}
                </div>
                <div className='form-submit'>
                    <SubmitButton value='Kembali' name='kembali-tup'
                                  onClick={() => props.changeComponent('pembayaran-bp')}/>
                </div>
            </div>
        </div>
    );
}

PembayaranTup.propTypes = {
    changeComponent: PropTypes.func.isRequired,
};
