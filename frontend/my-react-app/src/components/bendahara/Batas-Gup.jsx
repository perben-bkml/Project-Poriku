import { useState, useEffect, useCallback, useMemo } from "react";
import PropTypes from "prop-types";
import apiClient from "../../lib/apiClient";
import { bulanGupBerjalan } from "../../lib/gupDate.js";
import { formatTanggalPanjang, monthNames } from "./head-data.js";

function BatasGup({ children }) {
    const bulan = useMemo(bulanGupBerjalan, []);
    const tahun = bulan.slice(0, 4);
    const [tanggal, setTanggal] = useState("");
    const [tersimpan, setTersimpan] = useState("");
    const [tanggalTahunan, setTanggalTahunan] = useState("");
    const [tahunanTersimpan, setTahunanTersimpan] = useState("");
    const [modeAkhirTahun, setModeAkhirTahun] = useState(false);
    const [sibuk, setSibuk] = useState(true);
    const [gagalMuat, setGagalMuat] = useState(false);
    const [pesan, setPesan] = useState("");

    const muat = useCallback(async () => {
        setSibuk(true);
        setGagalMuat(false);
        setPesan("");
        try {
            const {data} = await apiClient.get('/bendahara/batas-gup', {params: {month: bulan}});
            const batasTahunan = data.batasAkhirTahun || "";
            setTanggal(data.tanggal);
            setTersimpan(data.tanggal);
            setTanggalTahunan(batasTahunan);
            setTahunanTersimpan(batasTahunan);
            setModeAkhirTahun(Boolean(batasTahunan));
        } catch (error) {
            console.error("Gagal memuat batas GUP.", error);
            setGagalMuat(true);
            setPesan("Gagal memuat batas tanggal.");
        } finally {
            setSibuk(false);
        }
    }, [bulan]);

    useEffect(() => { muat(); }, [muat]);

    async function simpan(perubahan) {
        setSibuk(true);
        setPesan("");
        try {
            const {data} = await apiClient.put('/bendahara/batas-gup', {month: bulan, ...perubahan});
            if (data.tanggal !== undefined) {
                setTanggal(data.tanggal);
                setTersimpan(data.tanggal);
            }
            if (data.batasAkhirTahun !== undefined) {
                setTanggalTahunan(data.batasAkhirTahun);
                setTahunanTersimpan(data.batasAkhirTahun);
                setModeAkhirTahun(Boolean(data.batasAkhirTahun));
            }
            setPesan(Object.values(perubahan).some(Boolean) ? "Batas tanggal tersimpan." : "Batas tanggal dihapus.");
        } catch (error) {
            console.error("Gagal menyimpan batas GUP.", error);
            setPesan(error.response?.data?.message || "Gagal menyimpan batas tanggal.");
        } finally {
            setSibuk(false);
        }
    }

    const bulanNomor = Number(bulan.slice(5));
    const hariTerakhir = new Date(Date.UTC(Number(tahun), bulanNomor, 0)).getUTCDate();
    const nilaiTanggal = modeAkhirTahun ? tanggalTahunan : tanggal;
    const batasTersimpan = modeAkhirTahun ? tahunanTersimpan : tersimpan;
    const min = modeAkhirTahun ? `${tahun}-01-01` : `${bulan}-01`;
    const max = modeAkhirTahun ? `${tahun}-12-31` : `${bulan}-${hariTerakhir}`;
    const tanggalBerubah = Boolean(nilaiTanggal && nilaiTanggal >= min && nilaiTanggal <= max && nilaiTanggal !== batasTersimpan);
    const nonaktifkanMode = !modeAkhirTahun && Boolean(tahunanTersimpan);
    const simpanPilihan = () => {
        if (modeAkhirTahun) return simpan({batasAkhirTahun: tanggalTahunan});
        return simpan({
            ...(tanggalBerubah && {tanggal}),
            ...(nonaktifkanMode && {batasAkhirTahun: ""}),
        });
    };
    const disabled = sibuk || gagalMuat;
    const judul = modeAkhirTahun ? "Tanggal Maksimal GUP Akhir Tahun" : "Tanggal Maksimal GUP Bulan Ini";

    return (
        <div className="gup-panel batas-panel">
            <div className="gup-panel-head">
                <h2 className="gup-title">{judul}</h2>
                <span className="gup-legend-month">
                    {modeAkhirTahun ? tahun : `${monthNames[bulanNomor].title} ${tahun}`}
                </span>
            </div>
            <div className="gup-body batas-body">
                <div className="batas-row">
                    <input type="date" className="batas-input" value={nilaiTanggal} disabled={disabled}
                        min={min} max={max} aria-label={judul}
                        onChange={event => (modeAkhirTahun ? setTanggalTahunan : setTanggal)(event.target.value)} />
                    <label className="batas-mode">
                        <input type="checkbox" checked={modeAkhirTahun} disabled={disabled}
                            onChange={event => setModeAkhirTahun(event.target.checked)} />
                        Mode Akhir Tahun
                    </label>
                    <button type="button" className="gup-toggle" disabled={disabled || (!tanggalBerubah && !nonaktifkanMode)}
                        onClick={simpanPilihan}>Simpan</button>
                    {batasTersimpan && <button type="button" className="gup-reload batas-hapus" disabled={disabled}
                        onClick={() => simpan(modeAkhirTahun ? {batasAkhirTahun: ""} : {tanggal: ""})}>Hapus batas</button>}
                    {gagalMuat && <button type="button" className="gup-reload" onClick={muat}>Muat ulang</button>}
                </div>
                {tersimpan
                    ? <p className="gup-note gup-note-batas">
                        Batas pengajuan GUP bulan ini{" "}
                        <strong className="gup-batas-tanggal">{formatTanggalPanjang(tersimpan)}</strong>
                    </p>
                    : !tahunanTersimpan && !disabled && <p className="gup-note">Belum ada batas pengajuan GUP bulan ini.</p>}
                {tahunanTersimpan && <p className="gup-note gup-note-batas">
                    Batas akhir tahun GUP{" "}
                    <strong className="gup-batas-tanggal">{formatTanggalPanjang(tahunanTersimpan)}</strong>
                </p>}
                {pesan && <p className="gup-note batas-pesan" role="status">{pesan}</p>}
                {children && <div className="batas-row" style={{marginTop: "10px"}} >{children}</div>}
            </div>
        </div>
    );
}

BatasGup.propTypes = { children: PropTypes.node };

export default BatasGup;
