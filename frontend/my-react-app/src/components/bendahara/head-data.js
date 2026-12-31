const columns = [ 
    { id:"num", label: "No.", minWidth: 5 },
    { id:"kegiatan", label: "Nama Kegiatan", minWidth: 160 },
    { id:"mak", label: "Kode MAK", minWidth: 120 },
    { id:"spby", label: "Nomor SPBY", minWidth: 120 },
    { id:"tagihan", label: "Nilai Tagihan", minWidth: 90 },
    { id:"dpp", label: "DPP", minWidth: 80 },
    { id:"dpplain", label: "DPP Nilai Lain", minWidth: 80 },
    { id:"ppn", label: "PPN", minWidth: 65 },
    { id:"bpt ppn", label: "Nomor Faktur PPN", minWidth: 85 },
    { id:"pph21", label: "PPh 21", minWidth: 65 },
    { id:"bpt-pph21", label: "Nomor Bupot PPh 21", minWidth: 87 },
    { id:"pph22", label: "PPh 22", minWidth: 65 },
    { id:"bpt-pph22", label: "Nomor Bupot PPh 22", minWidth: 87 },
    { id:"pph23", label: "PPh 23", minWidth: 65 },
    { id:"bpt-pph23", label: "Nomor Bupot PPh 23", minWidth: 87 },
    { id:"pphf", label: "PPh Final", minWidth: 65 },
    { id:"bpt-pphf", label: "Nomor Bupot PPh Final", minWidth: 87 },
    { id:"terima", label: "Nilai Terima", minWidth: 90 },
    { id:"penerima", label: "Penerima", minWidth: 80 },
    { id:"bank", label: "Bank", minWidth: 50 },
    { id:"rek", label: "Rekening", minWidth: 80 },
    { id:"npwp", label: "NPWP", minWidth: 80 },
];

const columns2 = [ 
    { id:"num", label: "No.", minWidth: 5 },
    { id:"getdate", label: "Tanggal diajukan", minWidth: 40 },
    { id:"nama", label: "Nama", minWidth: 40 },
    { id:"jenis", label: "Jenis", minWidth: 40 },
    { id:"nominal", label: "Nominal", minWidth: 60 },
    { id:"reqdate", label: "Request Tanggal", minWidth: 40 },
    { id:"accdate", label: "Tanggal Disetujui", minWidth: 40 },
    { id:"stat", label: "Status", minWidth: 40 },
    { id:"drpp", label: "No. DRPP", minWidth: 40 },
    { id:"spp", label: "No. SPP", minWidth: 40 },
    { id:"spm", label: "No. SPM", minWidth: 40 },
    { id:"ukerja", label: "Unit Kerja", minWidth: 40 },
    { id:"pajak", label: "Pajak", minWidth: 40 },
    { id:"anggaran", label: "Anggaran", minWidth: 40 },
    { id:"tgl-mulai", label: "Tgl. Mulai Verif", minWidth: 40 },
    { id:"tgl-selesai", label: "Tgl. Selesai Verif", minWidth: 40 },
]

//For Buat-Pengajuan.jsx - sorted alphabetically by label
const jenisPengajuan = [
    { value: "gup", label: "GUP" },
    { value: "gup-kkp", label: "GUP KKP" },
    { value: "ls-banyak-penerima", label: "LS Banyak Penerima" },
    { value: "ls-bendahara", label: "LS Bendahara" },
    { value: "ls-kontraktual", label: "LS Kontraktual" },
    { value: "ls-pegawai", label: "LS Pegawai" },
    { value: "ls-platform", label: "LS Platform Pembayaran Pemerintah" },
    { value: "ptup", label: "PTUP" },
];

// Labels stored separately in Write Antrian Verif column T; parent Jenis stays in D.
export const subjenisPengajuan = {
    "ls-bendahara": ["Perjalanan Dinas Jabatan", "Perjalanan Dinas Pindah", "Honorarium Kegiatan", "Honorarium Tim"],
    "ls-kontraktual": ["SBSN", "RM", "PLN"],
    "ls-pegawai": [
        "Gaji Induk PNS",
        "Gaji Induk PPPK",
        "Gaji Ke-13 PNS",
        "Gaji Ke-13 PPPK",
        "Gaji Susulan",
        "Gaji THR PNS",
        "Gaji THR PPPK",
        "Kekurangan Gaji Induk PNS",
        "Kekurangan Gaji Induk PPPK",
        "Kekurangan Tunkin PNS",
        "Kekurangan Tunkin PPPK",
        "Kekurangan Tunkin TNI",
        "Kekurangan Uang Makan PNS",
        "Kekurangan Uang Makan PPPK",
        "Tunkin Ke-13 PNS",
        "Tunkin Ke-13 PPPK",
        "Tunkin Ke-13 TNI",
        "Tunkin PNS",
        "Tunkin PPPK",
        "Tunkin Susulan",
        "Tunkin THR PNS",
        "Tunkin THR PPPK",
        "Tunkin THR TNI",
        "Tunkin TNI",
        "Uang Makan PNS",
        "Uang Makan PPPK",
    ],
    "ls-banyak-penerima": ["E-Katalog", "Honor PPNPN"],
};

export const formatJenisPengajuan = (jenis, subjenis) => [jenis, subjenis]
    .map(value => String(value ?? "").trim()).filter(Boolean).join(" - ");

// GUP/PTUP keep the full table and the Request Tanggal input. Everything else is a
// verifikasi flow with a one row table cropped from the full one, except jenisBanyakBaris, which
// keep that narrow shape but let the user add rows. Nothing is tableless any more; rows
// created before that changed simply have no block on the sheet.
const jenisTabelPenuh = ["gup", "ptup"];
const jenisTanpaTabel = [];
const jenisBanyakBaris = ["gup-kkp", "ls-banyak-penerima", "ls-pegawai", "ls-platform"];

// Jenis the verifikator may push on to SPM. Twin of majuSpm in JENIS_PENGAJUAN.
const jenisMajuSpm = new Set(["gup-kkp", "ls-banyak-penerima", "ls-bendahara", "ls-kontraktual", "ls-pegawai", "ls-platform"]);
const ringkasColumns = [0, 1, 2, 4];
const ringkasLabels = { 4: "Nilai Tagihan/Gross" };

// The antrian sheets store the Jenis as a label, not the slug the form works in. GUP/PTUP
// store theirs lowercased, so the comparison is case-insensitive on both sides.
const jenisValueFromLabel = (label) => {
    const target = String(label ?? "").trim().toLowerCase();
    return jenisPengajuan.find(jenis => jenis.label.toLowerCase() === target)?.value || null;
};

//For Kelola-Pengajuan.jsx
export const adminPengubahHead = "Admin";
const headData1 = ["No.", "Timestamp", "Nama", "Jenis", "Nominal", "Req. Tanggal", "Unit Kerja", "Status"];
const headData2 = ["No.", "Timestamp", "Nama", "Jenis", "Nominal", "Tanggal Verifikasi", "Tanggal Acc.", "Pajak", "Anggaran", "Unit Kerja", "Status"];
const headData3 = ["No.", "Nama", "Jenis", "Nominal", "Tanggal Acc.", "Unit Kerja", "Status"];
// Status is shown because this table holds both Sudah Diajukan ke KPPN and Sudah SP2D,
// which are otherwise indistinguishable once they sit in the same list
const headData4 = ["No.", "Nama", "Jenis", "Nominal", "Tanggal Acc.", "Unit Kerja", "DRPP", "SPP", "SPM", "Status"];
// headData2 plus the PJK verdicts after Anggaran, minus the trailing Status
const headDataPjk = [...headData2.slice(0, 9), "Substansi", "Kelengkapan", ...headData2.slice(9, -1)];

//For Aksi-Pengajuan.jsx
const infoHeadData = ["No. Antri", "Nama", "Jenis", "Tgl. Antri", "Status", "Satker", "Nominal", "Tgl. Request"]

//For Pengujian-PJK.jsx & Aksi-Verif-PJK.jsx
// ID GUP is the 'Write Antrian' id a GUP/PTUP mirror row came from, blank for every other jenis
const pjkHeadData = ["No.", "ID GUP", "Timestamp", "Nomor SPP", "Nama", "Jenis", "Subjenis", "Nominal", "Unit Kerja", "Substansi", "Kelengkapan"];
const pjkHeadDataMulai = [...pjkHeadData, "Tgl. Mulai Verifikasi"];
const pjkInfoHeadData = ["No. Antri", "ID GUP", "Nomor SPP", "Nama", "Jenis", "Subjenis", "Tgl. Antri", "Satker", "Nominal"];

// Mirrors the backend: 5 digit zero padding, non-numeric values left as they are.
// Rows written before the padding existed still display padded.
const formatNomorSpp = (value) => {
    const text = String(value ?? "").trim();
    return /^\d+$/.test(text) ? text.padStart(5, "0") : text;
};
const pjkStatusOptions = [
    {label: "Belum", color: "var(--theme-surface, white)", textcolor: "var(--theme-ink-00204a, #00204A)"},
    {label: "OK", color: "var(--theme-fill-9fffc3, #9FFFC3)", textcolor: "var(--theme-ink-0f9043, #0F9043)"},
    {label: "OK Catatan", color: "var(--theme-fill-ffe39f, #FFE39F)", textcolor: "var(--theme-ink-8a6100, #8A6100)"},
    {label: "Ditolak", color: "var(--theme-fill-eb2727, #EB2727)", textcolor: "var(--theme-ink-eec6c6, #EEC6C6)"},
];
const pjkKelengkapanOptions = [
    {...pjkStatusOptions[0], label: "Belum Verif"},
    ...pjkStatusOptions.slice(1),
];

export const monitorPjkHead = ["Deadline Perbaikan", "Status Perbaikan"];
export const pjkRepairOptions = ["OK", "Tolak"];
export const PJK_OVERDUE_STATUS = "Lewat Batas Deadline";
export const pjkMonitorStatusOptions = ["Belum Diperbaiki", "Sudah Diperbaiki", "Perbaikan Ditolak", "Sudah OK", PJK_OVERDUE_STATUS];
export const isMonitorPjkRow = row =>
    (String(row[5] ?? "").trim().toLowerCase() === "sudah sp2d" || String(row[17] ?? "").trim() !== "")
    && [row[9], row[10]].some(value => String(value ?? "").trim().toLowerCase() === "ok catatan");
export const pjkRepairStatusLabel = value => ({
    "": "Belum Diperbaiki", "sudah upload": "Sudah Diperbaiki", "tolak": "Perbaikan Ditolak", "ok": "Sudah OK",
}[String(value ?? "").trim().toLowerCase()] || String(value ?? "").trim());

//For Aksi-Drpp.jsx
const drppHeadData = ["No.", "Tanggal", "Satker", "DRPP", "SPM", "Nominal", "Pungut Pajak", "Setor Pajak", "Jenis Tagihan"]

//For Monitoring-Drpp.jsx
const placeholderTable = ["No.", "ID Number", "Tanggal", "Satker", "DRPP", "SPM", "Nominal", "Bukti Setor", "Pungut Pajak", "Setor Pajak", "Jenis Tagihan", adminPengubahHead];

const spmKey = (value) => String(value ?? "").replace(/\D/g, "").replace(/^0+/, "");
const buktiSetorLabel = (entry) =>
    entry?.ada ? "Sudah Diunggah" : entry?.tidakPerlu ? "Tidak Perlu" : "Belum Diunggah";
export const drppCards = [
    { title: "Belum Pungut", filter: { pungutan: "Belum" } },
    { title: "Sudah Pungut", filter: { pungutan: "Sudah" } },
    { title: "Belum Setor", filter: { setoran: "Belum" } },
    { title: "Sudah Setor", filter: { setoran: "Sudah" } },
    { title: "Total DRPP", filter: {} },
];

export const DRPP_ROW_MARKS = new Map([
    ["colored", {background: "var(--theme-fill-f3b5b5, #F3B5B5)", label: "ditandai merah oleh admin"}],
    ["color-purple", {background: "var(--theme-fill-ffa500, #FFA500)", label: "ditandai jingga oleh admin"}],
]);

// Status lists mirror the backend constants. Only Write Antrian Verif uses Siap Maju SPM;
// Write Antrian retains Sudah Diajukan ke KPPN.
const statusSudahVerifikasi = [
    "Sudah Di Verifikasi", "Sudah Verifikasi", "Verifikasi OK", "Verifikasi OK Dengan Catatan",
];
const statusSudahMaju = ["Sudah Diajukan ke KPPN", "Sudah SP2D"];
export const statusSudahMajuVerif = ["Siap Maju SPM", "Sudah SP2D"];
const OK_CATATAN = "OK Catatan";
// Twin of STATUS_DIPERBAIKI in server.js. Must not contain the word "masalah": daftarStatusStyle
// tests for that first and would paint a repaired row red.
const STATUS_DIPERBAIKI = "Telah Diperbaiki";
const pajakStatus = ["", "Belum", "Sudah", "Ada Masalah", STATUS_DIPERBAIKI, "Tidak Ada Pajak", "Pajak Manual"];
export const DRPP_REPAIRED_STYLE = {color: "var(--theme-fill-fff6e2, #FFF6E2)", textcolor: "var(--theme-ink-8a6100, #8A6100)"};

//Status pill colours, shared by the daftar table and the pengajuan detail view
// Ordered as the row travels: neutral, blue, amber while in progress, then olive for
// passed-with-notes, green for passed, teal and purple through DRPP/SPM/KPPN, and a solid
// fill at SP2D - the only filled pill, because it is the one terminal state.
const DAFTAR_STATUS_STYLE = {
    "dalam antrian":                { bg: "var(--theme-fill-e7ecf4, #E7ECF4)", fg: "var(--theme-ink-41506b, #41506B)" },
    "diajukan hari ini":            { bg: "var(--theme-fill-dce9ff, #DCE9FF)", fg: "var(--theme-ink-00449c, #00449C)" },
    "sedang di verifikasi":         { bg: "var(--theme-fill-fff1cf, #FFF1CF)", fg: "var(--theme-ink-8a6100, #8A6100)" },
    // The satker has answered a problem and the desk owes it a second look, so it reads as
    // outstanding work rather than as a pass
    "telah diperbaiki":             { bg: "var(--theme-fill-ffe2cc, #FFE2CC)", fg: "var(--theme-ink-a64b00, #A64B00)" },
    "verifikasi ok dengan catatan": { bg: "var(--theme-fill-e9f2c6, #E9F2C6)", fg: "var(--theme-ink-55700d, #55700D)" },
    "sudah di verifikasi":          { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "sudah verifikasi":             { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "verifikasi ok":                { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "sudah diterbitkan drpp":       { bg: "var(--theme-fill-d5eef6, #D5EEF6)", fg: "var(--theme-ink-0b6478, #0B6478)" },
    "sudah diajukan ke kppn":       { bg: "var(--theme-fill-e5defa, #E5DEFA)", fg: "var(--theme-ink-4b32a8, #4B32A8)" },
    "siap maju spm":                { bg: "var(--theme-fill-e5defa, #E5DEFA)", fg: "var(--theme-ink-4b32a8, #4B32A8)" },
    "sudah sp2d":                   { bg: "#0F7A3D", fg: "#FFFFFF" },
    "belum diperbaiki":             { bg: "var(--theme-fill-fff1cf, #FFF1CF)", fg: "var(--theme-ink-8a6100, #8A6100)" },
    "sudah diperbaiki":             { bg: "var(--theme-fill-dce9ff, #DCE9FF)", fg: "var(--theme-ink-00449c, #00449C)" },
    "perbaikan ditolak":            { bg: "var(--theme-fill-fbe1de, #FBE1DE)", fg: "var(--theme-ink-bd1404, #BD1404)" },
    "sudah ok":                     { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "lewat batas deadline":         { bg: "#BD1404", fg: "#FFFFFF" },
    // PJK verdicts (Substansi/Kelengkapan) and the bendahara's Pajak/Anggaran columns,
    // which share the pill treatment now that TableKelola renders them the same way
    "ok":                           { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "ok catatan":                   { bg: "var(--theme-fill-e9f2c6, #E9F2C6)", fg: "var(--theme-ink-55700d, #55700D)" },
    "ditolak":                      { bg: "var(--theme-fill-fbe1de, #FBE1DE)", fg: "var(--theme-ink-bd1404, #BD1404)" },
    "sudah":                        { bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)" },
    "belum":                        { bg: "var(--theme-fill-fff1cf, #FFF1CF)", fg: "var(--theme-ink-8a6100, #8A6100)" },
    "tidak ada pajak":              { bg: "var(--theme-fill-e7ecf4, #E7ECF4)", fg: "var(--theme-text, #5A6472)" },
    "pajak manual":                 { bg: "var(--theme-fill-efe4d6, #EFE4D6)", fg: "var(--theme-ink-6b4e2e, #6B4E2E)" },
};
const DAFTAR_STATUS_MASALAH = { bg: "var(--theme-fill-fbe1de, #FBE1DE)", fg: "var(--theme-ink-bd1404, #BD1404)" };
const DAFTAR_STATUS_FALLBACK = { bg: "var(--theme-fill-e7ecf4, #E7ECF4)", fg: "var(--theme-text, #5A6472)" };

function daftarStatusStyle(status) {
    const key = String(status ?? "").trim().toLowerCase();
    if (key.includes("masalah")) return DAFTAR_STATUS_MASALAH;
    return DAFTAR_STATUS_STYLE[key] || DAFTAR_STATUS_FALLBACK;
}

// Which columns TableKelola renders as a pill. Matched on the header label rather than a
// per screen index list, so a column moving cannot leave the pill on the wrong cell.
const STATUS_LABELS = new Set(["status", "substansi", "kelengkapan", "pajak", "anggaran"]);
const isStatusLabel = (label) => {
    const key = String(label ?? "").trim().toLowerCase();
    // "Status Bayar Penerima" and "Status Pajak" on SPM-Bend read as statuses too
    return STATUS_LABELS.has(key) || key.startsWith("status ");
};

// The Daftar Pengajuan table look, shared by every MUI table that carries it. Kept as sx
// objects rather than CSS classes because those cells already take sx, and MUI's generated
// styles are injected after the stylesheet and would win over a class rule.
const HEAD_CELL = {
    backgroundColor: "var(--theme-table-header, #F4F7FB)",
    color: "var(--theme-text, #5A6472)",
    fontSize: "0.71rem",
    fontWeight: 700,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
    whiteSpace: "nowrap",
    padding: "11px 14px",
    borderBottom: "1px solid var(--theme-border, #E1E7EF)",
};

const BODY_CELL = {
    padding: "12px 14px",
    borderBottom: "1px solid var(--theme-border, #F1F4F8)",
    fontSize: "0.9rem",
    color: "var(--theme-ink-0a0f1b, #0a0f1b)",
};

// The per column treatments Daftar Pengajuan gives its cells: Jenis bold and uppercased,
// Nominal bold and right aligned, ids and dates on fixed width figures so they line up
// column wise. Matched on the header label for the same reason the pills are - every
// screen passes a different head array.
const TABULAR = { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" };
const NUM_LABEL = /^(no\.|id |timestamp|tanggal|tgl\.|req\. tanggal|nomor )/;

function kolomGaya(label) {
    const key = String(label ?? "").trim().toLowerCase();
    if (key === "jenis" || key.startsWith("jenis ")) return { fontWeight: 600, textTransform: "uppercase" };
    if (key === "nominal" || key.startsWith("nilai ")) return { ...TABULAR, fontWeight: 600, textAlign: "right" };
    return NUM_LABEL.test(key) ? TABULAR : null;
}

// Blank cells read as an em dash rather than an empty box
const dash = (value) => {
    const text = String(value ?? "").trim();
    return text === "" ? "\u2014" : text;
};

//Values are the keys JENIS_PAJAK_KOLOM in server.js resolves to a 'Write Table' column
const jenisPajakOptions = [
    { value: "", label: "" },
    { value: "ppn", label: "PPN" },
    { value: "pph-21", label: "PPh 21" },
    { value: "pph-22", label: "PPh 22" },
    { value: "pph-23", label: "PPh 23" },
    { value: "pph-final", label: "PPh Final" },
]

const monthNames = [
    {title: "", value: ""},
    {title: "Januari", value: "01"},
    {title: "Februari", value: "02"},
    {title: "Maret", value: "03"},
    {title: "April", value: "04"},
    {title: "Mei", value: "05"},
    {title: "Juni", value: "06"},
    {title: "Juli", value: "07"},
    {title: "Agustus", value: "08"},
    {title: "September", value: "09"},
    {title: "Oktober", value: "10"},
    {title: "November", value: "11"},
    {title: "Desember", value: "12"},
]


//For Kirim-Dokumen-Gaji.jsx & Monitor-Perubahan-Gaji.jsx
const statusPegawaiOptions = ["PNS", "PPPK", "TNI/POLRI"];
const dokumenGajiHeadData = ["No.", "Tanggal Terima", "Tanggal Surat", "Nomor Surat", "Nama Tercantum", "Status Pegawai", "Keterangan Surat", "Berkas"];
const suratMasukHeadData = [
    "No.", "Tanggal Terima", "Tanggal Surat", "Nomor Surat",
    "Keterangan", "Media Kirim", "Jenis Surat", "Berkas"
];
const mediaKirimOptions = ["Email", "Whatsapp", "Srikandi", "Lainnya"];
const rowsPerPageOptions = [10, 15, 20, 25];

//For Cek-Sisa-Gup.jsx. Thresholds are absolute rupiah, not a share of the daily limit -
//changing the limit does not move them.
const formatRupiah = (nominal) => `Rp ${Math.round(nominal).toLocaleString('id-ID')}`;
// "2026-08-20" -> "20 Agustus 2026". Sliced rather than parsed as a Date, which would
// render the ISO string in the browser's zone and shift the day west of Greenwich.
const formatTanggalPanjang = (iso) => {
    const cocok = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
    return cocok ? `${Number(cocok[3])} ${monthNames[Number(cocok[2])].title} ${cocok[1]}` : (iso || "");
};
const sisaGupBands = [
    { min: 250000000, className: "gup-band-hijau", label: "\u2265 250 juta" },
    { min: 200000000, className: "gup-band-kuning", label: "\u2265 200 juta" },
    { min: 150000000, className: "gup-band-jingga", label: "\u2265 150 juta" },
    { min: -Infinity, className: "gup-band-merah", label: "< 150 juta" },
];
const hariKerja = ["Sen", "Sel", "Rab", "Kam", "Jum"];
const sisaGupHeadData = ["Unit Kerja", "Nominal", "Status"];

//For Monitoring-Drpp.jsx -> Aksi-Drpp.jsx. The Cari boxes match against 'Write Table', so
//the DRPP row cannot show why it came back; these mark the cell that actually matched.
//Twin of WRITE_TABLE_CARI in server.js plus the spby/bupot .includes() rules in the same
//route: they must agree, or a row the server returned shows nothing highlighted.
//Indices are offsets from column A, the layout `columns` above writes and data-transaksi
//pads every row out to.
const cariSorotKolom = {
    uraian: { columns: [1], mode: "teks" },                             // B, Nama Kegiatan
    nominal: { columns: [4], mode: "angka" },                           // E, Nilai Tagihan
    penerima: { columns: [18], mode: "teks" },                          // S, Penerima
    spby: { columns: [3], mode: "persis" },                             // D, Nomor SPBY
    bupot: { columns: [8, 9, 10, 11, 12, 13, 14, 15, 16], mode: "persis" }, // I:Q
};

const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");

// Display only: the Cari Nominal box shows "100.000" while every match still runs on
// digitsOnly, so what the user types and what the server compares cannot diverge.
const formatRibuan = (value) => digitsOnly(value).replace(/\B(?=(\d{3})+(?!\d))/g, ".");

// null when the cell does not match, else [sebelum, cocok, sesudah] to render. "angka"
// marks the whole cell: the search reads a formatted "5.000.000" while data-transaksi
// reads UNFORMATTED_VALUE and returns 5000000, so the typed text is never literally there.
function sorotPotongan(cell, term, mode) {
    const teks = String(cell ?? "");
    const cari = String(term ?? "");
    if (cari === "") return null;
    if (mode === "angka") {
        const angka = digitsOnly(cari);
        return angka && digitsOnly(teks) === angka ? ["", teks, ""] : null;
    }
    const posisi = mode === "persis"
        ? teks.indexOf(cari)
        : teks.toLowerCase().indexOf(cari.toLowerCase());
    return posisi < 0 ? null
        : [teks.slice(0, posisi), teks.slice(posisi, posisi + cari.length), teks.slice(posisi + cari.length)];
}


//For Pembayaran-Bp.jsx - order must match PEMBAYARAN_BP_COLUMNS on the server. The
//dropdown lists are absent on purpose: they come from the route, read off the sheet.
const pembayaranBpHeadData = ["No.", "Tanggal SP2D", "Nomor SPM", "Jenis", "VA", "Unit Kerja",
    "Nilai SP2D", "Kode BNI Direct", "Bukti Bayar", "Status Bayar Penerima",
    "Tanggal Bayar Penerima", "Keterangan", "Status Pajak", "Tanggal Trx Pajak",
    "Bukti Bayar Deposit Pajak"];


//For Kelola-Kkp.jsx - the Standar Biaya Masukan reference and the two kalkulator.
// The Excel layout POST /kkp/sbm/unggah expects: two sheets, matched by ORDER rather than
// by tab name. Twins of SBM_JUDUL_TIKET and SBM_JUDUL_HOTEL in server.js - the upload
// rejects a sheet whose first column is not the one named here.
const sbmKolomTiket = ["Kota Asal", "Kota Tujuan", "Bisnis", "Ekonomi"];
const sbmKolomHotel = ["Provinsi", "Eselon I", "Eselon II", "Eselon III/Golongan IV",
    "Eselon IV/Golongan III/II/I"];

// A city repeats across rows by design: the key is the ordered pair, so a return leg is a
// separate row and may be priced differently.
const sbmContohTiket = [
    ["Jakarta", "Surabaya", "3.500.000", "1.800.000"],
    ["Surabaya", "Jakarta", "3.400.000", "1.750.000"],
    ["Jakarta", "Makassar", "5.200.000", "2.600.000"],
];
const sbmContohHotel = [
    ["DKI Jakarta", "8.720.000", "1.490.000", "992.000", "730.000"],
    ["Jawa Timur", "4.400.000", "1.605.000", "664.000", "480.000"],
];

// value is the key the API returns inside `tarif`, so the dropdown selection indexes the
// price directly and a change to the display order cannot re-point every tariff.
const sbmKelasPesawat = [
    {value: "bisnis", title: "Bisnis"},
    {value: "ekonomi", title: "Ekonomi"},
];
const sbmGolonganHotel = [
    {value: "eselon_1", title: "Eselon I"},
    {value: "eselon_2", title: "Eselon II"},
    {value: "eselon_3", title: "Eselon III/Golongan IV"},
    {value: "eselon_4", title: "Eselon IV/Golongan III/II/I"},
];

// Twins of SBM_JUDUL_UANG_HARIAN and SBM_JUDUL_TRANSPORTASI in server.js. The template is
// generated from these, so it cannot drift from what the parser checks.
const sbmKolomUangHarian = ["Provinsi", "Luar Kota", "Dalam Kota Lebih Dari 8 Jam", "Diklat"];
const sbmKolomTransportasi = ["Provinsi", "Besaran"];

const sbmContohUangHarian = [
    ["DKI Jakarta", "530.000", "190.000", "180.000"],
    ["Jawa Timur", "460.000", "170.000", "170.000"],
];
const sbmContohTransportasi = [
    ["DKI Jakarta", "250.000"],
    ["Jawa Timur", "170.000"],
];

// value is the key the API returns inside `tarif`, the same arrangement sbmGolonganHotel
// uses, so the dropdown selection indexes the price directly.
const sbmJenisUangHarian = [
    {value: "luar_kota", title: "Luar Kota"},
    {value: "dalam_kota", title: "Dalam Kota Lebih Dari 8 Jam"},
    {value: "diklat", title: "Diklat"},
];

const sbmTiketHeadData = ["Kota Asal", "Kota Tujuan", "Bisnis", "Ekonomi"];
const sbmHotelHeadData = ["Provinsi", ...sbmGolonganHotel.map(item => item.title)];
const sbmUangHarianHeadData = ["Provinsi", ...sbmJenisUangHarian.map(item => item.title)];
const sbmTransportasiHeadData = ["Provinsi", "Besaran (per Orang/Kali)"];

const sbmUnggahKeterangan = "Satu berkas .xlsx berisi empat sheet, dalam urutan: Tiket Pesawat, " +
    "Tarif Hotel, Uang Harian, lalu Transportasi. Nominal harus rupiah bulat - pemisah ribuan " +
    "(3.500.000 atau 3,500,000) boleh, pecahan ditolak. Menerapkan berkas baru akan mengganti " +
    "seluruh data SBM tahun berjalan.";

const kalkulatorKeterangan = "Setiap baris dihitung sendiri, jadi satu perjalanan dapat memuat orang " +
    "dengan kelas atau golongan yang berbeda. Hasil hanya tampil di layar dan tidak disimpan.";

// The transaksi register on the 'Database KKP' tab. Twins of KKP_TRANSAKSI_VIA, KKP_BELUM
// and KKP_SUDAH in server.js - the create route refuses a Transaksi Via not on this list.
const kkpTransaksiVia = ["Traveloka", "Tiket.com", "Payment Link", "EDC", "Shopee",
    "Tokopedia", "Gojek/Grab", "KAI Access", "Pembelian Lisensi"];

const kkpStatusBelum = "Belum Terbayarkan";
const kkpStatusSudah = "Sudah Terbayarkan";

const kkpTransaksiHeadData = [
    {label: "No."}, {label: "Tanggal"}, {label: "Nama PIC"}, {label: "Nama Pejalan"},
    {label: "Keterangan"}, {label: "Transaksi Via"}, {label: "Nominal", align: "right"},
    {label: "Bukti", align: "center"}, {label: "Aksi", align: "center"},
];

// One hue per unit kerja rather than 20 hand-picked colours: the chip, its text and the
// accent are all derived from a single number, so they cannot drift out of contrast with
// each other. Hues are spread rather than evenly stepped - 18 degrees apart would put four
// near-identical greens in a row. There are exactly 20 registered unit kerja; a 21st wraps
// and shares a hue, which is a repeat rather than a bug.
const kkpWarnaHue = [210, 12, 145, 275, 32, 190, 330, 95, 250, 5,
                     165, 45, 300, 220, 120, 20, 200, 285, 60, 175];

// indeks is the unit's position in the sorted list the API returns, so a colour is stable
// for as long as the unit kerja list is. -1 (an unknown or blank unit) stays neutral.
const kkpWarnaUnit = (indeks) => indeks < 0
    ? {aksen: "var(--theme-muted, #9AA4B2)", latar: "var(--theme-fill-edf1f7, #EDF1F7)", teks: "var(--theme-text, #5A6472)"}
    : {
        aksen: `hsl(${kkpWarnaHue[indeks % kkpWarnaHue.length]} 62% 46%)`,
        latar: `hsl(${kkpWarnaHue[indeks % kkpWarnaHue.length]} 78% var(--theme-unit-fill, 95%))`,
        teks: `hsl(${kkpWarnaHue[indeks % kkpWarnaHue.length]} 68% var(--theme-unit-ink, 27%))`,
    };


// Layanan Gaji. Twins of LAYANAN_GAJI_PROSES/LAYANAN_GAJI_SELESAI in server.js - a blank
// Status cell is served as "Sedang Diproses", and the upload route stamps "Selesai".
const layananGajiStatus = ["Sedang Diproses", "Selesai", "Gagal Kirim Email File"];

// Its own palette rather than DAFTAR_STATUS_STYLE: neither label is in that map, and adding
// them there would repaint Pembayaran BP's SELESAI along with them. Amber in progress, green
// done - the same language as the pengajuan pills.
const LAYANAN_GAJI_STATUS_STYLE = {
    "sedang diproses":        {bg: "var(--theme-fill-fff1cf, #FFF1CF)", fg: "var(--theme-ink-8a6100, #8A6100)"},
    "selesai":                {bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)"},
    "gagal kirim email file": {bg: "var(--theme-fill-fde0e0, #FDE0E0)", fg: "var(--theme-ink-a81e1e, #A81E1E)"},
};
const layananGajiStatusStyle = (status) =>
    LAYANAN_GAJI_STATUS_STYLE[String(status ?? "").trim().toLowerCase()]
    || LAYANAN_GAJI_STATUS_STYLE["sedang diproses"];

// Column S, the verdict on the row's address. Blank means untested - rows written before the
// mailer existed, and rows whose address was just corrected - so an unset value is left
// unstyled rather than reported as a failure that never happened.
const LAYANAN_GAJI_EMAIL_STYLE = {
    "aktif":       {bg: "var(--theme-fill-d6f5e1, #D6F5E1)", fg: "var(--theme-ink-0f7a3d, #0F7A3D)"},
    "tidak aktif": {bg: "var(--theme-fill-fde0e0, #FDE0E0)", fg: "var(--theme-ink-a81e1e, #A81E1E)"},
};
// Twin of LAYANAN_GAJI_EMAIL_MATI in server.js: the address is known not to receive mail, so
// every send to it is blocked until the address is corrected.
const layananGajiEmailGagal = "Tidak Aktif";
const layananGajiEmailStyle = (status) =>
    LAYANAN_GAJI_EMAIL_STYLE[String(status ?? "").trim().toLowerCase()] || null;

// Everything the row carries that the table itself does not show. The five promoted
// columns (No., Nama Lengkap, Jenis Permintaan, Status, Petugas) are deliberately absent:
// the dropdown is the rest of the permintaan, not a repeat of the row above it.
const layananGajiDetailFields = [
    {key: "timestamp", label: "Timestamp"},
    {key: "nip", label: "NIP/NRP"},
    {key: "email", label: "E-mail"},
    {key: "jenisPegawai", label: "Jenis Pegawai"},
    {key: "pangkat", label: "Pangkat"},
    {key: "golongan", label: "Golongan"},
    {key: "jabatan", label: "Jabatan"},
    {key: "kelasJabatan", label: "Kelas Jabatan Tunjangan Kinerja"},
    {key: "eselon", label: "Tunjangan Jabatan Struktural - Eselon"},
    {key: "unitKerja", label: "Unit Kerja"},
    {key: "detailDokumen", label: "Detail Dokumen"},
    {key: "tujuanDokumen", label: "Tujuan Dokumen"},
    {key: "keterangan", label: "Keterangan"},
];

// Input-Form-Gaji.jsx, the public form. The sheet holds no data validation, so these lists
// are the only thing keeping a column spellable one way - correct them here and both the
// form and every filter built on the column follow.
const layananGajiPegawai = ["PNS", "PPPK", "TNI", "Polri"];

const layananGajiGolongan = [
    "I.a", "I.b", "I.c", "I.d",
    "II.a", "II.b", "II.c", "II.d",
    "III.a", "III.b", "III.c", "III.d",
    "IV.a", "IV.b", "IV.c", "IV.d", "IV.e",
];
const layananGajiKelasJabatan = Array.from({length: 17}, (item, index) => String(index + 1));
const layananGajiEselon = ["I.a", "I.b", "II.a", "II.b", "III.a", "III.b", "IV.a", "IV.b"];

const layananGajiUnitKerja = [
    "Sekretariat Utama",
    "Deputi Bidang Kebijakan dan Strategi",
    "Deputi Bidang Operasi dan Latihan",
    "Deputi Bidang Informasi, Hukum, dan Kerja Sama",
    "Inspektorat",
    "Unit Penindakan Hukum",
    "KPIML",
    "Zona Maritim Barat",
    "Zona Maritim Tengah",
    "Zona Maritim Timur",
    "Pangkalan Armada Bakamla Batam",
    "Pangkalan Armada Bakamla Serei",
    "Pangkalan Armada Bakamla Ambon",
    "SPKKL Manembo Nembo",
    "SPKKL Kema",
    "SPKKL Tarakan",
    "SPKKL Bali",
    "SPKKL Ambon",
    "SPKKL Kupang",
    "SPKKL Tual",
    "SPKKL Jayapura",
    "SPKKL Merauke",
    "SPKKL Aceh",
    "SPKKL Natuna",
    "SPKKL TBK",
    "SPKKL Teluk Mata Ikan",
    "SPKKL Sambas",
    "Stasiun Bumi Manembo Nembo",
    "Stasiun Bumi Bangka Belitung",
    "Stasiun Bumi Semarang",
    "KN Tanjung Datu 301",
    "KN Pulau Nipah 321",
    "KN Pulau Marore 322",
    "KN Pulau Dana 323",
    "KN Bintang Laut 401",
    "KN Singa Laut 402",
    "KN Kuda Laut 403",
    "KN Gajah Laut 404",
    "KN Ular Laut 405",
    "KN Belut Laut 406",
    "Catamaran 501 Bangka Belitung",
    "Catamaran 502 Kupang",
    "Catamaran 503 Batam",
    "Catamaran 504 Jakarta",
    "Catamaran 505 Sambas",
    "Catamaran 506 Serei",
    "Catamaran 507 Tual",
    "Catamaran 508 Batam",
    "RHIB 87-02 Manembo Nembo",
    "RHIB 87-04 Bali",
    "RHIB 87-05 Batam",
    "RHIB 87-06 Pangkalan Ambon",
    "RHIB 87-07 Jakarta",
    "RHIB 87-08 Pangkalan Ambon",
    "RHIB 87-11 Jakarta",
    "RHIB 87-12 Jakarta",
    "HSC 32-01 Batam",
    "HSC 32-02 Batam",
    "HSC 32-03 Tengah",
    "Lainnya",
];

const layananPangkat = [
    "Laksamana Madya Bakamla",
    "Laksamana Muda Bakamla",
    "Laksamana Pertama Bakamla",
    "Kolonel Bakamla",
    "Letnan Kolonel Bakamla",
    "Mayor Bakamla",
    "Kapten Bakamla",
    "Lettu Bakamla",
    "Letda Bakamla",
    "Peltu Bakamla",
    "Pelda Bakamla",
    "Serma Bakamla",
    "Serka Bakamla",
    "Sertu Bakamla",
    "Serda Bakamla",
    "Kopka Bakamla",
    "Koptu Bakamla",
    "Kopda Bakamla",
    "Lainnya",
];

// The four documents Gaji.jsx already advertises on the same page
const layananGajiPermintaan = [
    "Slip Gaji",
    "Surat Keterangan Penghasilan",
    "Surat Keterangan KP4 (untuk BPJS)",
];

// Twin of LAYANAN_GAJI_WAJIB in server.js. Kelas Jabatan and Eselon carry no wajib flag
// because neither applies to every pegawai; the backend refuses the rest when blank.
const layananGajiFormFields = [
    {key: "namaLengkap", label: "Nama Lengkap (dengan gelar)", wajib: true, autoComplete: "name"},
    // No inputMode and no shape check: NIP and NRP are numbered differently and some carry
    // letters, so the form takes what the pemohon has rather than refusing a real one
    {key: "nip", label: "NIP/NRP", wajib: true},
    {key: "email", label: "E-mail", wajib: true, type: "email", autoComplete: "email",
        petunjuk: "Dokumen dikirim ke alamat ini"},
    {key: "jenisPegawai", label: "Jenis Pegawai", wajib: true, pilihan: layananGajiPegawai},
    {key: "pangkat", label: "Pangkat", wajib: true, pilihan: layananPangkat},
    {key: "golongan", label: "Golongan", wajib: true, pilihan: layananGajiGolongan},
    {key: "jabatan", label: "Jabatan", wajib: true},
    {key: "kelasJabatan", label: "Kelas Jabatan Tunjangan Kinerja", pilihan: layananGajiKelasJabatan},
    {key: "eselon", label: "Tunjangan Jabatan Struktural - Eselon", pilihan: layananGajiEselon,
        petunjuk: "Kosongkan bila tidak menjabat struktural"},
    // cari: the list runs past sixty entries, so it is typed into rather than scrolled
    {key: "unitKerja", label: "Unit Kerja", wajib: true, pilihan: layananGajiUnitKerja, cari: true},
    // banyak: one permintaan may ask for several documents at once, and the desk answers each
    // with its own file. Checkboxes rather than a multi-select, which is unusable on a phone.
    {key: "jenisPermintaan", label: "Jenis Permintaan Dokumen", wajib: true, lebar: true,
        banyak: true, pilihan: layananGajiPermintaan, petunjuk: "Boleh pilih lebih dari satu"},
    {key: "detailDokumen", label: "Detail Dokumen", wajib: true, baris: 3, lebar: true,
        petunjuk: "Contoh: Slip Gaji bulan Januari sampai Maret 2026"},
    {key: "tujuanDokumen", label: "Tujuan Dokumen", wajib: true, baris: 2, lebar: true,
        petunjuk: "Contoh: Pengajuan pinjaman kredit bank"},
];


export { columns, columns2, jenisPengajuan, jenisTabelPenuh, jenisTanpaTabel, jenisBanyakBaris, jenisMajuSpm, ringkasColumns, ringkasLabels, jenisValueFromLabel, pjkHeadData, pjkHeadDataMulai, pjkInfoHeadData, pjkStatusOptions, pjkKelengkapanOptions, formatNomorSpp, headData1, headData2, headData3, headData4, headDataPjk, infoHeadData, drppHeadData, placeholderTable, spmKey, buktiSetorLabel, pajakStatus, monthNames, statusPegawaiOptions, dokumenGajiHeadData, suratMasukHeadData, mediaKirimOptions, rowsPerPageOptions, pembayaranBpHeadData, formatRupiah, formatTanggalPanjang, sisaGupBands, hariKerja, sisaGupHeadData, cariSorotKolom, sorotPotongan, formatRibuan, jenisPajakOptions, daftarStatusStyle, isStatusLabel, HEAD_CELL, BODY_CELL, kolomGaya, dash, statusSudahVerifikasi, statusSudahMaju, OK_CATATAN, STATUS_DIPERBAIKI, sbmKolomTiket, sbmKolomHotel, sbmContohTiket, sbmContohHotel, sbmKelasPesawat, sbmGolonganHotel, sbmTiketHeadData, sbmHotelHeadData, sbmKolomUangHarian, sbmKolomTransportasi, sbmContohUangHarian, sbmContohTransportasi, sbmJenisUangHarian, sbmUangHarianHeadData, sbmTransportasiHeadData, sbmUnggahKeterangan, kalkulatorKeterangan, kkpTransaksiVia, kkpStatusBelum, kkpStatusSudah, kkpTransaksiHeadData, kkpWarnaUnit, layananGajiStatus, layananGajiStatusStyle, layananGajiEmailStyle, layananGajiEmailGagal, layananGajiDetailFields, layananGajiFormFields };

