import { useEffect, useRef, useState } from "react";
import PropTypes from "prop-types";
import { Alert, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack } from "@mui/material";
import DownloadOutlinedIcon from "@mui/icons-material/DownloadOutlined";
import PictureAsPdfOutlinedIcon from "@mui/icons-material/PictureAsPdfOutlined";
import apiClient from "../../lib/apiClient.js";
import { getSelectedYear } from "../../lib/selectedYear.js";

const endpoint = "/bendahara/daftar-pengajuan/drpp-pdf";
const yearChanged = "Tahun pengajuan berubah. Buka ulang daftar.";

async function pdfError(error) {
    const fallback = "PDF DRPP gagal dibuka. Silakan coba lagi.";
    try {
        return JSON.parse(await error.response.data.text()).message || fallback;
    } catch {
        return fallback;
    }
}

export default function DaftarDrppPdf({ file, trackOpened, onOpened, onClose }) {
    const { noAntri, number, fileId, year } = file;
    const [preview, setPreview] = useState({loading: true});
    const [attempt, setAttempt] = useState(0);
    const [receiptError, setReceiptError] = useState("");
    const recording = useRef(false);

    useEffect(() => {
        const controller = new AbortController();
        let url;
        async function loadPdf() {
            if (getSelectedYear() !== year) {
                setPreview({error: yearChanged});
                return;
            }
            try {
                const {data, headers} = await apiClient.get(endpoint, {
                    params: {noAntri, fileId}, responseType: "blob", signal: controller.signal,
                });
                if (!controller.signal.aborted) {
                    url = URL.createObjectURL(data);
                    setPreview({url, openProof: headers["x-poriku-drpp-receipt"]});
                }
            } catch (error) {
                const message = await pdfError(error);
                if (!controller.signal.aborted) setPreview({error: message});
            }
        }
        void loadPdf();
        return () => {
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [attempt, noAntri, fileId, year]);

    async function recordOpened() {
        if (!trackOpened || file.status === "opened" || recording.current) return;
        if (getSelectedYear() !== year) {
            setReceiptError(yearChanged);
            return;
        }
        recording.current = true;
        setReceiptError("");
        try {
            await apiClient.post(`${endpoint}/opened`, {noAntri, fileId, openProof: preview.openProof});
            onOpened(file);
        } catch (error) {
            setReceiptError(error.response?.data?.message || "Status sudah dibuka gagal disimpan.");
            recording.current = false;
        }
    }

    const documentLabel = `DRPP ${number} · No. Antri ${noAntri}`;
    return (
        <Dialog open onClose={onClose} fullWidth maxWidth="lg" classes={{ paper: "fa-detail-dialog" }}
            aria-labelledby="daftar-drpp-preview-title" aria-describedby="daftar-drpp-preview-document">
            <div className="fa-detail-heading">
                <span className="fa-detail-heading-icon"><PictureAsPdfOutlinedIcon aria-hidden="true" /></span>
                <div className="fa-detail-heading-text">
                    <DialogTitle id="daftar-drpp-preview-title">Pratinjau PDF DRPP</DialogTitle>
                    <p id="daftar-drpp-preview-document">{documentLabel}</p>
                </div>
            </div>
            <DialogContent dividers>
                <Stack spacing={2}>
                    {preview.loading && <div className="fa-detail-progress" role="status">
                        <CircularProgress size={18} aria-hidden="true" /> Memuat PDF DRPP…
                    </div>}
                    {preview.error && <Alert severity="error" action={
                        <Button color="inherit" onClick={() => { setPreview({loading: true}); setAttempt(value => value + 1); }}>Coba lagi</Button>
                    }>{preview.error}</Alert>}
                    {receiptError && <Alert severity="warning" action={
                        <Button color="inherit" onClick={recordOpened}>Coba lagi</Button>
                    }>{receiptError}</Alert>}
                    {preview.url && <iframe className="dp-drpp-preview-frame" title={documentLabel}
                        src={preview.url} onLoad={recordOpened} />}
                </Stack>
            </DialogContent>
            <DialogActions>
                <Button color="inherit" onClick={onClose}>Tutup</Button>
                {preview.url && <Button component="a" variant="contained" disableElevation startIcon={<DownloadOutlinedIcon />}
                    href={preview.url} download={`DRPP ${number}.pdf`}>Unduh PDF</Button>}
            </DialogActions>
        </Dialog>
    );
}

DaftarDrppPdf.propTypes = {
    file: PropTypes.shape({
        noAntri: PropTypes.string.isRequired,
        number: PropTypes.string.isRequired,
        fileId: PropTypes.string.isRequired,
        year: PropTypes.string.isRequired,
        status: PropTypes.string,
    }).isRequired,
    trackOpened: PropTypes.bool.isRequired,
    onOpened: PropTypes.func.isRequired,
    onClose: PropTypes.func.isRequired,
};
