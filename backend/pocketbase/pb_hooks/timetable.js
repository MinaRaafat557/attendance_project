const domain = require("./attendance-domain.js");
const academic = require("./academic-model.js");
const catalog = require("./academic-admin.js");

const maxEntries = 500;
const listScope = "level = {:level} && semester = {:semester} && academic_year = {:academic_year}";
const listTerm = "semester = {:semester} && academic_year = {:academic_year}";
const timetableFields = [
    "day_of_week", "lecture_slot", "level", "semester", "academic_year", "subject_id", "session_type",
    "professor_id", "ta_id", "room_id", "group_id", "section_number", "start_time", "end_time",
];

function scopeFrom(input, defaults = {}) {
    const scope = {
        level: String(input.level ?? defaults.level ?? ""),
        semester: domain.semester(input.semester ?? defaults.semester),
        academic_year: String(input.academic_year ?? defaults.academic_year ?? ""),
    };
    const years = /^(\d{4})-(\d{4})$/.exec(scope.academic_year);
    if (!/^[1-4]$/.test(scope.level) || !scope.semester || !years || Number(years[1]) < 2023 ||
        Number(years[2]) !== Number(years[1]) + 1) {
        domain.fail(400, "INVALID_TIMETABLE_SCOPE", "Choose a level, semester and consecutive academic years");
    }
    return scope;
}

function rowData(row) {
    const data = { id: row.id };
    for (const field of timetableFields) data[field] = row.getString(field);
    if (row.getString("offering_id")) data.offering_id = row.getString("offering_id");
    return data;
}

function findOne(app, collection, filter, params) {
    const rows = app.findRecordsByFilter(collection, filter, "", 1, 0, params);
    return rows[0] || null;
}

function activeVersion(app, scope) {
    return findOne(app, "schedule_versions", listScope + " && is_active = true", scope);
}

function related(app, name, id, message) {
    if (!domain.validId(id)) domain.fail(400, "INVALID_TIMETABLE_ENTRY", message);
    try {
        return app.findRecordById(name, id);
    } catch (error) {
        if (!String(error).includes("no rows")) throw error;
        domain.fail(400, "INVALID_TIMETABLE_ENTRY", message);
    }
}

function validateEntry(app, entry, scope) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        domain.fail(400, "INVALID_TIMETABLE_ENTRY", "Each entry must be a schedule object");
    }
    const supplied = scopeFrom(entry, scope);
    if (timetableScopeKey(supplied) !== timetableScopeKey(scope)) {
        domain.fail(400, "TIMETABLE_SCOPE_MISMATCH", "All rows must belong to the selected term and level");
    }

    const row = { ...scope };
    for (const field of timetableFields) {
        if (!Object.prototype.hasOwnProperty.call(scope, field)) {
            if (entry[field] != null && typeof entry[field] !== "string") {
                domain.fail(400, "INVALID_TIMETABLE_ENTRY", "Schedule entry fields must be text");
            }
            row[field] = (entry[field] || "").trim();
        }
    }
    row.day_of_week = row.day_of_week.toLowerCase();
    row.session_type = row.session_type.toLowerCase();
    row.section_number = row.section_number.replace(/^0+(?=\d)/, "").toLowerCase();
    const start = domain.minutes(row.start_time);
    const end = domain.minutes(row.end_time);
    if (!domain.weekdays.includes(row.day_of_week) || !["lecture", "section"].includes(row.session_type) ||
        start < 0 || end <= start || (row.lecture_slot && !/^[1-8]$/.test(row.lecture_slot)) ||
        row.section_number.length > 50) {
        domain.fail(400, "INVALID_TIMETABLE_ENTRY", "Check the weekday, time range, slot and session type");
    }
    const subject = related(app, "subjects", row.subject_id, "Unknown timetable subject");
    const room = related(app, "rooms", row.room_id, "Unknown timetable room");
    if (subject.getBool("archived") || room.getBool("archived")) domain.fail(409, "ARCHIVED_TIMETABLE_RECORD", "Choose an active room and subject");
    const term = findOne(app, "academic_terms", listTerm, scope);
    const offer = term && findOne(app, "subject_offerings", "subject_id = {:subject} && term_id = {:term}", {
        subject: subject.id, term: term.id,
    });
    if (term && (!offer || term.getBool("archived") || offer.getBool("archived"))) {
        domain.fail(409, "SUBJECT_NOT_OFFERED", "Add this subject to the selected academic term before scheduling it");
    }
    if (entry.offering_id && entry.offering_id !== offer?.id) {
        domain.fail(400, "INVALID_OFFERING", "Choose the offering for this subject and term");
    }
    if (offer) row.offering_id = offer.id;
    const subjectLevel = subject.getString("level");
    if (subjectLevel && /^[1-4]$/.test(subjectLevel) && subjectLevel !== scope.level) {
        domain.fail(400, "SUBJECT_LEVEL_MISMATCH", "Subject level does not match the timetable");
    }
    if (!row.professor_id && !row.ta_id) {
        domain.fail(400, "INVALID_TIMETABLE_ENTRY", "Assign a professor or teaching assistant");
    }
    if (row.professor_id) related(app, "professors", row.professor_id, "Unknown assigned professor");
    if (row.ta_id) related(app, "teaching_assistants", row.ta_id, "Unknown assigned teaching assistant");
    if (row.group_id) {
        const group = related(app, "groups", row.group_id, "Unknown timetable group");
        if (offer) catalog.groupInOffering(app, group.id, offer.id);
        else if (group.getString("subject_id") !== row.subject_id) {
            domain.fail(400, "GROUP_SUBJECT_MISMATCH", "The selected group belongs to a different subject");
        }
    }
    if (row.session_type === "section" && !row.group_id && (offer || !row.section_number)) {
        domain.fail(400, "INVALID_TIMETABLE_ENTRY", "Assign a group or section number");
    }
    if (offer) {
        const assigned = academic.instructors(app, offer.id, row.group_id);
        for (const field of ["professor_id", "ta_id"]) {
            if (row[field] && !assigned.some((item) => item.getString(field) === row[field])) {
                domain.fail(400, "INSTRUCTOR_NOT_ASSIGNED", "Assign the instructor to this offering or group first");
            }
        }
    }
    return row;
}

function timetableScopeKey(scope) {
    return scope.level + "/" + scope.semester + "/" + scope.academic_year;
}

function actorKey(principal) {
    return (principal.infrastructure ? "operator:" : "portal:") + principal.sub;
}

function cohort(app, row, groupCache) {
    if (row.offering_id) {
        return { students: academic.enrollmentRows(app, row.offering_id, row.group_id).map((item) => item.getString("student_id")),
            section: "", all: false };
    }
    if (!row.group_id) return { students: [], section: row.section_number, all: !row.section_number };
    if (!groupCache[row.group_id]) {
        const group = related(app, "groups", row.group_id, "Unknown timetable group");
        const linked = app.findRecordsByFilter("students", "group_id = {:gid}", "", 0, 0, { gid: row.group_id });
        groupCache[row.group_id] = {
            students: Array.from(new Set(domain.list(group.get("students")).concat(linked.map((student) => student.id)))),
            section: group.getString("section_number"),
        };
    }
    const group = groupCache[row.group_id];
    return { students: group.students, section: row.section_number || group.section, all: false };
}

function collision(app, left, right, groups) {
    if (left.day_of_week !== right.day_of_week || domain.minutes(left.start_time) >= domain.minutes(right.end_time) ||
        domain.minutes(right.start_time) >= domain.minutes(left.end_time)) return "";
    if (left.room_id === right.room_id) return "room";
    if ((left.professor_id && left.professor_id === right.professor_id) || (left.ta_id && left.ta_id === right.ta_id)) {
        return "instructor";
    }
    if (left.group_id && left.group_id === right.group_id) return "group";
    const a = cohort(app, left, groups);
    const b = cohort(app, right, groups);
    if (left.level === right.level && (a.all || b.all || (a.section && b.section && a.section === b.section))) return "cohort";
    const aStudents = new Set(a.students);
    return b.students.some((id) => aStudents.has(id)) ? "cohort" : "";
}

function validateDraft(app, entries, scope) {
    if (!Array.isArray(entries) || entries.length > maxEntries) {
        domain.fail(400, "INVALID_TIMETABLE_ENTRIES", "Provide no more than " + maxEntries + " timetable entries");
    }
    const normalized = entries.map((entry) => validateEntry(app, entry, scope));
    const existing = app.findRecordsByFilter("schedules", listTerm + " && level != {:level} && is_active = true", "", 0, 0, scope)
        .map(rowData);
    const groups = Object.create(null);
    for (let i = 0; i < normalized.length; i++) {
        for (const other of normalized.slice(0, i).concat(existing)) {
            const kind = collision(app, normalized[i], other, groups);
            if (kind) domain.fail(409, "TIMETABLE_CONFLICT", "Entry " + (i + 1) + " overlaps another " + kind + " booking");
        }
    }
    return normalized;
}

function saveDraft(app, principal, body) {
    const scope = scopeFrom(body);
    if (typeof body.base_version_id !== "string") {
        domain.fail(400, "MISSING_TIMETABLE_REVISION", "Reload the current timetable before saving");
    }
    return domain.transaction(app, (tx) => {
        const current = activeVersion(tx, scope);
        if (body.base_version_id !== (current?.id || "")) {
            domain.fail(409, "TIMETABLE_CHANGED", "The timetable changed. Reload and reapply your edits");
        }
        const entries = validateDraft(tx, body.entries, scope);
        const latest = tx.findRecordsByFilter("schedule_versions", listScope, "-revision_number", 1, 0, scope)[0];
        const revision = new Record(tx.findCollectionByNameOrId("schedule_versions"));
        revision.set("label", "Level " + scope.level + " " + scope.semester + " " + scope.academic_year);
        for (const field of Object.keys(scope)) revision.set(field, scope[field]);
        revision.set("base_version_id", current?.id || "");
        revision.set("revision_number", (latest?.getInt("revision_number") || 0) + 1);
        revision.set("snapshot_json", entries);
        revision.set("is_active", false);
        revision.set("draft_owner", actorKey(principal));
        revision.set("saved_at", new Date().toISOString());
        tx.save(revision);
        return { version_id: revision.id, created_count: entries.length, base_version_id: current?.id || "" };
    });
}

function publish(app, principal, id) {
    if (!domain.validId(id)) domain.fail(400, "MISSING_VERSION_ID", "A saved timetable version is required");
    return domain.transaction(app, (tx) => {
        const revision = findOne(tx, "schedule_versions", "id = {:id}", { id });
        if (!revision) domain.fail(404, "VERSION_NOT_FOUND", "Timetable revision not found");
        if (revision.getBool("is_active")) {
            return { version_id: revision.id };
        }
        if (revision.getString("published_at")) {
            domain.fail(409, "TIMETABLE_ALREADY_PUBLISHED", "Save a new draft from the current timetable");
        }
        const scope = scopeFrom(rowData(revision));
        const current = activeVersion(tx, scope);
        if (revision.getString("base_version_id") !== (current?.id || "")) {
            domain.fail(409, "TIMETABLE_CHANGED", "The timetable changed. Reload and reapply your edits");
        }

        const entries = validateDraft(tx, domain.json(revision, "snapshot_json", null), scope);
        const previous = tx.findRecordsByFilter("schedules", listScope + " && is_active = true", "", 0, 0, scope);
        for (const row of previous) {
            // Avoid re-validating old historical schedule fields during version changes.
            tx.db().newQuery("UPDATE schedules SET is_active = false WHERE id = {:id}").bind({ id: row.id }).execute();
        }
        if (current) {
            current.set("is_active", false);
            tx.save(current);
        }

        const schedules = tx.findCollectionByNameOrId("schedules");
        for (const entry of entries) {
            const row = new Record(schedules);
            for (const field of timetableFields) row.set(field, entry[field]);
            if (entry.offering_id) row.set("offering_id", entry.offering_id);
            row.set("duration_minutes", domain.minutes(entry.end_time) - domain.minutes(entry.start_time));
            row.set("version_id", revision.id);
            row.set("is_active", true);
            tx.save(row);
        }
        revision.set("is_active", true);
        const term = findOne(tx, "academic_terms", listTerm, scope);
        if (term) revision.set("term_id", term.id);
        revision.set("published_actor", actorKey(principal));
        if (principal.infrastructure) revision.set("published_by", principal.sub);
        revision.set("published_at", new Date().toISOString());
        tx.save(revision);
        return { version_id: revision.id, published_count: entries.length };
    });
}

function read(app, principal, input, now) {
    const scope = scopeFrom(input, { level: "1", ...academic.scopeForDay(app, domain.localMidnight(now)) });
    const current = activeVersion(app, scope);
    const drafts = app.findRecordsByFilter("schedule_versions", listScope + " && draft_owner = {:actor}",
        "-revision_number,-saved_at,-id", 0, 0, { ...scope, actor: actorKey(principal) });
    const filter = current
        ? listScope + " && is_active = true && version_id = {:version}"
        : listScope + " && version_id = ''";
    const rows = app.findRecordsByFilter("schedules", filter, "day_of_week,start_time", 0, 0, {
        ...scope, version: current?.id || "",
    }).map(rowData);
    const draft = Array.from(drafts).find((item) =>
        !item.getString("published_at") && item.getString("base_version_id") === (current?.id || ""));
    const draftEntries = draft ? domain.json(draft, "snapshot_json", null) : null;
    const grid = {};
    for (const weekday of domain.weekdays) grid[weekday] = {};
    for (const row of rows) {
        const slot = row.lecture_slot || String(domain.slots.indexOf(row.start_time) + 1);
        if (!grid[row.day_of_week]) grid[row.day_of_week] = {};
        if (!grid[row.day_of_week][slot]) grid[row.day_of_week][slot] = [];
        grid[row.day_of_week][slot].push(row);
    }
    return {
        ...scope, entries: rows, grid,
        active_version_id: current?.id || "",
        draft_version_id: draft?.id || "",
        draft_entries: draftEntries,
    };
}

module.exports = { read, saveDraft, publish };
