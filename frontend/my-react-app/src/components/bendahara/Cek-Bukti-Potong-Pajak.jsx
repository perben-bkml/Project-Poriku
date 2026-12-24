import { useRef, useState } from "react";
import PropTypes from "prop-types";
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, Typography } from "@mui/material";
import UploadFileOutlinedIcon from "@mui/icons-material/UploadFileOutlined";
import { BUPOT_CHECKS, BUPOT_GROUPS, checkBuktiPotong, readBuktiPotong } from "../../lib/buktiPotong.js";
import { TableKelola } from "../../ui/tables.jsx";
import { columns } from "./head-data.js";

const MAX_MB = 20;
const MISMATCH_HEADER = [...columns.slice(0, 2), { label: "Alasan Tidak Cocok", minWidth: 250 }, ...columns.slice(2)];

export default function CekBuktiPotongPajak({ rows, disabled }) {
    const [open, setOpen] = useState(false);
    const [status, setStatus] = useState(null);
    const [activeGroup, setActiveGroup] = useState("match");
    const input = useRef(null);
    const selectedCheck = useRef(null);
    const request = useRef(0);

    function close() {
        request.current++;
        setOpen(false);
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
            const result = checkBuktiPotong(rows, check, reference);
            setActiveGroup(BUPOT_GROUPS.find(({ id }) => result.groups[id].length)?.id ?? "match");
            setStatus({ filename, check, ...result });
        } catch (error) {
            if (current === request.current) setStatus({ filename, error: error.message || "Berkas tidak dapat diperiksa." });
        }
    }

    const results = status?.groups?.[activeGroup];
    const mismatch = activeGroup === "mismatch";
    const tableRows = results?.map(({ row, reasons }) => {
        const cells = columns.map((_, index) => row[index] ?? "");
        return mismatch ? [...cells.slice(0, 2), reasons.join("\n"), ...cells.slice(2)] : cells;
    });

    return (
        <>
            <button className="spm-button kelola-excel-button" type="button" disabled={disabled}
                onClick={() => setOpen(true)}>Cek Bukti Potong Pajak</button>
            <Dialog open={open} disableEscapeKeyDown fullWidth maxWidth="xl"
                aria-labelledby="cek-bupot-title" classes={{ paper: "cek-bupot-dialog" }}>
                <DialogTitle id="cek-bupot-title">Cek Bukti Potong Pajak</DialogTitle>
                <DialogContent dividers>
                    <Stack spacing={2}>
                        <div className="cek-bupot-options">
                            {BUPOT_CHECKS.map(check => (
                                <Button key={check.id} variant={status?.check?.id === check.id ? "contained" : "outlined"}
                                    disableElevation startIcon={<UploadFileOutlinedIcon />} disabled={status?.loading}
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
                                    {BUPOT_GROUPS.map(({ id, label }) => {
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
                                    <div className={`cek-bupot-${activeGroup}`}>
                                        <TableKelola key={activeGroup} type="aksi-bupot" header={mismatch ? MISMATCH_HEADER : columns}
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
                    <Button onClick={close} variant="contained" disableElevation>Kembali</Button>
                </DialogActions>
            </Dialog>
        </>
    );
}

CekBuktiPotongPajak.propTypes = {
    rows: PropTypes.arrayOf(PropTypes.array).isRequired,
    disabled: PropTypes.bool,
};
