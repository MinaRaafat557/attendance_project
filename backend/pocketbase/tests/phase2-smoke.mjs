// Run against a fresh disposable PocketBase database bound to loopback.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [origin, credentialsPath, statePath, mode] = process.argv.slice(2);
assert.match(origin || "", /^http:\/\/127\.0\.0\.1:\d+$/);
assert.ok(credentialsPath, "Provide the disposable database superuser credential file");
const credentials = JSON.parse(readFileSync(credentialsPath, "utf8").replace(/^\uFEFF/, ""));
assert.match(credentials.identity, /@example\.invalid$/, "Use a synthetic superuser");
const db = (collection) => "/api/collections/" + collection + "/records";
const key = () => randomBytes(16).toString("hex");
let admin;

async function request(method, path, body, token = admin, operation) {
    const headers = {};
    if (token) headers.Authorization = "Bearer " + token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (operation) headers["Idempotency-Key"] = operation;
    const response = await fetch(origin + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
    });
    const text = await response.text();
    return { status: response.status, data: text ? JSON.parse(text) : null };
}

function expect(result, status, label) {
    assert.equal(result.status, status, label + " (" + JSON.stringify(result.data) + ")");
    return result.data;
}

async function create(collection, body) {
    return expect(await request("POST", db(collection), body), 200, "Fixture " + collection);
}

async function portal(role, profile) {
    const email = profile.email;
    const password = randomBytes(18).toString("base64url");
    const account = await create("portal_accounts", {
        email, password, passwordConfirm: password, role, [role + "_profile"]: profile.id,
    });
    const login = expect(await request("POST", "/api/custom/auth/login", { role, email, password }, null), 200, "Portal sign-in");
    return { id: account.id, token: login.access_token };
}

admin = expect(await request("POST", "/api/collections/_superusers/auth-with-password", credentials, null), 200, "Admin login").token;
if (mode === "resume") {
    await resumeFixture();
    process.exit(0);
}

const clock = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Cairo", year: "numeric", month: "numeric", weekday: "long",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});
const clockParts = () => Object.fromEntries(clock.formatToParts().map((part) => [part.type, part.value]));
const minutesSinceMidnight = (value) => Number(value.hour) * 60 + Number(value.minute);
let parts = clockParts();
while (minutesSinceMidnight(parts) >= 1438) {
    await new Promise((resolve) => setTimeout(resolve, 5000));
    parts = clockParts();
}
const minute = minutesSinceMidnight(parts);
const month = Number(parts.month);
const year = Number(parts.year);
const schoolYear = month >= 9 ? year : year - 1;
const scope = { level: "1", semester: month >= 2 && month <= 8 ? "second" : "first",
    academic_year: schoolYear + "-" + (schoolYear + 1) };
function wall(time) {
    return String(Math.floor(time / 60)).padStart(2, "0") + ":" + String(time % 60).padStart(2, "0");
}

const professor = await create("professors", { name_en: "Fixture Professor", name_ar: "Fixture", department: "Test",
    email: "phase2-prof@example.invalid", national_id: "80000000000001" });
const otherProfessor = await create("professors", { name_en: "Other Professor", name_ar: "Fixture", department: "Test",
    email: "phase2-other@example.invalid", national_id: "80000000000002" });
const professorAuth = await portal("professor", professor);
const otherAuth = await portal("professor", otherProfessor);
const subject = await create("subjects", { name_en: "Fixture Course", name_ar: "Fixture", department: "Test",
    code: "P201", subject_code: "P201", level: 1 });
const ta = await create("teaching_assistants", { name: "Fixture Teaching Assistant", email: "phase2-ta@example.invalid",
    assigned_subjects: [subject.id], status: "active" });
const taAuth = await portal("ta", ta);
const room = await create("rooms", { room_code: "P2-A", building: "Fixture", capacity: 35 });
const otherRoom = await create("rooms", { room_code: "P2-B", building: "Fixture", capacity: 35 });
const group = await create("groups", { subject_id: subject.id, group_name: "Fixture Group", section_number: 1 });
const otherGroup = await create("groups", { subject_id: subject.id, group_name: "Other Group", section_number: 2 });
const makeStudent = (i, groupId) => create("students", {
    name_en: "Fixture Student " + i, name_ar: "Fixture", national_id: String(80000000000010 + i),
    email: "phase2-student-" + i + "@example.invalid", faculty: "Test", major: "Test", level: "1",
    group_id: groupId, registered_courses: [subject.id], enrollment_status: "Active",
    rfid_card_id: "B1:00:00:0" + i, rfid_status: "active",
});

const [first, second, third, outside, outsideTwo] = [
    await makeStudent(1, group.id), await makeStudent(2, group.id),
    await makeStudent(3, group.id), await makeStudent(4, otherGroup.id),
    await makeStudent(5, otherGroup.id),
];
const studentAuth = await portal("student", first);
const activeTime = { day_of_week: parts.weekday.toLowerCase(),
    start_time: wall(Math.max(0, minute - 3)), end_time: wall(Math.min(1439, minute + 25)) };
const entry = { ...scope, ...activeTime, subject_id: subject.id, professor_id: professor.id, group_id: group.id,
    room_id: room.id, session_type: "lecture" };
const save = (entries, base = "") => request("POST", "/api/custom/admin/schedule/save", { ...scope, base_version_id: base, entries });
const publish = (versionId) => request("POST", "/api/custom/admin/schedule/publish", { version_id: versionId });
const schedules = () => request("GET", db("schedules"));
const view = () => request("GET", "/api/custom/admin/schedule?" + new URLSearchParams(scope));
const device = (roomId) => request("POST", "/api/custom/admin/devices", { room_id: roomId, label: "Fixture" });
const deviceA = expect(await device(room.id), 201, "Provision room A").data;
const deviceB = expect(await device(otherRoom.id), 201, "Provision room B").data;
const cameraB = expect(await request("POST", "/api/custom/admin/devices", {
    room_id: otherRoom.id, label: "Camera fixture", face_enabled: true,
}), 201, "Provision room B camera").data;
const token = deviceA.device_token;
const terminal = (method, route, body, credential = token, operation = key()) =>
    request(method, "/api/device/v1/" + route, body, credential, operation);
const pin = "0" + String(100000 + randomBytes(2).readUInt16BE());
const sectionPin = String(300000 + randomBytes(2).readUInt16BE());
const staffSetup = "/api/custom/admin/instructor-pin";
const roomStatus = "/api/custom/admin/terminal-status?room_id=" + room.id;
const instructorSetup = async () => expect(await request("GET", staffSetup), 200, "List instructor PIN status")
    .data.find((item) => item.id === professorAuth.id);
assert.equal((await instructorSetup()).pin_configured, false);
expect(await request("GET", staffSetup, undefined, professorAuth.token), 401, "Instructor cannot list PIN setup");
expect(await request("GET", roomStatus, undefined, professorAuth.token), 401, "Instructor cannot inspect terminal setup");
expect(await request("POST", "/api/custom/admin/instructor-pin", { account_id: professorAuth.id, pin }), 204, "Set instructor PIN");
expect(await request("POST", "/api/custom/admin/instructor-pin", { account_id: taAuth.id, pin: sectionPin }), 204, "Set TA PIN");
expect(await terminal("GET", "session/current", undefined, professorAuth.token), 401, "Portal token rejected by terminal");
expect(await terminal("POST", "session/start", { pin }), 404, "Unpublished room unavailable");
const configuredInstructor = await instructorSetup();
assert.equal(configuredInstructor.pin_configured, true);
assert.deepEqual(Object.keys(configuredInstructor).sort(), ["id", "role", "email", "name", "pin_configured"].sort());
const unpublishedRoom = expect(await request("GET", roomStatus), 200, "Inspect unpublished room").data;
assert.equal(unpublishedRoom.current.active, false);
assert.equal(unpublishedRoom.schedule.length, 0);
assert.equal(unpublishedRoom.devices.some((item) => item.id === deviceA.device_id && item.recently_seen), true);

for (const row of [
    { ...entry, professor_id: otherProfessor.id, group_id: otherGroup.id },
    { ...entry, room_id: otherRoom.id, group_id: otherGroup.id },
    { ...entry, room_id: otherRoom.id, professor_id: otherProfessor.id },
]) {
    const invalid = expect(await save([entry, row]), 409, "Reject timetable overlap");
    assert.equal(invalid.code, "TIMETABLE_CONFLICT");
}
const before = { ...entry, start_time: "09:00", end_time: "10:00" };
const after = { ...entry, start_time: "10:00", end_time: "11:00" };
const adjacentDraft = expect(await save([before, after]), 200, "Allow an adjacent slot").data.version_id;
const firstDraft = expect(await save([entry]), 200, "Save valid draft").data.version_id;
assert.equal(expect(await request("GET", roomStatus), 200, "Inspect own unpublished room draft").data.drafts.length, 1);
const stale = expect(await save([entry]), 200, "Save concurrent draft").data.version_id;
const sameSavedAt = new Date().toISOString();
for (const version of [adjacentDraft, firstDraft, stale]) {
    expect(await request("PATCH", db("schedule_versions") + "/" + version, { saved_at: sameSavedAt }), 200, "Set identical fixture timestamps");
}
assert.equal(expect(await schedules(), 200, "Read schedules").totalItems, 0);
assert.deepEqual(expect(await view(), 200, "Read draft").data.draft_entries, [entryWithDefaults(entry)]);
expect(await publish(firstDraft), 200, "Publish timetable");
assert.equal(expect(await request("GET", roomStatus), 200, "Inspect published room timetable").data.drafts.length, 0);
expect(await publish(stale), 409, "Reject stale publication");
const nextLevelSubject = await create("subjects", { name_en: "Fixture Level Two", name_ar: "Fixture", department: "Test",
    code: "P202", subject_code: "P202", level: 2 });
const nextLevelGroup = await create("groups", { subject_id: nextLevelSubject.id, group_name: "Level Two", section_number: 1 });
const otherLevel = { ...scope, level: "2" };
const crossLevel = expect(await request("POST", "/api/custom/admin/schedule/save", {
    ...otherLevel, base_version_id: "",
    entries: [{ ...entry, ...otherLevel, subject_id: nextLevelSubject.id, group_id: nextLevelGroup.id }],
}), 409, "Reject a room overlap across levels");
assert.equal(crossLevel.code, "TIMETABLE_CONFLICT");
console.log("PASS isolated drafts, three conflict types, and stale revision rejection");

const startId = key();
assert.equal(expect(await request("GET", roomStatus), 200, "Inspect ready room").data.schedule.some((item) => item.state === "READY"), true);
const opened = expect(await terminal("POST", "session/start", { pin }, token, startId), 200, "Open room");
assert.equal(opened.total, 3);
assert.equal(opened.present, 0);
assert.equal(expect(await terminal("POST", "session/start", { pin }, token, startId), 200, "Replay start").session_id, opened.session_id);
const session = opened.session_id;
assert.equal(expect(await request("GET", roomStatus), 200, "Inspect open room").data.current.session_id, session);
assert.equal(expect(await terminal("POST", "session/start", { pin }), 409, "Separate start sees active session").code, "SESSION_ACTIVE");
expect(await terminal("GET", "face-roster"), 403, "Keep the roster private from ordinary terminals");
expect(await terminal("POST", "face-attendance", { session_id: session, student_ids: [first.id] }), 403,
    "Keep face check-in private from ordinary terminals");
expect(await terminal("POST", "face-attendance", { session_id: session, student_ids: [first.id] }, cameraB.device_token),
    409, "Reject camera check-in for another room");
const localDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Cairo", dateStyle: "short" }).format();
const subjectQuery = "?" + new URLSearchParams({ subject_id: subject.id, date_from: localDate, date_to: localDate });
const subjectExport = "/api/custom/attendance/subject-export" + subjectQuery;
assert.deepEqual(expect(await request("GET", subjectExport), 200, "Exclude active sessions from subject exports").data.sessions, []);
assert.equal(expect(await request("GET", "/api/custom/attendance/export?session_id=" + session), 409,
    "Wait for the active session to close before exporting").code, "REPORT_PENDING");
const scan = (rfid_uid, credential = token, operation = key()) => terminal("POST", "attendance", {
    session_id: session, rfid_uid,
}, credential, operation);
const tap = key();
expect(await scan("B1:00:00:01", deviceB.device_token), 409, "Reject wrong room");
expect(await scan("B1:00:00:04"), 403, "Reject wrong group");
const success = expect(await scan("B1000001", token, tap), 200, "Accept eligible RFID");
assert.deepEqual(expect(await scan("B1:00:00:01", token, tap), 200, "Replay check-in"), success);
assert.equal(expect(await scan("B1:00:00:01"), 409, "Reject separate duplicate").code, "ALREADY_RECORDED");
assert.equal(expect(await scan("B1:00:00:02", token, tap), 409, "Reject changed operation input").code, "IDEMPOTENCY_CONFLICT");
expect(await request("PATCH", "/api/custom/admin/student/" + second.id, { rfid_card_id: "B1:FF:00:02", rfid_status: "active" }), 200, "Replace card");
expect(await scan("B1:00:00:02"), 404, "Old card no longer works");

const audit = await Promise.all([scan("B1:FF:00:02"), scan("B1:FF:00:02")]);
assert.deepEqual(audit.map((result) => result.status).sort(), [200, 409]);
const correction = { session_id: session, student_id: second.id, status: "Excused", reason: "Fixture documented correction" };
const reportUrl = "/api/custom/attendance-report?session_id=" + session;
const pending = expect(await request("GET", reportUrl, undefined, professorAuth.token), 200, "Live roster includes pending rows");
assert.equal(pending.records.find((row) => row.student_id === third.id).status, "Pending");
expect(await request("POST", "/api/custom/record-attendance", correction, otherAuth.token), 403, "Reject unassigned correction");
expect(await request("POST", "/api/custom/record-attendance", { ...correction, reason: "" }, professorAuth.token), 400, "Require a reason");
expect(await request("POST", "/api/custom/attendance/bulk-mark", {
    session_id: session, status: "Absent", student_ids: [second.id, outside.id], reason: "Fixture invalid bulk selection",
}, professorAuth.token), 400, "Reject the entire invalid bulk selection");
expect(await request("POST", "/api/custom/record-attendance", correction, professorAuth.token), 200, "Record a correction");

const section = { ...entry, session_type: "section", room_id: otherRoom.id, group_id: otherGroup.id, professor_id: "", ta_id: ta.id };
const nextDraft = expect(await save([entry, section], firstDraft), 200, "Save timetable replacement").data.version_id;
expect(await publish(nextDraft), 200, "Publish replacement");
const restored = expect(await terminal("GET", "session/current"), 200, "Read room state after publication");
assert.equal(restored.session_id, session);
const closed = { session_id: session, pin };
assert.equal(expect(await terminal("POST", "session/close", { session_id: session, pin: sectionPin }), 403,
    "Another instructor cannot close the opener's session").code, "BAD_PIN");
const closeId = key();
expect(await terminal("POST", "session/close", closed, token, closeId), 200, "Close room");
expect(await terminal("POST", "session/close", closed, token, closeId), 200, "Replay close");
expect(await scan("B1:00:00:03"), 409, "Reject late request to closed room");
expect(await terminal("POST", "session/start", { pin }), 409, "Do not re-open the same room occurrence");
const report = expect(await request("GET", reportUrl, undefined, professorAuth.token), 200, "Read attendance report");
assert.equal(report.summary.present, 1);
assert.equal(report.summary.absent, 1);
assert.equal(report.summary.excused, 1);
assert.equal(report.summary.attendance_percentage, 50);
const dashboard = expect(await request("GET", "/api/custom/professor/dashboard-stats", undefined, professorAuth.token), 200, "Read staff dashboard");
assert.equal(dashboard.data.avg_attendance_rate, 50);
const mine = expect(await request("GET", reportUrl, undefined, studentAuth.token), 200, "Student's own report");
assert.deepEqual(mine.records.map((row) => row.student_id), [first.id]);
const exported = expect(await request("GET", "/api/custom/attendance/export?session_id=" + session, undefined, professorAuth.token), 200, "Read export rows");
assert.deepEqual(exported.data.records.map((row) => row.status).sort(), ["Absent", "Excused", "Present"]);
const subjectRows = expect(await request("GET", subjectExport), 200, "Read Cairo-day subject export").data.sessions;
assert.deepEqual(subjectRows.map((row) => [row.session_id, row.date]), [[session, localDate]]);
const aggregate = expect(await request("GET", "/api/custom/attendance-report" + subjectQuery), 200, "Read Cairo-day subject report");
assert.equal(aggregate.overall.attendance_percentage, 50);
const counts = expect(await request("GET", db("sessions") + "/" + session), 200, "Read session counters");
assert.deepEqual([counts.present_count, counts.late_count, counts.absent_count, counts.excused_count], [1, 0, 1, 1]);
const history = expect(await request("GET", db("attendance_corrections")), 200, "Read correction history");
assert.equal(history.items[0].previous_status, "Present");
assert.equal(history.items[0].new_status, "Excused");
assert.equal(history.items[0].actor_id, professor.id);
expect(await request("POST", "/api/custom/admin/devices/" + deviceA.device_id + "/revoke"), 204, "Revoke room device");
expect(await terminal("GET", "session/current"), 401, "Reject revoked device");
console.log("PASS room and PIN binding, idempotency, concurrent taps, card replacement, correction history, close, reporting and exports");

const startedSection = expect(await terminal("POST", "session/start", { pin: sectionPin }, deviceB.device_token), 200, "TA opens a section");
assert.equal(startedSection.total, 2);
const sectionSession = startedSection.session_id;
const badRoster = [outside.id, "fictional00000x"];
expect(await request("PATCH", db("sessions") + "/" + sectionSession, { roster_snapshot: badRoster }), 200, "Inject disposable rollback fixture");
const sectionClose = { session_id: sectionSession, pin: sectionPin };
expect(await terminal("POST", "session/close", sectionClose, deviceB.device_token), 500, "Abort failed close");
const afterFailure = expect(await request("GET", db("attendance_records") + "?filter=" +
    encodeURIComponent("session_id = '" + sectionSession + "'")), 200, "Check rollback");
assert.equal(afterFailure.totalItems, 0);
assert.equal(expect(await terminal("GET", "session/current", undefined, deviceB.device_token), 200, "Check failed close state").active, true);
expect(await request("PATCH", db("sessions") + "/" + sectionSession, { roster_snapshot: [outside.id, outsideTwo.id] }), 200, "Restore fixture roster");
console.log("PASS TA-owned section and failed-close rollback");

const faceRoster = () => terminal("GET", "face-roster", undefined, cameraB.device_token);
assert.deepEqual(expect(await faceRoster(), 200, "Read the camera's room roster").student_ids.sort(), [outside.id, outsideTwo.id].sort());
const faceMark = (student_ids, operation = key()) => terminal("POST", "face-attendance",
    { session_id: sectionSession, student_ids }, cameraB.device_token, operation);
const unregisteredRoster = expect(await faceRoster(), 200, "Hide unregistered students from the recognition roster");
assert.deepEqual(unregisteredRoster.face_student_ids, []);
assert.deepEqual(unregisteredRoster.face_students, []);
assert.equal(expect(await faceMark([outsideTwo.id]), 403, "Reject a mark without a completed face enrollment").code,
    "FACE_ENROLLMENT_REQUIRED");
const registeredAt = new Date().toISOString();
await create("face_enrollments", { student_id: outsideTwo.id, code_hash: randomBytes(32).toString("hex"),
    expires_at: registeredAt, used_at: registeredAt, registered_at: registeredAt, issued_by: professorAuth.id });
const registeredRoster = expect(await faceRoster(), 200, "Read the administrator-approved recognition roster");
assert.deepEqual(registeredRoster.face_student_ids, [outsideTwo.id]);
assert.deepEqual(registeredRoster.face_students, [{ id: outsideTwo.id, name: "Fixture Student 5", level: "1", major: "Test" }]);
expect(await faceMark([outsideTwo.id, first.id]), 403, "Reject the whole batch if a student is outside the roster");
assert.deepEqual(expect(await faceRoster(), 200, "Verify that the invalid batch did not write").marked_student_ids, []);
const operation = key();
const cameraResult = expect(await faceMark([outsideTwo.id, outsideTwo.id], operation), 200, "Record one attendance row per student");
assert.deepEqual(cameraResult.results, [{ student_id: outsideTwo.id, status: "Present", recorded: true }]);
assert.deepEqual(expect(await faceMark([outsideTwo.id], operation), 200, "Replay the camera batch"), cameraResult);
assert.equal(expect(await faceMark([outsideTwo.id]), 200, "Accept an already recorded student safely").results[0].recorded, false);
const cameraMarks = expect(await request("GET", db("attendance_records") + "?filter=" +
    encodeURIComponent("session_id = '" + sectionSession + "'")), 200, "Read the persisted camera mark");
assert.equal(cameraMarks.totalItems, 1);
assert.equal(cameraMarks.items[0].face_device_id, cameraB.device_id);
console.log("PASS camera authorization, room and roster scope, atomic validation, replay and check-in provenance");
if (statePath) {
    writeFileSync(statePath, JSON.stringify({
        device: deviceB.device_token, pin: sectionPin, session: sectionSession, outside: outside.id,
        outsideCard: "B1:00:00:04", lecturePin: pin, scope, entries: [entry, section], activeVersion: nextDraft,
    }), { mode: 0o600 });
}

function entryWithDefaults(row) {
    return { ...row, lecture_slot: "", ta_id: "", section_number: "" };
}

async function resumeFixture() {
    const fixture = JSON.parse(readFileSync(statePath, "utf8"));
    const terminal = (method, route, body) => request(method, "/api/device/v1/" + route, body, fixture.device, key());
    const recovered = expect(await terminal("GET", "session/current"), 200, "Recover active room after restart");
    assert.equal(recovered.session_id, fixture.session);
    assert.equal(recovered.total, 2);

    const check = terminal("POST", "attendance", { session_id: fixture.session, rfid_uid: fixture.outsideCard });
    const close = terminal("POST", "session/close", { session_id: fixture.session, pin: fixture.pin });
    const [tap, act] = await Promise.all([check, close]);
    expect(act, 200, "Close while students are tapping");
    assert.ok([200, 409].includes(tap.status), JSON.stringify(tap.data));
    const rows = expect(await request("GET", db("attendance_records") + "?filter=" +
        encodeURIComponent("session_id = '" + fixture.session + "'")), 200, "Check race result").items;
    assert.equal(rows.length, 2);
    assert.equal(rows.find((row) => row.student_id === fixture.outside).status, tap.status === 200 ? "Present" : "Absent");

    const [original, section] = fixture.entries;
    const start = section.start_time.split(":").map(Number);
    const nextMinute = start[0] * 60 + start[1] + 1;
    const next = String(Math.floor(nextMinute / 60)).padStart(2, "0") + ":" + String(nextMinute % 60).padStart(2, "0");
    const revision = expect(await request("POST", "/api/custom/admin/schedule/save", {
        ...fixture.scope, entries: [original, { ...section, start_time: next }], base_version_id: fixture.activeVersion,
    }), 200, "Save second section occurrence").data.version_id;
    expect(await request("POST", "/api/custom/admin/schedule/publish", { version_id: revision }), 200, "Publish second occurrence");
    const badPin = fixture.pin === "0000" ? "9999" : "0000";
    for (let i = 0; i < 5; i++) expect(await terminal("POST", "session/start", { pin: badPin }), 403, "Reject incorrect PIN");
    expect(await terminal("POST", "session/start", { pin: fixture.pin }), 429, "Throttle repeated PIN failures");

    const limits = expect(await request("GET", db("attendance_pin_limits")), 200, "Read test throttle state").items;
    for (const row of limits) {
        expect(await request("PATCH", db("attendance_pin_limits") + "/" + row.id, {
            reset_at: new Date(Date.now() - 1000).toISOString(),
        }), 200, "Advance the fixture cooldown");
    }
    const overdue = expect(await terminal("POST", "session/start", { pin: fixture.pin }), 200, "Start after cooldown");
    const cutoff = new Date(Date.now() - 30000).toISOString();
    expect(await request("PATCH", db("sessions") + "/" + overdue.session_id, { scheduled_end: cutoff }), 200, "Make fixture overdue");
    const cron = await request("POST", "/api/crons/close_due_attendance_sessions");
    if (cron.status !== 200 && cron.status !== 204) throw new Error("Scheduled closure job did not run: " + cron.status);
    let final;
    for (let attempt = 0; attempt < 30; attempt++) {
        final = expect(await request("GET", db("sessions") + "/" + overdue.session_id), 200, "Read scheduled close");
        if (final.status === "Closed") break;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(final.status, "Closed");
    assert.equal(final.absent_count, 2);
    assert.equal(final.closed_by, "schedule");
    const moved = expect(await request("POST", "/api/custom/admin/schedule/save", {
        ...fixture.scope, entries: [{ ...original, room_id: section.room_id }], base_version_id: revision,
    }), 200, "Move completed lecture to a different room").data.version_id;
    expect(await request("POST", "/api/custom/admin/schedule/publish", { version_id: moved }), 200, "Publish room move");
    assert.equal(expect(await terminal("POST", "session/start", { pin: fixture.lecturePin }), 409, "Keep moved occurrence closed").code,
        "SESSION_CLOSED");
    console.log("PASS restart recovery, concurrent scan/close, PIN throttling, scheduled closure and room reassignment");
}
