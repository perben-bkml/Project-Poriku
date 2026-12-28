import {useEffect, useState} from 'react';
import useMenuFilter from "../../lib/useMenuFilter.js";
import apiClient from "../../lib/apiClient";
//Import Components
import LoadingAnimate from "../../ui/loading.jsx";
import {Card} from "../../ui/cards.jsx";
import { userSatkerNames } from "../verifikasi/head-data.js";
import { placeholderTable, spmKey, buktiSetorLabel, cardTitles, pajakStatus, monthNames, formatRibuan, jenisPajakOptions, rowsPerPageOptions } from "./head-data.js";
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

// Pages fetched per request. Moving between pages inside one block never hits the network.
const HALAMAN_PER_AMBIL = 3;

const FILTER_KOSONG = { satker: "", pungutan: "", setoran: "", month: "", jenisPajak: "" };

const asOptions = (list, value, label) => list.map(item => ({ value: item[value], label: item[label] }));
const FILTER_SELECTS = [
    { name: "satker", label: "Unit Kerja", options: asOptions(userSatkerNames, "title", "value") },
    { name: "pungutan", label: "Pungutan", options: pajakStatus.map(status => ({ value: status, label: status })) },
    { name: "setoran", label: "Setoran", options: pajakStatus.map(status => ({ value: status, label: status })) },
    { name: "month", label: "Bulan", options: asOptions(monthNames, "value", "title") },
    { name: "jenisPajak", label: "Jenis Pajak", options: jenisPajakOptions },
];

export default function MonitoringDrpp(props) {

    //State
    // One fetch covers HALAMAN_PER_AMBIL pages, so moving inside a block is a local slice
    // rather than a round trip. Both arrays are index aligned and sliced together.
    const [fullDRPPData, setFullDRPPData] = useState([])
    const [monitoringData, setMonitoringData] = useState([]);
    const [buktiSetor, setBuktiSetor] = useState({});
    const [isLoading, setIsLoading] = useState(false);
    const [currentPage, setCurrentPage] = useState(() => {
        const savedPage = localStorage.getItem('monitoring-drpp-pagination');
        const pageNumber = savedPage ? parseInt(savedPage, 10) : 1;
        // Ensure page number is valid (will be validated against totalPages in useEffect)
        return pageNumber > 0 ? pageNumber : 1;
    });
    const [totalPages, setTotalPages] = useState(0);
    // Server side paging, so a change here refetches rather than re-slicing
    const [rowsPerPage, setRowsPerPage] = useMenuFilter("monitoring-drpp:rowsPerPage", rowsPerPageOptions[0]);
    const blok = Math.floor((currentPage - 1) / HALAMAN_PER_AMBIL);
    const [cardContent, setCardContent] = useState([0, 0, 0, 0, 0]);
    const [filterSelect, setFilterSelect] = useState(() => {
        const savedFilter = localStorage.getItem('monitoring-drpp-filter');
        return {...FILTER_KOSONG, ...(savedFilter ? JSON.parse(savedFilter) : {})};
    });
    const [cariInput, setCariInput] = useMenuFilter("monitoring-drpp:cariInput", CARI_KOSONG)
    const [cariSelect, setCariSelect] = useMenuFilter("monitoring-drpp:cariSelect", {});

    //Fetch Data
    // The block is one oversized backend page: asking for page blok+1 at three times the
    // limit lands on exactly the rows pages 3n+1..3n+3 need, so no new server logic.
    async function fetchMonitoringData (blokKe, limit, status, search) {
        try {
            setIsLoading(true);
            const response = await apiClient.get('/bendahara/monitoring-drpp', { params:{
                page: blokKe + 1, limit: limit * HALAMAN_PER_AMBIL, filterKeyword: status, cariNomor: search,
            }});
            if (response.status === 200){
                const { data: responseResult, realAllDRPPRows, countData, fullData } = response.data;
                setMonitoringData(responseResult);
                setFullDRPPData(fullData);
                // Against rowsPerPage, not the block size, or the pager would show a third
                // of the pages it should
                setTotalPages(Math.ceil(realAllDRPPRows / limit));
                setCardContent(countData);
            }
            setIsLoading(false);
        } catch (error) {
            setIsLoading(false);
            console.error("Error fetching data.", error);
        }
    }

    useEffect(() => {
        fetchMonitoringData(blok, rowsPerPage, filterSelect, cariSelect);
    }, [blok, rowsPerPage, filterSelect, cariSelect]);

    // Publish the active search so Aksi-Drpp can mark the cell that matched. The value
    // lives in 'Write Table', not in the DRPP row, so it cannot be shown on this screen.
    function openAksiDrpp(menu, row) {
        const aktif = Object.entries(cariSelect).find(([, value]) => value);
        props.changeComponent(menu, { row, sorot: aktif ? { field: aktif[0], term: aktif[1] } : null });
    }

    useEffect(() => {
        apiClient.get('/bendahara/pembayaran-bp/bukti-setor')
            .then(response => setBuktiSetor(response.data.data || {}))
            .catch(error => console.log("Failed fetching Bukti Setor.", error));
    }, []);

    // Validate currentPage against totalPages
    useEffect(() => {
        if (totalPages > 0 && currentPage > totalPages) {
            setCurrentPage(1);
            localStorage.setItem('monitoring-drpp-pagination', '1');
        }
    }, [totalPages, currentPage]);

    // Where this page starts inside the block that was fetched
    const awalHalaman = ((currentPage - 1) % HALAMAN_PER_AMBIL) * rowsPerPage;
    const halamanIni = monitoringData.slice(awalHalaman, awalHalaman + rowsPerPage);
    const halamanPenuh = fullDRPPData.slice(awalHalaman, awalHalaman + rowsPerPage);

    const tableContent = halamanIni.map(row => [...row.slice(0, 7),
        spmKey(row[5]) ? buktiSetorLabel(buktiSetor[spmKey(row[5])]) : "-", ...row.slice(7)]);

    // Handle Pagination
    function handlePaginationChange (event, value) {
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

    // Handle Filter Changes
    function handleFilterChange (event) {
        if (Object.values(cariInput).some(Boolean)) {
            setCariInput(CARI_KOSONG);
            setCariSelect({});
        }
        // Reset pagination when filter changes
        setCurrentPage(1);
        localStorage.removeItem('monitoring-drpp-pagination');
        const newFilter = {...filterSelect, [event.target.name]: event.target.value};
        setFilterSelect(newFilter);
        localStorage.setItem('monitoring-drpp-filter', JSON.stringify(newFilter));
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
        setCariSelect(cariInput)
    }


    return (
        <div>
            <div className="card-wrap" >
                {cardTitles.map((card, index) => (
                    <Card key={index} title={card} content={cardContent[index]} />
                ))}
            </div>
            <div className="bg-card">
                <div className="pengajuan-filter drpp-filter-panel">
                    <div className="drpp-filter-grid" role="group" aria-label="Filter Monitoring DRPP">
                        {FILTER_SELECTS.map(({ name, label, options }) => (
                            <div className="filter-bar-field" key={name}>
                                <label htmlFor={`drpp-filter-${name}`}>{label}</label>
                                <select className="type-btn" id={`drpp-filter-${name}`} name={name}
                                        value={filterSelect[name]} onChange={handleFilterChange}>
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
                {isLoading ? <LoadingAnimate /> :
                <div className="lihat-antri-table" >
                    <TableKelola type="monitor" zoomId="monitoring-drpp:daftar" header={placeholderTable} content={tableContent}
                        fullContent={halamanPenuh} changeComponent={openAksiDrpp}
                        page={currentPage} totalPages={totalPages} rowsPerPage={rowsPerPage}
                        onPageChange={value => handlePaginationChange(null, value)}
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
