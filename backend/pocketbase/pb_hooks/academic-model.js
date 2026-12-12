const d = require("./attendance-domain.js");

function policy(app) {
    const row = app.findRecordsByFilter("system_settings", "key = 'attendance'", "", 1, 0)[0];
    return { warning: row.getInt("warning"), danger: row.getInt("danger"),
        critical: row.getInt("critical"), late_minutes: row.getInt("late_minutes") };
}

function warningLevel(policy, pct, total) {
    if (!total || pct >= policy.warning) return "ok";
    if (pct >= policy.danger) return "warning";
    if (pct >= policy.critical) return "danger";
    return "critical";
}

function enrollmentRows(app, offer, group = "") {
    if (!offer) return [];
    return app.findRecordsByFilter("enrollments",
        "offering_id = {:offer} && archived = false" + (group ? " && group_id = {:group}" : ""),
        "student_id", 0, 0, { offer, group });
}

function academicTerm(app, localDay) {
    const date = new Date(localDay).toISOString().slice(0, 10);
    return app.findRecordsByFilter("academic_terms", "archived = false && starts_on <= {:date} && ends_on >= {:date}",
        "", 1, 0, { date })[0];
}

function scopeForDay(app, day) {
    const term = academicTerm(app, day);
    return term ? { academic_year: term.getString("academic_year"), semester: term.getString("semester") } : d.termAt(day);
}

function subjectsForStudent(app, student) {
    const rows = app.findRecordsByFilter("enrollments", "student_id = {:id}", "", 0, 0, { id: student.id });
    const ids = new Set(d.list(student.get("enrolled_subjects")));
    const normalized = new Set();
    const current = new Set();
    for (const row of rows) {
        const offering = app.findRecordById("subject_offerings", row.getString("offering_id"));
        const subject = offering.getString("subject_id");
        normalized.add(subject);
        if (!row.getBool("archived") && !offering.getBool("archived")) current.add(subject);
    }
    return [...Array.from(ids).filter((subject) => !normalized.has(subject)), ...current];
}

function subjectsForInstructor(app, profile, role) {
    const field = role === "ta" ? "ta_id" : "professor_id";
    const ids = new Set(d.list(profile.get("assigned_subjects")));
    for (const row of app.findRecordsByFilter("teaching_assignments", field + " = {:id} && archived = false", "", 0, 0, { id: profile.id })) {
        ids.add(app.findRecordById("subject_offerings", row.getString("offering_id")).getString("subject_id"));
    }
    return Array.from(ids);
}
function instructors(app, offer, group) {
    return app.findRecordsByFilter("teaching_assignments",
        "offering_id = {:offer} && archived = false && (group_id = '' || group_id = {:group})", "", 0, 0, { offer, group });
}

function absencePercentage(app, id) {
    const records = app.findRecordsByFilter("attendance_records",
        "student_id = {:id} && session_id.status = 'Closed'", "", 0, 0, { id });
    const counts = d.count(records);
    const total = counts.present + counts.absent + counts.late;
    return total ? Math.round(10000 * counts.absent / total) / 100 : 0;
}

module.exports = { policy, warningLevel, enrollmentRows, academicTerm, scopeForDay, subjectsForStudent,
    subjectsForInstructor, instructors, absencePercentage };
