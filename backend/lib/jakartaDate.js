const jakartaClock = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
});

export function getFormattedDate(now = new Date()) {
    const fields = {};
    for (const { type, value } of jakartaClock.formatToParts(now)) {
        if (type !== "literal") fields[type] = value;
    }
    const { year, month, day, hour, minute, second } = fields;
    const monthDate = `${year}-${month}`;
    const fullDate = `${monthDate}-${day}`;
    const time = `${hour}:${minute}:${second}`;
    const previousMonth = month === "01"
        ? `${Number(year) - 1}-12`
        : `${year}-${String(Number(month) - 1).padStart(2, "0")}`;

    return {
        fullDateFormat: fullDate,
        fullDateTimeFormat: `${fullDate} ${time}`,
        fullDateTimeVerifFormat: `${day}/${month}/${year} ${time}`,
        MonthDateFormat: monthDate,
        PrevMonthDate: previousMonth,
    };
}
