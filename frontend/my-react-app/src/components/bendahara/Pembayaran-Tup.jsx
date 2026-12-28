import { useContext, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle,
    Table, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import PropTypes from 'prop-types';
import apiClient from "../../lib/apiClient";
import LoadingAnimate from "../../ui/loading.jsx";
import { BODY_CELL, HEAD_CELL, pembayaranBpHeadData } from "./head-data.js";
import { sortTableRows } from "../../lib/tableSort.js";
import usePembayaranBpTable from "./usePembayaranBpTable.js";
import { TablePembayaranBp } from "../../ui/tables.jsx";
import ZoomTableContainer from "../../ui/ZoomTableContainer.jsx";
import { SubmitButton } from "../../ui/buttons.jsx";
import { BackgroundTaskContext } from "../../lib/BackgroundTasks.jsx";

const toRupiah = (value) => `Rp ${Math.abs(value).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
const rupiah = (value) => value < 0 ? `- ${toRupiah(value)}` : toRupiah(value);

function TransaksiTup({rows, zoomId, label}) {
    const defaultRows = useMemo(() => {
        // Sort the display copy only. The cycle uses chronological order on the server.
        const bySpm = sortTableRows(rows.map(row => ({row})), "nomorSpm", "text", "desc");
        return sortTableRows(bySpm, "tanggalSp2d", "date", "desc").map(({row}) => row);
    }, [rows]);
    const {tableProps} = usePembayaranBpTable(defaultRows);

    return (
        <TablePembayaranBp zoomId={zoomId} label={label} header={pembayaranBpHeadData} {...tableProps}/>
    );
}

TransaksiTup.propTypes = {
    rows: PropTypes.array.isRequired,
    zoomId: PropTypes.string.isRequired,
    label: PropTypes.string.isRequired,
};

export default function PembayaranTup(props) {
    const [cycles, setCycles] = useState([]);
    const [pengeluaran, setPengeluaran] = useState([]);
    const [aktif, setAktif] = useState(null);
    const [sisa, setSisa] = useState(0);
    const [year, setYear] = useState(null);
    const [isLoading, setIsLoading] = useState(true);
    const [openCycle, setOpenCycle] = useState(null);
    const [closeTarget, setCloseTarget] = useState(null);
    const [closing, setClosing] = useState(false);
    const [closeError, setCloseError] = useState("");
    const [loadError, setLoadError] = useState("");
    const [refresh, setRefresh] = useState(0);
    const {lastCompleted} = useContext(BackgroundTaskContext);

    // lastCompleted covers a Pembayaran BP save that was still running when this opened
    useEffect(() => {
        const controller = new AbortController();
        setLoadError("");
        apiClient.get('/bendahara/pembayaran-bp/tup', {signal: controller.signal})
            .then(response => {
                if (controller.signal.aborted) return;
                setCycles(response.data.cycles || []);
                setPengeluaran(response.data.pengeluaranPerSatker || []);
                setAktif(response.data.aktif);
                setSisa(response.data.sisa || 0);
                setYear(response.data.year);
            })
            .catch(error => {
                if (!controller.signal.aborted) {
                    setLoadError(error.response?.data?.message || "Gagal memuat data TUP.");
                }
            })
            .finally(() => {
                if (!controller.signal.aborted) setIsLoading(false);
            });
        return () => controller.abort();
    }, [lastCompleted, refresh]);

    const cycleAktif = cycles.find(cycle => cycle.nomor === aktif);
    const riwayat = cycles.filter(cycle => cycle.nomor !== aktif);

    function confirmForceClose(cycle) {
        setCloseError("");
        setCloseTarget({cycle, year});
    }

    async function forceClose() {
        if (!closeTarget || closing) return;
        const {cycle, year: expectedYear} = closeTarget;
        const [{rowNumber, nomorSpm, tanggalSp2d}] = cycle.rows;
        setClosing(true);
        setCloseError("");
        try {
            await apiClient.post('/bendahara/pembayaran-bp/tup/tutup-paksa', {
                rowNumber, nomorSpm, tanggalSp2d, expectedSisa: cycle.sisa, expectedYear,
            });
            setCloseTarget(null);
            setIsLoading(true);
            setRefresh(attempt => attempt + 1);
        } catch (error) {
            setCloseError(error.response?.data?.message || "Gagal menutup paksa siklus TUP.");
            if (error.response?.status === 409) setRefresh(attempt => attempt + 1);
        } finally {
            setClosing(false);
        }
    }

    return (
        <div className='kelola-container'>
            {loadError && <Alert severity="error">{loadError}</Alert>}
            <div className='bg-card wide-card'>
                <h2 className='wide-card-title'>Sisa TUP Berjalan</h2>
                <div className='wide-card-content tup-sisa'>
                    {isLoading ? <LoadingAnimate/> : <>
                        <span className='tup-sisa-nilai'>{rupiah(sisa)}</span>
                        {cycleAktif
                            ? <span className='tup-sisa-info'>TUP {cycleAktif.nomor} sejak {cycleAktif.tanggalMulai || "-"}</span>
                            : <span className='tup-sisa-info'>Tidak ada TUP yang sedang berjalan</span>}
                        {cycleAktif && sisa < 0 && !loadError &&
                            <Button color="error" variant="outlined" onClick={() => confirmForceClose(cycleAktif)}>
                                Tutup Paksa
                            </Button>}
                    </>}
                </div>
            </div>

            <div className='bg-card wide-card'>
                <h2 id='pengeluaran-per-satker' className='wide-card-title'>Pengeluaran per Satker</h2>
                <div className='wide-card-content'>
                    {isLoading ? <LoadingAnimate/> : pengeluaran.length === 0
                        ? <p className='tup-kosong'>Belum ada pengeluaran TUP.</p>
                        : (
                            <div className="dp-table-card tup-satker-card">
                                <ZoomTableContainer zoomId="pembayaran-tup:pengeluaran-satker" className="table-scroll-x" sx={{maxHeight: 900}}>
                                    <Table stickyHeader aria-labelledby="pengeluaran-per-satker">
                                        <TableHead>
                                            <TableRow>
                                                <TableCell sx={HEAD_CELL}>Unit Kerja</TableCell>
                                                <TableCell sx={HEAD_CELL} align="right">Total Pengeluaran</TableCell>
                                            </TableRow>
                                        </TableHead>
                                        <TableBody>
                                            {pengeluaran.map(row => (
                                                <TableRow key={row.key} sx={{'&:hover td': {backgroundColor: 'var(--theme-fill-f7faff, #F7FAFF)'}}}>
                                                    <TableCell sx={BODY_CELL}>{row.unitKerja || "Tanpa Unit Kerja"}</TableCell>
                                                    <TableCell align="right" sx={{...BODY_CELL, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", fontWeight: 600}}>
                                                        {rupiah(row.total)}
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </ZoomTableContainer>
                            </div>
                        )}
                </div>
            </div>

            <div className='bg-card wide-card'>
                <h2 className='wide-card-title'>
                    {cycleAktif ? `Transaksi TUP ${cycleAktif.nomor}` : "Transaksi TUP Berjalan"}
                </h2>
                <div className='wide-card-content'>
                    {isLoading ? <LoadingAnimate/> : cycleAktif
                        ? <TransaksiTup key={cycleAktif.nomor} rows={cycleAktif.rows}
                            zoomId="pembayaran-tup:transaksi-aktif" label={`Transaksi TUP ${cycleAktif.nomor}`}/>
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
                                        {cycle.ditutupPaksa && " · ditutup paksa"}
                                    </span>
                                    <span>Sisa: {rupiah(cycle.sisa)}</span>
                                </button>
                                {!cycle.selesai && cycle.sisa < 0 && !loadError &&
                                    <Button color="error" variant="outlined" sx={{mt: 1}}
                                        onClick={() => confirmForceClose(cycle)}>
                                        Tutup Paksa TUP {cycle.nomor}
                                    </Button>}
                                {openCycle === cycle.nomor &&
                                    <div className='tup-riwayat-isi'>
                                        <TransaksiTup rows={cycle.rows} zoomId="pembayaran-tup:riwayat-transaksi"
                                            label={`Riwayat transaksi TUP ${cycle.nomor}`}/>
                                    </div>}
                            </div>
                        ))}
                </div>
                <div className='form-submit'>
                    <SubmitButton value='Kembali' name='kembali-tup'
                                  onClick={() => props.changeComponent('pembayaran-bp')}/>
                </div>
            </div>
            <Dialog open={Boolean(closeTarget)} onClose={closing ? undefined : () => setCloseTarget(null)}
                fullWidth maxWidth="xs" classes={{paper: "fa-detail-dialog"}}
                aria-labelledby="tup-tutup-paksa-title" aria-describedby="tup-tutup-paksa-description">
                <div className="fa-detail-heading">
                    <div className="fa-detail-heading-text">
                        <DialogTitle id="tup-tutup-paksa-title">Tutup paksa TUP {closeTarget?.cycle.nomor}?</DialogTitle>
                        <p id="tup-tutup-paksa-description">
                            Siklus akan ditutup. Sisa {rupiah(closeTarget?.cycle.sisa ?? 0)} tetap tercatat di Riwayat TUP.
                        </p>
                    </div>
                </div>
                {closeError && <DialogContent dividers>
                    <Alert severity="error">{closeError}</Alert>
                </DialogContent>}
                <DialogActions>
                    <Button autoFocus color="inherit" disabled={closing} onClick={() => setCloseTarget(null)}>Batal</Button>
                    <Button color="error" variant="contained" disableElevation disabled={closing} onClick={forceClose}>
                        {closing ? "Menutup…" : "Tutup Paksa"}
                    </Button>
                </DialogActions>
            </Dialog>
        </div>
    );
}

PembayaranTup.propTypes = {
    changeComponent: PropTypes.func.isRequired,
};
