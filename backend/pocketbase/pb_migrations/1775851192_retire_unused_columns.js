migrate((app) => {
    const domain = require("./pb_hooks/attendance-domain.js");
    for (const [collection, canonical, legacy] of [
        ["students", "enrolled_subjects", "registered_courses"],
        ["professors", "assigned_subjects", "assigned_courses"],
    ]) {
        for (const row of app.findRecordsByFilter(collection, "", "id", 0, 0)) {
            const combined = new Set(domain.list(row.get(canonical)).concat(domain.list(row.get(legacy))));
            app.db().newQuery("UPDATE " + collection + " SET " + canonical + " = {:value} WHERE id = {:id}")
                .bind({ id: row.id, value: JSON.stringify(Array.from(combined)) }).execute();
        }
    }
    app.db().newQuery("UPDATE students SET enrollment_status = 'Active' WHERE enrollment_status = ''").execute();
    const retired = {
        subjects: ["subject_code"],
        professors: ["password", "password_hash", "session_pin", "session_passcode", "passcode_updated_at", "active_session_status", "last_login", "assigned_courses"],
        students: ["password_hash", "warning_count", "last_seen", "status", "attendance_percentage", "absence_percentage", "registered_courses"],
        teaching_assistants: ["password_hash"],
    };
    for (const [name, columns] of Object.entries(retired)) {
        const collection = app.findCollectionByNameOrId(name);
        collection.indexes = Array.from(collection.indexes).filter((index) => !index.includes("idx_subjects_subject_code"));
        for (const column of columns) {
            if (collection.fields.getByName(column)) collection.fields.removeByName(column);
        }
        app.save(collection);
    }
});
