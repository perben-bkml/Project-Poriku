import { useState, useEffect, useMemo } from "react";
import apiClient from "../../lib/apiClient";
import PropTypes from "prop-types";
import { columns, ringkasColumns, ringkasLabels, pjkInfoHeadData, pjkStatusOptions, pjkKelengkapanOptions, formatNomorSpp, jenisValueFromLabel, jenisMajuSpm, isMonitorPjkRow, pjkRepairOptions } from "../bendahara/head-data.js";
import { TableKelola, TableInfoAntri } from "../../ui/tables.jsx";
import LoadingAnimate, { LoadingScreen } from "../../ui/loading.jsx";
import Popup, { PopupAlert } from "../../ui/Popup.jsx";
import CekDrpp from "./Cek-DRPP.jsx";

const FIELD = {
    no: 0, timestamp: 1, nama: 2, jenis: 3, nominal: 4, spp: 6,
    unitKerja: 8, substansi: 9, kelengkapan: 10,
    mulaiVerif: 11, selesaiVerif: 12, catatan: 13, lampiran: 14,
    dokVerif: 15, majuSpm: 16, tanggalSp2d: 17,
    // Appended by the backend past R: the 'Write Antrian' id, set only on GUP/PTUP mirror rows
    sourceId: 18,
    subjenis: 20,
    deadline: 21, repairStatus: 22,
    correctionLink: 23,
};

function AksiVerifPJK(props) {
    const [isLoading, setIsLoading] = useState(false);
    const [isTableLoading, setIsTableLoading] = useState(true);
    const [isPopup, setIsPopup] = useState(false);
    const [tableData, setTableData] = useState([]);
    const [tandaMak, setTandaMak] = useState(null);
    const [coloredRow, setColoredRow] = useState([]);
    const [savedColors, setSavedColors] = useState([]);
    const [colorRevision, setColorRevision] = useState("");
    const [saveError, setSaveError] = useState("");
    const [pjkData, setPjkData] = useState({
        no_antri: "",
        mulai_verifikasi: "FALSE",
        tgl_selesai: "",
        substansi: "",
        kelengkapan: "",
        catatan: "",
        lampiran: "",
        maju_spm: false,
        tgl_sp2d: "",
    });
    const [repairDecision, setRepairDecision] = useState("");
    const [sp2dChanged, setSp2dChanged] = useState(false);
    const canReviewRepair = isMonitorPjkRow(props.fulldata);

    // A GUP/PTUP block is the full table; every other jenis stores the cropped one
    const sourceId = props.fulldata[FIELD.sourceId];
    // Only an LS pengajuan ever goes on to SPM
    const jenis = jenisValueFromLabel(props.fulldata[FIELD.jenis]);
    const bolehMajuSpm = jenisMajuSpm.has(jenis);
    const canCheckDrpp = props.allowDrppCheck && sourceId && ["gup", "ptup"].includes(jenis);
    const tableHeader = useMemo(
        () => sourceId
            ? columns
            : ringkasColumns.map(index => ({...columns[index], label: ringkasLabels[index] || columns[index].label})),
        [sourceId]
    );

    useEffect(() => {
        const savedDecision = String(props.fulldata[FIELD.repairStatus] ?? "").trim();
        setRepairDecision(pjkRepairOptions.includes(savedDecision) ? savedDecision : "");
        setPjkData({
            no_antri: props.fulldata[FIELD.no],
            mulai_verifikasi: props.fulldata[FIELD.mulaiVerif] === "" ? "FALSE" : "TRUE",
            tgl_selesai: props.fulldata[FIELD.selesaiVerif] || "",
            // Rows predating the defaults have these blank, which no option matches
            substansi: props.fulldata[FIELD.substansi] || pjkStatusOptions[0].label,
            kelengkapan: props.fulldata[FIELD.kelengkapan] || pjkKelengkapanOptions[0].label,
            catatan: props.fulldata[FIELD.catatan],
            lampiran: props.fulldata[FIELD.lampiran],
            maju_spm: String(props.fulldata[FIELD.majuSpm] ?? "").trim().toLowerCase() === "yes",
            tgl_sp2d: props.fulldata[FIELD.tanggalSp2d] || "",
        });

        (async () => {
            try {
                // A mirror row's block lives on the gup table sheet under the id it came from
                const unitKerja = props.fulldata[FIELD.unitKerja];
                const response = await apiClient.get('/bendahara/data-transaksi', {
                    params: sourceId
                        ? { tableKeyword: `TRANS_ID:${sourceId}`, flow: "gup", unitKerja, pjkColors: true }
                        : { tableKeyword: `TRANS_ID:${props.fulldata[FIELD.no]}`, flow: "verif", unitKerja, pjkColors: true },
                });
                if (response.status === 200) {
                    setTableData(response.data.data || []);
                    setTandaMak(response.data.tandaMak || null);
                    const colors = response.data.rowColors?.colors || [];
                    setColoredRow(colors);
                    setSavedColors(colors);
                    setColorRevision(response.data.rowColors?.revision || "");
                }
            } catch {
                setTableData([]); // jenis without a table block
            }
            setIsTableLoading(false);
        })();
    }, []);

    function applyOptionColor(select, options) {
        const match = options.find(option => option.label === select.value);
        if (!match) return;
        select.style.backgroundColor = match.color;
        select.style.color = match.textcolor;
    }

    useEffect(() => {
        [["substansi", pjkStatusOptions], ["kelengkapan", pjkKelengkapanOptions]].forEach(([id, options]) => {
            const select = document.getElementById(id);
            if (select) applyOptionColor(select, options);
        });
    }, [pjkData]);

    function handleInputChange({name, value}) {
        if (name === "tgl_sp2d") setSp2dChanged(true);
        setPjkData(prev => ({...prev, [name]: value}));
    }

    function handlePopup() {
        setIsPopup(!isPopup);
    }

    function addColorData(rowIndex, value) {
        setColoredRow(previous => {
            const next = [...previous];
            next[rowIndex] = previous[rowIndex]?.[0] === value ? [""] : [value];
            return next;
        });
    }

    const infoTableData = [
        props.fulldata[FIELD.no],
        sourceId || "-",
        <b key="spp">{formatNomorSpp(props.fulldata[FIELD.spp])}</b>,
        props.fulldata[FIELD.nama],
        props.fulldata[FIELD.jenis],
        props.fulldata[FIELD.subjenis] || "",
        props.fulldata[FIELD.timestamp],
        props.fulldata[FIELD.unitKerja],
        props.fulldata[FIELD.nominal],
    ];

    async function handleOnSubmit() {
        try {
            handlePopup();
            setIsLoading(true);
            setSaveError("");
            const changes = coloredRow.flatMap((row, index) =>
                (row?.[0] || "") === (savedColors[index]?.[0] || "") ? [] : [{index, color: row?.[0] || ""}]);
            const result = await apiClient.post('/verifikasi/aksi-pjk', {
                ...pjkData,
                update_sp2d: sp2dChanged,
                ...(canReviewRepair && repairDecision ? {status_perbaikan: repairDecision} : {}),
                ...(changes.length ? {rowColors: {revision: colorRevision, changes}} : {}),
            });
            if (result.status === 200) props.changeComponent("pengujian-PJK");
        } catch (error) {
            console.log("Failed sending Data.", error);
            setSaveError(error.response?.data?.message || "Gagal menyimpan verifikasi. Silakan coba lagi.");
        }
        setIsLoading(false);
    }

    return (
        <div className="aksi-pengajuan-container">
            {saveError && <PopupAlert severity="error" message={saveError}/>}
            <div className="bg-card aksi-content">
                <h2 className="aksi-content-title">Verifikasi PJK</h2>
                <TableInfoAntri zoomId="aksi-verif-pjk:informasi-antrian" header={pjkInfoHeadData} body={infoTableData}/>
                <form>
                <div className="aksi-content-label">
                    <label htmlFor="aju-verif">Sedang Di Verifikasi?</label>
                    <select id="aju-verif" className="type-btn" name="mulai_verifikasi" value={pjkData.mulai_verifikasi} onChange={e => handleInputChange(e.target)}>
                        <option value="FALSE">Belum</option>
                        <option value="TRUE">Iya</option>
                    </select>
                    <label>Tanggal Selesai Verifikasi</label>
                    <span className="type-btn nilai-otomatis"
                          title="Terisi otomatis saat Substansi dan Kelengkapan PJK sudah OK atau OK Catatan">
                        {pjkData.tgl_selesai || "otomatis"}
                    </span>
                    <label htmlFor="substansi">Substansi PJK</label>
                    <select id="substansi" className="type-btn" name="substansi" value={pjkData.substansi}
                        onChange={e => (applyOptionColor(e.target, pjkStatusOptions), handleInputChange(e.target))}>
                        {pjkStatusOptions.map(option => (
                            <option key={option.label} style={{backgroundColor: option.color, color: option.textcolor}} value={option.label}>{option.label}</option>
                        ))}
                    </select>
                    <label htmlFor="kelengkapan">Kelengkapan PJK</label>
                    <select id="kelengkapan" className="type-btn" name="kelengkapan" value={pjkData.kelengkapan}
                        onChange={e => (applyOptionColor(e.target, pjkKelengkapanOptions), handleInputChange(e.target))}>
                        {pjkKelengkapanOptions.map(option => (
                            <option key={option.label} style={{backgroundColor: option.color, color: option.textcolor}} value={option.label}>{option.label}</option>
                        ))}
                    </select>
                    <label htmlFor="catatan">Catatan</label>
                    <textarea id="catatan" className="type-btn span-row" name="catatan" defaultValue={pjkData.catatan} onChange={e => handleInputChange(e.target)}/>
                    {bolehMajuSpm && <>
                        <label htmlFor="maju-spm">Maju SPM</label>
                        <input id="maju-spm" className="maju-spm-check" type="checkbox" checked={pjkData.maju_spm}
                            onChange={e => {
                                setSp2dChanged(true);
                                setPjkData(prev => ({...prev, maju_spm: e.target.checked,
                                    tgl_sp2d: e.target.checked ? prev.tgl_sp2d : ""}));
                            }}/>
                        {pjkData.maju_spm && <>
                            <label className="maju-spm-date" htmlFor="tgl-sp2d">Tanggal SP2D</label>
                            <input id="tgl-sp2d" className="type-btn" type="date" name="tgl_sp2d" value={pjkData.tgl_sp2d}
                                onChange={e => handleInputChange(e.target)}
                                onDoubleClick={() => handleInputChange({name: "tgl_sp2d", value: ""})}/>
                        </>}
                    </>}
                    {canReviewRepair && <div className="pjk-repair-review">
                        <label htmlFor="review-perbaikan">Penilaian Perbaikan</label>
                        <select id="review-perbaikan" className="type-btn" value={repairDecision}
                                onChange={event => setRepairDecision(event.target.value)}>
                            <option value="">Pilih OK atau Tolak</option>
                            {pjkRepairOptions.map(option => <option key={option} value={option}>{option}</option>)}
                        </select>
                    </div>}

                    <div className="pjk-attachment-row">
                        {props.fulldata[FIELD.correctionLink] && <p className="pjk-attachment-correction">Perbaikan PJK: <a
                            href={props.fulldata[FIELD.correctionLink]} target="_blank" rel="noopener noreferrer">Lihat Dokumen Perbaikan</a></p>}
                        <div className="pjk-attachment-actions">
                            <span>Lampiran:</span>
                            {pjkData.lampiran ?
                                <a href={pjkData.lampiran} target="_blank" rel="noopener noreferrer">Klik disini</a> : <span>-</span>}
                        </div>
                        {canCheckDrpp && <div className="pjk-attachment-drpp">
                            <CekDrpp noAntri={props.fulldata[FIELD.no]} sourceId={sourceId}
                                tableData={tableData} tandaMak={tandaMak} disabled={isTableLoading}/>
                        </div>}
                    </div>
                </div>
                <div className="form-submit aksi-submit">
                    <input className={"button-reject"} type="button" value="Kembali" onClick={() => props.changeComponent("pengujian-PJK")}/>
                    <input type="button" value="Simpan" onClick={handlePopup} />
                </div>
                </form>
            </div>
            {isTableLoading || tableData.length > 0 ?
            <div className="bg-card aksi-content">
                <h2 className="aksi-content-title">Tabel Ajuan</h2>
                <p style={{margin: "0 30px 16px", color: "var(--theme-text, #5A6472)", fontSize: "0.9rem"}}>
                    Klik dua kali untuk hijau muda, tiga kali untuk merah muda. Ulangi untuk menghapus warna, lalu klik Simpan.
                </p>
                {isTableLoading ? <LoadingAnimate /> :
                <TableKelola type="aksi-pjk" zoomId="aksi-verif-pjk:tabel-ajuan" header={tableHeader} content={tableData} fullContent={tableData}
                             tandaMak={tandaMak} coloredRow={coloredRow} addColorData={addColorData} />
                }
            </div> : null}
            {isPopup && <Popup type="submit" whenClick={handleOnSubmit} cancel={handlePopup}/>}
            {isLoading && <LoadingScreen />}
        </div>
    )
}

AksiVerifPJK.propTypes = {
    allowDrppCheck: PropTypes.bool,
    fulldata: PropTypes.arrayOf(PropTypes.oneOfType([
        PropTypes.string,
        PropTypes.number
    ])).isRequired,
    changeComponent: PropTypes.func.isRequired,
};

export default AksiVerifPJK;
