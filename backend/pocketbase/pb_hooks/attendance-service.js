const d = require("./attendance-domain.js");
const auth = require("./portal-access.js");
const faceEnrollment = require("./face-enrollment.js");
const academic = require("./academic-model.js");

const maxRoster = 10000;
const oneDay = d.day;
const attemptLimit = 5;
const attemptWindow = 5 * 60 * 1000;

function make(app, collection, values) {
    const record = new Record(app.findCollectionByNameOrId(collection));
    for (const field of Object.keys(values)) record.set(field, values[field]);
    app.save(record);
    return record;
}

function first(app, collection, filter, params = {}) {
    return app.findRecordsByFilter(collection, filter, "", 1, 0, params)[0] || null;
}

function readRecord(app, collection, id) {
    if (!d.validId(id)) return null;
    return first(app, collection, "id = {:id}", { id });
}

function activeAccount(app, id, role) {
    const field = role === "ta" ? "ta_profile" : "professor_profile";
    const record = first(app, "portal_accounts", field + " = {:id} && role = {:role}", { id, role });
    return record && auth.profileFor(app, record) ? record : null;
}

function staffForSchedule(app, schedule) {
    const professor = schedule.getString("professor_id");
    const ta = schedule.getString("ta_id");
    const offering = schedule.getString("offering_id");
    const assignments = offering ? academic.instructors(app, offering, schedule.getString("group_id")) : null;
    return [
        professor && (!assignments || assignments.some((row) => row.getString("professor_id") === professor)) &&
            activeAccount(app, professor, "professor"),
        ta && (!assignments || assignments.some((row) => row.getString("ta_id") === ta)) && activeAccount(app, ta, "ta"),
    ].filter(Boolean);
}

function enrollments(student) {
    return new Set(d.list(student.get("enrolled_subjects")));
}

function studentIsActive(student) {
    const blocked = ["inactive", "graduated", "suspended", "disabled"];
    return !blocked.includes(student.getString("enrollment_status").trim().toLowerCase());
}

function buildRoster(app, schedule) {
    const offeringId = schedule.getString("offering_id");
    if (offeringId) {
        const groupId = schedule.getString("group_id");
        const ids = academic.enrollmentRows(app, offeringId, groupId).map((row) => row.getString("student_id"));
        if (ids.length > maxRoster) d.fail(409, "ROSTER_TOO_LARGE", "The class roster exceeds the terminal limit");
        return (ids.length ? app.findRecordsByIds("students", ids) : []).filter(studentIsActive)
            .map((student) => student.id).sort();
    }
    const subject = schedule.getString("subject_id");
    const groupId = schedule.getString("group_id");
    const level = schedule.getString("level");
    const section = schedule.getString("section_number");
    const groupMembers = groupId ? d.list(app.findRecordById("groups", groupId).get("students")) : [];
    const students = groupId
        ? app.findRecordsByFilter("students", "group_id = {:group}", "", 0, 0, { group: groupId })
        : app.findRecordsByFilter("students", "level = {:level}", "", 0, 0, { level });
    const candidates = new Map(Array.from(students).map((student) => [student.id, student]));
    if (groupMembers.length) {
        for (const student of app.findRecordsByIds("students", groupMembers)) candidates.set(student.id, student);
    }
    const roster = [];
    for (const student of candidates.values()) {
        if (!studentIsActive(student) || !enrollments(student).has(subject)) continue;
        if (!groupId && section) {
            const group = readRecord(app, "groups", student.getString("group_id"));
            if (group?.getString("section_number") !== section) continue;
        }
        roster.push(student.id);
    }
    if (roster.length > maxRoster) d.fail(409, "ROSTER_TOO_LARGE", "The class roster exceeds the terminal limit");
    return roster.sort();
}

function roomSchedule(app, room, now) {
    const midnight = d.localMidnight(now);
    const entries = [];
    for (const localDay of [midnight, midnight + d.day]) {
        const term = academic.scopeForDay(app, localDay);
        const weekday = d.weekdays[new Date(localDay).getUTCDay()];
        const schedules = app.findRecordsByFilter(
            "schedules",
            "room_id = {:room} && day_of_week = {:weekday} && semester = {:semester} && academic_year = {:academic_year} && is_active = true",
            "start_time", 0, 0, { room, weekday, ...term }
        );
        for (const schedule of schedules) {
            if (schedule.getString("offering_id")) {
                const offer = readRecord(app, "subject_offerings", schedule.getString("offering_id"));
                const catalogSubject = offer && readRecord(app, "subjects", offer.getString("subject_id"));
                const catalogTerm = offer && readRecord(app, "academic_terms", offer.getString("term_id"));
                const group = readRecord(app, "groups", schedule.getString("group_id"));
                const classroom = readRecord(app, "rooms", room);
                if (!offer || !catalogSubject || !catalogTerm || [offer, catalogSubject, catalogTerm, group, classroom]
                    .some((row) => row?.getBool("archived"))) continue;
                const date = new Date(localDay).toISOString().slice(0, 10);
                if (date < catalogTerm.getString("starts_on") || date > catalogTerm.getString("ends_on")) continue;
            }
            const window = d.occurrence(now, schedule.getString("start_time"), schedule.getString("end_time"), localDay);
            entries.push({ schedule, window, date: new Date(localDay).toISOString().slice(0, 10) });
        }
    }
    return entries;
}

function chooseRoomSlot(entries) {
    return d.chooseWindow(entries.filter(({ schedule, window }) => window && schedule.getString("version_id") && !schedule.getBool("needs_review"))
        .map(({ schedule, window }) => ({ ...window, schedule })));
}

function occurrenceKey(app, schedule, date) {
    const group = readRecord(app, "groups", schedule.getString("group_id"));
    const cohort = group?.getString("legacy_group_id") || schedule.getString("group_id") || schedule.getString("section_number") || schedule.getString("level");
    return [schedule.getString("subject_id"), schedule.getString("session_type"), cohort,
        date, schedule.getString("start_time")].join(":");
}

function hasOccurrence(app, schedule, date) {
    return first(app, "sessions", "occurrence_key = {:key}", { key: occurrenceKey(app, schedule, date) });
}

function legacyActive(app, room) {
    return first(app, "sessions", "status = 'Active' && occurrence_key = '' && schedule_id.room_id = {:room}", { room });
}

function lookupCredential(app, token) {
    if (typeof token !== "string" || !/^dev_[A-Za-z0-9]{64}$/.test(token)) {
        d.fail(401, "DEVICE_UNAUTHORIZED", "Device credential required");
    }
    const device = first(app, "attendance_devices", "token_hash = {:digest} && revoked = false", { digest: $security.sha256(token) });
    if (!device) d.fail(401, "DEVICE_UNAUTHORIZED", "Device credential required");
    return device;
}

function markSeen(app, device, now) {
    const last = d.timestamp(device.getString("last_seen"));
    if (Number.isFinite(last) && now - last < 60000) return;
    device.set("last_seen", new Date(now).toISOString());
    app.save(device);
}

function ok(body) {
    return { status: 200, body: { status: "ok", ...body } };
}

function reject(status, code, message) {
    return { status, body: { status: "error", code, message } };
}

function canTryPin(app, scopes, now) {
    return !scopes.some((scope) => {
        const row = first(app, "attendance_pin_limits", "scope = {:scope}", { scope });
        return row && row.getInt("attempts") >= attemptLimit && d.timestamp(row.getString("reset_at")) > now;
    });
}

function failedPin(app, scopes, now) {
    for (const scope of scopes) {
        const row = first(app, "attendance_pin_limits", "scope = {:scope}", { scope });
        const reset = row && d.timestamp(row.getString("reset_at")) > now;
        const resetAt = reset ? row.getString("reset_at") : new Date(now + attemptWindow).toISOString();
        if (!row) {
            make(app, "attendance_pin_limits", { scope, attempts: 1, reset_at: resetAt });
        } else {
            row.set("attempts", reset ? row.getInt("attempts") + 1 : 1);
            row.set("reset_at", resetAt);
            app.save(row);
        }
    }
}

function pinMatches(account, value) {
    const stored = account.getRaw("terminal_pin");
    return Boolean(stored && stored.validate(value));
}

function staffScope(account) {
    return "account:" + account.id;
}

function authenticatePin(app, device, accounts, candidate, now) {
    if (!accounts.length) return { rejection: reject(403, "BAD_PIN", "Incorrect instructor PIN") };
    const scopes = ["device:" + device.id, "room:" + device.getString("room_id"), ...accounts.map(staffScope)];
    if (!canTryPin(app, scopes, now)) {
        return { rejection: reject(429, "RATE_LIMITED", "Too many PIN attempts. Try again later") };
    }
    const matches = accounts.filter((account) => pinMatches(account, candidate));
    if (matches.length !== 1) {
        failedPin(app, scopes, now);
        if (matches.length > 1) {
            app.logger().warn("Assigned instructors matched the same terminal PIN", "room", device.getString("room_id"));
        }
        return { rejection: reject(403, "BAD_PIN", "Incorrect instructor PIN") };
    }
    return { account: matches[0] };
}

function attendanceFor(app, session) {
    return app.findRecordsByFilter("attendance_records", "session_id = {:id}", "", 0, 0, { id: session.id });
}

function rosterFor(app, session) {
    if (session.getString("occurrence_key")) return d.list(d.json(session, "roster_snapshot", []));
    return attendanceFor(app, session).map((row) => row.getString("student_id"));
}

function appendMark(app, session, studentId, subjectId, status, time, details = {}) {
    return make(app, "attendance_records", {
        session_id: session.id, student_id: studentId, subject_id: subjectId, status,
        check_in_time: new Date(time).toISOString(), verified: true, ...details,
    });
}

function updateCounts(app, session) {
    const totals = d.count(attendanceFor(app, session));
    session.set("present_count", totals.present + totals.late);
    session.set("late_count", totals.late);
    session.set("absent_count", totals.absent);
    session.set("excused_count", totals.excused);
    app.save(session);
    return totals;
}

function closeSession(app, session, time, actor) {
    if (session.getString("status") !== "Active") return;
    const roster = rosterFor(app, session);
    const seen = new Set(attendanceFor(app, session).map((item) => item.getString("student_id")));
    const schedule = app.findRecordById("schedules", session.getString("schedule_id"));
    for (const studentId of roster) {
        if (!seen.has(studentId)) appendMark(app, session, studentId, schedule.getString("subject_id"), "Absent", time);
    }
    session.set("status", "Closed");
    session.set("end_time", new Date(time).toISOString());
    session.set("closed_by", actor);
    updateCounts(app, session);
}

function openForRoom(app, room, now) {
    const session = first(app, "sessions", "room_id = {:room} && status = 'Active' && occurrence_key != ''", { room });
    if (session && d.timestamp(session.getString("scheduled_end")) <= now) {
        closeSession(app, session, d.timestamp(session.getString("scheduled_end")), "schedule");
        return null;
    }
    return session;
}

function courseDetails(app, schedule) {
    const subject = app.findRecordById("subjects", schedule.getString("subject_id"));
    return {
        name: subject.getString("name_en") || subject.getString("name_ar"),
        code: subject.getString("code"),
    };
}

function roomState(app, session) {
    if (!session) return ok({ active: false });
    const { name, code } = courseDetails(app, app.findRecordById("schedules", session.getString("schedule_id")));
    const label = [name, code].map((value) => value.replace(/[^\x20-\x7e]/g, "").trim()).find(Boolean);
    return ok({
        active: true, session_id: session.id, course_name: (label || "Session active").slice(0, 16),
        present: session.getInt("present_count"), total: session.getInt("total_students"),
    });
}

function open(app, device, presentSession, input, now) {
    if (presentSession) return reject(409, "SESSION_ACTIVE", "A session is already open in this room");
    const room = device.getString("room_id");
    if (legacyActive(app, room)) {
        return reject(409, "SESSION_ACTIVE", "Resolve the legacy active session in this room before starting another");
    }
    const slot = chooseRoomSlot(roomSchedule(app, room, now));
    if (!slot) return reject(404, "NO_SCHEDULE", "No published class is available in this room");
    const schedule = slot.schedule;
    if (hasOccurrence(app, schedule, slot.date)) {
        return reject(409, "SESSION_CLOSED", "This class occurrence already has a session");
    }

    const instructor = authenticatePin(app, device, staffForSchedule(app, schedule), input.pin, now);
    if (instructor.rejection) return instructor.rejection;
    const roster = buildRoster(app, schedule);
    const session = make(app, "sessions", {
        schedule_id: schedule.id, room_id: room, occurrence_key: occurrenceKey(app, schedule, slot.date),
        professor_id: schedule.getString("professor_id"), ta_id: schedule.getString("ta_id"),
        opened_by: instructor.account.id, status: "Active",
        scheduled_start: new Date(slot.start).toISOString(), scheduled_end: new Date(slot.end).toISOString(),
        start_time: new Date(now).toISOString(), roster_snapshot: roster, total_students: roster.length,
    });
    return roomState(app, session);
}

function checkIn(app, session, input, now) {
    const student = first(app, "students", "rfid_card_id = {:card}", { card: input.rfid_uid });
    if (!student) return reject(404, "UNKNOWN_CARD", "Card is not registered");
    if (student.getString("rfid_status") !== "active" || !studentIsActive(student)) {
        return reject(403, "CARD_INACTIVE", "Card is inactive");
    }
    const schedule = app.findRecordById("schedules", session.getString("schedule_id"));
    const subject = schedule.getString("subject_id");
    if (!rosterFor(app, session).includes(student.id)) {
        const offering = schedule.getString("offering_id");
        const enrolled = offering ? academic.enrollmentRows(app, offering).some((row) => row.getString("student_id") === student.id)
            : enrollments(student).has(subject);
        return enrolled
            ? reject(403, "WRONG_GROUP", "Student is outside this roster")
            : reject(403, "NOT_ENROLLED", "Student is not enrolled");
    }
    if (first(app, "attendance_records", "session_id = {:id} && student_id = {:student}", { id: session.id, student: student.id })) {
        return reject(409, "ALREADY_RECORDED", "Attendance has already been recorded");
    }
    appendCheckIn(app, session, student.id, subject, now);
    updateCounts(app, session);
    return ok({ present: session.getInt("present_count"), total: session.getInt("total_students"), lcd_message: "Card recorded" });
}

function appendCheckIn(app, session, studentId, subjectId, now, details) {
    const status = d.attendanceStatus(now, d.timestamp(session.getString("scheduled_start")), academic.policy(app).late_minutes);
    appendMark(app, session, studentId, subjectId, status, now, details);
    return status;
}

function requireFaceDevice(device) {
    if (!device.getBool("face_enabled")) {
        d.fail(403, "CAMERA_NOT_ENABLED", "This device is not authorized for camera attendance");
    }
}

function faceCheckIn(app, device, session, input, now) {
    const roster = new Set(rosterFor(app, session));
    const students = app.findRecordsByIds("students", input.student_ids);
    if (students.length !== input.student_ids.length ||
        students.some((student) => !roster.has(student.id) || !studentIsActive(student))) {
        return reject(403, "INVALID_FACE_ROSTER", "Every student must be active and on this session roster");
    }
    if (faceEnrollment.registeredIds(app, input.student_ids).length !== input.student_ids.length) {
        return reject(403, "FACE_ENROLLMENT_REQUIRED", "Every student must have a completed administrator-approved face enrollment");
    }

    const subjectId = app.findRecordById("schedules", session.getString("schedule_id")).getString("subject_id");
    const previous = new Map(attendanceFor(app, session).map((row) => [row.getString("student_id"), row.getString("status")]));
    let changed = false;
    const results = input.student_ids.map((studentId) => {
        const existing = previous.get(studentId);
        if (existing) return { student_id: studentId, status: existing, recorded: false };
        const status = appendCheckIn(app, session, studentId, subjectId, now, { face_device_id: device.id });
        changed = true;
        return { student_id: studentId, status, recorded: true };
    });
    if (changed) updateCounts(app, session);
    return ok({ results });
}

function executeDevice(app, device, action, input, now) {
    const session = openForRoom(app, device.getString("room_id"), now);
    if (action === "start") return open(app, device, session, input, now);
    if (!session || session.id !== input.session_id) return reject(409, "SESSION_CLOSED", "Room session is unavailable");
    if (action === "attendance") return checkIn(app, session, input, now);
    if (action === "face") return faceCheckIn(app, device, session, input, now);

    const account = readRecord(app, "portal_accounts", session.getString("opened_by"));
    const accounts = account && auth.profileFor(app, account) ? [account] : [];
    const instructor = authenticatePin(app, device, accounts, input.pin, now);
    if (instructor.rejection) return instructor.rejection;
    closeSession(app, session, now, instructor.account.id);
    return ok({ active: false });
}

function normalizeInput(action, input) {
    const body = {};
    if (action !== "start") {
        if (!d.validId(input.session_id)) d.fail(400, "INVALID_REQUEST", "A session ID is required");
        body.session_id = input.session_id;
    }
    if (action === "attendance") {
        body.rfid_uid = d.uid(input.rfid_uid);
        if (!body.rfid_uid) d.fail(400, "INVALID_REQUEST", "A supported RFID UID is required");
    } else if (action === "face") {
        const ids = input.student_ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some((id) => !d.validId(id))) {
            d.fail(400, "INVALID_REQUEST", "Provide between 1 and 50 student IDs");
        }
        body.student_ids = [...new Set(ids)].sort();
    } else {
        if (!d.pin(input.pin)) d.fail(400, "INVALID_REQUEST", "PIN must contain four to eight digits");
        body.pin = input.pin;
    }
    return body;
}

function deviceCurrent(app, token, now) {
    return d.transaction(app, (tx) => {
        const device = lookupCredential(tx, token);
        markSeen(tx, device, now);
        return roomState(tx, openForRoom(tx, device.getString("room_id"), now));
    });
}

function faceRoster(app, token, now) {
    return d.transaction(app, (tx) => {
        const device = lookupCredential(tx, token);
        requireFaceDevice(device);
        markSeen(tx, device, now);
        const session = openForRoom(tx, device.getString("room_id"), now);
        if (!session) return ok({ active: false });
        const roster = rosterFor(tx, session);
        const registered = faceEnrollment.registeredIds(tx, roster);
        const students = registered.length ? tx.findRecordsByIds("students", registered) : [];
        return ok({
            active: true, session_id: session.id, student_ids: roster,
            face_student_ids: registered, face_students: students.map(faceEnrollment.displayDetails),
            marked_student_ids: attendanceFor(tx, session).map((row) => row.getString("student_id")),
        });
    });
}

function deviceWrite(app, token, action, key, input, now) {
    if (typeof key !== "string" || !/^[a-f0-9]{32}$/.test(key)) {
        d.fail(400, "INVALID_REQUEST", "A valid Idempotency-Key header is required");
    }
    const normalized = normalizeInput(action, input);
    return d.transaction(app, (tx) => {
        const device = lookupCredential(tx, token);
        if (action === "face") requireFaceDevice(device);
        const fingerprint = $security.hs256(JSON.stringify([action, normalized]), token);
        const existing = first(tx, "attendance_operations", "device_id = {:id} && operation_key = {:key}", { id: device.id, key });
        if (existing) {
            if (!$security.equal(existing.getString("input_hash"), fingerprint)) {
                return reject(409, "IDEMPOTENCY_CONFLICT", "Operation key is already in use");
            }
            const body = d.json(existing, "response", null);
            if (!body) throw new Error("Stored device operation response is unreadable");
            return { status: existing.getInt("http_status"), body };
        }
        const result = executeDevice(tx, device, action, normalized, now);
        markSeen(tx, device, now);
        if (result.status !== 429) {
            make(tx, "attendance_operations", {
                device_id: device.id, operation_key: key, input_hash: fingerprint,
                http_status: result.status, response: result.body, expires_at: new Date(now + oneDay).toISOString(),
            });
        }
        return result;
    });
}

function correct(app, principal, input, bulk, now) {
    if (!d.validId(input.session_id) || !d.marks.includes(input.status) ||
        typeof input.reason !== "string" || input.reason.trim().length < 3 || input.reason.trim().length > 400) {
        d.fail(400, "INVALID_CORRECTION", "Session, attendance status and a reason of 3 to 400 characters are required");
    }
    return d.transaction(app, (tx) => {
        const session = readRecord(tx, "sessions", input.session_id);
        if (!session) d.fail(404, "SESSION_NOT_FOUND", "Session not found");
        const schedule = tx.findRecordById("schedules", session.getString("schedule_id"));
        if (!auth.canReadSession(principal, session, schedule)) {
            d.fail(403, "FORBIDDEN", "Session is outside your assignment");
        }
        if (!["Active", "Closed"].includes(session.getString("status"))) {
            d.fail(409, "INVALID_SESSION_STATE", "Only active or closed sessions support corrections");
        }
        const roster = new Set(rosterFor(tx, session));
        const requested = bulk ? (input.student_ids ?? Array.from(roster)) : [input.student_id];
        if (!Array.isArray(requested) || !requested.length || requested.length > maxRoster ||
            requested.some((id) => !d.validId(id) || !roster.has(id))) {
            d.fail(400, "INVALID_CORRECTION_ROSTER", "Every selected student must belong to this session's roster");
        }
        const previous = new Map(attendanceFor(tx, session).map((row) => [row.getString("student_id"), row]));
        let changed = 0;
        for (const studentId of new Set(requested)) {
            const row = previous.get(studentId);
            const status = row?.getString("status") || "";
            if (status === input.status) continue;
            if (row) {
                row.set("status", input.status);
                row.set("verified", true);
                tx.save(row);
            } else {
                appendMark(tx, session, studentId, schedule.getString("subject_id"), input.status, now);
            }
            make(tx, "attendance_corrections", {
                session_id: session.id, student_id: studentId, actor_id: principal.sub, actor_role: principal.role,
                previous_status: status, new_status: input.status, reason: input.reason.trim(),
                changed_at: new Date(now).toISOString(),
            });
            changed++;
        }
        updateCounts(tx, session);
        return { session_id: session.id, changed, status: input.status };
    });
}

function provisionDevice(app, input) {
    const room = readRecord(app, "rooms", input.room_id);
    const label = typeof input.label === "string" ? input.label.trim() : "";
    if (!room || !label || label.length > 100) d.fail(400, "INVALID_DEVICE", "Provide a room and a device label");
    const token = "dev_" + $security.randomString(64);
    const device = make(app, "attendance_devices", {
        room_id: room.id, label, token_hash: $security.sha256(token), face_enabled: input.face_enabled === true,
    });
    return { device_id: device.id, room_id: room.id, device_token: token };
}

function revokeDevice(app, id) {
    const device = readRecord(app, "attendance_devices", id);
    if (!device) d.fail(404, "DEVICE_NOT_FOUND", "Device not found");
    device.set("revoked", true);
    app.save(device);
}

function instructorAccounts(app) {
    const records = app.findRecordsByFilter("portal_accounts",
        "(role = 'professor' || role = 'ta') && disabled = false", "email", 0, 0);
    return Array.from(records).flatMap((account) => {
        const profile = auth.profileFor(app, account);
        if (!profile) return [];
        return [{
            id: account.id, role: profile.role, email: account.email(),
            name: profile.record.getString("name_en") || profile.record.getString("name") ||
                profile.record.getString("name_ar") || account.email(),
            pin_configured: Boolean(account.getString("terminal_pin:hash")),
        }];
    });
}

function roomDrafts(app, principal, roomId, now) {
    const timetable = require("./timetable.js");
    const today = d.localMidnight(now);
    const scopes = new Map();
    for (const day of [today, today + d.day]) {
        const date = new Date(day);
        const term = academic.scopeForDay(app, day);
        const key = term.semester + term.academic_year;
        if (!scopes.has(key)) scopes.set(key, { term, days: [] });
        scopes.get(key).days.push({ weekday: d.weekdays[date.getUTCDay()], date: date.toISOString().slice(0, 10) });
    }
    const result = [];
    for (const { term, days } of scopes.values()) {
        for (const level of ["1", "2", "3", "4"]) {
            const draft = timetable.read(app, principal, { level, ...term }, now);
            for (const [index, item] of (draft.draft_entries || []).entries()) {
                const day = days.find((value) => value.weekday === item.day_of_week);
                if (!day || item.room_id !== roomId) continue;
                const subject = readRecord(app, "subjects", item.subject_id);
                result.push({
                    id: draft.draft_version_id + "-" + index, date: day.date,
                    start: item.start_time, end: item.end_time,
                    name: subject?.getString("name_en") || subject?.getString("name_ar") || "Draft class",
                });
            }
        }
    }
    return result;
}

function terminalStatus(app, principal, roomId, now) {
    if (!readRecord(app, "rooms", roomId)) d.fail(404, "ROOM_NOT_FOUND", "Room not found");
    const devices = app.findRecordsByFilter("attendance_devices", "room_id = {:room} && revoked = false", "label", 0, 0, { room: roomId });
    const entries = roomSchedule(app, roomId, now);
    const selected = chooseRoomSlot(entries)?.schedule.id;
    const active = first(app, "sessions",
        "room_id = {:room} && status = 'Active' && occurrence_key != '' && scheduled_end > {:cutoff}",
        { room: roomId, cutoff: new Date(now).toISOString().replace("T", " ") });
    const legacy = Boolean(legacyActive(app, roomId));
    const schedule = entries.map(({ schedule, window, date }) => {
        const staff = staffForSchedule(app, schedule);
        let state = "READY";
        if (schedule.getBool("needs_review")) state = "NEEDS_REVIEW";
        else if (!schedule.getString("version_id")) state = "UNPUBLISHED";
        else if (active?.getString("schedule_id") === schedule.id && window) state = "ACTIVE";
        else if (!window) state = "OUTSIDE_WINDOW";
        else if (active || legacy) state = "ROOM_BUSY";
        else if (schedule.id !== selected) state = "OTHER_CLASS_SELECTED";
        else if (hasOccurrence(app, schedule, date)) state = "OCCURRENCE_USED";
        else if (!staff.length) state = "NO_INSTRUCTOR";
        else if (!staff.some((account) => account.getString("terminal_pin:hash"))) state = "NO_PIN";
        return {
            id: schedule.id, date, state, ...courseDetails(app, schedule),
            start: schedule.getString("start_time"), end: schedule.getString("end_time"),
            missing_assignment: !staff.length,
        };
    });
    return {
        current: roomState(app, active).body, legacy, schedule,
        drafts: roomDrafts(app, principal, roomId, now),
        devices: Array.from(devices).map((device) => ({
            id: device.id, label: device.getString("label"), face_enabled: device.getBool("face_enabled"),
            last_seen: device.getString("last_seen"),
            recently_seen: d.timestamp(device.getString("last_seen")) >= now - 3 * d.minute,
        })),
    };
}

function setPin(app, id, newPin) {
    if (!d.pin(newPin)) d.fail(400, "INVALID_PIN", "PIN must contain four to eight digits");
    const account = readRecord(app, "portal_accounts", id);
    if (!account || !["professor", "ta"].includes(account.getString("role"))) {
        d.fail(404, "INSTRUCTOR_NOT_FOUND", "An instructor portal account is required");
    }
    account.set("terminal_pin", newPin);
    app.save(account);
}

function changePin(app, principal, input, now) {
    if (!d.pin(input.current_passcode) || !d.pin(input.new_passcode)) {
        d.fail(400, "INVALID_PIN", "PINs must contain four to eight digits");
    }
    return d.transaction(app, (tx) => {
        const account = activeAccount(tx, principal.sub, principal.role);
        if (!account) return reject(403, "FORBIDDEN", "Instructor account is unavailable");
        const scopes = [staffScope(account)];
        if (!canTryPin(tx, scopes, now)) return reject(429, "RATE_LIMITED", "Try again later");
        if (!pinMatches(account, input.current_passcode)) {
            failedPin(tx, scopes, now);
            return reject(403, "BAD_PIN", "Incorrect current PIN");
        }
        account.set("terminal_pin", input.new_passcode);
        tx.save(account);
        return ok({});
    });
}

function closeOverdue(app, now) {
    let failures = 0;
    const cutoff = new Date(now).toISOString().replace("T", " ");
    const candidates = app.findRecordsByFilter("sessions",
        "status = 'Active' && occurrence_key != '' && scheduled_end <= {:cutoff}",
        "scheduled_end", 100, 0, { cutoff });
    for (const candidate of candidates) {
        try {
            d.transaction(app, (tx) => {
                const session = tx.findRecordById("sessions", candidate.id);
                const end = d.timestamp(session.getString("scheduled_end"));
                if (end <= now) closeSession(tx, session, end, "schedule");
            });
        } catch (error) {
            failures++;
            const ops = require("./operations.js");
            if (!ops.privateLogging()) {
                app.logger().error("Unable to close scheduled attendance", "session", candidate.id, "error", String(error));
            }
        }
    }
    return failures;
}

function expireOperations(app, now) {
    const cutoff = new Date(now).toISOString().replace("T", " ");
    app.db().newQuery("DELETE FROM attendance_operations WHERE expires_at <= {:cutoff}").bind({ cutoff }).execute();
    app.db().newQuery("DELETE FROM attendance_pin_limits WHERE reset_at <= {:cutoff}").bind({ cutoff }).execute();
}

module.exports = {
    rosterFor, deviceCurrent, faceRoster, deviceWrite, correct, provisionDevice, revokeDevice, setPin, changePin, closeOverdue, expireOperations,
    instructorAccounts, terminalStatus,
};
