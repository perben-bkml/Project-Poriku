import { useState } from "react";
import PropTypes from "prop-types";
import {
    Alert, Box, Button, Chip, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle,
    FormControl, FormControlLabel, FormLabel, Radio, RadioGroup, Stack,
    Table, TableBody, TableCell, TableHead, TableRow, TextField,
} from "@mui/material";
import SyncOutlinedIcon from "@mui/icons-material/SyncOutlined";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import apiClient from "../../lib/apiClient";
import ZoomTableContainer from "../../ui/ZoomTableContainer.jsx";

const endpoint = "/bendahara/kelola-ajuan/impor-sakti";
const statuses = {
    correct: { label: "Sudah sesuai", color: "success", message: "Pengajuan ini sudah memiliki Nomor SPP dan SPM yang benar." },
    update: { label: "Siap disinkronkan", color: "info", message: "Nomor SPP dan SPM akan dilengkapi." },
    conflict: { label: "Nomor berbeda", color: "warning" },
    blocked: { label: "Dilewati", color: "default" },
    kept: { label: "Data lama dipertahankan", color: "default" },
    saved: { label: "Tersimpan", color: "success" },
};

const formatDate = date => /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.split("-").reverse().join("-") : date;

function ConflictReview({ group, replace, onChange, disabled }) {
    return (
        <Box className="sakti-conflict">
            <FormControl component="fieldset" disabled={disabled} fullWidth>
                <FormLabel component="legend">
                    <strong>No. Antri {group.id}</strong>{group.name && ` · ${group.name}`}
                </FormLabel>
                <Table size="small" aria-label={`Perbedaan nomor pengajuan ${group.id}`}>
                    <TableHead>
                        <TableRow>
                            <TableCell>Nomor berbeda</TableCell>
                            <TableCell>Tersimpan</TableCell>
                            <TableCell>Dari SAKTI</TableCell>
                        </TableRow>
                    </TableHead>
                    <TableBody>
                        {group.conflicts.map(({ label, field, current, value }) => (
                            <TableRow key={`${label}:${field}`}>
                                <TableCell>{field}<span className="fa-detail-secondary">{label}</span></TableCell>
                                <TableCell>{current}</TableCell>
                                <TableCell><strong>{value}</strong></TableCell>
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
                {group.resetsDate && (
                    <p className="fa-detail-secondary">
                        Tanggal SP2D lama akan diganti jika Anda menggunakan SPM dari SAKTI.
                        {group.date ? ` Pembayaran BP mencatat tanggal ${formatDate(group.date)}.` : " Tanggal baru menunggu Pembayaran BP."}
                    </p>
                )}
                <RadioGroup row aria-label={`Pilih sumber nomor untuk pengajuan ${group.id}`}
                    value={replace ? "replace" : "keep"} onChange={event => onChange(group.id, event.target.value === "replace")}>
                    <FormControlLabel value="keep" control={<Radio size="small" />} label="Pertahankan data lama" />
                    <FormControlLabel value="replace" control={<Radio size="small" />} label="Gunakan data SAKTI" />
                </RadioGroup>
            </FormControl>
        </Box>
    );
}

const groupType = PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string,
    status: PropTypes.oneOf(["correct", "update", "conflict", "blocked"]).isRequired,
    numberStatus: PropTypes.shape({ spp: PropTypes.string, spm: PropTypes.string }),
    outcome: PropTypes.oneOf(["kept", "saved"]),
    date: PropTypes.string,
    dateReason: PropTypes.string,
    resetsDate: PropTypes.bool,
    issue: PropTypes.string,
    changed: PropTypes.bool,
    conflicts: PropTypes.arrayOf(PropTypes.shape({
        label: PropTypes.string,
        field: PropTypes.string,
        current: PropTypes.string,
        value: PropTypes.string,
    })),
});

ConflictReview.propTypes = {
    group: groupType.isRequired,
    replace: PropTypes.bool.isRequired,
    onChange: PropTypes.func.isRequired,
    disabled: PropTypes.bool.isRequired,
};

function SaktiResults({ preview, replace }) {
    const groups = new Map(preview.groups.map(group => [group.id, group]));
    return (
        <ZoomTableContainer zoomId="kelola-pengajuan:sinkron-sakti" className="fa-detail-findings sakti-findings"
            tabIndex={0} role="region" aria-label="Hasil sinkronisasi SAKTI">
            <Table stickyHeader size="small" aria-label="Hasil per DRPP">
                <TableHead>
                    <TableRow>
                        {["DRPP", "Pengajuan", "SPP / SPM dari SAKTI", "Tanggal SP2D", "Hasil"].map(label => (
                            <TableCell key={label}>{label}</TableCell>
                        ))}
                    </TableRow>
                </TableHead>
                <TableBody>
                    {preview.rows.map(row => {
                        const group = groups.get(row.ajuan);
                        const status = statuses[row.issue ? "blocked" : group?.outcome || group?.status || "blocked"];
                        const showDate = group && group.status !== "blocked"
                            && (group.status !== "conflict" || (preview.saved ? group.outcome === "saved" : replace.has(group.id)));
                        const numberStatus = group?.numberStatus;
                        const numberMessage = group?.status !== "update" ? statuses[group?.status]?.message
                            : numberStatus?.spp === "equal" ? "Nomor SPP sudah sesuai. Nomor SPM akan dilengkapi."
                            : numberStatus?.spm === "equal" ? "Nomor SPM sudah sesuai. Nomor SPP akan dilengkapi."
                            : statuses.update.message;
                        const reason = row.issue || group?.issue
                            || (group?.outcome === "kept" ? "" : numberMessage)
                            || (group?.status === "conflict" && !preview.saved ? "Periksa perbedaan nomor di atas." : "");
                        return (
                            <TableRow key={row.id}>
                                <TableCell className="sakti-number">{row.drpp || `Baris ${row.id}`}</TableCell>
                                <TableCell>
                                    {row.ajuan || "—"}
                                    {group?.name && <span className="fa-detail-secondary">{group.name}</span>}
                                </TableCell>
                                <TableCell className="sakti-number">
                                    {row.spp || "—"}<br />{row.spm || "—"}
                                </TableCell>
                                <TableCell className="sakti-number">
                                    {showDate && group.date ? formatDate(group.date) : "—"}
                                    {showDate && group.dateReason && <span className="fa-detail-secondary">{group.dateReason}</span>}
                                </TableCell>
                                <TableCell>
                                    <Chip size="small" variant="outlined" color={status.color} label={status.label} />
                                    {reason && <span className="fa-detail-secondary">{reason}</span>}
                                </TableCell>
                            </TableRow>
                        );
                    })}
                </TableBody>
            </Table>
        </ZoomTableContainer>
    );
}

SaktiResults.propTypes = {
    preview: PropTypes.shape({
        saved: PropTypes.bool,
        groups: PropTypes.arrayOf(groupType).isRequired,
        rows: PropTypes.arrayOf(PropTypes.shape({
            id: PropTypes.number, ajuan: PropTypes.string, drpp: PropTypes.string,
            spp: PropTypes.string, spm: PropTypes.string, issue: PropTypes.string,
        })).isRequired,
    }).isRequired,
    replace: PropTypes.instanceOf(Set).isRequired,
};

export default function ImporSakti({ onSaved }) {
    const [open, setOpen] = useState(false);
    const [source, setSource] = useState("");
    const [filename, setFilename] = useState("");
    const [preview, setPreview] = useState(null);
    const [replace, setReplace] = useState(new Set());
    const [busy, setBusy] = useState("");
    const [error, setError] = useState("");

    const groups = preview?.groups || [];
    const conflicts = groups.filter(group => group.status === "conflict");
    const correct = groups.filter(group => group.status === "correct").length;
    const ready = groups.filter(group => group.status === "update").length;
    const blockedIds = new Set(groups.filter(group => group.status === "blocked").map(group => group.id));
    const skipped = (preview?.rows || []).filter(row => row.issue || blockedIds.has(row.ajuan)).length;
    const hasUpdates = groups.some(group => group.changed && (group.status !== "conflict" || replace.has(group.id)));

    function changeSource(value, file = "") {
        setSource(value);
        setFilename(file);
        setPreview(null);
        setReplace(new Set());
        setError("");
    }

    function close() {
        if (busy) return;
        setOpen(false);
        changeSource("");
    }

    function choose(id, useSakti) {
        setReplace(previous => {
            const next = new Set(previous);
            if (useSakti) next.add(id);
            else next.delete(id);
            return next;
        });
    }

    async function readExcel(event) {
        const file = event.target.files[0];
        event.target.value = "";
        if (!file) return;
        if (!/\.xlsx$/i.test(file.name) || file.size > 2 * 1024 * 1024) {
            setError("Pilih berkas .xlsx maksimal 2 MB.");
            return;
        }

        setBusy("Membaca Excel…");
        setError("");
        try {
            const { read, utils } = await import("xlsx");
            const workbook = read(await file.arrayBuffer(), { type: "array", sheetRows: 202, sheets: 0 });
            const sheet = workbook.Sheets[workbook.SheetNames[0]];
            if (!sheet?.["!ref"]) {
                setError("Lembar pertama Excel tidak berisi data DRPP.");
                return;
            }
            if (sheet["!fullref"] && utils.decode_range(sheet["!fullref"]).e.r >= 202) {
                setError("Pilih hingga 200 baris DRPP, lalu tempel atau unggah sebagai Excel baru.");
                return;
            }
            const rows = utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
            changeSource(rows.map(row => row.slice(0, 9).join("\t")).join("\n"), file.name);
        } catch {
            setError("Excel DRPP tidak dapat dibaca.");
        } finally {
            setBusy("");
        }
    }

    async function submit(save) {
        setBusy(save ? "Menyimpan sinkronisasi…" : "Memeriksa SPP dan SPM…");
        setError("");
        try {
            const { data } = await apiClient.post(endpoint, {
                source, ...(save ? { token: preview.token, replace: [...replace] } : {}),
            });
            setPreview(data);
            if (!save) setReplace(new Set());
            if (data.updated) onSaved();
        } catch (requestError) {
            if (requestError.response?.status === 409) {
                setPreview(null);
                setReplace(new Set());
            }
            setError(requestError.response?.data?.message || "Gagal memproses sinkronisasi SAKTI.");
        } finally {
            setBusy("");
        }
    }

    return (
        <>
            <button type="button" className="spm-button kelola-impor-sakti-button"
                onClick={() => setOpen(true)}>Sinkron dari SAKTI</button>
            <Dialog open={open} onClose={close} fullWidth maxWidth="lg" aria-labelledby="impor-sakti-title"
                aria-describedby="impor-sakti-instructions" classes={{ paper: "fa-detail-dialog" }}>
                <div className="fa-detail-heading">
                    <span className="fa-detail-heading-icon"><SyncOutlinedIcon aria-hidden="true" /></span>
                    <div className="fa-detail-heading-text">
                        <DialogTitle id="impor-sakti-title">Sinkron dari SAKTI</DialogTitle>
                        <p id="impor-sakti-instructions">Periksa Nomor SPP dan SPM dari tabel DRPP SAKTI sebelum menyimpan.</p>
                    </div>
                </div>
                <DialogContent dividers>
                    <Stack spacing={2}>
                        {!preview?.saved && (
                            <Stack spacing={1}>
                                <TextField label="Data DRPP SAKTI" multiline minRows={3} maxRows={6} value={source}
                                    disabled={Boolean(busy)} onChange={event => changeSource(event.target.value)}
                                    helperText="Tempel baris tabel SAKTI dengan urutan kolom aslinya, atau pilih Excel." />
                                <Stack direction="row" spacing={1.5} alignItems="center">
                                    <Button component="label" variant="outlined" startIcon={<UploadFileOutlinedIcon />} disabled={Boolean(busy)}>
                                        Pilih Excel
                                        <input type="file" accept=".xlsx" hidden aria-label="Pilih Excel DRPP SAKTI" onChange={readExcel} />
                                    </Button>
                                    {filename && <span className="fa-detail-secondary">{filename}</span>}
                                </Stack>
                            </Stack>
                        )}
                        {busy && <div className="fa-detail-progress" role="status"><CircularProgress size={18} aria-hidden="true" />{busy}</div>}
                        {error && <Alert severity="error">{error}</Alert>}
                        {preview?.saved && <Alert severity="success" role="status">{preview.updated} pengajuan berhasil disinkronkan.</Alert>}
                        {preview && (
                            <>
                                {!preview.saved && (
                                    <Stack direction="row" useFlexGap flexWrap="wrap" spacing={1} aria-label="Ringkasan pemeriksaan">
                                        {correct > 0 && <Chip color="success" variant="outlined" label={`${correct} pengajuan sudah sesuai`} />}
                                        {ready > 0 && <Chip color="info" variant="outlined" label={`${ready} pengajuan siap disinkronkan`} />}
                                        {conflicts.length > 0 && <Chip color="warning" variant="outlined" label={`${conflicts.length} pengajuan dengan nomor berbeda`} />}
                                        {skipped > 0 && <Chip variant="outlined" label={`${skipped} baris dilewati`} />}
                                    </Stack>
                                )}
                                {!preview.saved && conflicts.map(group => (
                                    <ConflictReview key={group.id} group={group} replace={replace.has(group.id)}
                                        onChange={choose} disabled={Boolean(busy)} />
                                ))}
                                <SaktiResults preview={preview} replace={replace} />
                            </>
                        )}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button onClick={close} color="inherit" disabled={Boolean(busy)}>Tutup</Button>
                    {!preview && (
                        <Button variant="contained" onClick={() => submit(false)}
                            disabled={Boolean(busy) || !source.trim()}>Pratinjau</Button>
                    )}
                    {preview && !preview.saved && (
                        <Button variant="contained" disableElevation onClick={() => submit(true)}
                            disabled={Boolean(busy) || !hasUpdates}>Simpan sinkronisasi</Button>
                    )}
                </DialogActions>
            </Dialog>
        </>
    );
}

ImporSakti.propTypes = {
    onSaved: PropTypes.func.isRequired,
};
