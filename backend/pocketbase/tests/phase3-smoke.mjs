import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";

const [base, credentialsPath] = process.argv.slice(2);
assert.match(base || "", /^http:\/\/127\.0\.0\.1:\d+$/);
const credentials = JSON.parse(readFileSync(credentialsPath, "utf8").replace(/^\uFEFF/, ""));
assert.match(credentials.identity, /@example\.invalid$/);
const browser = "/api/custom/auth/browser/";
const records = "/api/custom/admin/records/";
const path = (name) => "/api/collections/" + name + "/records";
const authCollection = "/api/collections/portal_accounts/";

async function request(url, { method = "GET", body, cookie, csrf, bearer, origin = base, operation } = {}) {
    const headers = { Origin: origin };
    if (cookie) headers.Cookie = cookie;
    if (csrf) headers["X-Attendance-CSRF"] = csrf;
    if (bearer) headers.Authorization = "Bearer " + bearer;
    if (operation) headers["Idempotency-Key"] = operation;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + url, { method, headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

function check(response, status, label) {
    assert.equal(response.status, status, label + " " + (response.body?.code || response.body?.message || "") +
        " " + Object.keys(response.body?.data || {}).join(","));
    return response.body;
}

const native = check(await request("/api/collections/_superusers/auth-with-password", {
    method: "POST", body: credentials,
}), 200, "Fixture operator").token;
async function create(name, body) {
    return check(await request(path(name), { method: "POST", body, bearer: native }), 200, "Create " + name);
}

const password = randomBytes(18).toString("base64url");
const subject = await create("subjects", { name_en: "Browser Fixture", name_ar: "اختبار", department: "Test",
    code: "P301", subject_code: "P301", level: 1 });
const tokenSet = {};
for (const [index, role, collection] of [
    [1, "professor", "professors"], [2, "ta", "teaching_assistants"], [3, "student", "students"], [4, "admin", null],
]) {
    const email = "browser-" + role + "@example.invalid";
    const name = "Browser " + role;
    const profile = collection ? await create(collection, role === "ta" ? { email, name, status: "active", assigned_subjects: [subject.id] } : {
        email, name_en: name, name_ar: "اختبار", national_id: String(90000000000100 + index), department: "Test",
        ...(role === "student" ? { faculty: "Test", major: "Test", level: "1", enrollment_status: "Active" } : {}),
    }) : null;
    await create("portal_accounts", {
        email, role, password, passwordConfirm: password, ...(profile ? { [role + "_profile"]: profile.id } : {}),
    });
    const response = await request(browser + "login", {
        method: "POST", body: { role, email, password, remember: role === "admin" },
    });
    const session = check(response, 200, "Sign in " + role);
    assert.equal(session.user.role, role);
    assert.ok(!session.access_token && !session.refresh_token);
    assert.match(session.csrf, /^[a-f0-9]{64}$/);
    const setCookie = response.headers.get("set-cookie");
    assert.match(setCookie, /^__Host-attendance=at_[A-Za-z0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict/);
    assert.equal(setCookie.includes("Max-Age=604800"), role === "admin");
    const active = { cookie: setCookie.split(";")[0], csrf: session.csrf, email, role };
    assert.equal(check(await request(browser + "me", active), 200, "Restore " + role).user.id, session.user.id);
    tokenSet[role] = active;
}
const admin = tokenSet.admin;
const student = tokenSet.student;
const roomBody = { room_code: "BROWSER-FIXTURE", building: "Test", capacity: 20, room_type: "Classroom", equipment: [] };
const createRoom = { method: "POST", body: roomBody };
assert.ok([401, 403].includes((await request(records + "rooms", { ...createRoom, cookie: admin.cookie })).status));
assert.ok([401, 403].includes((await request(records + "rooms", { ...admin, ...createRoom, origin: "https://example.invalid" })).status));
assert.ok([401, 403].includes((await request(records + "rooms", { ...student, ...createRoom })).status));
const room = check(await request(records + "rooms", { ...admin, ...createRoom }), 201, "Create room as app administrator").data;
assert.ok(check(await request(records + "rooms?page=1&perPage=10&sort=room_code", admin), 200, "Read admin room list")
    .data.items.some((row) => row.id === room.id));
check(await request(records + "sessions?status=Active&sort=-start_time&expand=schedule_id.subject_id", admin), 200,
    "Read operational session list");
const pinSetupPath = "/api/custom/admin/instructor-pin";
const instructor = check(await request(pinSetupPath, admin), 200, "List instructors in the admin portal")
    .data.find((item) => item.email === tokenSet.professor.email);
const setTerminalPin = { method: "POST", body: { account_id: instructor.id, pin: "0123" } };
check(await request(pinSetupPath, { ...setTerminalPin, cookie: admin.cookie }), 401, "Require CSRF for PIN changes");
check(await request(pinSetupPath, { ...setTerminalPin, ...tokenSet.professor }), 401, "Require admin for PIN reset");
check(await request(pinSetupPath, { ...setTerminalPin, ...admin }), 204, "Set terminal PIN in the admin portal");
assert.equal(check(await request(pinSetupPath, admin), 200, "Refresh PIN status")
    .data.find((item) => item.id === instructor.id).pin_configured, true);
check(await request("/api/custom/session/change-passcode", {
    ...tokenSet.professor, method: "POST", body: { current_passcode: "0123", new_passcode: "04567" },
}), 200, "Instructor can still change their terminal PIN");
check(await request("/api/custom/admin/terminal-status?room_id=" + room.id, admin), 200, "Inspect terminal room in the admin portal");
check(await request(records + "rooms/" + room.id, { ...admin, method: "DELETE" }), 204, "Delete unassigned test room");
check(await request(records + "portal_accounts", admin), 404, "Exclude infrastructure collections");

const enrollmentPath = "/api/custom/admin/face-enrollment";
const lookup = (field, value, account = admin) => request(enrollmentPath + "/lookup", {
    ...account, method: "POST", body: { field, value },
});
const issue = (body, account = admin) => request(enrollmentPath, { ...account, method: "POST", body });
const exchange = (code, action, operation = undefined) => request("/api/device/v1/face-enrollment", {
    method: "POST", body: { code, action }, operation,
});
check(await lookup("email", student.email, student), 401, "Students cannot look up enrollment matches");
const existing = check(await lookup("email", student.email.toUpperCase()), 200, "Find existing student by email").data.student;
assert.equal(existing.name, "Browser student");
check(await issue({ student_id: existing.id }, student), 401, "Students cannot issue face codes");
check(await issue({ student_id: existing.id }, tokenSet.professor), 401, "Professors cannot issue face codes");
check(await issue({ student_id: existing.id }, { cookie: admin.cookie }), 401, "Face issuance requires CSRF protection");
check(await issue({ student_id: existing.id }, { bearer: native }), 401, "Require the portal admin account");
assert.equal(check(await lookup("student_id_number", "900-FACE-3"), 200, "Detect a new student").data.student, null);
const details = { name_en: "New Face Student", name_ar: "طالب جديد", student_id_number: "900-FACE-3",
    email: "new-face@example.invalid", national_id: "90000000000999", faculty: "Test", major: "Test", level: "3" };
const newGrant = check(await issue({ student: details }), 201, "Create a Level 3 student and grant enrollment").data;
assert.equal(newGrant.student.level, "3");
assert.equal(newGrant.student.major, details.major);
check(await issue({ student: { ...details, email: details.email.toUpperCase() } }), 409, "Reject duplicate student creation");
assert.equal(check(await lookup("student_id_number", details.student_id_number), 200, "Find the newly created student").data.student.id,
    newGrant.student.id);
const replaced = check(await issue({ student_id: existing.id }), 201, "Grant enrollment to an existing record").data;
const approved = check(await issue({ student_id: existing.id }), 201, "Replace the previous enrollment code").data;
check(await exchange(replaced.code, "inspect"), 403, "Invalidate the replaced code");
assert.equal(check(await exchange(approved.code, "inspect"), 200, "Inspect admin-authorized enrollment").data.student.id, existing.id);
const operation = randomBytes(16).toString("hex");
check(await exchange(approved.code, "complete"), 400, "Require a completion key");
check(await exchange(approved.code, "complete", operation), 200, "Complete face registration");
check(await exchange(approved.code, "complete", operation), 200, "Retry the same face completion");
check(await exchange(approved.code, "complete", randomBytes(16).toString("hex")), 403, "Reject a second completion");
check(await exchange(approved.code, "inspect"), 403, "Reject inspecting a consumed code");
console.log("PASS admin-only camera enrollment, current and new students, duplicate checks and one-time codes");

const scope = { level: "1", semester: "first", academic_year: "2030-2031" };
const draft = check(await request("/api/custom/admin/schedule/save", {
    ...admin, method: "POST", body: { ...scope, entries: [], base_version_id: "" },
}), 200, "Save a draft as an app administrator").data.version_id;
const draftView = check(await request("/api/custom/admin/schedule?" + new URLSearchParams(scope), admin), 200, "Read app admin draft");
assert.equal(draftView.data.draft_version_id, draft);
check(await request("/api/custom/admin/schedule/publish", {
    ...admin, method: "POST", body: { version_id: draft },
}), 200, "Publish a draft as an app administrator");
assert.notEqual((await request(path("rooms"), admin)).status, 200);
const academic = "/api/custom/admin/academic/";
const add = async (name, body) => check(await request(academic + name, { ...admin, method: "POST", body }), 201, "Create " + name).data;
const edit = async (name, id, body) => check(await request(academic + name + "/" + id, { ...admin, method: "PATCH", body }), 200, "Edit " + name).data;
check(await request(academic + "subjects", student), 401, "Student cannot list the admin catalog");
check(await request(academic + "departments", { cookie: admin.cookie, method: "POST", body: { code: "CS", name: "Computing" } }),
    401, "Catalog writes require CSRF");
const department = await add("departments", { code: "CS", name: "Computing" });
const today = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Cairo", year: "numeric",
    month: "2-digit", day: "2-digit", weekday: "long", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
}).formatToParts().map((part) => [part.type, part.value]));
const yearStart = Number(today.month) >= 9 ? Number(today.year) : Number(today.year) - 1;
const currentSemester = Number(today.month) >= 2 && Number(today.month) <= 8 ? "second" : "first";
const termBody = (semester) => ({ academic_year: yearStart + "-" + (yearStart + 1), semester,
    starts_on: semester === "first" ? yearStart + "-09-01" : (yearStart + 1) + "-02-01",
    ends_on: semester === "first" ? (yearStart + 1) + "-01-31" : (yearStart + 1) + "-08-31" });
const term = await add("academic_terms", termBody(currentSemester));
const anotherTerm = await add("academic_terms", termBody(currentSemester === "first" ? "second" : "first"));
const subjectInput = { code: "db-101", name_en: "Databases", name_ar: "قواعد البيانات", department_id: department.id,
    level: "4", credit_hours: 3, subject_type: "both", description: "" };
const catalogSubject = await add("subjects", subjectInput);
assert.equal(catalogSubject.code, "DB-101");
check(await request(academic + "subjects", { ...admin, method: "POST", body: subjectInput }), 409, "Reject duplicate subject code");
const anotherSubject = await add("subjects", { ...subjectInput, code: "CS-102", offer_term_id: anotherTerm.id });
const offering = await add("subject_offerings", { subject_id: catalogSubject.id, term_id: term.id });
const anotherOffering = check(await request(academic + "subject_offerings?subject_id=" + anotherSubject.id, admin), 200,
    "List inline-created offering").data.items[0];
assert.equal(anotherOffering.term_id, anotherTerm.id);
const groupInput = { offering_id: offering.id, group_name: "Section A", section_number: 1, max_capacity: 1 };
const group = await add("groups", groupInput);
const anotherGroup = await add("groups", { ...groupInput, offering_id: anotherOffering.id, group_name: "Section B", section_number: 2 });
const fresh = await add("students", { name_en: "Catalog Student", name_ar: "طالب", email: "catalog-student@example.invalid",
    student_id_number: "CAT-1", national_id: "90000000000211", level: "4", faculty: "Engineering", major: "Computing",
    rfid_card_id: "0A:00:00:01", rfid_status: "active", account: { password } });
const withoutLogin = await add("teaching_assistants", { name: "Catalog TA", email: "catalog-ta@example.invalid" });
assert.equal(withoutLogin.account, null);
await edit("teaching_assistants", withoutLogin.id, { account: { password } });
check(await request(browser + "login", { method: "POST", body: { role: "ta", email: withoutLogin.email, password } }), 200, "Sign in as new TA");
check(await request(browser + "login", { method: "POST", body: { role: "student", email: fresh.email, password } }), 200, "Sign in as new student");
const faculty = await add("professors", { name_en: "Catalog Professor", name_ar: "أستاذ", email: "catalog-prof@example.invalid",
    national_id: "90000000000212", department_id: department.id, account: { password } });
check(await request(browser + "login", { method: "POST", body: { role: "professor", email: faculty.email, password } }), 200, "Sign in as new professor");
await add("teaching_assignments", { offering_id: offering.id, professor_id: faculty.id });
const registration = await add("enrollments", { offering_id: offering.id, student_id: fresh.id, group_id: group.id });
await add("enrollments", { offering_id: anotherOffering.id, student_id: fresh.id, group_id: anotherGroup.id });
check(await request(academic + "enrollments/" + registration.id, { ...admin, method: "PATCH",
    body: { group_id: anotherGroup.id } }), 400, "Reject wrong offering group");
const overflow = await add("students", { name_en: "Overflow Student", name_ar: "طالب", email: "overflow@example.invalid",
    student_id_number: "CAT-2", national_id: "90000000000213", level: "4", faculty: "Engineering", major: "Computing" });
check(await request(academic + "enrollments", { ...admin, method: "POST",
    body: { offering_id: offering.id, student_id: overflow.id, group_id: group.id } }), 409, "Enforce group capacity");
const auditorium = await add("rooms", { room_code: "CAT-101", building: "Campus", capacity: 30, room_type: "Classroom", equipment: [] });
const policy = { warning: 80, danger: 62, critical: 52, late_minutes: 1 };
await edit("system_settings", "attendance", policy);
assert.deepEqual(check(await request("/api/custom/attendance-policy", student), 200, "Read effective policy").data, policy);
const minute = Number(today.hour) * 60 + Number(today.minute);
const wall = (time) => String(Math.floor(time / 60)).padStart(2, "0") + ":" + String(time % 60).padStart(2, "0");
if (minute > 2 && minute < 1438) {
    const timetable = await request("/api/custom/admin/schedule/save", {
        ...admin, method: "POST", body: { level: "4", semester: term.semester, academic_year: term.academic_year, base_version_id: "",
            entries: [{ subject_id: catalogSubject.id, professor_id: faculty.id, room_id: auditorium.id, group_id: group.id,
                day_of_week: today.weekday.toLowerCase(), session_type: "section", start_time: wall(minute - 2),
                end_time: wall(Math.min(minute + 15, 1439)) }] },
    });
    const version = check(timetable, 200, "Save offering timetable").data.version_id;
    check(await request("/api/custom/admin/schedule/publish", { ...admin, method: "POST", body: { version_id: version } }),
        200, "Publish offering timetable");
    const device = check(await request("/api/custom/admin/devices", { ...admin, method: "POST",
        body: { room_id: auditorium.id, label: "Catalog terminal" } }), 201, "Provision term test device").data;
    const facultyAccount = check(await request(pinSetupPath, admin), 200, "List newly created instructors").data
        .find((item) => item.email === faculty.email);
    check(await request(pinSetupPath, { ...admin, method: "POST", body: { account_id: facultyAccount.id, pin: "0123" } }), 204, "Set subject instructor PIN");
    const useDevice = (route, body) => request("/api/device/v1/" + route, {
        method: "POST", body, bearer: device.device_token, operation: randomBytes(16).toString("hex"),
    });
    const opened = check(await useDevice("session/start", { pin: "0123" }), 200, "Open normalized roster session");
    assert.equal(opened.total, 1);
    check(await useDevice("attendance", { session_id: opened.session_id, rfid_uid: "0A:00:00:01" }), 200, "Register enrolled student");
    const mark = check(await request(path("attendance_records") + "?filter=" + encodeURIComponent('session_id="' + opened.session_id + '"'),
        { bearer: native }), 200, "Read attendance mark").items[0];
    assert.equal(mark.status, "Late");
    check(await useDevice("session/close", { session_id: opened.session_id, pin: "0123" }), 200, "Close normalized roster session");
    await edit("groups", group.id, { archived: true });
    assert.equal(check(await request(path("attendance_records") + "/" + mark.id, { bearer: native }), 200, "Archived groups preserve marks").status, "Late");
}
assert.ok(check(await request(academic + "audit_logs", admin), 200, "List administrative audit log").data.items.length > 10);
console.log("PASS academic catalog, optional accounts, scoped enrollment, policy and normalized attendance");
check(await request(browser + "login", { method: "POST", origin: "https://example.invalid",
    body: { role: "admin", email: admin.email, password } }), 403, "Reject foreign login");
check(await request(browser + "login", { method: "POST",
    body: { role: "admin", email: credentials.identity, password: credentials.password } }), 401, "Separate app admin credentials");
check(await request(browser + "logout", { ...admin, method: "POST" }), 204, "Revoke app admin cookie");
check(await request(browser + "me", admin), 401, "Verify cookie revocation");
console.log("PASS four roles, cookie lifetimes, native separation, CSRF and admin room controls");

const inbox = [];
const mailCommands = [];
const mail = createServer((stream) => {
    let buffer = "";
    let dataMode = false;
    let message = "";
    stream.setEncoding("utf8");
    stream.write("220 fixture.local ESMTP\r\n");
    stream.on("data", (chunk) => {
        buffer += chunk;
        while (buffer.includes("\r\n")) {
            const end = buffer.indexOf("\r\n");
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!dataMode) mailCommands.push(line.split(" ")[0]);
            if (dataMode) {
                if (line === ".") { inbox.push(message); stream.write("250 queued\r\n"); dataMode = false; }
                else message += line + "\r\n";
            } else if (line.startsWith("DATA")) {
                dataMode = true;
                message = "";
                stream.write("354 send message\r\n");
            } else if (line.startsWith("QUIT")) stream.end("221 bye\r\n");
            else stream.write("250 fixture.local\r\n");
        }
    });
});
await new Promise((resolve) => mail.listen(0, "127.0.0.1", resolve));
try {
    const settings = check(await request("/api/settings", { method: "PATCH", bearer: native, body: {
        meta: { appURL: base, senderName: "Fixture", senderAddress: "fixture@example.invalid" },
        smtp: { enabled: true, host: "127.0.0.1", port: mail.address().port, tls: false },
    } }), 200, "Enable loopback SMTP");
    assert.equal(settings.smtp.enabled, true);
    assert.equal(settings.smtp.port, mail.address().port);
    const resetRequest = (email) => request(authCollection + "request-password-reset", { method: "POST", body: { email } });
    check(await resetRequest("no-account@example.invalid"), 204, "Generic missing-account response");
    check(await resetRequest(student.email), 204, "Request reset");
    for (let i = 0; i < 120 && !inbox.length; i++) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(inbox.length, 1, "Send a link only to the existing account. SMTP commands: " + mailCommands.join(", "));
    const link = inbox[0].replace(/=\r\n/g, "").replace(/=3D/g, "=").match(/\/reset-password#token=([\w.-]+)/);
    assert.ok(link, "The reset email points to the portal");
    const newPassword = randomBytes(18).toString("base64url");
    const confirm = () => request(authCollection + "confirm-password-reset", { method: "POST",
        body: { token: link[1], password: newPassword, passwordConfirm: newPassword } });
    check(await confirm(), 204, "Confirm password reset");
    check(await confirm(), 400, "Reject reset token reuse");
    check(await request(browser + "me", student), 401, "Reset invalidates existing sessions");
    check(await request(browser + "login", { method: "POST", body: {
        role: "student", email: student.email, password: newPassword,
    } }), 200, "Sign in with the new password");
    console.log("PASS reset email routing, single use, and session revocation");
} finally {
    mail.close();
}
