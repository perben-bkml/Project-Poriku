import { useRef, useState } from "react";
import {
    Alert, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack,
    Table, TableBody, TableCell, TableHead, TableRow,
} from "@mui/material";
import FactCheckOutlinedIcon from "@mui/icons-material/FactCheckOutlined";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import { checkFaDetail } from "../../lib/faDetail.js";
import ZoomTableContainer from "../../ui/ZoomTableContainer.jsx";

const MAX_MB = 20;

export default function CekFaDetail() {
    const input = useRef(null);
    const currentFile = useRef(0);
    const [check, setCheck] = useState(null);
    const partialResult = check?.missingColumns?.length || check?.unreadablePages?.length || check?.unrecognizedPages?.length;
    const resultSeverity = check?.matches?.length ? "warning" : partialResult ? "info" : "success";

    function close() {
        currentFile.current++;
        setCheck(null);
    }

    async function selectFile(event) {
        const file = event.currentTarget.files[0];
        event.currentTarget.value = "";
        if (!file) return;

        const request = ++currentFile.current;
        const filename = file.name;
        if (!/\.(?:pdf|xlsx?)$/i.test(filename) || !file.size || file.size > MAX_MB * 1024 * 1024) {
            setCheck({ filename, error: `Pilih berkas PDF atau Excel (.xlsx atau .xls) dengan ukuran maksimal ${MAX_MB} MB.` });
            return;
        }

        setCheck({ filename, loading: true });
        try {
            const result = await checkFaDetail(file);
            if (request === currentFile.current) setCheck({ filename, ...result });
        } catch {
            if (request === currentFile.current) {
                setCheck({ filename, error: "Berkas tidak dapat dibaca. Pastikan formatnya benar dan berkas tidak terkunci." });
            }
        }
    }

    return (
        <>
            <button type="button" className="gup-toggle cek-dokumen-button" onClick={() => input.current.click()}>Cek FA Detail</button>
            <input type="file" accept=".pdf,.xlsx,.xls" hidden ref={input} onChange={selectFile} aria-label="Berkas FA Detail" />
            <Dialog open={Boolean(check)} onClose={close} fullWidth maxWidth="md"
                aria-labelledby="cek-fa-detail-title" aria-describedby={check ? "cek-fa-detail-file" : undefined}
                classes={{ paper: "fa-detail-dialog" }}>
                <div className="fa-detail-heading">
                    <span className="fa-detail-heading-icon"><FactCheckOutlinedIcon aria-hidden="true" /></span>
                    <div className="fa-detail-heading-text">
                        <DialogTitle id="cek-fa-detail-title">Cek FA Detail</DialogTitle>
                        {check && <p id="cek-fa-detail-file">{check.filename}</p>}
                    </div>
                </div>
                <DialogContent dividers>
                    {check && (
                        <Stack spacing={2}>
                            {check.loading && (
                                <div className="fa-detail-progress" role="status">
                                    <CircularProgress size={18} aria-hidden="true" /> Memeriksa berkas…
                                </div>
                            )}
                            {check.error && <Alert severity="error">{check.error}</Alert>}
                            {Boolean(check.unreadablePages?.length) && (
                                <Alert severity="warning">
                                    Tidak ada teks yang dapat dibaca di halaman {check.unreadablePages.join(", ")}.
                                    Gunakan PDF yang teksnya dapat diseleksi untuk memeriksa halaman tersebut.
                                </Alert>
                            )}
                            {Boolean(check.missingColumns?.length) && (
                                <Alert severity="warning">
                                    Kolom {check.missingColumns.join(" dan ")} tidak ditemukan pada bagian berkas yang dapat dibaca.
                                </Alert>
                            )}
                            {Boolean(check.unrecognizedPages?.length) && check.missingColumns.length < 2 && (
                                <Alert severity="warning">
                                    Kolom % dan Sisa Anggaran tidak lengkap di {check.unrecognizedPages.length} halaman PDF.
                                </Alert>
                            )}
                            {check.matches && check.missingColumns.length < 2 && (
                                <Alert role="status" severity={resultSeverity}>
                                    {check.matches.length
                                        ? `Ditemukan ${check.matches.length} nilai negatif di kolom % dan Sisa Anggaran.`
                                        : "Tidak ditemukan nilai negatif di kolom % dan Sisa Anggaran yang dapat dibaca."}
                                </Alert>
                            )}
                            {Boolean(check.matches?.length) && (
                                <ZoomTableContainer zoomId="kelola-pengajuan:cek-fa-detail" className="fa-detail-findings" tabIndex={0}
                                    role="region" aria-label="Daftar nilai negatif">
                                    <Table stickyHeader size="small" aria-label="Nilai negatif dalam FA Detail">
                                        <TableHead>
                                            <TableRow>
                                                <TableCell>Nilai dan kolom</TableCell>
                                                <TableCell>Lokasi</TableCell>
                                            </TableRow>
                                        </TableHead>
                                        <TableBody>
                                            {check.matches.map(({ value, column, location, context }, index) => (
                                                <TableRow key={index}>
                                                    <TableCell>
                                                        <strong className="fa-detail-value">{value}</strong>
                                                        <span className="fa-detail-secondary">{column}</span>
                                                    </TableCell>
                                                    <TableCell>
                                                        <strong className="fa-detail-location">{location}</strong>
                                                        {context && <span className="fa-detail-secondary">{context}</span>}
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </ZoomTableContainer>
                            )}
                        </Stack>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button onClick={close} color="inherit">Tutup</Button>
                    <Button variant="contained" disableElevation startIcon={<UploadFileOutlinedIcon />}
                        onClick={() => input.current.click()} disabled={check?.loading}>Pilih berkas lain</Button>
                </DialogActions>
            </Dialog>
        </>
    );
}
