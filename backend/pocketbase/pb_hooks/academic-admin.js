const d = require("./attendance-domain.js");

const fields = {
    departments: { code: "code", name: "text", archived: "bool" },
    academic_terms: { academic_year: "year", semester: ["first", "second"], starts_on: "date", ends_on: "date", archived: "bool" },
    subjects: { code: "code", name_en: "text", name_ar: "text", department_id: "id", level: "level",
        credit_hours: "int", subject_type: ["lecture", "section", "both"], description: "optional", archived: "bool" },
    subject_offerings: { subject_id: "id", term_id: "id", archived: "bool" },
    groups: { offering_id: "id", group_name: "text", section_number: "int", max_capacity: "int", archived: "bool" },
    enrollments: { student_id: "id", offering_id: "id", group_id: "optionalId", archived: "bool" },
    teaching_assignments: { offering_id: "id", group_id: "optionalId", professor_id: "optionalId", ta_id: "optionalId", archived: "bool" },
    students: { name_en: "text", name_ar: "text", email: "email", national_id: "text", student_id_number: "text",
        department_id: "optionalId", faculty: "text", major: "text", level: "level",
        enrollment_status: ["Active", "Inactive", "Graduated", "Suspended"], rfid_card_id: "optional", rfid_status: ["active", "inactive", "lost"], phone: "optional" },
    professors: { name_en: "text", name_ar: "text", email: "email", national_id: "text", employee_id: "optional",
        department_id: "id", academic_rank: ["Professor", "Associate Professor", "Assistant Professor", "Lecturer", ""],
        office_location: "optional", phone: "optional", status: ["active", "inactive"] },
    teaching_assistants: { name: "text", name_ar: "optional", email: "email", employee_id: "optional",
        department_id: "optionalId", phone: "optional", status: ["active", "inactive"] },
    rooms: { room_code: "code", building: "text", capacity: "int", room_type: ["Classroom", "Lab", "Lecture Hall"], equipment: "list", archived: "bool" },
    system_settings: { warning: "int", danger: "int", critical: "int", late_minutes: "int" },
};
const roles = { students: "student", professors: "professor", teaching_assistants: "ta" };
const readable = new Set([...Object.keys(fields), "audit_logs", "migration_issues"]);
const immutableLinks = {
    groups: ["offering_id"], subject_offerings: ["term_id", "subject_id"],
    enrollments: ["student_id", "offering_id"], teaching_assignments: ["offering_id"],
};

function first(app, name, filter, params) {
    return app.findRecordsByFilter(name, filter, "", 1, 0, params)[0] || null;
}

function byId(app, name, id) {
    const row = d.validId(id) && first(app, name, "id = {:id}", { id });
    if (!row) d.fail(404, "RECORD_NOT_FOUND", "Record not found in " + name);
    return row;
}

function invalid(field, message) {
    d.fail(400, "INVALID_FIELD", field + ": " + message);
}

function normalized(field, value, type) {
    if (type === "bool" && typeof value === "boolean") return value;
    if (type === "int" && Number.isInteger(value) && value >= 0) return value;
    if (type === "list" && Array.isArray(value) && value.every((part) => typeof part === "string")) return value;
    if (typeof value !== "string") invalid(field, "Check the value");
    const str = value.trim();
    if (Array.isArray(type) && type.includes(str)) return str;
    if (type === "code" && /^[A-Za-z0-9][A-Za-z0-9._ -]{1,29}$/.test(str)) return str.toUpperCase();
    if (type === "email" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str)) return str.toLowerCase();
    if (type === "text" && str || type === "optional") return str;
    if ((type === "id" || type === "optionalId") && d.validId(str) || type === "optionalId" && !str) return str;
    if (type === "level" && /^[1-4]$/.test(str)) return str;
    if (type === "year" && /^\d{4}-\d{4}$/.test(str) && Number(str.slice(5)) === Number(str.slice(0, 4)) + 1) return str;
    if (type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const date = new Date(str);
        if (!isNaN(date.getTime()) && date.toISOString().slice(0, 10) === str) return str;
    }
    invalid(field, "Check the value");
}

function validateScheduleWindow(app, row) {
    const start = row.getString("starts_on");
    const end = row.getString("ends_on");
    const year = row.getString("academic_year");
    const semester = row.getString("semester");
    if (!start || !end || start > end) invalid("ends_on", "Enter a date on or after the start");
    if (first(app, "academic_terms", "archived = false && id != {:id} && starts_on <= {:end} && ends_on >= {:start}",
        { id: row.id, start, end })) d.fail(409, "TERM_OVERLAP", "The dates overlap another academic term");
    if (!year || !semester) invalid("academic_year", "Choose an academic year and semester");
}

function hasActiveSessions(app, name, id) {
    const path = name === "rooms" ? "room_id" : name === "groups" ? "schedule_id.group_id" :
        name === "subjects" ? "schedule_id.subject_id" : name === "subject_offerings" ? "schedule_id.offering_id" : "";
    return path && first(app, "sessions", "status = 'Active' && " + path + " = {:id}", { id });
}

function offering(app, id) {
    const offer = byId(app, "subject_offerings", id);
    const subject = byId(app, "subjects", offer.getString("subject_id"));
    const term = byId(app, "academic_terms", offer.getString("term_id"));
    if ([offer, subject, term].some((row) => row.getBool("archived"))) d.fail(409, "ARCHIVED_OFFERING", "Select an active subject offering");
    return { offer, subject, term };
}

function groupInOffering(app, groupId, offerId) {
    const group = byId(app, "groups", groupId);
    if (group.getBool("archived") || group.getString("offering_id") !== offerId) {
        invalid("group_id", "Select an active group in this offering");
    }
    return group;
}

function validateRelations(app, name, row) {
    const get = (field) => row.getString(field);
    if (name === "academic_terms" && !row.getBool("archived")) validateScheduleWindow(app, row);
    if (get("department_id") && byId(app, "departments", get("department_id")).getBool("archived")) invalid("department_id", "Select an active department");
    if (name === "subject_offerings" && !row.getBool("archived")) {
        if (byId(app, "subjects", get("subject_id")).getBool("archived")) invalid("subject_id", "Select an active subject");
        if (byId(app, "academic_terms", get("term_id")).getBool("archived")) invalid("term_id", "Select an active term");
    }
    if (["groups", "enrollments", "teaching_assignments"].includes(name) && !row.getBool("archived")) {
        const data = offering(app, get("offering_id"));
        if (name === "groups") {
            if (row.getInt("section_number") < 1 || row.getInt("max_capacity") < 1) invalid("section_number", "Section and capacity must be positive");
            row.set("subject_id", data.subject.id);
            const members = app.countRecords("enrollments", $dbx.exp("group_id = {:id} AND archived = false", { id: row.id }));
            if (members > row.getInt("max_capacity")) d.fail(409, "GROUP_FULL", "Capacity is below the current enrollment");
        }
        const group = get("group_id") && groupInOffering(app, get("group_id"), data.offer.id);
        if (name === "enrollments") {
            const student = byId(app, "students", get("student_id"));
            if (student.getString("level") !== data.subject.getString("level")) invalid("student_id", "Student and subject levels must match");
            if (group) {
                const count = app.countRecords("enrollments", $dbx.exp("group_id = {:group} AND id != {:id} AND archived = false",
                    { group: group.id, id: row.id }));
                if (count >= group.getInt("max_capacity")) d.fail(409, "GROUP_FULL", "The group has no free places");
            }
        }
        if (name === "teaching_assignments") {
            if (Boolean(get("professor_id")) === Boolean(get("ta_id"))) invalid("professor_id", "Select exactly one professor or TA");
            const teacher = get("professor_id") ? byId(app, "professors", get("professor_id")) : byId(app, "teaching_assistants", get("ta_id"));
            if (teacher.getString("status") === "inactive") invalid("professor_id", "Select an active instructor");
        }
    }
}

function accountFor(app, role, profileId) {
    return first(app, "portal_accounts", role + "_profile = {:id}", { id: profileId });
}

function audit(app, who, action, resource, id) {
    const row = new Record(app.findCollectionByNameOrId("audit_logs"));
    row.set("actor", (who.infrastructure ? "operator:" : "portal:") + who.sub);
    row.set("action", action);
    row.set("resource", resource);
    row.set("record_id", id);
    row.set("occurred_at", new Date().toISOString());
    app.save(row);
}

function serialize(app, name, row) {
    const data = { id: row.id };
    for (const [field, type] of Object.entries(fields[name] || {})) {
        data[field] = type === "int" ? row.getInt(field) : type === "bool" ? row.getBool(field) :
            type === "list" ? d.json(row, field, []) : row.getString(field);
    }
    if (!fields[name]) return row.publicExport();
    if (name === "groups") data.subject_id = row.getString("subject_id");
    if (roles[name]) {
        const account = accountFor(app, roles[name], row.id);
        data.account = account ? { email: account.email(), enabled: !account.getBool("disabled") } : null;
    }
    return data;
}

function list(app, name, query) {
    if (!readable.has(name)) d.fail(404, "RESOURCE_NOT_FOUND", "Unknown academic resource");
    const page = Math.max(1, Math.min(100000, Math.floor(Number(query.page) || 1)));
    const perPage = Math.max(1, Math.min(100, Math.floor(Number(query.perPage) || 40)));
    const clauses = name === "groups" ? ["offering_id != ''"] : [];
    const params = {};
    if (query.search) {
        const searchable = Object.keys(fields[name] || {}).find((field) => ["name", "name_en", "room_code"].includes(field));
        if (searchable) {
            const searchFields = [searchable, ...["name_ar", "code", "email", "student_id_number"].filter((field) => fields[name][field])];
            clauses.push("(" + searchFields.map((field) => field + " ~ {:search}").join(" || ") + ")");
            params.search = String(query.search).trim().slice(0, 100);
        }
    }
    for (const key of ["offering_id", "student_id", "term_id", "subject_id", "group_id"]) {
        if (query[key] && fields[name]?.[key]) {
            if (!d.validId(query[key])) invalid(key, "Invalid record ID");
            clauses.push(key + " = {:" + key + "}");
            params[key] = query[key];
        }
    }
    const filter = clauses.join(" && ");
    const records = app.findRecordsByFilter(name, filter, name === "audit_logs" ? "-occurred_at,-id" : "id", perPage + 1, (page - 1) * perPage, params);
    return { items: records.slice(0, perPage).map((row) => serialize(app, name, row)), page, has_more: records.length > perPage };
}

function save(app, who, name, id, input) {
    if (!fields[name]) d.fail(404, "RESOURCE_NOT_FOUND", "Unknown academic resource");
    if (!input || typeof input !== "object" || Array.isArray(input)) invalid("body", "Expected an object");
    return d.transaction(app, (tx) => {
        if (name === "system_settings" && id !== "attendance") invalid("key", "Unknown policy");
        const row = name === "system_settings" ? first(tx, name, "key = 'attendance'", {}) :
            id ? byId(tx, name, id) : new Record(tx.findCollectionByNameOrId(name));
        const get = (field) => row.getString(field);
        for (const [field, value] of Object.entries(input)) {
            if (field === "account" && roles[name]) continue;
            if (field === "offer_term_id" && name === "subjects" && !id) continue;
            const type = fields[name][field];
            if (!Object.prototype.hasOwnProperty.call(fields[name], field)) invalid(field, "Unsupported field");
            if (id && (immutableLinks[name] || []).includes(field) && value !== get(field)) invalid(field, "This relationship is fixed after creation");
            row.set(field, normalized(field, value, type));
        }
        if (name === "subjects") {
            if (get("code").length > 20) invalid("code", "Use 20 characters or fewer");
            const collision = first(tx, "subjects", "code:lower = {:code} && id != {:id}", { code: get("code").toLowerCase(), id: row.id });
            if (collision) d.fail(409, "DUPLICATE_SUBJECT_CODE", "This subject code already exists");
            row.set("department", byId(tx, "departments", get("department_id")).getString("name"));
        }
        if (name === "professors" && get("department_id")) row.set("department", byId(tx, "departments", get("department_id")).getString("name"));
        if (name === "students") {
            const uid = get("rfid_card_id") && d.uid(get("rfid_card_id"));
            if (get("rfid_card_id") && !uid) invalid("rfid_card_id", "Enter a 4, 7 or 10 byte RFID UID");
            if (get("rfid_status") === "active" && !uid) invalid("rfid_status", "An active card needs a UID");
            row.set("rfid_card_id", uid);
            if (!uid) row.set("rfid_status", "inactive");
            if (!get("enrollment_status")) row.set("enrollment_status", "Active");
            if (!id && !get("student_id_number")) invalid("student_id_number", "Enter a university number");
        }
        if (name === "system_settings") {
            const [warning, danger, critical, late] = ["warning", "danger", "critical", "late_minutes"].map((key) => row.getInt(key));
            if (!(warning <= 100 && warning > danger && danger > critical && critical > 0 && late <= 240)) {
                invalid("warning", "Use warning > danger > critical between 1 and 100 and late minutes between 0 and 240");
            }
        }
        if (row.getBool("archived") && hasActiveSessions(tx, name, row.id)) d.fail(409, "RECORD_IN_USE", "Close the active session before archiving");
        validateRelations(tx, name, row);
        saveValidated(tx, row);
        if (input.offer_term_id !== undefined) {
            const term = byId(tx, "academic_terms", input.offer_term_id);
            if (term.getBool("archived")) invalid("offer_term_id", "Select an active term");
            const offer = new Record(tx.findCollectionByNameOrId("subject_offerings"));
            offer.set("term_id", term.id);
            offer.set("subject_id", row.id);
            saveValidated(tx, offer);
            audit(tx, who, "create", "subject_offerings", offer.id);
        }
        if (input.account !== undefined) saveAccount(tx, roles[name], row, input.account);
        audit(tx, who, id ? "update" : "create", name, row.id);
        return serialize(tx, name, row);
    });
}

function saveValidated(app, row) {
    try {
        app.save(row);
    } catch (error) {
        const detail = Object.keys(error.data || {})[0];
        if (detail) invalid(detail, "Check required fields, format and uniqueness");
        if (/unique|validation|constraint|required|cannot be blank/i.test(String(error))) {
            d.fail(400, "RECORD_INVALID", "Check required fields and duplicate identifiers");
        }
        throw error;
    }
}

function saveAccount(app, role, profile, input) {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).some((key) => !["email", "password", "enabled"].includes(key))) invalid("account", "Invalid account details");
    const current = accountFor(app, role, profile.id);
    const account = current || new Record(app.findCollectionByNameOrId("portal_accounts"));
    const email = normalized("account.email", input.email ?? (current ? current.email() : profile.getString("email")), "email");
    const collision = first(app, "portal_accounts", "email:lower = {:email} && id != {:id}", { email, id: account.id });
    if (collision) d.fail(409, "ACCOUNT_EMAIL_IN_USE", "This login email is already in use");
    if (!current && input.password === undefined) invalid("account.password", "Enter an initial password");
    if (input.password !== undefined) {
        if (typeof input.password !== "string" || input.password.length < 12 || input.password.length > 72) {
            invalid("account.password", "Use 12 to 72 characters");
        }
        account.setPassword(input.password);
    }
    if (input.enabled !== undefined) account.set("disabled", !normalized("account.enabled", input.enabled, "bool"));
    account.setEmail(email);
    account.set("role", role);
    account.set(role + "_profile", profile.id);
    saveValidated(app, account);
    if (current && (input.password !== undefined || input.enabled === false || email !== current.email())) {
        for (const session of app.findRecordsByFilter("portal_sessions", "account = {:id}", "", 0, 0, { id: account.id })) app.delete(session);
    }
}

module.exports = { list, save, offering, groupInOffering };
