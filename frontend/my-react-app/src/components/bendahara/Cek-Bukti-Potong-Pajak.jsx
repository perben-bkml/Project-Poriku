import { useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import {
    Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel,
    Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Typography,
} from "@mui/material";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import {
    BUPOT_CHECKS, BUPOT_GROUPS, LAMPIRAN_FIELDS, LAMPIRAN_GROUPS,
    checkBuktiPotong, checkBuktiPotongLampiran, mapLampiranRows, readBuktiPotong, readLampiranPaste,
} from "../../lib/buktiPotong.js";
import { TableKelola } from "../../ui/tables.jsx";
import { columns } from "./head-data.js";

const MAX_MB = 20;
const MISMATCH_HEADER = [...columns.slice(0, 2), { label: "Alasan Tidak Cocok", minWidth: 250 }, ...columns.slice(2)];
const LAMPIRAN_HEADER = ["Baris Tempel", "Jenis PPh", "Nomor Bupot", "Nominal PPh", "Nomor SPBY", "Keterangan"];
const LAMPIRAN_RESULT_HEADER = [...LAMPIRAN_HEADER, { label: "Hasil Pemeriksaan", minWidth: 250 }];
const PREVIEW_ROWS = 6;
const lampiranCells = entry => [entry.rowNumber, entry.articleText, entry.number, entry.nominalText, entry.spby, entry.keterangan];

export default function CekBuktiPotongPajak({ rows, source, onClose }) {
    const [status, setStatus] = useState(null);
    const [activeGroup, setActiveGroup] = useState("match");
    const [paste, setPaste] = useState("");
    const [draft, setDraft] = useState(null);
    const input = useRef(null);
    const selectedCheck = useRef(null);
    const request = useRef(0);
    const fromLampiran = source === "lampiran";
    const groups = fromLampiran ? LAMPIRAN_GROUPS : BUPOT_GROUPS;
    const mapped = useMemo(() => draft && mapLampiranRows(draft), [draft]);
    const articles = useMemo(() => new Set(mapped?.entries.map(entry => entry.article)), [mapped]);
    const unknownArticles = mapped?.entries.filter(entry => !entry.article).length ?? 0;

    useEffect(() => () => { request.current++; }, []);

    function updatePaste(value) {
        setPaste(value);
        setDraft(value ? readLampiranPaste(value) : null);
        setStatus(null);
    }

    function updateDraft(changes) {
        setDraft(current => ({ ...current, ...changes }));
        setStatus(null);
    }

    function chooseFile(check) {
        selectedCheck.current = check;
        input.current.click();
    }

    async function checkFile(event) {
        const file = event.currentTarget.files[0];
        event.currentTarget.value = "";
        if (!file) return;

        const current = ++request.current;
        const check = selectedCheck.current;
        const filename = file.name;
        if (!/\.xlsx$/i.test(filename) || !file.size || file.size > MAX_MB * 1024 * 1024) {
            setStatus({ filename, error: `Pilih berkas Excel (.xlsx) dengan ukuran maksimal ${MAX_MB} MB.` });
            return;
        }

        setStatus({ filename, loading: true });
        try {
            const reference = await readBuktiPotong(file, check);
            if (current !== request.current) return;
            const result = fromLampiran
                ? checkBuktiPotongLampiran(mapped.entries, check, reference)
                : checkBuktiPotong(rows, check, reference);
            setActiveGroup(groups.find(({ id }) => result.groups[id].length)?.id ?? "match");
            setStatus({ filename, check, ...result });
        } catch (error) {
            if (current === request.current) setStatus({ filename, error: error.message || "Berkas tidak dapat diperiksa." });
        }
    }

    const results = status?.groups?.[activeGroup];
    const mismatch = activeGroup === "mismatch";
    const tableRows = results?.map(({ row, reasons, entry, reason }) => {
        if (fromLampiran) return [...lampiranCells(entry), reason];
        const cells = columns.map((_, index) => row[index] ?? "");
        return mismatch ? [...cells.slice(0, 2), reasons.join("\n"), ...cells.slice(2)] : cells;
    });
    const resultHeader = fromLampiran ? LAMPIRAN_RESULT_HEADER : (mismatch ? MISMATCH_HEADER : columns);

    return (
        <Dialog open disableEscapeKeyDown fullWidth maxWidth="xl"
            aria-labelledby="cek-bupot-title" classes={{ paper: "cek-bupot-dialog" }}>
            <DialogTitle id="cek-bupot-title">
                {fromLampiran ? "Cek Bukti Potong Pajak dari Lampiran" : "Cek Bukti Potong Pajak"}
            </DialogTitle>
            <DialogContent dividers>
                <Stack spacing={2}>
                    {fromLampiran && (
                        <TextField label="Tempel blok pajak dari Lampiran" multiline minRows={3} maxRows={6}
                            fullWidth value={paste} disabled={status?.loading}
                            helperText="Salin sel yang berisi data pajak dari Google Sheets, beserta judul kolom jika tersedia."
                            onChange={event => updatePaste(event.target.value)} />
                    )}
                    {fromLampiran && draft?.rows.length > 0 && (
                        <>
                            <FormControlLabel label="Baris pertama berisi judul kolom" control={
                                <Checkbox checked={draft.hasHeader} disabled={status?.loading}
                                    onChange={event => updateDraft({ hasHeader: event.target.checked })} />
                            } />
                            <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", sm: "repeat(2, minmax(0, 1fr))", lg: "repeat(5, minmax(0, 1fr))" } }}>
                                {LAMPIRAN_FIELDS.map(({ id, label, required }) => (
                                    <TextField key={id} id={`cek-bupot-mapping-${id}`} select size="small" label={label}
                                        value={draft.mapping[id]} disabled={status?.loading}
                                        slotProps={{ inputLabel: { shrink: true }, select: { native: true } }}
                                        onChange={event => updateDraft({ mapping: { ...draft.mapping, [id]: event.target.value } })}>
                                        <option value="">{required ? "Pilih kolom" : "Tidak disertakan"}</option>
                                        {Array.from({ length: draft.columnCount }, (_, index) => (
                                            <option key={index} value={index}>
                                                Kolom {index + 1}{draft.rows[0].cells[index] ? ` · ${draft.rows[0].cells[index].slice(0, 60)}` : ""}
                                            </option>
                                        ))}
                                        {id === "article" && ["21", "22", "23"].map(article => (
                                            <option key={article} value={`pph:${article}`}>Semua baris PPh {article}</option>
                                        ))}
                                    </TextField>
                                ))}
                            </Box>
                            {mapped.error && <Alert severity="info">{mapped.error}</Alert>}
                            {!mapped.error && !mapped.entries.length && <Alert severity="info">Belum ada data pajak dari kolom yang dipilih.</Alert>}
                            {unknownArticles > 0 && (
                                <Alert severity="warning">{unknownArticles} baris dilewati karena jenis PPh kosong atau di luar PPh 21, 22, dan 23.</Alert>
                            )}
                            {mapped.entries.length > 0 && (
                                <TableContainer>
                                    <Typography variant="subtitle2">
                                        Pratinjau {Math.min(PREVIEW_ROWS, mapped.entries.length)} dari {mapped.entries.length} baris pajak
                                    </Typography>
                                    <Table size="small" aria-label="Pratinjau data pajak Lampiran">
                                        <TableHead>
                                            <TableRow>{LAMPIRAN_HEADER.map(label => <TableCell key={label}>{label}</TableCell>)}</TableRow>
                                        </TableHead>
                                        <TableBody>
                                            {mapped.entries.slice(0, PREVIEW_ROWS).map(entry => (
                                                <TableRow key={entry.rowNumber}>
                                                    {lampiranCells(entry).map((value, index) => <TableCell key={LAMPIRAN_HEADER[index]}>{value || "—"}</TableCell>)}
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                </TableContainer>
                            )}
                        </>
                    )}
                    <div className="cek-bupot-options">
                        {BUPOT_CHECKS.map(check => (
                            <Button key={check.id} variant={status?.check?.id === check.id ? "contained" : "outlined"}
                                disableElevation startIcon={<UploadFileOutlinedIcon />}
                                disabled={status?.loading || (fromLampiran && !check.articles.some(article => articles.has(article)))}
                                onClick={() => chooseFile(check)}>{check.label}</Button>
                        ))}
                        <input type="file" accept=".xlsx" hidden ref={input}
                            aria-label="Berkas Excel bukti potong" onChange={checkFile} />
                    </div>
                    {status && (
                        <Typography className="cek-bupot-file" variant="body2" role="status">
                            {status.loading ? `Memeriksa ${status.filename}…` : status.filename}
                        </Typography>
                    )}
                    {status?.error && <Alert severity="error">{status.error}</Alert>}
                    {status?.groups && (
                        <>
                            {status.unchecked > 0 && (
                                <Alert severity="info">
                                    {status.unchecked} baris hanya berisi PPh di luar pilihan dan belum diperiksa.
                                </Alert>
                            )}
                            <div className="kelola-tabs cek-bupot-tabs" role="group" aria-label="Kategori hasil pemeriksaan">
                                {groups.map(({ id, label }) => {
                                    const count = status.groups[id].length;
                                    const selected = id === activeGroup;
                                    const warn = id === "mismatch" && count > 0;
                                    return (
                                        <button type="button" key={id} aria-pressed={selected}
                                            className={`kelola-tab${selected ? " kelola-tab-active" : ""}${warn ? " kelola-tab-alert" : ""}`}
                                            onClick={() => setActiveGroup(id)}>
                                            <span className="kelola-tab-label">{label}</span>
                                            <span className="kelola-tab-count">{count}</span>
                                        </button>
                                    );
                                    })}
                                </div>
                                {tableRows.length ? (
                                    <div className={`cek-bupot-${activeGroup}${fromLampiran ? " cek-bupot-lampiran-result" : ""}`}>
                                        <TableKelola key={activeGroup} type="aksi-bupot" header={resultHeader}
                                            zoomId="aksi-pengajuan:cek-bukti-potong"
                                            content={tableRows} fullContent={tableRows} />
                                    </div>
                                ) : (
                                    <p className="kelola-empty">Tidak ada transaksi dalam kategori ini.</p>
                                )}
                            </>
                        )}
                    </Stack>
                </DialogContent>
                <DialogActions>
                    <Button onClick={onClose} variant="contained" disableElevation>Kembali</Button>
                </DialogActions>
            </Dialog>
    );
}

CekBuktiPotongPajak.propTypes = {
    rows: PropTypes.arrayOf(PropTypes.array).isRequired,
    source: PropTypes.oneOf(["tabel", "lampiran"]).isRequired,
    onClose: PropTypes.func.isRequired,
};
