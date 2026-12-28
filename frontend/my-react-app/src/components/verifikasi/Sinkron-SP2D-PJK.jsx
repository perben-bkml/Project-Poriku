import { useState } from "react";
import PropTypes from "prop-types";
import {
    Alert, Button, Checkbox, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
    FormControlLabel, Stack, Table, TableBody, TableCell, TableHead, TableRow,
} from "@mui/material";
import SyncOutlinedIcon from "@mui/icons-material/SyncOutlined";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import apiClient from "../../lib/apiClient";
import { readSaktiPjkWorkbook } from "../../lib/saktiPjk.js";
import ZoomTableContainer from "../../ui/ZoomTableContainer.jsx";

const endpoint = "/verifikasi/pengujian-pjk/sinkron-sakti";
const statuses = {
    ready: ["info", "Siap diisi"],
    same: ["success", "Sudah sesuai"],
    conflict: ["warning", "Tanggal berbeda"],
    skipped: ["default", "Dilewati"],
    saved: ["success", "Tersimpan"],
    kept: ["default", "Tanggal lama dipertahankan"],
};
const displayDate = value => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.split("-").reverse().join("-") : value || "—";

export default function SinkronSp2dPjk({ onSaved }) {
    const [open, setOpen] = useState(false);
    const [file, setFile] = useState("");
    const [source, setSource] = useState(null);
    const [preview, setPreview] = useState(null);
    const [replace, setReplace] = useState(new Set());
    const [error, setError] = useState("");
    const [busy, setBusy] = useState("");

    function close() {
        if (busy) return;
        setOpen(false);
        setFile("");
        setSource(null);
        setPreview(null);
        setReplace(new Set());
        setError("");
    }

    async function request(nextSource, save = false) {
        const { data } = await apiClient.post(endpoint, {
            source: nextSource, ...(save ? { token: preview.token, replace: [...replace] } : {}),
        });
        setPreview(data);
        if (data.updated) onSaved();
    }

    async function load(event) {
        const excel = event.target.files[0];
        event.target.value = "";
        if (!excel) return;
        setFile(excel.name);
        setSource(null);
        setPreview(null);
        setReplace(new Set());
        setError("");
        if (!/\.xlsx$/i.test(excel.name) || excel.size > 5 * 1024 * 1024) {
            setError("Pilih berkas .xlsx maksimal 5 MB.");
            return;
        }
        setBusy("Memeriksa data SAKTI…");
        try {
            const rows = await readSaktiPjkWorkbook(await excel.arrayBuffer());
            setSource(rows);
            await request(rows);
        } catch (err) {
            setError(err.response?.data?.message || err.message || "Excel SAKTI tidak dapat dibaca.");
        } finally {
            setBusy("");
        }
    }

    async function submit(save) {
        setBusy(save ? "Menyimpan tanggal…" : "Memeriksa data SAKTI…");
        setError("");
        try {
            await request(source, save);
        } catch (err) {
            if (err.response?.status === 409) {
                setPreview(null);
                setReplace(new Set());
            }
            setError(err.response?.data?.message || "Gagal memproses tanggal SP2D.");
        } finally {
            setBusy("");
        }
    }

    function choose(key, checked) {
        setReplace(previous => {
            const next = new Set(previous);
            if (checked) next.add(key);
            else next.delete(key);
            return next;
        });
    }

    const counts = {};
    for (const row of preview?.rows || []) counts[row.status] = (counts[row.status] || 0) + 1;

    return (
        <>
            <button type="button" className="btn-aksi btn-aksi-wide" onClick={() => setOpen(true)}>Sinkron dari SAKTI</button>
            <Dialog open={open} onClose={close} fullWidth maxWidth="md" classes={{ paper: "fa-detail-dialog" }}
                aria-labelledby="pjk-sakti-title" aria-describedby="pjk-sakti-description">
                <div className="fa-detail-heading">
                    <span className="fa-detail-heading-icon"><SyncOutlinedIcon aria-hidden="true" /></span>
                    <div className="fa-detail-heading-text">
                        <DialogTitle id="pjk-sakti-title">Sinkron Tanggal SP2D dari SAKTI</DialogTitle>
                        <p id="pjk-sakti-description">Unggah Excel Monitoring SPP SAKTI untuk mencocokkan No SPP dengan SPM pengajuan yang sudah diverifikasi.</p>
                    </div>
                </div>
                <DialogContent dividers>
                    <Stack spacing={2}>
                        <Stack direction="row" spacing={1.5} alignItems="center">
                            <Button component="label" variant="outlined" startIcon={<UploadFileOutlinedIcon />} disabled={Boolean(busy)}>
                                Pilih Excel
                                <input type="file" accept=".xlsx" hidden aria-label="Pilih Excel Monitoring SPP SAKTI" onChange={load} />
                            </Button>
                            {file && <span className="fa-detail-secondary">{file}</span>}
                        </Stack>
                        {busy && <div className="fa-detail-progress" role="status"><CircularProgress size={18} aria-hidden="true" />{busy}</div>}
                        {error && <Alert severity="error">{error}</Alert>}
                        {preview?.saved && <Alert severity="success" role="status">{preview.updated} tanggal SP2D berhasil disimpan.</Alert>}
                        {preview && <>
                            <Stack direction="row" spacing={1} useFlexGap flexWrap="wrap" aria-label="Ringkasan sinkronisasi">
                                {Object.entries(statuses).filter(([status]) => counts[status]).map(([status, [color, label]]) => (
                                    <Chip key={status} variant="outlined" color={color} label={`${label} · ${counts[status]}`} />
                                ))}
                            </Stack>
                            {!preview.saved && counts.conflict > 0 && (
                                <Alert severity="warning">Tanggal lama dipertahankan kecuali Anda memilih tanggal dari SAKTI.</Alert>
                            )}
                            <ZoomTableContainer zoomId="pengujian-pjk:sinkron-sakti" className="fa-detail-findings sakti-findings"
                                tabIndex={0} role="region" aria-label="Pratinjau tanggal SP2D">
                                <Table stickyHeader size="small">
                                    <TableHead>
                                        <TableRow>
                                            {["Pengajuan", "No. SPP / SPM", "Tanggal tersimpan", "Tanggal SAKTI", "Hasil"].map(label => (
                                                <TableCell key={label}>{label}</TableCell>
                                            ))}
                                        </TableRow>
                                    </TableHead>
                                    <TableBody>
                                        {preview.rows.map(row => (
                                            <TableRow key={row.key}>
                                                <TableCell>
                                                    {row.id || "—"}
                                                    {row.name && <span className="fa-detail-secondary">{row.name}</span>}
                                                </TableCell>
                                                <TableCell>{row.numbers || "—"}</TableCell>
                                                <TableCell>{displayDate(row.current)}</TableCell>
                                                <TableCell>{displayDate(row.date)}</TableCell>
                                                <TableCell>
                                                    <Chip size="small" variant="outlined" color={statuses[row.status][0]} label={statuses[row.status][1]} />
                                                    {row.reason && <span className="fa-detail-secondary">{row.reason}</span>}
                                                    {row.status === "conflict" && <FormControlLabel
                                                        control={<Checkbox size="small" checked={replace.has(row.key)} disabled={Boolean(busy)}
                                                            inputProps={{ "aria-label": `Gunakan tanggal SAKTI untuk pengajuan ${row.id}` }}
                                                            onChange={event => choose(row.key, event.target.checked)} />}
                                                        label="Gunakan tanggal SAKTI" />}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </ZoomTableContainer>
                        </>}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button color="inherit" onClick={close} disabled={Boolean(busy)}>Tutup</Button>
                    {source && !preview && <Button onClick={() => submit(false)} disabled={Boolean(busy)}>Pratinjau ulang</Button>}
                    {preview && !preview.saved && <Button variant="contained" disableElevation
                        disabled={Boolean(busy) || (!counts.ready && !replace.size)}
                        onClick={() => submit(true)}>Simpan tanggal</Button>}
                </DialogActions>
            </Dialog>
        </>
    );
}

SinkronSp2dPjk.propTypes = {
    onSaved: PropTypes.func.isRequired,
};
