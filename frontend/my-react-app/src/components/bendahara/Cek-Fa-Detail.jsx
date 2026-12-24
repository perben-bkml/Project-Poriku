import { useRef, useState } from "react";
import {
    Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack,
    Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Typography,
} from "@mui/material";
import { checkFaDetail } from "../../lib/faDetail.js";

const MAX_MB = 20;

export default function CekFaDetail() {
    const input = useRef(null);
    const currentFile = useRef(0);
    const [check, setCheck] = useState(null);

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
            <button type="button" className="gup-toggle" onClick={() => input.current.click()}>Cek FA Detail</button>
            <input type="file" accept=".pdf,.xlsx,.xls" hidden ref={input} onChange={selectFile} aria-label="Berkas FA Detail" />
            <Dialog open={Boolean(check)} onClose={close} fullWidth maxWidth="md" aria-labelledby="cek-fa-detail-title">
                <DialogTitle id="cek-fa-detail-title">Cek FA Detail</DialogTitle>
                <DialogContent dividers>
                    {check && (
                        <Stack spacing={2}>
                            <Typography sx={{ overflowWrap: "anywhere" }}>{check.filename}</Typography>
                            {check.loading && <Typography role="status">Memeriksa berkas…</Typography>}
                            {check.error && <Alert severity="error">{check.error}</Alert>}
                            {Boolean(check.unreadablePages?.length) && (
                                <Alert severity="warning">
                                    Tidak ada teks yang dapat dibaca di halaman {check.unreadablePages.join(", ")}.
                                    Gunakan PDF yang teksnya dapat diseleksi untuk memeriksa halaman tersebut.
                                </Alert>
                            )}
                            {check.matches && check.pagesChecked !== 0 && (
                                <Typography role="status">
                                    {check.matches.length
                                        ? `Ditemukan ${check.matches.length} nilai negatif.`
                                        : "Tidak ditemukan nilai negatif pada bagian yang dapat dibaca."}
                                </Typography>
                            )}
                            {Boolean(check.matches?.length) && (
                                <TableContainer>
                                    <Table size="small" aria-label="Nilai negatif dalam FA Detail">
                                        <TableHead>
                                            <TableRow>
                                                <TableCell>Nilai</TableCell>
                                                <TableCell>Jenis</TableCell>
                                                <TableCell>Lokasi</TableCell>
                                                <TableCell>Konteks</TableCell>
                                            </TableRow>
                                        </TableHead>
                                        <TableBody>
                                            {check.matches.map(({ value, kind, location, context }, index) => (
                                                <TableRow key={index}>
                                                    <TableCell sx={{ whiteSpace: "nowrap" }}>{value}</TableCell>
                                                    <TableCell>{kind}</TableCell>
                                                    <TableCell>{location}</TableCell>
                                                    <TableCell sx={{ overflowWrap: "anywhere" }}>{context || "—"}</TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </TableContainer>
                            )}
                        </Stack>
                    )}
                </DialogContent>
                <DialogActions>
                    <Button onClick={() => input.current.click()} disabled={check?.loading}>Pilih berkas lain</Button>
                    <Button onClick={close}>Tutup</Button>
                </DialogActions>
            </Dialog>
        </>
    );
}
