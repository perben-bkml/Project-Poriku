import {useContext, useEffect, useLayoutEffect, useMemo, useRef, useState} from 'react';
import PropTypes from 'prop-types';
import apiClient from "../../lib/apiClient";
import {BackgroundTaskContext} from "../../lib/BackgroundTasks";
import {sortTableRows} from "../../lib/tableSort.js";
//Import Components
import {monthNames, pembayaranBpHeadData, rowsPerPageOptions} from "./head-data.js";
//Import Table
import {TablePembayaranBp} from "../../ui/tables.jsx";
import PembayaranBpForm from "./Pembayaran-Bp-Form.jsx";
import {SubmitButton} from "../../ui/buttons.jsx";
import Popup, {PopupAlert} from "../../ui/Popup.jsx";
//Other
import debounce from 'lodash.debounce';

const EMPTY_OPTIONS = {unitKerja: [], jenis: [], statusBayar: [], statusPajak: []};
const EMPTY_FILTER = {unitKerja: "", jenis: "", statusBayar: "", statusPajak: "", berkas: ""};
const PAGE_SIZE_OPTIONS = [...rowsPerPageOptions, 50, 100];
const JAKARTA_MONTH = new Intl.DateTimeFormat("en", {timeZone: "Asia/Jakarta", month: "2-digit"});
// Fixed, unlike the other filters: these are conditions, not values read off the sheet
const BERKAS_FILTER = [
    {value: "", label: "Semua"},
    {value: "buktiBayar", label: "Bukti Bayar belum ada"},
    {value: "buktiBayarDepositPajak", label: "Deposit Pajak belum ada"},
    {value: "any", label: "Ada yang belum"},
];
// One entry per select. A field without its own list takes the server's, which is keyed
// by the same name, so adding a filter here is enough to wire it up.
const FILTER_FIELDS = [
    {name: "unitKerja", label: "Unit Kerja"},
    {name: "jenis", label: "Jenis"},
    {name: "statusBayar", label: "Status Bayar"},
    {name: "statusPajak", label: "Status Pajak"},
    {name: "berkas", label: "Berkas", options: BERKAS_FILTER},
];

export default function PembayaranBp(props) {

    //State
    const [tableData, setTableData] = useState([]);
    const [options, setOptions] = useState(EMPTY_OPTIONS);
    const filterSizer = useRef(null);
    const [filterWidth, setFilterWidth] = useState(null);
    const filterLabels = useMemo(() => [...new Set([
        ...monthNames.map(month => month.title || "Semua Bulan"),
        ...FILTER_FIELDS.flatMap(field => (field.options ?? options[field.name]).map(option => option.label)),
    ])], [options]);

    useLayoutEffect(() => {
        const sizer = filterSizer.current;
        // Measure a native select so the shared width includes its font, padding and arrow.
        const measure = () => setFilterWidth(Math.ceil(sizer.getBoundingClientRect().width));
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(sizer);
        return () => observer.disconnect();
    }, []);
    const [isLoading, setIsLoading] = useState(true);
    const [currentPage, setCurrentPage] = useState(1);
    const [sort, setSort] = useState(null);
    const [rowsPerPage, setRowsPerPage] = useState(() => {
        const saved = localStorage.getItem('pembayaran-bp-rows');
        return saved ? parseInt(saved, 10) : 10;
    });
    const [bulan, setBulan] = useState(() => JAKARTA_MONTH.format(new Date()));
    const [filterSelect, setFilterSelect] = useState(() => {
        const saved = localStorage.getItem('pembayaran-bp-filter');
        // Spread over the defaults: a filter saved before this key existed lacks it
        return saved ? {...EMPTY_FILTER, ...JSON.parse(saved)} : EMPTY_FILTER;
    });
    const [adaBerkasKurang, setAdaBerkasKurang] = useState(false);
    const [cariInput, setCariInput] = useState(() => localStorage.getItem('pembayaran-bp-cari') || "");
    // null = closed, {mode, record} = open
    const [panel, setPanel] = useState(null);
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [actionAlert, setActionAlert] = useState(null);
    const {lastCompleted} = useContext(BackgroundTaskContext);
    const seenTaskId = useRef(lastCompleted?.id);
    const [cari, setCari] = useState(() => localStorage.getItem('pembayaran-bp-cari') || "");
    const [refreshVersion, setRefreshVersion] = useState(0);
    const [loadError, setLoadError] = useState("");
    const params = useMemo(() => ({...filterSelect, limit: "all", bulan, cari}), [bulan, cari, filterSelect]);
    const loadedParams = useRef(null);

    useEffect(() => {
        const controller = new AbortController();
        if (loadedParams.current !== params) {
            setIsLoading(true);
            setTableData([]);
            setAdaBerkasKurang(false);
        }
        setLoadError("");
        (async () => {
            try {
                const {data} = await apiClient.get('/bendahara/pembayaran-bp', {params: {...params}, signal: controller.signal});
                if (controller.signal.aborted) return;
                loadedParams.current = params;
                setTableData(data.data);
                setOptions(data.options || EMPTY_OPTIONS);
                setAdaBerkasKurang(Boolean(data.adaBerkasKurang));
            } catch (error) {
                if (!controller.signal.aborted) {
                    setLoadError(error.response?.data?.message || "Gagal memuat data Pembayaran BP.");
                }
            } finally {
                if (!controller.signal.aborted) setIsLoading(false);
            }
        })();
        return () => controller.abort();
    }, [params, refreshVersion]);

    // a background save may have landed a row this table should show
    useEffect(() => {
        if (lastCompleted?.tag === "pembayaran-bp" && lastCompleted.status === "done"
            && seenTaskId.current !== lastCompleted.id) {
            seenTaskId.current = lastCompleted.id;
            setRefreshVersion(version => version + 1);
        }
    }, [lastCompleted]);

    const sortedRows = useMemo(() => {
        if (!sort) return tableData;
        const readValue = row => row[sort.column]?.nama ?? row[sort.column];
        return sortTableRows(tableData.map(row => ({row})), readValue, sort.type, sort.direction).map(({row}) => row);
    }, [sort, tableData]);
    const totalPages = Math.max(1, Math.ceil(sortedRows.length / rowsPerPage));
    const page = Math.min(currentPage, totalPages);
    const pageRows = useMemo(() => {
        const start = (page - 1) * rowsPerPage;
        return sortedRows.slice(start, start + rowsPerPage);
    }, [page, rowsPerPage, sortedRows]);

    function handleSortChange(column, type) {
        setSort(current => {
            if (current?.column !== column) return {column, type, direction: "asc"};
            return current.direction === "asc" ? {column, type, direction: "desc"} : null;
        });
        setCurrentPage(1);
    }

    function showActionAlert(severity, message) {
        setActionAlert({severity, message});
        setTimeout(() => setActionAlert(null), 5000);
    }

    async function handleDeleteRow() {
        const row = deleteTarget;
        setDeleteTarget(null);
        try {
            const response = await apiClient.delete('/bendahara/pembayaran-bp', {
                // re-checked server side, so a shifted row is refused
                params: {rowNumber: row.rowNumber, expectedNo: row.no, expectedNomorSpm: row.nomorSpm},
            });
            showActionAlert("success", response.data?.message || "Data Berhasil Dihapus");
            setRefreshVersion(version => version + 1);
        } catch (error) {
            console.error("Gagal menghapus data Pembayaran BP.", error);
            showActionAlert("error", error.response?.data?.message || "Penghapusan Gagal, Coba Lagi");
        }
    }

    // Keep the page in range when filters shrink the result set
    useEffect(() => {
        if (currentPage > totalPages) setCurrentPage(totalPages);
    }, [totalPages, currentPage]);

    //Handle Pagination
    function handlePaginationChange(event, value) {
        if (value >= 1 && value <= totalPages) {
            setCurrentPage(value);
        }
    }

    //Handle Bulan
    function handleBulanChange(event) {
        const {value} = event.target;
        setBulan(value);
        setCurrentPage(1);
    }

    //Handle Filter Changes
    function handleFilterChange(event) {
        const {name, value} = event.target;
        const newFilter = {...filterSelect, [name]: value};
        setFilterSelect(newFilter);
        setCurrentPage(1);
        localStorage.setItem('pembayaran-bp-filter', JSON.stringify(newFilter));
    }

    // Every keystroke would be a fresh read of the whole sheet, so the search waits for
    // the typing to stop before it asks
    const applyCari = useMemo(() => debounce((value) => {
        setCari(value);
        setCurrentPage(1);
        localStorage.setItem('pembayaran-bp-cari', value);
    }, 500), []);

    useEffect(() => () => applyCari.cancel(), [applyCari]);

    function handleCariChange(event) {
        setCariInput(event.target.value);
        applyCari(event.target.value);
    }

    //Handle rows per page
    function handleRowsPerPageChange(event) {
        const value = parseInt(event.target.value, 10);
        setRowsPerPage(value);
        setCurrentPage(1);
        localStorage.setItem('pembayaran-bp-rows', value.toString());
    }

    return (
        <div>
            <div className="bg-card">
                <div className="pengajuan-filter bp-filter-panel">
                    <div className="bar-cari filter-bar-fields bp-filter-fields" role="group"
                         aria-label="Filter Pembayaran BP"
                         style={filterWidth ? {"--bp-filter-width": `${filterWidth}px`} : undefined}>
                        <select ref={filterSizer} className="type-btn bp-filter-sizer" aria-hidden="true" disabled>
                            {filterLabels.map(label => <option key={label}>{label}</option>)}
                        </select>
                        <div className="filter-bar-field">
                            <label htmlFor="pembayaran-bp-bulan">Bulan</label>
                            <select id="pembayaran-bp-bulan" className="type-btn" name="bulan" value={bulan}
                                    onChange={handleBulanChange}>
                                {monthNames.map(month => (
                                    <option key={month.value} value={month.value}>{month.title || "Semua Bulan"}</option>
                                ))}
                            </select>
                        </div>
                        {FILTER_FIELDS.map(({name, label, options: tetap}) => (
                            <div className="filter-bar-field" key={name}>
                                <label htmlFor={`pembayaran-bp-filter-${name}`}>{label}</label>
                                <select id={`pembayaran-bp-filter-${name}`} className="type-btn" name={name}
                                        value={filterSelect[name]} onChange={handleFilterChange}>
                                    {!tetap && <option value="">Semua</option>}
                                    {(tetap ?? options[name]).map(option => (
                                        <option key={option.value} value={option.value}>{option.label}</option>
                                    ))}
                                </select>
                            </div>
                        ))}
                    </div>
                    <div className="bar-cari" style={{marginTop: "40px"}}>
                        <label htmlFor="pembayaran-bp-cari-spm">Cari Nomor SPM</label>
                        <input id="pembayaran-bp-cari-spm" className="type-btn bar-cari-nomor" type="text"
                               name="cari" value={cariInput} placeholder="mis. 00123" onChange={handleCariChange}/>
                    </div>
                </div>
                <div className='form-submit bp-toolbar' style={{marginTop: "30px"}}>
                    <SubmitButton value='Tambah Data' name='tambah-pembayaran-bp'
                                  onClick={() => setPanel({mode: "buat", record: null})}/>
                    <input className="btn-submit btn-submit-wide" type="button" style={{cursor: 'pointer'}}
                           value="Masuk ke menu Pembayaran TUP"
                           onClick={() => props.changeComponent('pembayaran-tup')}/>
                </div>
                {adaBerkasKurang &&
                    <p className="berkas-kurang-ringkas">Ada Transaksi Yang Belum Upload Berkas</p>}
                {loadError && <p className="kelola-empty" role="alert">{loadError}</p>}
                <TablePembayaranBp zoomId="pembayaran-bp:transaksi" header={pembayaranBpHeadData} content={pageRows}
                                   loading={isLoading}
                                   sort={sort} onSortChange={handleSortChange}
                                   pageControls={{
                                       page, totalPages, rowsPerPage,
                                       pageSizeOptions: PAGE_SIZE_OPTIONS,
                                       onPageChange: handlePaginationChange, onRowsPerPageChange: handleRowsPerPageChange,
                                   }}
                                   onEdit={row => setPanel({mode: "edit", record: row})}
                                   onDelete={setDeleteTarget}/>
            </div>
            {panel && <PembayaranBpForm mode={panel.mode} record={panel.record}
                                        onSaved={message => {
                                            showActionAlert("success", message);
                                            setRefreshVersion(version => version + 1);
                                        }}
                                        onClose={() => setPanel(null)}/>}
            {deleteTarget && <Popup type="delete" whenCancel={() => setDeleteTarget(null)} whenDel={handleDeleteRow}/>}
            {actionAlert && <PopupAlert isAlert={!!actionAlert} severity={actionAlert.severity} message={actionAlert.message}/>}
        </div>
    );
}

PembayaranBp.propTypes = {
    changeComponent: PropTypes.func.isRequired,
};
