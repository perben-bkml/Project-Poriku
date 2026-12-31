import {useEffect, useMemo, useState} from 'react';
import useMenuFilter from "../../lib/useMenuFilter.js";
import apiClient from "../../lib/apiClient";
import {getSelectedYear} from "../../lib/selectedYear.js";
//Import Components
import LoadingAnimate from "../../ui/loading.jsx";
import {Card} from "../../ui/cards.jsx";
import { userSatkerNames } from "../verifikasi/head-data.js";
import { placeholderTable, spmKey, buktiSetorLabel, drppCards, pajakStatus, monthNames, formatRibuan, jenisPajakOptions, rowsPerPageOptions } from "./head-data.js";
//Import Table
import {TableKelola} from "../../ui/tables.jsx";
import PropTypes from 'prop-types';


// One search field is active at a time; adding a row here is enough to wire it up
const CARI_INPUTS = [
    { name: "drpp", type: "number", placeholder: "DRPP..." },
    { name: "spm", type: "number", placeholder: "SPM..." },
    { name: "spby", type: "number", placeholder: "SPBY..." },
    { name: "bupot", type: "text", placeholder: "Faktur/Bupot..." },
    { name: "uraian", type: "text", placeholder: "Uraian..." },
    // text, not number: type="number" rejects the separator dots
    { name: "nominal", type: "text", inputMode: "numeric", placeholder: "Nominal..." },
    { name: "penerima", type: "text", placeholder: "Penerima..." },
];
const CARI_KOSONG = Object.fromEntries(CARI_INPUTS.map(input => [input.name, ""]));

const JAKARTA_MONTH = new Intl.DateTimeFormat("en", {timeZone: "Asia/Jakarta", month: "2-digit"});
const FILTER_KOSONG = { satker: "", pungutan: "", setoran: "", jenisPajak: "" };

const asOptions = (list, value, label) => list.map(item => ({ value: item[value], label: item[label] }));
const FILTER_SELECTS = [
    { name: "satker", label: "Unit Kerja", options: asOptions(userSatkerNames, "title", "value") },
    { name: "pungutan", label: "Pungutan", options: pajakStatus.map(status => ({ value: status, label: status })) },
    { name: "setoran", label: "Setoran", options: pajakStatus.map(status => ({ value: status, label: status })) },
    { name: "month", label: "Bulan", options: asOptions(monthNames, "value", "title") },
    { name: "jenisPajak", label: "Jenis Pajak", options: jenisPajakOptions },
];

export default function MonitoringDrpp(props) {

    const year = getSelectedYear();
    const [monthResult, setMonthResult] = useState(null);
    const [searchResult, setSearchResult] = useState(null);
    const [buktiSetor, setBuktiSetor] = useState({});
    const [currentPage, setCurrentPage] = useState(() => {
        const savedPage = localStorage.getItem('monitoring-drpp-pagination');
        const pageNumber = savedPage ? parseInt(savedPage, 10) : 1;
        return pageNumber > 0 ? pageNumber : 1;
    });
    const [rowsPerPage, setRowsPerPage] = useMenuFilter("monitoring-drpp:rowsPerPage", rowsPerPageOptions[0]);
    const [month, setMonth] = useMenuFilter("monitoring-drpp:month", () => JAKARTA_MONTH.format(new Date()));
    const [filterSelect, setFilterSelect] = useState(() => {
        const savedFilter = localStorage.getItem('monitoring-drpp-filter');
        const {satker = "", pungutan = "", setoran = "", jenisPajak = ""} = savedFilter ? JSON.parse(savedFilter) : {};
        return {satker, pungutan, setoran, jenisPajak};
    });
    const [cariInput, setCariInput] = useMenuFilter("monitoring-drpp:cariInput", CARI_KOSONG)
    const [cariSelect, setCariSelect] = useMenuFilter("monitoring-drpp:cariSelect", {});
    const isSearching = Object.values(cariSelect).some(Boolean);

    useEffect(() => {
        const controller = new AbortController();
        setMonthResult(null);
        apiClient.get('/bendahara/monitoring-drpp', {
            params: {limit: 'all', filterKeyword: {month}}, signal: controller.signal,
        }).then(({data}) => {
            if (!controller.signal.aborted) setMonthResult({year, month, data});
        }).catch(error => {
            if (!controller.signal.aborted) {
                console.error("Error fetching Monitoring DRPP.", error);
                setMonthResult({year, month, error: "Gagal memuat data Monitoring DRPP."});
            }
        });
        return () => controller.abort();
    }, [month, year]);

    // Cari still spans the selected year. Its hits are loaded once and paged in the browser.
    useEffect(() => {
        if (!isSearching) return;
        const controller = new AbortController();
        setSearchResult(null);
        apiClient.get('/bendahara/monitoring-drpp', {
            params: {limit: 'all', cariNomor: cariSelect}, signal: controller.signal,
        }).then(({data}) => {
            if (!controller.signal.aborted) setSearchResult({year, query: cariSelect, data});
        }).catch(error => {
            if (!controller.signal.aborted) {
                console.error("Error searching Monitoring DRPP.", error);
                setSearchResult({year, query: cariSelect, error: "Gagal mencari data Monitoring DRPP."});
            }
        });
        return () => controller.abort();
    }, [cariSelect, isSearching, year]);

    // Publish the active search so Aksi-Drpp can mark the cell that matched. The value
    // lives in 'Write Table', not in the DRPP row, so it cannot be shown on this screen.
    function openAksiDrpp(menu, row) {
        const aktif = Object.entries(cariSelect).find(([, value]) => value);
        props.changeComponent(menu, { row, sorot: aktif ? { field: aktif[0], term: aktif[1] } : null });
    }

    useEffect(() => {
        const controller = new AbortController();
        setBuktiSetor({});
        apiClient.get('/bendahara/pembayaran-bp/bukti-setor', {signal: controller.signal})
            .then(response => {
                if (!controller.signal.aborted) setBuktiSetor(response.data.data || {});
            })
            .catch(error => {
                if (!controller.signal.aborted) console.log("Failed fetching Bukti Setor.", error);
            });
        return () => controller.abort();
    }, [year]);

    const monthly = monthResult?.year === year && monthResult.month === month ? monthResult : null;
    const search = searchResult?.year === year && searchResult.query === cariSelect ? searchResult : null;
    const result = isSearching ? search : monthly;
    const rows = useMemo(() => {
        const fullData = result?.data?.fullData ?? [];
        if (isSearching) return fullData;
        const {satker, pungutan, setoran, jenisPajak} = filterSelect;
        const taxTypes = result?.data?.taxTypesByTransId;
        return fullData.filter(row =>
            (!satker || satker === "Master" || String(row[3]).startsWith(satker))
            && (!pungutan || String(row[7]).trim() === pungutan)
            && (!setoran || String(row[8]).trim() === setoran)
            && (!jenisPajak || taxTypes?.[String(row[1]).trim()]?.includes(jenisPajak)));
    }, [result, isSearching, filterSelect]);

    const totalPages = Math.ceil(rows.length / rowsPerPage);
    const page = currentPage <= totalPages ? currentPage : 1;
    useEffect(() => {
        if (result?.data && page !== currentPage) {
            setCurrentPage(page);
            localStorage.setItem('monitoring-drpp-pagination', String(page));
        }
    }, [result, page, currentPage]);

    const awalHalaman = (page - 1) * rowsPerPage;
    const halamanPenuh = rows.slice(awalHalaman, awalHalaman + rowsPerPage);
    const tableContent = halamanPenuh.map(row => {
        const spm = spmKey(row[5]);
        return [...row.slice(0, 7), spm ? buktiSetorLabel(buktiSetor[spm]) : "-", ...row.slice(7, 10), row[11]];
    });

    // Handle Pagination
    function handlePaginationChange (value) {
        // Validate page number is within bounds
        if (value >= 1 && value <= totalPages) {
            setCurrentPage(value);
            localStorage.setItem('monitoring-drpp-pagination', value.toString());
        }
    }

    function handleRowsPerPageChange (event) {
        setRowsPerPage(Number(event.target.value));
        setCurrentPage(1);
        localStorage.removeItem('monitoring-drpp-pagination');
    }

    function resetTableForFilter() {
        setCariInput(CARI_KOSONG);
        setCariSelect({});
        setCurrentPage(1);
        localStorage.removeItem('monitoring-drpp-pagination');
    }

    function applyFilters(newFilter) {
        resetTableForFilter();
        setFilterSelect(newFilter);
        localStorage.setItem('monitoring-drpp-filter', JSON.stringify(newFilter));
    }

    function handleFilterChange(event) {
        const {name, value} = event.target;
        if (name === "month") {
            resetTableForFilter();
            setMonth(value);
            return;
        }
        applyFilters({...filterSelect, [name]: value});
    }

    // Handle Cari Input Changes
    function handleCariChange (event) {
        const { name, value, selectionStart } = event.target;
        if (name !== "nominal") {
            setCariInput({...CARI_KOSONG, [name]: value.toString()});
            return;
        }
        // Nominal is shown with thousand separators; every match still runs on digits only,
        // so the dots never reach the comparison
        const rapi = formatRibuan(value);
        setCariInput({...CARI_KOSONG, nominal: rapi});
        // Rewriting the value parks the caret at the end, which fights anyone editing
        // mid-number, so put it back after the same count of digits
        const input = event.target;
        const digitKe = value.slice(0, selectionStart).replace(/\D/g, "").length;
        requestAnimationFrame(() => {
            let pos = 0;
            for (let dilihat = 0; pos < rapi.length && dilihat < digitKe; pos++) {
                if (rapi[pos] >= "0" && rapi[pos] <= "9") dilihat++;
            }
            input.setSelectionRange(pos, pos);
        });
    }

    function handleCariSearch (event) {
        event.preventDefault();
        setCurrentPage(1);
        localStorage.removeItem('monitoring-drpp-pagination');
        setCariSelect(Object.fromEntries(Object.entries(cariInput).filter(([, value]) => value.trim())));
    }

    const cardContent = monthly?.data?.countData ?? [];

    return (
        <div>
            <div className="card-wrap" >
                {drppCards.map(({title, filter}, index) => {
                    const cardFilter = {...FILTER_KOSONG, ...filter};
                    const selected = !isSearching && Object.entries(cardFilter)
                        .every(([name, value]) => filterSelect[name] === value);
                    return <Card key={title} title={title} content={cardContent[index] ?? "–"}
                        onClick={() => applyFilters(selected ? FILTER_KOSONG : cardFilter)}
                        pressed={selected} highlighted={selected && Object.keys(filter).length > 0} />;
                })}
            </div>
            <div className="bg-card">
                <div className="pengajuan-filter drpp-filter-panel">
                    <div className="drpp-filter-grid" role="group" aria-label="Filter Monitoring DRPP">
                        {FILTER_SELECTS.map(({ name, label, options }) => (
                            <div className="filter-bar-field" key={name}>
                                <label htmlFor={`drpp-filter-${name}`}>{label}</label>
                                <select className="type-btn" id={`drpp-filter-${name}`} name={name}
                                        value={name === "month" ? month : filterSelect[name]} onChange={handleFilterChange}>
                                    {options.map(option => (
                                        <option key={option.value} value={option.value}>
                                            {option.value ? option.label : `Semua ${label}`}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        ))}
                    </div>
                    <form className="bar-cari drpp-search" onSubmit={handleCariSearch} aria-label="Cari Monitoring DRPP">
                        <span className="drpp-search-label">Cari</span>
                        {CARI_INPUTS.map(({ name, type, inputMode, placeholder }) => (
                            <input key={name} className="type-btn" type={type} inputMode={inputMode}
                                   name={name} value={cariInput[name]} placeholder={placeholder}
                                   aria-label={placeholder.replace("...", "")}
                                   onWheel={event => event.currentTarget.blur()} onChange={handleCariChange}/>
                        ))}
                        <button className="spm-button" type="submit">Cari</button>
                    </form>
                </div>
                {!result ? <LoadingAnimate /> : result.error ? <p role="alert">{result.error}</p> :
                <div className="lihat-antri-table" >
                    <TableKelola type="monitor" zoomId="monitoring-drpp:daftar" header={placeholderTable} content={tableContent}
                        fullContent={halamanPenuh} changeComponent={openAksiDrpp}
                        page={page} totalPages={totalPages} rowsPerPage={rowsPerPage}
                        onPageChange={handlePaginationChange}
                        onRowsPerPageChange={handleRowsPerPageChange} />
                </div>
                }
            </div>
        </div>
    )
}

MonitoringDrpp.propTypes = {
    changeComponent: PropTypes.func,
};
