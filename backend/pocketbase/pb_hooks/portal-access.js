const roles = {
    admin: null,
    professor: "professors",
    student: "students",
    ta: "teaching_assistants",
};
const accessSeconds = 30 * 60;
const refreshSeconds = 7 * 24 * 60 * 60;

function requestData(c) {
    const info = c.requestInfo();
    return info.body || {};
}

function bearer(c) {
    const header = c.requestInfo().headers?.authorization;
    if (typeof header !== "string") return "";
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    return match ? match[1] : "";
}

function profileIsActive(record, role) {
    const disabled = ["inactive", "suspended", "graduated", "disabled"];
    const status = record.getString("status").trim().toLowerCase();
    const enrollment = record.getString("enrollment_status").trim().toLowerCase();
    return !disabled.includes(status) && (role !== "student" || !disabled.includes(enrollment));
}

function profileFor(app, account) {
    if (account.getBool("disabled")) return null;
    const role = account.getString("role");
    if (!Object.prototype.hasOwnProperty.call(roles, role)) return null;
    const populated = Object.keys(roles).filter((key) => roles[key] && account.getString(key + "_profile"));
    if (role === "admin") return populated.length === 0 ? { role, record: account, account } : null;
    if (populated.length !== 1 || populated[0] !== role) return null;
    const id = account.getString(role + "_profile");
    try {
        const record = app.findRecordById(roles[role], id);
        if (!profileIsActive(record, role)) return null;
        return { role, record, account };
    } catch (error) {
        return null;
    }
}

function sessionFromToken(app, token, kind) {
    const formats = {
        access: /^at_[A-Za-z0-9]{64}$/,
        refresh: /^rt_[A-Za-z0-9]{64}$/,
        logout: /^lt_[A-Za-z0-9]{64}$/,
    };
    const format = formats[kind];
    if (!format.test(token)) return null;
    const field = kind + "_hash";
    try {
        return app.findFirstRecordByFilter("portal_sessions", field + " = {:digest}", {
            digest: $security.sha256(token),
        });
    } catch (error) {
        return null;
    }
}

function expiry(session, field) {
    return Date.parse(session.getString(field).replace(" ", "T"));
}

function activePrincipal(app, session, isAccess) {
    const now = Date.now();
    if (!session || !(expiry(session, "refresh_expires") > now)) return null;
    if (isAccess && !(expiry(session, "access_expires") > now)) return null;
    try {
        const account = app.findRecordById("portal_accounts", session.getString("account"));
        const key = account.tokenKey();
        if (!key || !$security.equal(session.getString("account_key_hash"), $security.sha256(key))) return null;
        const principal = profileFor(app, account);
        if (!principal || principal.role !== session.getString("role") || principal.record.id !== session.getString("profile_id")) return null;
        return principal;
    } catch (error) {
        return null;
    }
}

function writeTokens(app, session, until, fixedAccess = false) {
    const now = Date.now();
    const accessUntil = fixedAccess ? until : Math.min(until, now + accessSeconds * 1000);
    const access = "at_" + $security.randomString(64);
    const refresh = "rt_" + $security.randomString(64);
    session.set("access_hash", $security.sha256(access));
    session.set("refresh_hash", $security.sha256(refresh));
    session.set("access_expires", new Date(accessUntil).toISOString());
    session.set("refresh_expires", new Date(until).toISOString());
    app.save(session);
    return {
        session_id: session.id,
        access_token: access,
        refresh_token: refresh,
        token_type: "Bearer",
        expires_in: Math.floor((accessUntil - now) / 1000),
        refresh_expires_in: Math.floor((until - now) / 1000),
    };
}

function issueSession(app, principal, browserSeconds = 0) {
    const session = new Record(app.findCollectionByNameOrId("portal_sessions"));
    const account = principal.account;
    session.set("account", account.id);
    session.set("account_key_hash", $security.sha256(account.tokenKey()));
    session.set("profile_id", principal.record.id);
    session.set("role", principal.role);
    const logoutToken = "lt_" + $security.randomString(64);
    session.set("logout_hash", $security.sha256(logoutToken));
    return { ...writeTokens(app, session, Date.now() + (browserSeconds || refreshSeconds) * 1000, Boolean(browserSeconds)),
        logout_token: logoutToken };
}

function refresh(app, token) {
    let tokens = null;
    app.runInTransaction((tx) => {
        const session = sessionFromToken(tx, token, "refresh");
        if (activePrincipal(tx, session, false)) {
            tokens = writeTokens(tx, session, expiry(session, "refresh_expires"));
        }
    });
    return tokens;
}

function logout(app, token, kind) {
    app.runInTransaction((tx) => {
        const session = sessionFromToken(tx, token, kind);
        if (session) tx.delete(session);
    });
}

function revokeAccount(app, accountId) {
    app.db().newQuery("DELETE FROM portal_sessions WHERE account = {:account}")
        .bind({ account: accountId }).execute();
}

function revokeInactiveProfile(app, record) {
    const role = Object.keys(roles).find((key) => roles[key] === record.collection().name);
    if (!role || profileIsActive(record, role)) return;
    const accounts = app.findRecordsByFilter("portal_accounts", role + "_profile = {:id}", "", 0, 0, {
        id: record.id,
    });
    for (const account of accounts) revokeAccount(app, account.id);
}

function claims(c, allowed, browserOnly = false) {
    const browser = require("./browser-session.js");
    const cookie = browser.token(c);
    const token = cookie || (browserOnly ? "" : bearer(c));
    if (!token) return null;
    if (cookie) c.response.header().set("Cache-Control", "no-store");
    if (cookie && !["GET", "HEAD"].includes(c.request.method) && !browser.canMutate(c, cookie)) return null;
    if (allowed.includes("admin") && !token.startsWith("at_")) {
        try {
            const admin = $app.findAuthRecordByToken(token, "auth");
            if (admin && admin.isSuperuser()) {
                return { sub: admin.id, role: "admin", email: admin.email(), infrastructure: true };
            }
        } catch (error) {
            return null;
        }
    }

    const session = sessionFromToken($app, token, "access");
    const principal = activePrincipal($app, session, true);
    if (!principal || !allowed.includes(principal.role)) return null;
    return {
        sub: principal.record.id,
        role: principal.role,
        email: principal.account.email(),
        record: principal.record,
        assigned_subjects: principal.record.get("assigned_subjects") || [],
    };
}

function publicProfile(record, role, email) {
    const payload = { id: record.id, role, email };
    if (role === "admin") return { ...payload, name_en: "Administrator", name_ar: "مدير النظام" };
    const textFields = [
        "name_en", "name_ar", "department", "phone", "avatar_url", "status", "employee_id",
    ];
    if (role === "student") {
        textFields.push("student_id_number", "academic_year", "level", "faculty", "rfid_status",
            "enrollment_status", "group_id");
        payload.registered_courses = require("./academic-model.js").subjectsForStudent($app, record);
    } else if (role === "professor") {
        payload.assigned_courses = require("./academic-model.js").subjectsForInstructor($app, record, role);
    } else {
        payload.name = record.getString("name") || record.getString("name_en");
        payload.assigned_subjects = require("./academic-model.js").subjectsForInstructor($app, record, role);
        payload.assigned_groups = record.get("assigned_groups") || [];
    }
    for (const field of textFields) {
        payload[field] = record.getString(field);
    }
    return payload;
}

function canReadSchedule(principal, schedule) {
    return principal.role === "admin"
        || (principal.role === "professor" && schedule.getString("professor_id") === principal.sub)
        || (principal.role === "ta" && schedule.getString("ta_id") === principal.sub);
}

function canReadSession(principal, session, schedule) {
    if (principal.role === "professor") return session.getString("professor_id") === principal.sub;
    if (principal.role === "ta" && session.getString("occurrence_key")) return session.getString("ta_id") === principal.sub;
    return principal.role === "admin" || (schedule && canReadSchedule(principal, schedule));
}

function schedulesForSubject(app, principal, subjectId) {
    let filter = "subject_id = {:subject}";
    const params = { subject: subjectId };
    if (principal.role === "professor" || principal.role === "ta") {
        const field = principal.role === "professor" ? "professor_id" : "ta_id";
        filter += " && " + field + " = {:staff}";
        params.staff = principal.sub;
    }
    return app.findRecordsByFilter("schedules", filter, "", 0, 0, params);
}

function attendanceRows(app, principal, sessionId, sort = "") {
    const params = { sid: sessionId };
    let filter = "session_id = {:sid}";
    if (principal.role === "student") {
        filter += " && student_id = {:student}";
        params.student = principal.sub;
    }
    return app.findRecordsByFilter("attendance_records", filter, sort, 0, 0, params);
}

module.exports = {
    roles, requestData, profileIsActive, profileFor, issueSession, refresh, logout,
    claims, publicProfile, revokeAccount, revokeInactiveProfile,
    canReadSession, schedulesForSubject, attendanceRows,
};
