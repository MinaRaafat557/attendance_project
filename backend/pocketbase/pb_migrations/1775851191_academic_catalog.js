migrate((app) => {
    const schema = require("./pb_hooks/base-schema.js");
    const domain = require("./pb_hooks/attendance-domain.js");
    const get = (name) => app.findCollectionByNameOrId(name);
    const text = (name, max, required = false) => ({ name, type: "text", max, required });
    const rel = (name, collection, required = false) => ({
        name, type: "relation", collectionId: get(collection).id, maxSelect: 1, required,
    });
    const bool = (name) => ({ name, type: "bool" });
    const num = (name, max) => ({ name, type: "number", min: 0, max, onlyInt: true });
    function extend(collection, fields, indexes = []) {
        schema.addFields(collection, fields);
        schema.addIndexes(collection, indexes);
        app.save(collection);
        return collection;
    }
    function create(name, fields, indexes) {
        const collection = schema.collectionOrCreate(app, name, "base");
        schema.closeNativeRules(collection);
        return extend(collection, fields, indexes);
    }
    function insert(name, data) {
        const record = new Record(get(name));
        for (const [field, value] of Object.entries(data)) record.set(field, value);
        app.save(record);
        return record;
    }
    function patch(name, id, fields) {
        const keys = Object.keys(fields);
        app.db().newQuery("UPDATE " + name + " SET " + keys.map((field) => field + " = {:" + field + "}").join(",") +
            " WHERE id = {:id}").bind({ id, ...fields }).execute();
    }
    const all = (name) => Array.from(app.findRecordsByFilter(name, "", "id", 0, 0));
    create("departments", [text("code", 30, true), text("name", 100, true), bool("archived")], [
        "CREATE UNIQUE INDEX idx_departments_code ON departments (UPPER(code))",
    ]);
    create("academic_terms", [text("academic_year", 9, true), text("semester", 8, true),
        text("starts_on", 10, true), text("ends_on", 10, true), bool("archived")], [
        "CREATE UNIQUE INDEX idx_academic_terms_scope ON academic_terms (academic_year, semester)",
    ]);

    const subjects = get("subjects");
    subjects.fields.getByName("subject_code").required = false;
    extend(subjects, [rel("department_id", "departments"), bool("archived")]);
    for (const name of ["professors", "teaching_assistants", "students"]) {
        extend(get(name), [rel("department_id", "departments")]);
    }
    // Enrollment level replaces the older counters. Existing values remain available during cutover.
    const students = get("students");
    for (const name of ["academic_year", "level_semester"]) {
        const field = students.fields.getByName(name);
        field.required = false;
        field.min = 0;
    }
    app.save(students);
    const assistants = get("teaching_assistants");
    const assigned = assistants.fields.getByName("assigned_subjects");
    assigned.required = false;
    assigned.minSelect = 0;
    app.save(assistants);
    create("subject_offerings", [rel("subject_id", "subjects", true), rel("term_id", "academic_terms", true), bool("archived")], [
        "CREATE UNIQUE INDEX idx_subject_offering_pair ON subject_offerings (subject_id, term_id)",
    ]);
    extend(get("groups"), [rel("offering_id", "subject_offerings"), rel("legacy_group_id", "groups"), bool("archived")], [
        "CREATE UNIQUE INDEX idx_group_offering_section ON groups (offering_id, section_number) WHERE offering_id != ''",
    ]);
    extend(get("schedules"), [rel("offering_id", "subject_offerings"), bool("needs_review")]);
    extend(get("schedule_versions"), [rel("term_id", "academic_terms")]);
    create("enrollments", [rel("student_id", "students", true), rel("offering_id", "subject_offerings", true),
        rel("group_id", "groups"), bool("archived")], [
        "CREATE UNIQUE INDEX idx_enrollment_pair ON enrollments (student_id, offering_id)",
        "CREATE INDEX idx_enrollment_roster ON enrollments (offering_id, group_id, archived)",
    ]);
    create("teaching_assignments", [rel("offering_id", "subject_offerings", true), rel("group_id", "groups"),
        rel("professor_id", "professors"), rel("ta_id", "teaching_assistants"), bool("archived")], [
        "CREATE UNIQUE INDEX idx_teaching_assignment ON teaching_assignments (offering_id, group_id, professor_id, ta_id)",
    ]);
    extend(get("rooms"), [bool("archived")]);
    create("system_settings", [text("key", 30, true), num("warning", 100), num("danger", 100),
        num("critical", 100), num("late_minutes", 240)], ["CREATE UNIQUE INDEX idx_system_setting_key ON system_settings (key)"]);
    insert("system_settings", { key: "attendance", warning: 75, danger: 60, critical: 50, late_minutes: 15 });
    create("audit_logs", [text("actor", 48, true), text("action", 20, true), text("resource", 32, true),
        text("record_id", 32, true), { name: "occurred_at", type: "date", required: true }], [
        "CREATE INDEX idx_admin_audit_time ON audit_logs (occurred_at)",
    ]);
    create("migration_issues", [text("resource", 32, true), text("record_id", 32, true), text("issue", 160, true)], []);
    const issue = (resource, record_id, message) => insert("migration_issues", { resource, record_id, issue: message });

    const departments = new Map();
    for (const name of ["subjects", "professors", "teaching_assistants", "students"]) {
        for (const row of all(name)) {
            const department = row.getString("department").trim();
            if (!department) continue;
            const key = department.toLowerCase();
            if (!departments.has(key)) {
                let code = department.toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 22) || "DEPT";
                const taken = new Set(Array.from(departments.values(), (value) => value.getString("code")));
                const prefix = code;
                for (let i = 2; taken.has(code); i++) code = prefix + "-" + i;
                departments.set(key, insert("departments", { code, name: department }));
            }
            patch(name, row.id, { department_id: departments.get(key).id });
        }
    }

    const terms = new Map();
    function termFor(year, rawSemester) {
        const semester = domain.semester(rawSemester);
        const years = /^(\d{4})-(\d{4})$/.exec(year);
        if (!semester || !years || Number(years[2]) !== Number(years[1]) + 1) return null;
        const key = year + "/" + semester;
        if (!terms.has(key)) {
            const first = semester === "first";
            terms.set(key, insert("academic_terms", { academic_year: year, semester,
                starts_on: first ? years[1] + "-09-01" : years[2] + "-02-01",
                ends_on: first ? years[2] + "-01-31" : years[2] + "-08-31" }));
        }
        return terms.get(key);
    }
    const offerings = new Map();
    function offeringFor(subject, term) {
        if (!subject || !term) return null;
        const key = subject + "/" + term.id;
        if (!offerings.has(key)) offerings.set(key, insert("subject_offerings", { subject_id: subject, term_id: term.id }));
        return offerings.get(key);
    }
    for (const row of all("subjects")) {
        const canonical = row.getString("code");
        if (row.getString("subject_code") && row.getString("subject_code") !== canonical) {
            issue("subjects", row.id, "Legacy alternate code " + row.getString("subject_code") + " differs from catalog code " + canonical + ".");
        }
        offeringFor(row.id, termFor(row.getString("academic_year"), row.getString("semester")));
    }
    const legacyGroups = new Map(all("groups").map((row) => [row.id, row]));
    const derivedGroups = new Map();
    const rosterGroups = new Map();
    function groupFor(legacy, offer) {
        const key = legacy.id + "/" + offer.id;
        if (derivedGroups.has(key)) return derivedGroups.get(key);
        const section = legacy.getInt("section_number");
        const sectionKey = offer.id + "/" + section;
        if (rosterGroups.has(sectionKey)) return null;
        const group = insert("groups", { offering_id: offer.id, subject_id: offer.getString("subject_id"),
            legacy_group_id: legacy.id, section_number: section, group_name: legacy.getString("group_name"),
            max_capacity: legacy.getInt("max_capacity") });
        rosterGroups.set(sectionKey, group.id);
        derivedGroups.set(key, group);
        return group;
    }
    const teacherKeys = new Set();
    function convert(entry, source, id) {
        const offer = offeringFor(entry.subject_id, termFor(entry.academic_year, entry.semester));
        if (!offer) {
            issue(source, id, "Missing subject or recognized academic term.");
            return { needs_review: true };
        }
        const changes = { offering_id: offer.id };
        const legacy = legacyGroups.get(entry.group_id);
        if (entry.group_id) {
            const group = legacy && groupFor(legacy, offer);
            if (!group) {
                issue(source, id, "Group could not be mapped unambiguously to this offering.");
                return { needs_review: true };
            }
            changes.group_id = group.id;
        }
        for (const field of ["professor_id", "ta_id"]) {
            if (!entry[field]) continue;
            const key = [offer.id, changes.group_id || "", field, entry[field]].join("/");
            if (teacherKeys.has(key)) continue;
            insert("teaching_assignments", { offering_id: offer.id, group_id: changes.group_id || "", [field]: entry[field] });
            teacherKeys.add(key);
        }
        return changes;
    }
    const scheduleFields = ["subject_id", "group_id", "professor_id", "ta_id", "academic_year", "semester"];
    for (const row of all("schedules")) {
        const entry = Object.fromEntries(scheduleFields.map((field) => [field, row.getString(field)]));
        patch("schedules", row.id, convert(entry, "schedules", row.id));
    }
    for (const version of all("schedule_versions")) {
        const year = version.getString("academic_year");
        const semester = version.getString("semester");
        const term = termFor(year, semester);
        const snapshot = domain.json(version, "snapshot_json", []);
        const entries = Array.isArray(snapshot) ? snapshot.map((entry) => {
            const result = convert({ ...entry, academic_year: entry.academic_year || year, semester: entry.semester || semester },
                "schedule_versions", version.id);
            return result.needs_review ? entry : { ...entry, ...result };
        }) : snapshot;
        if (term) patch("schedule_versions", version.id, { term_id: term.id, snapshot_json: JSON.stringify(entries) });
    }
    const bySubject = new Map();
    for (const offer of offerings.values()) {
        const subject = offer.getString("subject_id");
        if (!bySubject.has(subject)) bySubject.set(subject, []);
        bySubject.get(subject).push(offer);
    }
    const members = new Map();
    const offersToReview = new Set();
    for (const group of legacyGroups.values()) {
        for (const id of domain.list(group.get("students"))) {
            if (!members.has(id)) members.set(id, new Set());
            members.get(id).add(group.id);
        }
    }
    for (const student of all("students")) {
        const oldGroupIds = members.get(student.id) || new Set();
        if (student.getString("group_id")) oldGroupIds.add(student.getString("group_id"));
        const subjectIds = new Set(domain.list(student.get("enrolled_subjects")).concat(domain.list(student.get("registered_courses"))));
        for (const subject of subjectIds) {
            const candidates = bySubject.get(subject) || [];
            if (candidates.length !== 1) {
                issue("students", student.id, "Enrollment term needs review for subject " + subject + ".");
                for (const offer of candidates) offersToReview.add(offer.id);
                continue;
            }
            const offer = candidates[0];
            const groups = Array.from(oldGroupIds, (id) => derivedGroups.get(id + "/" + offer.id)).filter(Boolean);
            if (groups.length > 1) {
                issue("students", student.id, "Multiple legacy groups for offering " + offer.id + ".");
                offersToReview.add(offer.id);
            }
            insert("enrollments", { student_id: student.id, offering_id: offer.id, group_id: groups.length === 1 ? groups[0].id : "" });
        }
    }
    for (const offer of offersToReview) {
        app.db().newQuery("UPDATE schedules SET needs_review = true WHERE offering_id = {:offer} AND is_active = true")
            .bind({ offer }).execute();
    }
});
