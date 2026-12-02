const jakartaMonth = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    timeZone: "Asia/Jakarta",
});

export function bulanGupBerjalan(now = new Date()) {
    const parts = jakartaMonth.formatToParts(now);
    const year = localStorage.getItem('poriku-selected-year') || parts.find(part => part.type === "year").value;
    const month = parts.find(part => part.type === "month").value;
    return `${year}-${month}`;
}
