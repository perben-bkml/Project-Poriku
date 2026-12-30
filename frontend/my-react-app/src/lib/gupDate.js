import { getSelectedYear } from "./selectedYear.js";

const jakartaMonth = new Intl.DateTimeFormat("en-CA", {
    month: "2-digit",
    timeZone: "Asia/Jakarta",
});

export function bulanGupBerjalan(now = new Date()) {
    return `${getSelectedYear(now)}-${jakartaMonth.format(now)}`;
}
