import { useId, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack } from "@mui/material";
import apiClient from "../../lib/apiClient.js";
import { matchDrppRows } from "../../lib/drppMatch.js";
import { TableKelola } from "../../ui/tables.jsx";
import { columns, formatNomorSpp } from "../bendahara/head-data.js";

const endpoint = "/verifikasi/cek-drpp";
const formatRupiah = new Intl.NumberFormat("id-ID");
const formatNomorDokumen = value => String(value ?? "").split(/[,&]/).map(formatNomorSpp).filter(Boolean).join(", ");

async function responseMessage(error, fallback) {
    const body = error.response?.data;
    if (body instanceof Blob && body.type.includes("application/json")) {
        try {
            return JSON.parse(await body.text()).message || fallback;
        } catch {
            return fallback;
        }
    }
    return body?.message || fallback;
}

export default function CekDrpp({noAntri, sourceId, tableData, tandaMak, disabled}) {
    const dialogId = useId();
    const [open, setOpen] = useState(false);
    const [catalog, setCatalog] = useState(null);
    const [active, setActive] = useState(0);
    const [readings, setReadings] = useState(new Map());
    const requested = useRef(new Set());
    const entry = catalog?.entries?.[active];
    const reading = readings.get(entry?.fileId);
    const result = useMemo(() => reading?.entries && matchDrppRows(reading.entries, tableData), [reading, tableData]);

    async function readPdf(item) {
        const fileId = item?.fileId;
        if (!fileId || requested.current.has(fileId)) return;
        requested.current.add(fileId);
        setReadings(state => new Map(state).set(fileId, {loading: true}));
        try {
            const [response, { readDrppDetails }] = await Promise.all([
                apiClient.get(endpoint, {params: {noAntri, sourceId, fileId}, responseType: "blob"}),
                import("../../lib/drppPdf.js"),
            ]);
            const details = await readDrppDetails(response.data);
            setReadings(state => new Map(state).set(fileId, details));
        } catch (error) {
            const message = await responseMessage(error, "Rincian PDF DRPP tidak dapat dibaca.");
            requested.current.delete(fileId);
            setReadings(state => new Map(state).set(fileId, {error: message}));
        }
    }

    async function loadCatalog() {
        setCatalog({loading: true});
        try {
            const {data} = await apiClient.get(endpoint, {params: {noAntri, sourceId}});
            setCatalog(data);
            setActive(0);
            void readPdf(data.entries[0]);
        } catch (error) {
            const message = await responseMessage(error, "Daftar PDF DRPP gagal dimuat.");
            setCatalog({error: message});
        }
    }

    function openDialog() {
        setOpen(true);
        if (!catalog) void loadCatalog();
    }

    function selectTab(index) {
        setActive(index);
        void readPdf(catalog.entries[index]);
    }

    function handleTabKey(event, index) {
        const count = catalog.entries.length;
        const destinations = {ArrowLeft: (index + count - 1) % count, ArrowRight: (index + 1) % count,
            Home: 0, End: count - 1};
        if (!Object.hasOwn(destinations, event.key)) return;
        event.preventDefault();
        const next = destinations[event.key];
        event.currentTarget.parentElement.children[next].focus();
        selectTab(next);
    }

    const matchedRows = result?.indexes.map(index => tableData[index]) || [];
    return (
        <>
            <button type="button" className="gup-toggle cek-dokumen-button" onClick={openDialog} disabled={disabled}>Cek DRPP</button>
            <Dialog open={open} onClose={() => setOpen(false)} fullWidth maxWidth="xl" aria-labelledby={`${dialogId}-title`}>
                <DialogTitle id={`${dialogId}-title`}>Cek DRPP</DialogTitle>
                <DialogContent dividers>
                    <Stack spacing={2}>
                        {catalog?.loading && <span role="status">Memuat daftar DRPP…</span>}
                        {catalog?.error && <Alert severity="error"
                            action={<Button color="inherit" onClick={loadCatalog}>Coba lagi</Button>}>{catalog.error}</Alert>}
                        {catalog?.entries?.length === 0 && <Alert severity="info">Belum ada DRPP untuk pengajuan ini.</Alert>}
                        {entry && <>
                            <div className="kelola-tabs cek-drpp-tabs" role="tablist" aria-label="Nomor DRPP">
                                {catalog.entries.map((item, index) => (
                                    <button key={index} id={`${dialogId}-tab-${index}`} type="button" role="tab"
                                        aria-selected={active === index} aria-controls={`${dialogId}-panel-${index}`}
                                        tabIndex={active === index ? 0 : -1}
                                        className={`kelola-tab${active === index ? " kelola-tab-active" : ""}`}
                                        onClick={() => selectTab(index)} onKeyDown={event => handleTabKey(event, index)}>
                                        DRPP {item.number}
                                    </button>
                                ))}
                            </div>
                            <div id={`${dialogId}-panel-${active}`} role="tabpanel" aria-labelledby={`${dialogId}-tab-${active}`}>
                                <Stack spacing={2}>
                                    <Stack direction="row" spacing={2} useFlexGap flexWrap="wrap" alignItems="baseline">
                                        <span>Nomor SPP <strong>{formatNomorDokumen(entry.spp) || "–"}</strong></span>
                                        <span>Nomor SPM <strong>{formatNomorDokumen(entry.spm)
                                            || (entry.spmUnresolved ? "Belum dapat dipastikan" : "–")}</strong></span>
                                        {entry.url && <a href={entry.url} target="_blank" rel="noopener noreferrer">Lihat PDF DRPP</a>}
                                    </Stack>
                                    {!entry.fileId && <Alert severity="info">PDF untuk nomor DRPP ini belum tersedia.</Alert>}
                                    {reading?.loading && <span role="status">Mengunduh dan membaca PDF DRPP…</span>}
                                    {reading?.error && <Alert severity="error"
                                        action={<Button color="inherit" onClick={() => readPdf(entry)}>Coba lagi</Button>}>{reading.error}</Alert>}
                                    {Boolean(reading?.incompletePages?.length) && <Alert severity="warning">
                                        Rincian DRPP pada halaman {reading.incompletePages.join(", ")} tidak dapat dibaca seluruhnya.
                                    </Alert>}
                                    {result && <strong>{matchedRows.length
                                        ? `${matchedRows.length} baris Tabel Ajuan cocok`
                                        : "Tidak ada baris Tabel Ajuan yang dapat dipastikan cocok."}</strong>}
                                    {matchedRows.length > 0 && <TableKelola key={active} type="aksi" zoomId="aksi-verif-pjk:cek-drpp"
                                        header={columns} content={matchedRows} fullContent={matchedRows} tandaMak={tandaMak}/>}
                                    {Boolean(result?.review.length) && <Alert severity="warning">
                                        <strong>Rincian yang perlu diperiksa</strong>
                                        <ul>
                                            {result.review.map(({entry: line, reason, candidates}) => (
                                                <li key={`${line.page}-${line.number}`}>
                                                    Halaman {line.page}, No. {line.number} · Rp{formatRupiah.format(line.amount)}
                                                    {line.recipient && ` · ${line.recipient}`}
                                                    {line.description && ` · ${line.description}`}
                                                    <br/>{reason}
                                                    {candidates.length > 0 && ` Calon baris Tabel Ajuan: ${candidates.map(index => tableData[index][0] || index + 1).join(", ")}.`}
                                                </li>
                                            ))}
                                        </ul>
                                    </Alert>}
                                </Stack>
                            </div>
                        </>}
                    </Stack>
                </DialogContent>
                <DialogActions><Button color="inherit" onClick={() => setOpen(false)}>Tutup</Button></DialogActions>
            </Dialog>
        </>
    );
}

CekDrpp.propTypes = {
    noAntri: PropTypes.oneOfType([PropTypes.string, PropTypes.number]).isRequired,
    sourceId: PropTypes.oneOfType([PropTypes.string, PropTypes.number]).isRequired,
    tableData: PropTypes.arrayOf(PropTypes.array).isRequired,
    tandaMak: PropTypes.object,
    disabled: PropTypes.bool,
};
