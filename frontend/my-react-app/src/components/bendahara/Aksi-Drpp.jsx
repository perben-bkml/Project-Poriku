import {useEffect, useState} from "react";
import apiClient from "../../lib/apiClient";
//Import components
import LoadingAnimate, { LoadingScreen } from "../../ui/loading.jsx";
import Popup from "../../ui/Popup.jsx";
import { TableInfoAntri, TableKelola } from "../../ui/tables.jsx";
import {columns, drppHeadData, spmKey, buktiSetorLabel, cariSorotKolom, sorotPotongan} from "./head-data.js";
import {SubmitButton} from "../../ui/buttons.jsx";
import PropTypes from "prop-types";



const PAJAK_COLUMNS = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16];

export default function AksiDrpp(props) {
    //States
    const [isLoading, setIsLoading] = useState(false)
    const [isTableLoading, setIsTableLoading] = useState(false)
    const [isPopup, setIsPopup] = useState(false)
    const [saveError, setSaveError] = useState("");
    const [tableData, setTableData] = useState([])
    const [pajakStatus, setPajakStatus] = useState({
        pungutan: '',
        setoran: '',
        catatan: '',
    })
    const [coloredRow, setColoredRow] = useState([]);
    const [buktiSetor, setBuktiSetor] = useState(null);
    const [onlyPajak, setOnlyPajak] = useState(false);
    // Local so Bersihkan can drop the marks without clearing the search the admin goes back to
    const [sorotAktif, setSorotAktif] = useState(props.sorot || null);
    const hasProblem = [pajakStatus.pungutan, pajakStatus.setoran]
        .some(status => status.trim().toLowerCase() === "ada masalah");

    //Setting Tablekelola data
    const drppData = [
        props.fulldata[0],
        props.fulldata[2],
        props.fulldata[3],
        props.fulldata[4],
        props.fulldata[5],
        props.fulldata[6],
        props.fulldata[7],
        props.fulldata[8],
        props.fulldata[9],
    ]

    //Select options
    const options = [
        { value: 'Belum', label: 'Belum', color: "var(--theme-fill-c7b6a7, #C7B6A7)", textcolor: "var(--theme-ink-5e4c3b, #5E4C3B)" },
        { value: 'Sudah', label: 'Sudah', color: "var(--theme-fill-9fffc3, #9FFFC3)", textcolor: "var(--theme-ink-0f9043, #0F9043)" },
        { value: 'Ada Masalah', label: 'Ada Masalah', color: "var(--theme-fill-eb2727, #EB2727)", textcolor: "var(--theme-ink-eec6c6, #EEC6C6)" },
        { value: 'Tidak Ada Pajak', label: 'Tidak Ada Pajak', color: "var(--theme-surface, white)", textcolor: "var(--theme-text, black)" },
        { value: 'Pajak Manual', label: 'Pajak Manual', color: "var(--theme-surface-raised, #3D3630)", textcolor: "var(--theme-ink-c7b6a7, #C7B6A7)" },
    ]

    async function fetchAntrianTable() {
        try {
            setIsTableLoading(true)
            const tableKeyword = `TRANS_ID:${props.fulldata[1]}`
            const response = await apiClient.get('/bendahara/data-transaksi', { params: { tableKeyword } })
            if (response.status === 200) {
                setTableData(response.data.data || []);
                if (response.data.keywordRowPos) {
                    const tablePos = { startRow: response.data.keywordRowPos, endRow: response.data.keywordEndRow }
                    const result = await apiClient.get('/bendahara/cek-drpp', { params: tablePos} )
                    if (result.status === 200) {
                        setColoredRow(result.data.data || []);
                        setIsTableLoading(false)
                    }
                }
                else {
                    setIsTableLoading(false)
                }

            }
        } catch (error) {
            console.log("Failed sending Keyword.", error)
        }
    }

    // The Cari boxes match against this sheet, not against the DRPP row, so mark the cell
    // that actually matched instead of leaving the admin to read the block by eye
    const kolomSorot = sorotAktif && cariSorotKolom[sorotAktif.field];
    const sorot = kolomSorot ? {...kolomSorot, term: sorotAktif.term} : null;
    const jumlahSorot = sorot
        ? tableData.filter(row => sorot.columns.some(column => sorotPotongan(row[column], sorot.term, sorot.mode))).length
        : 0;

    //Handle Select Option colors
    function selectOptionBackgroundColor(select) {
        const selectedOption = select.options[select.selectedIndex];
        const findColor = options.find(data => data.value === selectedOption?.value)
        if (!findColor) return;
        select.style.backgroundColor = findColor.color;
        select.style.color= findColor.textcolor;
    }

    useEffect(() => {
        const spm = spmKey(props.fulldata[5]);
        if (!spm) return;
        apiClient.get('/bendahara/pembayaran-bp/bukti-setor', { params: { spm } })
            .then(response => setBuktiSetor(response.data.data?.[spm] || {}))
            .catch(error => console.log("Failed fetching Bukti Setor.", error));
    }, [props.fulldata]);

    useEffect(() => {
        fetchAntrianTable();
        // Sheets trims trailing empty cells - default to "" so the controlled
        // inputs below never flip to uncontrolled
        setPajakStatus({
            pungutan: props.fulldata[7] || "",
            setoran: props.fulldata[8] || "",
            catatan: props.fulldata[10] || "",
        });
    }, [])

    useEffect(() => {
        if (pajakStatus.pungutan) {
            const selectElement = document.getElementById("pungut");
            if (selectElement) {
                selectOptionBackgroundColor(selectElement);
            }
        }
        if (pajakStatus.setoran) {
            const selectElement = document.getElementById("setor");
            if (selectElement) {
                selectOptionBackgroundColor(selectElement);
            }
        }
    }, [pajakStatus.pungutan, pajakStatus.setoran]);


    useEffect(() => {
        if (tableData.length > 0 && coloredRow.length === 0) {
            setColoredRow(() => tableData.map(() => [""]));
        }
    }, [tableData.length]); // eslint-disable-line react-hooks/exhaustive-deps

    //Handle Select Changes
    function handleInputChange(event){
        const {name, value} = event
        setPajakStatus((prevdata) => ({...prevdata,
            [name]: value
        }));
    }

    //Handle colored row data
    function addColorData(rowIndex, value) {
        setColoredRow(prev => {
            const newData = [...prev];
            const current = newData[rowIndex]?.[0];
            newData[rowIndex] = current === value ? [""] : [value]; // toggle logic
            return newData;
        });
    }

    //Handle submit button
    async function handleSubmit(){
        const numbers = {
            data: props.fulldata[0],
            identity: JSON.stringify([1, 3, 4].map(index => String(props.fulldata[index] ?? "").trim())),
        };
        const processedColoredRow = Array.from({ length: coloredRow.length }, (_, i) =>
            coloredRow[i] && coloredRow[i].length > 0 ? coloredRow[i] : [""]
        );
        let colorData = { data: processedColoredRow, id: `TRANS_ID:${props.fulldata[1]}` };
        const sendData = {
            numbers,
            pajakStatus,
            colorData
        }
        try {
            setIsPopup(false);
            setSaveError("");
            setIsLoading(true)
            const response = await apiClient.post('/bendahara/aksi-drpp', sendData)
            if (response.status === 200) {
                props.changeComponent("monitoring-drpp")
            }
        } catch (error) {
            setSaveError(error.response?.data?.message || "Gagal menyimpan status pajak. Silakan coba lagi.");
        } finally {
            setIsLoading(false);
        }
    }

    function confirmSave() {
        if (hasProblem && !pajakStatus.catatan.trim()) {
            setSaveError("Isi Catatan Pemeriksaan sebelum menyimpan masalah pajak.");
            document.getElementById("catatan")?.focus();
            return;
        }
        setSaveError("");
        setIsPopup(true);
    }


    return (
        <div>
            <div className="bg-card aksi-content">
                <h2 className="aksi-content-title">Informasi DRPP</h2>
                <TableInfoAntri zoomId="aksi-drpp:informasi-antrian" header={drppHeadData} body={drppData} />
                <div className="lampiran-aksi-pengajuan">
                    <p>Bukti Setor Pajak: <span className={"padd-span-bend"}/>
                        {buktiSetor?.url
                            ? <a href={buktiSetor.url} target={"_blank"} rel="noopener noreferrer">Klik disini</a>
                            : buktiSetorLabel(buktiSetor)}
                    </p>
                </div>
                <div className="aksi-content-label drpp-content">
                    <label htmlFor='pungut'>Pungutan Pajak</label>
                    <select id='pungut' className='type-btn' name='pungutan' value={!props.fulldata ? null : pajakStatus.pungutan} onChange={(e) => (selectOptionBackgroundColor(e.target), handleInputChange(e.target))}>
                        {options.map ((data, index) => (
                            <option key={index} style={{backgroundColor: data.color, color: data.textcolor}} value={data.value}>{data.label}</option>
                            ))}
                    </select>
                    <label htmlFor='setor'>Setoran Pajak</label>
                    <select id='setor' className='type-btn' name='setoran' value={!props.fulldata ? null : pajakStatus.setoran} onChange={(e) => (selectOptionBackgroundColor(e.target), handleInputChange(e.target))}>
                        {options.map ((data, index) => (
                            <option key={index} style={{backgroundColor: data.color, color: data.textcolor}} value={data.value}>{data.label}</option>
                        ))}
                    </select>
                    <label htmlFor="catatan">Catatan Pemeriksaan</label>
                    {/* Controlled: with defaultValue the DOM held the value and an
                        erased field could fall out of sync with state */}
                    <textarea id="catatan" className="type-btn span-row" name="catatan" required={hasProblem}
                              placeholder={hasProblem ? "Jelaskan masalah dan tindakan yang perlu dilakukan Satker." : undefined}
                              value={pajakStatus.catatan} onChange={e => handleInputChange(e.target)} />
                </div>
                {saveError && <p role="alert">{saveError}</p>}
                <div className='form-submit'>
                    <SubmitButton value='Simpan' name="submit-all" onClick={confirmSave} />

                </div>
            </div>
            <div className="bg-card aksi-content">
                <div className="aksi-content-heading">
                    <h2 className="aksi-content-title">Tabel Transaksi</h2>
                    <div className='aksi-drpp-pajakfilter'>
                        <input className="btn-submit btn-submit-wide" type="button" style={{cursor: 'pointer'}}
                               value={onlyPajak ? "Tampilkan Semua Baris" : "Hanya Baris Berpajak"}
                               onClick={() => setOnlyPajak(prev => !prev)}/>
                    </div>

                </div>
                {sorot && !isTableLoading &&
                    <div className="sorot-banner">
                        {/* A zero count means the mark rules here and in server.js have drifted;
                            saying so beats silently showing an unmarked table */}
                        <span>{jumlahSorot > 0
                            ? `${jumlahSorot} baris cocok dengan "${sorot.term}"`
                            : `Tidak ada baris yang cocok dengan "${sorot.term}"`}</span>
                        <button type="button" className="sorot-bersihkan" onClick={() => setSorotAktif(null)}>Bersihkan</button>
                    </div>}
                {isTableLoading ? <LoadingAnimate /> :
                <TableKelola type="aksi-drpp" zoomId="aksi-drpp:tabel-ajuan" feature={"AksiDrpp"} header={columns} content={tableData} fullContent={tableData} coloredRow={coloredRow} addColorData={addColorData} filterActive={onlyPajak} filterColumns={PAJAK_COLUMNS} sorot={sorot} />}
                <div className='form-submit'>
                    <SubmitButton value='Kembali' name="submit-all" onClick={() => props.changeComponent('monitoring-drpp')} />
                </div>
            </div>
            {isPopup && (<Popup whenClick={handleSubmit} cancel={() => setIsPopup(false)} type="submit"/>)}
            {isLoading && <LoadingScreen />}
        </div>
    )
}

AksiDrpp.propTypes = {
    fulldata: PropTypes.array.isRequired,
    changeComponent: PropTypes.func.isRequired,
    sorot: PropTypes.shape({ field: PropTypes.string, term: PropTypes.string }),
};
