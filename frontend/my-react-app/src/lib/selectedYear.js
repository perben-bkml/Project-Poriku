const jakartaYear = new Intl.DateTimeFormat("en", {
    year: "numeric",
    timeZone: "Asia/Jakarta",
});

const FIRST_PORIKU_YEAR = 2025;
const SELECTED_YEAR_KEY = "poriku-selected-year";
let activeYear;

export function currentYearInJakarta(now = new Date()) {
    return jakartaYear.format(now);
}

export function availableYearsForRole(role, now = new Date()) {
    const lastYear = Number(currentYearInJakarta(now)) + (role === "master admin" ? 2 : 0);
    return Array.from({ length: Math.max(0, lastYear - FIRST_PORIKU_YEAR + 1) },
        (_, index) => String(FIRST_PORIKU_YEAR + index));
}

export function restoreSelectedYear(role, now = new Date()) {
    activeYear = undefined;
    if (!role) return;
    const saved = localStorage.getItem(SELECTED_YEAR_KEY);
    // Keep open forms scoped to the year they loaded, even across midnight or
    // when another browser tab changes the saved preference.
    if (availableYearsForRole(role, now).includes(saved)) {
        activeYear = saved;
    } else {
        if (saved) localStorage.removeItem(SELECTED_YEAR_KEY);
        activeYear = currentYearInJakarta(now);
    }
}

export function getSelectedYear(now = new Date()) {
    return activeYear ?? currentYearInJakarta(now);
}
