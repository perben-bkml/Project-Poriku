import PropTypes from "prop-types";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import LockOpenOutlinedIcon from "@mui/icons-material/LockOpenOutlined";
import { DEFAULT_ZOOM, MAX_ZOOM, MIN_ZOOM, ZOOM_STEP } from "../lib/useTableZoom.js";
import { rowsPerPageOptions } from "../components/bendahara/head-data.js";

export function TablePageToolbar({
    page, totalPages, rowsPerPage, pageSizeOptions = rowsPerPageOptions, onRowsPerPageChange, zoomControls,
}) {
    return (
        <div className={zoomControls ? "dp-toolbar dp-toolbar-with-zoom" : "dp-toolbar"}>
            <span className="dp-toolbar-info">Halaman {page} dari {totalPages}</span>
            <label className="dp-perpage">
                Baris per halaman
                <select value={rowsPerPage} onChange={onRowsPerPageChange}>
                    {pageSizeOptions.map(option => <option key={option} value={option}>{option}</option>)}
                </select>
            </label>
            {zoomControls}
        </div>
    );
}

TablePageToolbar.propTypes = {
    page: PropTypes.number.isRequired,
    totalPages: PropTypes.number.isRequired,
    rowsPerPage: PropTypes.number.isRequired,
    pageSizeOptions: PropTypes.arrayOf(PropTypes.number),
    onRowsPerPageChange: PropTypes.func.isRequired,
    zoomControls: PropTypes.node,
};

export default function TableZoomControls({ zoom, locked, saveError, canLock, onChange, onToggleLock }) {
    return (
        <div className="table-zoom" role="group" aria-label="Zoom tabel">
            <button type="button" aria-label="Perkecil tabel" title="Perkecil tabel" disabled={zoom === MIN_ZOOM}
                onClick={() => onChange(zoom - ZOOM_STEP)}>−</button>
            <button type="button" className="table-zoom-reset" aria-label={`Zoom ${zoom} persen. Kembalikan ke 100 persen`}
                title="Kembalikan ke 100%" onClick={() => onChange(DEFAULT_ZOOM)}>{zoom}%</button>
            <button type="button" aria-label="Perbesar tabel" title="Perbesar tabel" disabled={zoom === MAX_ZOOM}
                onClick={() => onChange(zoom + ZOOM_STEP)}>+</button>
            {canLock && (
                <button type="button" className="table-zoom-lock" aria-label="Kunci zoom tabel" aria-pressed={locked}
                    title={locked ? "Hapus zoom tersimpan" : "Simpan zoom tabel"}
                    onClick={onToggleLock}>
                    {locked ? <LockOutlinedIcon fontSize="small" /> : <LockOpenOutlinedIcon fontSize="small" />}
                </button>
            )}
            <output className="table-zoom-announcement">
                Zoom tabel {zoom}%. {locked ? "Terkunci." : "Tidak terkunci."}
            </output>
            {saveError && <span className="table-zoom-error" role="alert">Pengaturan zoom tidak dapat disimpan di browser.</span>}
        </div>
    );
}

TableZoomControls.propTypes = {
    zoom: PropTypes.number.isRequired,
    locked: PropTypes.bool.isRequired,
    saveError: PropTypes.bool.isRequired,
    canLock: PropTypes.bool.isRequired,
    onChange: PropTypes.func.isRequired,
    onToggleLock: PropTypes.func.isRequired,
};
