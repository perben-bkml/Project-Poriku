import { useState } from "react";
import PropTypes from "prop-types";
import {
    Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack,
    Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField,
} from "@mui/material";
import apiClient from "../../lib/apiClient";

const endpoint = "/bendahara/kelola-ajuan/impor-sakti";

export default function ImporSakti({ onSaved }) {
    const [open, setOpen] = useState(false);
    const [source, setSource] = useState("");
    const [preview, setPreview] = useState(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");

    function changeSource(value) {
        setSource(value);
        setPreview(null);
        setError("");
    }

    function close() {
        if (busy) return;
        setOpen(false);
        changeSource("");
    }

    async function readExcel(event) {
        const file = event.target.files[0];
        event.target.value = "";
        if (!file) return;
        if (!/\.xlsx$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
            setError("Pilih berkas .xlsx maksimal 2 MB.");
            return;
        }

        setBusy(true);
        try {
            const { read, utils } = await import("xlsx");
            const workbook = read(await file.arrayBuffer(), { type: "array", sheetRows: 202, sheets: 0 });
            const sheet = workbook.Sheets[workbook.SheetNames[0]];
            const rows = utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
            changeSource(rows.map(row => row.slice(0, 9).join("\t")).join("\n"));
        } catch {
            setError("Excel DRPP tidak dapat dibaca.");
        } finally {
            setBusy(false);
        }
    }

    async function submit(save) {
        setBusy(true);
        setError("");
        try {
            const { data } = await apiClient.post(endpoint, { source, ...(save ? { token: preview.token } : {}) });
            setPreview(data);
            if (data.saved) onSaved();
        } catch (requestError) {
            if (requestError.response?.status === 409) setPreview(null);
            setError(requestError.response?.data?.message || "Gagal memproses impor DRPP SAKTI.");
        } finally {
            setBusy(false);
        }
    }

    return (
        <>
            <button type="button" className="spm-button kelola-impor-sakti-button"
                onClick={() => setOpen(true)}>Sinkron dari SAKTI</button>
            <Dialog open={open} onClose={close} fullWidth maxWidth="md" aria-labelledby="impor-sakti-title">
                <DialogTitle id="impor-sakti-title">Impor DRPP dari SAKTI</DialogTitle>
                <DialogContent dividers>
                    <Stack spacing={2}>
                        <TextField label="Data DRPP SAKTI" multiline minRows={4} maxRows={8} value={source}
                            disabled={busy} onChange={event => changeSource(event.target.value)}
                            helperText="Tempel baris tabel SAKTI dengan urutan kolom aslinya, atau pilih Excel." />
                        <div>
                            <Button component="label" variant="outlined" disabled={busy}>
                                Pilih Excel
                                <input type="file" accept=".xlsx" hidden onChange={readExcel} />
                            </Button>
                        </div>
                        {error && <Alert severity="error">{error}</Alert>}
                        {preview?.saved && <Alert severity="success">Perubahan yang cocok sudah disimpan.</Alert>}
                        {preview && (
                            <TableContainer>
                                <Table size="small" aria-label="Pratinjau impor DRPP SAKTI">
                                    <TableHead>
                                        <TableRow>
                                            {["No. DRPP", "No. Antri", "No. SPP", "No. SPM", "Tanggal SP2D", "Hasil"].map(label => (
                                                <TableCell key={label}>{label}</TableCell>
                                            ))}
                                        </TableRow>
                                    </TableHead>
                                    <TableBody>
                                        {preview.rows.map(row => (
                                            <TableRow key={row.id}>
                                                <TableCell>{row.drpp || `Baris ${row.id}`}</TableCell>
                                                <TableCell>{row.ajuan || "—"}</TableCell>
                                                <TableCell>{row.spp || "—"}</TableCell>
                                                <TableCell>{row.spm || "—"}</TableCell>
                                                <TableCell>{row.date || "—"}</TableCell>
                                                <TableCell>{row.issue || row.reason}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </TableContainer>
                        )}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button onClick={close} disabled={busy}>Tutup</Button>
                    {!preview?.saved && (
                        <Button onClick={() => submit(false)} disabled={busy || !source.trim()}>Pratinjau</Button>
                    )}
                    {preview && !preview.saved && (
                        <Button variant="contained" onClick={() => submit(true)}
                            disabled={busy || !preview.rows.some(row => row.changed)}>Simpan yang cocok</Button>
                    )}
                </DialogActions>
            </Dialog>
        </>
    );
}

ImporSakti.propTypes = {
    onSaved: PropTypes.func.isRequired,
};
