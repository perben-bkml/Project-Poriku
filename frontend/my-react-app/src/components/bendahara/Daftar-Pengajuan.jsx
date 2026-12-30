import {useState, useEffect, useContext, useMemo, useCallback, useRef} from "react";
import useMenuFilter from "../../lib/useMenuFilter.js";
import apiClient from "../../lib/apiClient";
import { getSelectedYear } from "../../lib/selectedYear.js";
// Import components
import Popup, { PopupAlert } from "../../ui/Popup.jsx";
import { TableDaftarPengajuan } from "../../ui/tables.jsx";
import CekSisaGup from "./Cek-Sisa-Gup.jsx";
import DaftarDrppPdf from "./Daftar-Drpp-PDF.jsx";
import { rowsPerPageOptions, monthNames, jenisPengajuan, subjenisPengajuan, formatJenisPengajuan, statusSudahVerifikasi, statusSudahMaju, statusSudahMajuVerif, OK_CATATAN, pjkRepairStatusLabel, PJK_OVERDUE_STATUS } from "./head-data.js";
import { userSatkerNames } from "../verifikasi/head-data.js";
import { AuthContext } from "../../lib/AuthContext";
import PropTypes from "prop-types";
import { Alert, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, Stack, Typography } from "@mui/material";

const POLL_INTERVAL_MS = 2000;
const POLL_LIMIT = 15;
const ALERT_MS = 3000;
const TAB_KEY = 'daftarTabBendahara';
const drppReceiptKey = (year, noAntri, fileId) => JSON.stringify([year, String(noAntri).trim(), fileId]);

// Past these statuses the row is out of the bendahara's hands: it may be viewed but no
// longer edited or deleted. The split follows the flow, not the tab - GUP KKP runs the
// verifikasi flow and locks with LS even though it is listed under GUP/PTUP.
const LOCKED_STATUS = {
    gup: ["Sudah Diterbitkan DRPP", ...statusSudahMaju],
    verif: [...statusSudahVerifikasi, ...statusSudahMajuVerif],
};
const statusKey = (value) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// The columns between Tgl. Diproses and Status differ per tab: the verifikasi sheet has no
// DRPP column at all, so an LS row can only ever show a blank there.
const EXTRA_COLUMNS = {
    gup: [
        { label: "Tgl. Diproses", field: "tglProses" },
        { label: "DRPP", field: "drpp" },
        { label: "SPM", field: "spm" },
    ],
    ls: [
        { label: "Substansi", field: "substansi", text: true },
        { label: "Kelengkapan", field: "kelengkapan", text: true },
        { label: "SPP", field: "spp" },
    ],
    "perbaikan-pjk": [],
};

const CORRECTION_COLUMNS = [
    { label: "Jenis", field: "jenis" },
    { label: "Nominal", field: "nominal", numeric: true },
    { label: "Substansi", field: "substansi" },
    { label: "Kelengkapan", field: "kelengkapan" },
    { label: "DRPP", field: "drpp" },
    { label: "SPP", field: "spp" },
    { label: "SPM", field: "spm" },
    { label: "Deadline Perbaikan", field: "deadlinePerbaikan" },
    { label: "Status Perbaikan", field: "statusPerbaikan" },
];

// The verifikasi sheet has no Ketersediaan Anggaran column, so it is blank on every LS row
const HIDDEN_DETAIL = { gup: [], ls: ["anggaran"] };

// Only an admin sees more than one satker, so the column is only informative there
const UNIT_KERJA_COLUMN = [{ label: "Unit Kerja", field: "unitKerja" }];
const NO_COLUMN = [];

// kategori is resolved server-side so the split counts every row, not just this page
const TABS = [
    { kategori: "gup", label: "GUP/PTUP" },
    { kategori: "ls", label: "LS (Langsung)" },
    { kategori: "perbaikan-pjk", label: "Perlu Perbaikan PJK", countField: "jumlahPerluPerbaikanPjk" },
    { kategori: "pajak-bermasalah", label: "Pajak Bermasalah", countField: "jumlahPajakBermasalah" },
];

// Canonical 'Write Antrian' indices. 20+ are appended server-side past ANTRIAN_ROW_WIDTH,
// so every index below keeps its meaning on both antrian sheets.
function toTableRow(data, pending, lastPage, readOnly) {
    // Lampiran (19) is the Bupot on a GUP/PTUP row and the PJK on every other jenis, whose
    // PJK index the server just copies from it. Same split Buat-Pengajuan.jsx makes.
    const isGup = data[20] === "gup";
    const hasPjkCorrection = [data[25], data[26]].some(verdict => statusKey(verdict) === statusKey(OK_CATATAN));
    const bendaharaApproved = !isGup || [data[12], data[13]].every(verdict => statusKey(verdict) === "ok");
    const pjkCorrectionOnly = hasPjkCorrection && bendaharaApproved;
    const statusLocked = LOCKED_STATUS[isGup ? "gup" : "verif"].some(status => statusKey(status) === statusKey(data[7]));
    // GUP KKP is listed in the GUP tab, but its values come from Write Antrian Verif
    const isGupKkp = data[20] === "verif" && String(data[3] ?? "").trim().toUpperCase() === "GUP KKP";
    return {
        key: `${data[20]}-${data[0]}`,
        id: data[0],
        jenis: formatJenisPengajuan(data[3], data[28]).toUpperCase(),
        nominal: data[4],
        tglAjuan: data[1],
        unitKerja: data[11],
        tglProses: isGupKkp ? data[14] : data[6],
        drpp: isGupKkp ? "" : data[8],
        drppFiles: data[34] || [],
        status: data[7],
        spp: data[9],
        spm: isGupKkp ? data[9] : data[10],
        pajak: data[12],
        anggaran: data[13],
        mulaiVerif: data[14],
        selesaiVerif: data[15],
        catatan: data[16],
        substansi: data[25],
        kelengkapan: data[26],
        deadlinePerbaikan: data[31],
        statusPerbaikan: data[32] === true ? PJK_OVERDUE_STATUS : pjkRepairStatusLabel(data[30]),
        masalahPajakDrpp: data[33] || [],
        isGup,
        bupot: isGup ? data[19] : "",
        pjk: data[21] || (isGup ? "" : data[19]),
        pjkCatatan: data[22],
        hasilVerif: data[23],
        hasilVerifPending: pending.has(String(data[24])),
        // OK Catatan keeps the row editable. Bendahara's verdicts determine the edit mode for GUP/PTUP.
        locked: readOnly || (statusLocked && !hasPjkCorrection),
        deleteLocked: readOnly || statusLocked || hasPjkCorrection,
        // Shape Bendahara-Page's handleInvisibleComponent destructures
        passData: {
            lastPage, keyword: data[0], antriNum: data[0], antriName: data[2], antriType: data[3],
            antriSum: data[4], antriDate: data[5], createDate: data[1], accDate: data[6],
            status: data[7], fileLink: data[19], flow: data[20], pjkLink: data[21],
            spp: data[9], catatan: data[16], pjkCatatan: data[22], subjenis: data[28] || "",
            editMode: pjkCorrectionOnly ? "pjk-correction" : "", correctionLink: data[29] || "",
        },
    };
}

function DaftarPengajuan(props){
    //Context
    const { user } = useContext(AuthContext)
    const isAdmin = user.role !== "user";
    const year = getSelectedYear();

    // States
    const [antrianData, setAntrianData] = useState([]);
    const [pending, setPending] = useState(new Set());
    const [currentPage, setCurrentPage] = useState(props.userPagination || 1);
    const [rowsPerPage, setRowsPerPage] = useMenuFilter("daftar-pengajuan:rowsPerPage", rowsPerPageOptions[0]);
    const [totalPages, setTotalPages] = useState(0);
    const [issueCounts, setIssueCounts] = useState({});
    const [drppSummary, setDrppSummary] = useState(null);
    const [showDrppList, setShowDrppList] = useState(false);
    const [drppPreview, setDrppPreview] = useState(null);
    const [openedDrpp, setOpenedDrpp] = useState(new Set());
    const [pajakDetailKey, setPajakDetailKey] = useState(null);
    const [filterSelect, setFilterSelect] = useMenuFilter("daftar-pengajuan:filterSelect", "")
    const [cariInput, setCariInput] = useMenuFilter("daftar-pengajuan:cariInput", "")
    const [cariNomor, setCariNomor] = useMenuFilter("daftar-pengajuan:cariNomor", "")
    const [unitKerja, setUnitKerja] = useMenuFilter("daftar-pengajuan:unitKerja", "")
    const [jenis, setJenis] = useMenuFilter("daftar-pengajuan:jenis", "");
    const [subjenis, setSubjenis] = useMenuFilter("daftar-pengajuan:subjenis", "");
    const [datePrefix, setDatePrefix] = useMenuFilter("daftar-pengajuan:datePrefix", "");
    const [sort, setSort] = useMenuFilter("daftar-pengajuan:sort", null);
    const [kategori, setKategori] = useState(() => {
        const saved = localStorage.getItem(TAB_KEY);
        return TABS.some(tab => tab.kategori === saved) ? saved : TABS[0].kategori;
    });
    const [isDelPopup, setIsDelPopup] = useState(false);
    const [delData, setDelData] = useState({});
    const [isLoading, setIsLoading] = useState(false);
    const [isAlert, setIsAlert] = useState(false);
    const [alertMessage, setAlertMessage] = useState({ message: "", severity: "" });
    const alertTimer = useRef(null);
    const listRequest = useRef(null);
    // Lives as long as the screen does, so it cannot go stale across a menu switch
    const cacheRef = useRef(new Map());

    const showAlert = useCallback((message, severity) => {
        setAlertMessage({ message, severity });
        setIsAlert(true);
        clearTimeout(alertTimer.current);
        alertTimer.current = setTimeout(() => setIsAlert(false), ALERT_MS);
    }, []);
    useEffect(() => () => clearTimeout(alertTimer.current), []);

    // Early pagination leftof
    useEffect(() => {
        if (props.alertMessage) showAlert(props.alertMessage, "success");
    }, [props.userPagination, props.alertMessage, showAlert]);

    // Admins see every satker, so only they have anything to narrow. A "user" is already
    // pinned to its own unit kerja by the route.
    const bisaFilterUnit = String(user?.role ?? "").includes("admin");
    const isPajakTab = kategori === "pajak-bermasalah";
    const jenisOptions = jenisPengajuan.filter(item => {
        if (isPajakTab) return ["gup", "ptup"].includes(item.value);
        return kategori === "perbaikan-pjk" || (item.value.startsWith("ls-") ? "ls" : "gup") === kategori;
    });
    const subjenisOptions = subjenisPengajuan[jenis] || [];

    function cariSubmit(event) {
        event.preventDefault();
        setCurrentPage(1);
        setCariNomor(cariInput.trim());
    }

    function gantiUnitKerja(nilai) {
        setCurrentPage(1);
        setUnitKerja(nilai);
    }

    function hapusCari() {
        setCurrentPage(1);
        setCariInput("");
        setCariNomor("");
        setUnitKerja("");
        setJenis("");
        setSubjenis("");
    }

    const applyResult = useCallback((result) => {
        setAntrianData(result.data);
        setPending(new Set(result.pending));
        setTotalPages(result.totalPages);
        setIssueCounts(result.issueCounts ?? {});
        setDrppSummary(result.drpp ?? null);
    }, []);

    // One loader for both sources: a date filter has to survive a page or rows-per-page
    // change, so the endpoint is picked here rather than at the input.
    // quiet skips the blank-and-spinner, for refreshes that only resync a list already on screen.
    // Cached pages render immediately while the current request revalidates them.
    const fetchAntrianData = useCallback(async (page, { quiet = false, signal } = {}) => {
        if (signal?.aborted) return;
        const key = JSON.stringify([year, kategori, page, rowsPerPage, datePrefix, cariNomor, unitKerja, jenis, subjenis, sort]);
        // A quiet refresh only ever follows a change, and a delete shifts rows across pages
        if (quiet) cacheRef.current.clear();
        const cached = quiet ? null : cacheRef.current.get(key);
        if (cached) {
            applyResult(cached);
        } else if (!quiet) {
            setAntrianData([]);
            setIsLoading(true);
        }

        const params = { page, limit: rowsPerPage, username: user.name, kategori, cariNomor, unitKerja, jenis, subjenis,
            pajakDrpp: true, drppPdf: true };
        if (sort) {
            params.sortBy = sort.column;
            params.sortDir = sort.direction;
        }
        try {
            const { data } = datePrefix
                ? await apiClient.get('/bendahara/filter-date', { params: { ...params, datePrefix }, signal })
                : await apiClient.get('/bendahara/antrian', { params, signal });
            if (signal?.aborted) return;
            const result = {
                data: data.data || [],
                pending: (data.pending || []).map(String),
                // The filter route counts pages itself; the plain list reports total rows
                totalPages: data.totalPages ?? Math.ceil((data.realAllAntrianRows || 0) / rowsPerPage),
                drpp: data.drpp,
                issueCounts: {
                    jumlahPerluPerbaikanPjk: data.jumlahPerluPerbaikanPjk,
                    jumlahPajakBermasalah: data.jumlahPajakBermasalah,
                },
            };
            cacheRef.current.set(key, result);
            applyResult(result);
        } catch (error) {
            if (signal?.aborted) return;
            cacheRef.current.delete(key);
            // 404 on the filter route means nothing matched that date, not a failed request
            const notFound = error.response?.status === 404;
            if (notFound) {
                applyResult({ data: [], pending: [], totalPages: 0 });
                if (!quiet) showAlert("Data tidak ditemukan.", "error");
            } else {
                console.error("Error fetching data.", error);
                // A failed revalidation leaves the cached rows up rather than blanking a working view
                if (!cached) {
                    applyResult({ data: [], pending: [], totalPages: 0 });
                    if (!quiet) showAlert("Gagal memuat data. Silakan coba lagi.", "error");
                }
            }
        } finally {
            if (!signal?.aborted) setIsLoading(false);
        }
    }, [year, datePrefix, rowsPerPage, kategori, user.name, cariNomor, unitKerja, jenis, subjenis, sort, showAlert, applyResult]);

    useEffect(() => {
        const controller = new AbortController();
        listRequest.current = controller;
        fetchAntrianData(currentPage, { signal: controller.signal });
        return () => controller.abort();
    }, [currentPage, fetchAntrianData]);

    useEffect(() => {
        if (!pending.size) return;
        let attempts = 0;
        const controller = new AbortController();
        const timer = setInterval(async () => {
            if (++attempts > POLL_LIMIT) return clearInterval(timer);
            try {
                const { data } = await apiClient.get('/verifikasi/hasil-verif/pending');
                const stillPending = new Set((data.pending || []).map(String));
                if (!controller.signal.aborted && [...pending].some(id => !stillPending.has(id))) {
                    fetchAntrianData(currentPage, { quiet: true, signal: controller.signal });
                }
            } catch { /* keep waiting */ }
        }, POLL_INTERVAL_MS);
        return () => {
            clearInterval(timer);
            controller.abort();
        };
    }, [pending, currentPage, fetchAntrianData]);

    const rows = useMemo(() => antrianData.map(data => {
        const row = toTableRow(data, pending, currentPage, isAdmin);
        row.drppFiles = row.drppFiles.map(file => openedDrpp.has(drppReceiptKey(year, row.id, file.fileId))
            ? {...file, status: "opened"} : file);
        return row;
    }), [antrianData, pending, currentPage, isAdmin, year, openedDrpp]);
    const newDrppGroups = useMemo(() => (drppSummary?.groups || []).map(group => ({...group,
        entries: group.entries.filter(file => !openedDrpp.has(drppReceiptKey(year, group.noAntri, file.fileId))),
    })).filter(group => group.entries.length), [drppSummary, openedDrpp, year]);
    const openDrppPreview = useCallback((noAntri, file) => {
        setDrppPreview({...file, noAntri: String(noAntri).trim(), year});
    }, [year]);
    const markDrppOpened = useCallback(file => {
        setOpenedDrpp(opened => new Set(opened).add(drppReceiptKey(file.year, file.noAntri, file.fileId)));
    }, []);
    const pajakDetail = rows.find(row => row.key === pajakDetailKey && row.masalahPajakDrpp.length > 0);
    const openPajakDetail = useCallback(row => setPajakDetailKey(row.key), []);
    const closePajakDetail = () => setPajakDetailKey(null);

    // Handling Pagination Change
    const handlePaginationChange = useCallback((event, value) => setCurrentPage(value), []);

    const changeSort = useCallback(column => {
        setSort(current => {
            if (current?.column !== column) return {column, direction: "asc"};
            return current.direction === "asc" ? {column, direction: "desc"} : null;
        });
        setCurrentPage(1);
    }, [setSort]);

    const selectTab = useCallback((value) => {
        setPajakDetailKey(null);
        if (value !== kategori) setSort(null);
        setKategori(value);
        setJenis("");
        setSubjenis("");
        localStorage.setItem(TAB_KEY, value);
        setCurrentPage(1);
    }, [kategori, setJenis, setSort, setSubjenis]);

    const handleRowsPerPageChange = useCallback((value) => {
        setRowsPerPage(value);
        setCurrentPage(1); // the page count changes underneath, so an old page number is meaningless
    }, [setRowsPerPage]);

    const { invisible } = props;
    const openDetail = useCallback((row) => invisible("detail-pengajuan", row.passData)(), [invisible]);
    const openEdit = useCallback((row) => invisible("edit-pengajuan", row.passData)(), [invisible]);

    // Handle delete button Popup
    const askDelete = useCallback((row) => {
        setDelData(row.passData);
        setIsDelPopup(true);
    }, []);
    const closeDelPopup = useCallback(() => setIsDelPopup(false), []);

    // Handle delete daftar-pengajuan
    async function handleDelPengajuan(){
        // Closing delete popup
        setIsDelPopup(false);
        const removed = delData;
        const signal = listRequest.current?.signal;

        // Drop the row on the spot so the list reacts immediately, then let the request and
        // the resync happen behind it. Blanking the whole list and waiting made a delete feel
        // like a page load.
        setAntrianData(prev => prev.filter(row =>
            !(String(row[0]) === String(removed.keyword) && row[20] === removed.flow)
        ));

        // Send data to backend to be deleted
        try {
            // Ids are numbered per sheet, so the flow has to say which sheet to delete from
            const response = await apiClient.delete('/bendahara/delete-ajuan', { params: { tableKeyword: removed.keyword, flow: removed.flow } })
            if (response.status === 200){
                // The rows go even if their Drive files did not - do not call that a clean success
                response.data?.warning
                    ? showAlert(response.data.message, "warning")
                    : showAlert("Pengajuan berhasil dihapus.", "success");
            }
            fetchAntrianData(currentPage, { quiet: true, signal });
        } catch (error) {
            console.log("Failed to send data.", error)
            showAlert("Pengajuan gagal dihapus.", "error");
            fetchAntrianData(currentPage, { quiet: true, signal }); // puts the row back
        }
    }

    // Handling Filters
    function handleFilterChange(event) {
        const option = event.target.value;
        setFilterSelect(option);
        setDatePrefix(""); // a prefix from the other mode would outlive the input that made it
        setCurrentPage(option === "" ? (props.userPagination || 1) : 1);
    }

    function handleFilterInputChange(event) {
        setDatePrefix(event.target.value);
        setCurrentPage(1);
    }

    // The spreadsheet is scoped to one year, so the month alone gives the YYYY-MM prefix the
    // route matches on. Read from the key apiClient sends, or filter and fetch disagree.
    function handleFilterMonthChange(event) {
        const month = event.target.value;
        const year = getSelectedYear();
        setDatePrefix(month ? `${year}-${month}` : "");
        setCurrentPage(1);
    }

    return (
        <>
        <CekSisaGup />
        <div className="pengajuan pengajuan-daftar bg-card">
        {isAlert && <PopupAlert isAlert={isAlert} severity={alertMessage.severity} message={alertMessage.message} />}
            <div className="pengajuan-filter">
                <div className="bar-cari daftar-date-filter" role="group" aria-label="Filter tanggal pengajuan">
                    <label htmlFor="daftar-filter-mode">Filter dengan</label>
                    <select id="daftar-filter-mode" className="type-btn" value={filterSelect}
                            onChange={handleFilterChange}>
                        <option value="">Semua Tanggal</option>
                        <option value="month">Bulan</option>
                        <option value="date">Tanggal</option>
                    </select>
                    {filterSelect && <label htmlFor="daftar-filter-date">Opsi Filter</label>}
                    {filterSelect === "month" &&
                        <select id="daftar-filter-date" className="type-btn" value={datePrefix.slice(5)}
                                onChange={handleFilterMonthChange}>
                            <option value="">Semua Bulan</option>
                            {monthNames.slice(1).map(month =>
                                <option key={month.value} value={month.value}>{month.title}</option>)}
                        </select>}
                    {filterSelect === "date" &&
                        <input id="daftar-filter-date" className="type-btn" type="date" value={datePrefix}
                               onChange={handleFilterInputChange} />}
                </div>
                <form className="bar-cari" onSubmit={cariSubmit}>
                    <label htmlFor="cari-nomor">
                        Cari {kategori === "perbaikan-pjk" ? "Nomor SPM / SPP" : kategori === "gup" || isPajakTab ? "Nomor SPM" : "Nomor SPP"}
                    </label>
                    <input id="cari-nomor" className="type-btn bar-cari-nomor" type="text" inputMode="numeric"
                           value={cariInput} placeholder={kategori === "gup" || isPajakTab ? "mis. 00123" : "mis. 00041"}
                           onChange={event => setCariInput(event.target.value)} />
                    {bisaFilterUnit &&
                        <>
                            <label htmlFor="filter-unit" style={{paddingLeft: "15px"}}>Unit Kerja</label>
                            <select id="filter-unit" className="type-btn" value={unitKerja}
                                    onChange={event => gantiUnitKerja(event.target.value)}>
                                <option value="">Semua Unit Kerja</option>
                                {userSatkerNames.slice(1).map(item => (
                                    <option key={item.value} value={item.title}>{item.title}</option>
                                ))}
                            </select>
                        </>}
                    <label htmlFor="filter-jenis" style={{paddingLeft: "20px"}}>Jenis</label>
                    <select id="filter-jenis" className="type-btn" value={jenis}
                            onChange={event => { setCurrentPage(1); setJenis(event.target.value); setSubjenis(""); }}>
                        <option value="">Semua Jenis</option>
                        {jenisOptions.map(item => (
                            <option key={item.value} value={item.value}>{item.label}</option>
                        ))}
                    </select>
                    {subjenisOptions.length > 0 && <>
                        <label htmlFor="filter-subjenis">Subjenis</label>
                        <select id="filter-subjenis" className="type-btn" value={subjenis}
                                onChange={event => { setCurrentPage(1); setSubjenis(event.target.value); }}>
                            <option value="">Semua Subjenis</option>
                            {subjenisOptions.map(option => <option key={option} value={option}>{option}</option>)}
                        </select>
                    </>}
                    <button className="spm-button" type="submit">Cari</button>
                    {(cariNomor || unitKerja || jenis || subjenis) &&
                        <button className="spm-button" type="button" onClick={hapusCari}>Reset</button>}
                </form>
            </div>
            <div>
            {drppSummary?.unavailable && <Alert severity="warning" sx={{ mb: 2 }}>
                Status PDF DRPP belum dapat dimuat. PDF yang tersedia tetap bisa dibuka.
            </Alert>}
            {newDrppGroups.length > 0 && <Alert severity="info" sx={{ mb: 2 }} action={
                <Button color="inherit" size="small" onClick={() => setShowDrppList(true)}>Lihat DRPP baru</Button>
            }>
                <strong>{newDrppGroups.length} pengajuan memiliki PDF DRPP baru</strong>
                <div>No. Antri {newDrppGroups.slice(0, 3).map(group => group.noAntri).join(", ")}
                    {newDrppGroups.length > 3 && ` dan ${newDrppGroups.length - 3} lainnya`}</div>
            </Alert>}
            <div className="dp-tabs" role="tablist">
                {TABS.map(tab => {
                    const isActive = tab.kategori === kategori;
                    const newDrppCount = tab.kategori === "gup" ? newDrppGroups.length : 0;
                    const count = issueCounts[tab.countField];
                    return (
                        <button key={tab.kategori} type="button" role="tab" aria-selected={isActive}
                            onClick={() => selectTab(tab.kategori)}
                            className={`kelola-tab${isActive ? " kelola-tab-active" : ""}${count > 0 ? " kelola-tab-alert" : ""}`}>
                            <span className="kelola-tab-label">{tab.label}</span>
                            {tab.countField && <span className="kelola-tab-count">{count ?? "-"}</span>}
                            {newDrppCount > 0 && <span className="kelola-tab-count"
                                aria-label={`${newDrppCount} pengajuan dengan PDF DRPP baru`}>{newDrppCount}</span>}
                        </button>
                    );
                })}
            </div>
            <TableDaftarPengajuan
                key={`${kategori}|${isAdmin}`}
                rows={rows}
                sort={sort}
                onSort={changeSort}
                summaryColumns={kategori === "perbaikan-pjk" ? CORRECTION_COLUMNS : undefined}
                jenisColumns={isAdmin ? UNIT_KERJA_COLUMN : NO_COLUMN}
                extraColumns={EXTRA_COLUMNS[isPajakTab ? "gup" : kategori]}
                hiddenDetail={HIDDEN_DETAIL[kategori]}
                loading={isLoading}
                page={currentPage}
                totalPages={totalPages}
                rowsPerPage={rowsPerPage}
                rowsPerPageOptions={rowsPerPageOptions}
                onPageChange={handlePaginationChange}
                onRowsPerPageChange={handleRowsPerPageChange}
                onView={openDetail}
                onViewPajak={openPajakDetail}
                onViewDrpp={openDrppPreview}
                emptyMessage={isPajakTab ? "Tidak ada pengajuan dengan masalah pajak untuk filter ini." : undefined}
                onEdit={openEdit}
                onDelete={askDelete}
            />
            </div>
            <Dialog open={showDrppList && !drppPreview} onClose={() => setShowDrppList(false)} fullWidth maxWidth="sm"
                    aria-labelledby="daftar-drpp-list-title">
                <DialogTitle id="daftar-drpp-list-title">PDF DRPP baru</DialogTitle>
                <DialogContent dividers>
                    <Stack spacing={2} divider={<Divider flexItem />}>
                        {!newDrppGroups.length && <Typography>Tidak ada PDF DRPP baru.</Typography>}
                        {newDrppGroups.map(group => (
                            <div key={group.noAntri}>
                                <Typography component="h3" fontWeight={700}>No. Antri {group.noAntri}</Typography>
                                <Stack direction="row" useFlexGap flexWrap="wrap">
                                    {group.entries.map((file, index) => (
                                        <Button key={`${file.fileId}-${index}`} size="small"
                                            onClick={() => openDrppPreview(group.noAntri, file)}>Lihat DRPP {file.number}</Button>
                                    ))}
                                </Stack>
                            </div>
                        ))}
                    </Stack>
                </DialogContent>
                <DialogActions><Button onClick={() => setShowDrppList(false)}>Tutup</Button></DialogActions>
            </Dialog>
            {drppPreview && <DaftarDrppPdf file={drppPreview} trackOpened={!isAdmin} onOpened={markDrppOpened}
                onClose={() => setDrppPreview(null)} />}
            <Dialog open={Boolean(pajakDetail)} onClose={closePajakDetail} fullWidth maxWidth="sm"
                    aria-labelledby="daftar-masalah-pajak-title">
                <DialogTitle id="daftar-masalah-pajak-title">Masalah Pajak Pengajuan {pajakDetail?.id}</DialogTitle>
                <DialogContent dividers>
                    <Stack spacing={2} divider={<Divider flexItem />}>
                        {pajakDetail?.masalahPajakDrpp.map((issue, index) => (
                            <div key={`${issue.no}-${issue.drpp}-${index}`}>
                                <Typography component="h3" variant="subtitle1" fontWeight={700}>
                                    {issue.drpp ? `DRPP ${issue.drpp}` : `Baris Monitoring DRPP ${issue.no}`}
                                </Typography>
                                <Typography variant="body2">Pungut Pajak · {issue.pungutan || "—"}</Typography>
                                <Typography variant="body2">Setor Pajak · {issue.setoran || "—"}</Typography>
                                <Typography variant="body2" fontWeight={700} sx={{ mt: 1 }}>Catatan Pemeriksaan</Typography>
                                <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                                    {issue.catatan || "Catatan pemeriksaan belum tersedia."}
                                </Typography>
                            </div>
                        ))}
                    </Stack>
                </DialogContent>
                <DialogActions><Button onClick={closePajakDetail}>Tutup</Button></DialogActions>
            </Dialog>
            {isDelPopup && <Popup type="delete" whenCancel={closeDelPopup} whenDel={handleDelPengajuan}/>}
        </div>
        </>
    )
}

//Proptypes
DaftarPengajuan.propTypes = {
    alertMessage: PropTypes.string,
    invisible: PropTypes.func,
    userPagination: PropTypes.number,
};

export default DaftarPengajuan;
