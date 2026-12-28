import { useState, useEffect, useMemo } from 'react';
import useMenuFilter from "../../lib/useMenuFilter.js";
import apiClient from '../../lib/apiClient';
import { unduhExcel } from '../../lib/excel.js';
//Import components
import { WideTableCard } from '../../ui/cards.jsx';
import BatasGup from './Batas-Gup.jsx';
import CekFaDetail from './Cek-Fa-Detail.jsx';
import ImporSakti from './Impor-Sakti.jsx';
import { adminPengubahHead, headData1, headData2, headData3, headData4, headDataPjk, monthNames, STATUS_DIPERBAIKI } from './head-data.js';
import PropTypes from "prop-types";

// Pajak (12) or Anggaran (13) answered with anything but OK - the bendahara flagged
// something, so the row waits here instead of among the ones still being verified
const bermasalah = row => [row[12], row[13]]
    .map(value => String(value ?? "").trim())
    .some(value => value !== "" && value !== "OK");

// Tanggal Perbaikan, appended past the 20 'Write Antrian' columns. Filled means the satker has
// saved a change since the bendahara's last verdict, so the row is waiting on a second look
// rather than on the satker.
const PERBAIKAN = 20;
const ADMIN_PENGUBAH = 23;
const diperbaiki = row => bermasalah(row) && String(row[PERBAIKAN] ?? "").trim() !== "";

// Each tab groups the original per-status tables it used to show as its own always-visible
// card; source/columns index into the 'Write Antrian' row exactly as before the tab UI
const completedRows = data => [...(data[4] || []), ...(data[5] || [])];

const SECTIONS = [
    {card: "Dalam Antrian", tables: [
        {id: "belum-verifikasi", title: "Pengajuan Belum Verifikasi", head: headData1,
            source: data => data[0], columns: [0, 1, 2, 3, 4, 5, 11, 7],
            empty: "Tidak ada pengajuan dalam antrian."},
    ]},
    {card: "Sedang Diverifikasi", tables: [
        {id: "sedang-verifikasi-bendahara", title: "Sedang Verifikasi Bendahara", head: headData2,
            source: data => (data[1] || []).filter(row => !bermasalah(row)), columns: [0, 1, 2, 3, 4, 14, 6, 12, 13, 11, 7],
            empty: "Tidak ada pengajuan yang sedang diverifikasi."},
        {id: "bermasalah", title: "Pengajuan Bermasalah", head: headData2, badge: "alert",
            source: data => (data[1] || []).filter(row => bermasalah(row) && !diperbaiki(row)),
            columns: [0, 1, 2, 3, 4, 14, 6, 12, 13, 11, 7],
            empty: "Tidak ada pengajuan bermasalah."},
        {id: "diperbaiki", title: STATUS_DIPERBAIKI, head: headData2, badge: "warn",
            source: data => (data[1] || []).filter(diperbaiki), columns: [0, 1, 2, 3, 4, 14, 6, 12, 13, 11, 7],
            empty: "Tidak ada pengajuan yang telah diperbaiki."},
        {id: "menunggu-uji-pjk", title: "Menunggu Diuji Verifikator PJK", head: headDataPjk, badge: "warn",
            source: data => data[6], columns: [0, 1, 2, 3, 4, 15, 6, 12, 13, 21, 22, 11],
            empty: "Tidak ada pengajuan yang menunggu verifikator PJK."},
    ]},
    {card: "Sudah Diverifikasi", tables: [
        {id: "sudah-verifikasi", title: "Sudah Verifikasi", head: headData2,
            source: data => data[2], columns: [0, 1, 2, 3, 4, 15, 6, 12, 13, 11, 7],
            empty: "Tidak ada pengajuan yang sudah diverifikasi."},
        {id: "ajuan-hari-ini", title: "Ajuan Hari Ini", head: headData3, excel: true,
            source: ajuanHariIni, columns: [0, 2, 3, 4, 6, 11, 7],
            empty: "Tidak ada pengajuan yang diajukan hari ini."},
    ]},
    {card: "Sudah Diajukan", monthFilter: true, tables: [
        {id: "sudah-diajukan", title: "Pengajuan yang Sudah Diajukan", head: headData4, imporSakti: true,
            source: completedRows, columns: [0, 2, 3, 4, 6, 11, 8, 9, 10, 7],
            empty: "Tidak ada pengajuan untuk periode ini."},
    ]},
];

const TAB_KEY = 'kelolaTabBendahara';
const DATE_COLUMNS = new Set([1, 5, 6, 14, 15]);
const sortType = index => DATE_COLUMNS.has(index) ? "date" : index === 4 ? "number" : "text";

function ajuanHariIni(data) {
    return data[3] || [];
}

function KelolaPengajuan(props) {
    const [data, setData] = useState([]);
    const [isLoading, setIsLoading] = useState(true);
    const [month, setMonth] = useMenuFilter("kelola-pengajuan:month", "");
    const [monthResult, setMonthResult] = useState(null);
    const [retry, setRetry] = useState(0);
    const [selectedIds, setSelectedIds] = useState(new Set());
    const [exporting, setExporting] = useState(false);
    const [exportError, setExportError] = useState("");
    const monthLoading = Boolean(month && monthResult?.month !== month);
    const monthError = monthResult?.month === month && monthResult.error;
    const [activeCard, setActiveCard] = useState(() => localStorage.getItem(TAB_KEY) || "");

    useEffect(() => {
        (async () => {
            try {
                const response = await apiClient.get('/bendahara/kelola-ajuan');
                if (response.status === 200) setData(response.data.data);
            } catch (error) {
                console.log(error)
            } finally {
                setIsLoading(false);
            }
        })();
    }, [retry])

    useEffect(() => {
        if (!month) return;
        const controller = new AbortController();

        apiClient.get('/bendahara/kelola-ajuan', {
            params: { bulan: month },
            signal: controller.signal,
        }).then(response => {
            if (!controller.signal.aborted) {
                setMonthResult({ month, rows: completedRows(response.data.data) });
            }
        }).catch(() => {
            if (!controller.signal.aborted) {
                setMonthResult({ month, rows: [], error: true });
            }
        });

        return () => controller.abort();
    }, [month, retry]);

    const sections = useMemo(() => SECTIONS.map(section => {
        const filtered = section.monthFilter && month;
        const tables = section.tables.map(table => ({
            ...table,
            head: [...table.head, adminPengubahHead],
            columns: [...table.columns, ADMIN_PENGUBAH],
            rows: filtered
                ? (monthResult?.month === month ? monthResult.rows : [])
                : table.source(data) || [],
        }));
        const badgeCount = (type) => tables
            .filter(table => table.badge === type)
            .reduce((sum, table) => sum + table.rows.length, 0);
        return {...section, tables, count: tables.reduce((sum, table) => sum + table.rows.length, 0),
            alertCount: badgeCount("alert"), warnCount: badgeCount("warn")};
    }), [data, month, monthResult]);

    // A remembered tab can be a card name from before the 7-to-4 merge
    const active = sections.find(section => section.card === activeCard) || sections[0];

    const activeLoading = active.monthFilter && month ? monthLoading : isLoading;

    const selectTab = (card) => {
        setActiveCard(card);
        localStorage.setItem(TAB_KEY, card);
    };

    const selectMonth = (value) => {
        setMonthResult(null);
        setMonth(value);
    };

    const selectForExcel = (id, checked) => {
        setExportError("");
        setSelectedIds(current => {
            const next = new Set(current);
            if (checked) next.add(id);
            else next.delete(id);
            return next;
        });
    };

    const todayIds = ajuanHariIni(data).map(row => String(row[0] ?? ""));
    const checkedIds = todayIds.filter(id => selectedIds.has(id));
    const allChecked = todayIds.length > 0 && checkedIds.length === todayIds.length;

    const selectAllForExcel = (checked) => {
        setExportError("");
        setSelectedIds(new Set(checked ? todayIds : []));
    };

    const buatExcel = async () => {
        if (!checkedIds.length || exporting) return;
        setExporting(true);
        setExportError("");
        try {
            const {data: {header, rows}} = await apiClient.post('/bendahara/kelola-ajuan/ekspor-hari-ini', {ids: checkedIds});
            await unduhExcel("Ajuan Hari Ini.xlsx", header, rows.map(row =>
                row.map(value => value == null || value === "" ? null : {value}),
            ));
        } catch (error) {
            setExportError(error.response?.data?.error || "Gagal membuat Excel. Coba lagi.");
        } finally {
            setExporting(false);
        }
    };

    const monthFilter = (
        <div className="bar-cari bar-cari-pjk kelola-month-filter">
            <div className="pjk-filter-fields kelola-month-filter-fields">
                <div className="pjk-filter-field">
                    <label htmlFor="kelola-ajuan-bulan">Bulan pengajuan</label>
                    <select id="kelola-ajuan-bulan" className="type-btn" value={month}
                        onChange={event => selectMonth(event.target.value)}>
                        <option value="">Periode bawaan</option>
                        {monthNames.slice(1).map(option => (
                            <option key={option.value} value={option.value}>{option.title}</option>
                        ))}
                    </select>
                </div>
                {month && (
                    <button className="spm-button pjk-filter-reset" type="button"
                        onClick={() => selectMonth("")}>Reset</button>
                )}
            </div>
        </div>
    );

    const monthLoadError = (
        <p className="kelola-empty" role="alert">
            Gagal memuat pengajuan.{" "}
            <button className="spm-button" type="button" onClick={() => {
                setMonthResult(null);
                setRetry(attempt => attempt + 1);
            }}>Coba lagi</button>
        </p>
    );

    return (
        <div className='kelola-container'>
            <BatasGup><CekFaDetail /></BatasGup>
            <div className='kelola-tabs' role='tablist'>
                {sections.map(section => {
                    const isActive = section.card === active.card;
                    return (
                        <button key={section.card} type='button' role='tab' aria-selected={isActive}
                            onClick={() => selectTab(section.card)}
                            className={`kelola-tab${isActive ? " kelola-tab-active" : ""}`}>
                            <span className='kelola-tab-label'>{section.card}</span>
                            <span className='kelola-tab-count'>{(section.monthFilter && month ? monthLoading || monthError : isLoading) ? "-" : section.count}</span>
                            {!isLoading && section.alertCount > 0 &&
                                <span className='kelola-tab-count kelola-tab-count-alert'>{section.alertCount}</span>}
                            {!isLoading && section.warnCount > 0 &&
                                <span className='kelola-tab-count kelola-tab-count-warn'>{section.warnCount}</span>}
                        </button>
                    );
                })}
            </div>
            {active.tables.map(table => (
                <WideTableCard key={table.id} title={table.title} tableHead={table.head} zoomId={`kelola-pengajuan:${table.id}`}
                    tableKey={active.monthFilter ? month : undefined}
                    actions={(table.excel || table.imporSakti) && (
                        <>
                            {table.excel && (
                                <button className="spm-button kelola-excel-button" type="button" disabled={!checkedIds.length || exporting}
                                    onClick={buatExcel}>{exporting ? "Membuat Excel…" : "Buat excel"}</button>
                            )}
                            {table.imporSakti && <ImporSakti onSaved={() => setRetry(attempt => attempt + 1)} />}
                        </>
                    )}
                    toolbar={active.monthFilter ? monthFilter : table.excel && exportError && (
                        <p className="kelola-empty" role="alert">{exportError}</p>
                    )}
                    rowSelection={table.excel ? {
                        ids: selectedIds, onChange: selectForExcel, disabled: exporting,
                        allChecked, partlyChecked: checkedIds.length > 0 && !allChecked, onChangeAll: selectAllForExcel,
                    } : undefined}
                    tableContent={table.rows.map(row => table.columns.map(index => row[index]))}
                    sortTypes={table.columns.map(sortType)}
                    fullContent={table.rows} loading={activeLoading}
                    emptyContent={!activeLoading && table.rows.length === 0
                        ? (active.monthFilter && monthError ? monthLoadError : <p className="kelola-empty">{table.empty}</p>)
                        : undefined}
                    changeComponent={props.changeComponent}/>
            ))}
        </div>
    )
}

KelolaPengajuan.propTypes = {
    changeComponent: PropTypes.func.isRequired,
};

export default KelolaPengajuan;
