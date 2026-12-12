const { semester } = require("./pb_hooks/attendance-domain.js");

module.exports = async function seedAcademic(origin, token, data) {
    async function request(path, method, body) {
        const response = await fetch(origin + path, { method, headers: { Authorization: "Bearer " + token,
            "Content-Type": "application/json" }, body: JSON.stringify(body) });
        if (!response.ok) throw new Error("Demo academic fixture " + path + ": " + await response.text());
        return response.json();
    }
    const add = async (name, body) => (await request("/api/custom/admin/academic/" + name, "POST", body)).data;
    const native = (name, id, body) => request("/api/collections/" + name + "/records/" + id, "PATCH", body);
    const terms = new Map();
    const departments = new Map();
    const offerings = new Map();
    const groups = new Map();
    const teachers = new Set();
    const originalGroups = new Map(data.groups.map((group) => [group.id, group]));

    async function offerFor(subject, year, value) {
        const termName = semester(value);
        const termKey = year + "/" + termName;
        if (!terms.has(termKey)) {
            const [start, end] = year.split("-");
            const first = termName === "first";
            terms.set(termKey, await add("academic_terms", { academic_year: year, semester: termName,
                starts_on: first ? start + "-09-01" : end + "-02-01",
                ends_on: first ? end + "-01-31" : end + "-08-31" }));
        }
        const term = terms.get(termKey);
        const key = subject + "/" + term.id;
        if (!offerings.has(key)) offerings.set(key, await add("subject_offerings", { subject_id: subject, term_id: term.id }));
        return offerings.get(key);
    }
    for (const name of ["subjects", "students", "professors", "teaching_assistants"]) {
        for (const row of data[name]) {
            if (!row.department) continue;
            const key = row.department.toLowerCase();
            if (!departments.has(key)) departments.set(key, await add("departments", { code: "D-" + (departments.size + 1), name: row.department }));
            await native(name, row.id, { department_id: departments.get(key).id });
        }
    }
    for (const row of data.subjects) await offerFor(row.id, row.academic_year, row.semester);
    for (const row of data.schedules) {
        const offer = await offerFor(row.subject_id, row.academic_year, row.semester);
        const legacy = originalGroups.get(row.group_id);
        let group = "";
        if (legacy) {
            const key = legacy.id + "/" + offer.id;
            if (!groups.has(key)) {
                const created = await add("groups", { offering_id: offer.id, group_name: legacy.group_name,
                    section_number: legacy.section_number, max_capacity: legacy.max_capacity });
                await native("groups", created.id, { legacy_group_id: legacy.id });
                groups.set(key, created.id);
            }
            group = groups.get(key);
        }
        for (const role of ["professor_id", "ta_id"]) {
            if (!row[role]) continue;
            const key = [offer.id, group, role, row[role]].join("/");
            if (teachers.has(key)) continue;
            await add("teaching_assignments", { offering_id: offer.id, group_id: group, [role]: row[role] });
            teachers.add(key);
        }
        await native("schedules", row.id, { offering_id: offer.id, group_id: group });
    }
    for (const student of data.students) {
        for (const subject of new Set([...student.registered_courses, ...student.enrolled_subjects])) {
            const matching = Array.from(offerings.values()).filter((offer) => offer.subject_id === subject);
            for (const offer of matching) await add("enrollments", { student_id: student.id, offering_id: offer.id,
                group_id: groups.get(student.group_id + "/" + offer.id) || "" });
        }
    }
};
