const hour = 60 * 60 * 1000;
const minute = 60 * 1000;
const day = 24 * hour;
const weekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const slots = ["09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00", "16:00"];
const marks = ["Present", "Late", "Absent", "Excused"];

class AttendanceError extends Error {
    constructor(status, code, message) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

function fail(status, code, message) {
    throw new AttendanceError(status, code, message);
}

function transaction(app, work) {
    let result;
    let rejection;
    try {
        app.runInTransaction((tx) => {
            try {
                result = work(tx);
            } catch (error) {
                if (error instanceof AttendanceError) rejection = error;
                throw error;
            }
        });
    } catch (error) {
        throw rejection || error;
    }
    return result;
}

function timestamp(value) {
    return Date.parse(String(value || "").replace(" ", "T"));
}

function lastWeekday(year, month, weekday) {
    const date = new Date(Date.UTC(year, month + 1, 0));
    return date.getTime() - ((date.getUTCDay() - weekday + 7) % 7) * day;
}

// Contemporary Africa/Cairo rules from IANA tzdb. The scheduler handles terms
// beginning in 2023 or later. Historical attendance keeps its stored UTC times.
function cairoOffset(utc) {
    const year = new Date(utc + 2 * hour).getUTCFullYear();
    const start = lastWeekday(year, 3, 5) - 2 * hour;
    const end = lastWeekday(year, 9, 4) + day - 3 * hour;
    return year >= 2023 && utc >= start && utc < end ? 3 * hour : 2 * hour;
}

function cairoDate(utc) {
    return new Date(utc + cairoOffset(utc));
}

function localMidnight(utc) {
    const local = cairoDate(utc);
    return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
}

function termAt(localMidnightMs) {
    const date = new Date(localMidnightMs);
    const month = date.getUTCMonth() + 1;
    const year = date.getUTCFullYear();
    const firstYear = month >= 9 ? year : year - 1;
    return { semester: month >= 2 && month <= 8 ? "second" : "first", academic_year: firstYear + "-" + (firstYear + 1) };
}

function semester(value) {
    const label = String(value || "").trim().toLowerCase();
    if (label === "fall") return "first";
    if (label === "spring") return "second";
    return ["first", "second"].includes(label) ? label : "";
}

function minutes(value) {
    if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return -1;
    return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function wallTime(local, preferLater = false) {
    const earlier = local - 3 * hour;
    const later = local - 2 * hour;
    if (cairoOffset(earlier) === 3 * hour && (!preferLater || cairoOffset(later) !== 2 * hour)) return earlier;
    // Use the standard offset to advance skipped spring times to the next valid hour.
    return later;
}

function localDateLabel(value) {
    const utc = timestamp(value);
    return Number.isFinite(utc) ? cairoDate(utc).toISOString().slice(0, 10) : "";
}

function closedSessions(app, scheduleId, from, to) {
    let filter = "schedule_id = {:scheduleId} && status = 'Closed'";
    const params = { scheduleId };
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
    const isCalendarDay = (value) => dateOnly.test(value) && Number.isFinite(timestamp(value));
    if (from) {
        filter += " && start_time >= {:from}";
        params.from = isCalendarDay(from) ? new Date(wallTime(timestamp(from))).toISOString().replace("T", " ") : from;
    }
    if (to) {
        const calendarDay = isCalendarDay(to);
        filter += calendarDay ? " && start_time < {:to}" : " && start_time <= {:to}";
        params.to = calendarDay ? new Date(wallTime(timestamp(to) + day)).toISOString().replace("T", " ") : to;
    }
    return app.findRecordsByFilter("sessions", filter, "start_time", 0, 0, params);
}

function occurrence(now, startTime, endTime, localDate) {
    const startMinute = minutes(startTime);
    const endMinute = minutes(endTime);
    if (startMinute < 0 || endMinute <= startMinute) return null;
    const start = wallTime(localDate + startMinute * minute);
    const end = wallTime(localDate + endMinute * minute, true);
    if (now < start - 15 * minute || now >= end || start >= end) return null;
    return { start, end, date: new Date(localDate).toISOString().slice(0, 10), inProgress: now >= start };
}

function chooseWindow(windows) {
    return windows.sort((a, b) => Number(b.inProgress) - Number(a.inProgress) || a.start - b.start)[0] || null;
}

function uid(value) {
    if (typeof value !== "string") return "";
    const raw = value.trim().toUpperCase();
    if (raw.includes(":") && !/^(?:[0-9A-F]{2}:)+[0-9A-F]{2}$/.test(raw)) return "";
    const compact = raw.replace(/:/g, "");
    return /^(?:[0-9A-F]{8}|[0-9A-F]{14}|[0-9A-F]{20})$/.test(compact) ? compact.match(/../g).join(":") : "";
}

function pin(value) {
    return typeof value === "string" && /^[0-9]{4,8}$/.test(value);
}

function validId(value) {
    return typeof value === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(value);
}

function attendanceStatus(now, start, lateMinutes = 15) {
    return now > start + lateMinutes * minute ? "Late" : "Present";
}

function list(value) {
    if (typeof value === "string") {
        if (value.startsWith("[")) {
            try { return list(JSON.parse(value)); } catch (_) { return []; }
        }
        return value ? [value] : [];
    }
    return Array.isArray(value) ? value.filter((item) => typeof item === "string" && item) : [];
}

function json(record, field, fallback) {
    const value = record.getString(field);
    if (!value) return fallback;
    try { return JSON.parse(value) ?? fallback; } catch (_) { return fallback; }
}

function count(records) {
    const totals = { present: 0, late: 0, absent: 0, excused: 0 };
    for (const item of records) {
        const status = item.getString("status").toLowerCase();
        if (Object.prototype.hasOwnProperty.call(totals, status)) totals[status]++;
    }
    return totals;
}

function percentage(attended, required) {
    return required > 0 ? Math.round(attended * 100 / required) : 0;
}

module.exports = {
    AttendanceError, fail, transaction, hour, minute, day, weekdays, slots, marks, timestamp, cairoDate, localMidnight,
    termAt, semester, minutes, localDateLabel, closedSessions, occurrence, chooseWindow, uid, pin, validId,
    attendanceStatus, list, json, count, percentage,
};
