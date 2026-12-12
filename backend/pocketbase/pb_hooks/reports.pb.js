/// <reference path="../pb_data/types.d.ts" />

// ============================================================
// GET /api/custom/attendance-report
// Query params: ?session_id=xxx OR ?subject_id=xxx&date_from=...&date_to=...
// ============================================================
routerAdd("GET", "/api/custom/attendance-report", (c) => {
    const domain = require(__hooks + "/attendance-domain.js");
    const queryValue = ((key) => {
        const info = c.requestInfo();
        const raw = info.query ? info.query[key] : "";
        if (Array.isArray(raw)) return String(raw[0] || "");
        return String(raw || "");
    });

    const auth = require(__hooks + "/portal-access.js");
    const claims = auth.claims(c, ["professor", "student", "admin", "ta"]);
    if (!claims) {
        return c.json(401, {
            status: "error",
            code: "UNAUTHORIZED",
            message: "Authorization is required"
        });
    }

    const sessionId = queryValue("session_id");
    const subjectId = queryValue("subject_id");
    const dateFrom = queryValue("date_from");
    const dateTo = queryValue("date_to");

    // --- Mode 1: Single session report ---
    if (sessionId) {
        let session;
        try {
            session = $app.findRecordById("sessions", sessionId);
        } catch (e) {
            return c.json(404, {
                status: "error",
                code: "SESSION_NOT_FOUND",
                message: "Session not found"
            });
        }

        // Get schedule + subject info
        let schedule, subject, group, professor;
        try {
            schedule = $app.findRecordById("schedules", session.getString("schedule_id"));
            subject = $app.findRecordById("subjects", schedule.getString("subject_id"));
            group = $app.findRecordById("groups", schedule.getString("group_id"));
            professor = $app.findRecordById("professors", session.getString("professor_id"));
        } catch (e) { /* partial info ok */ }

        if (claims.role !== "student" && !auth.canReadSession(claims, session, schedule)) {
            return c.json(403, { status: "error", code: "FORBIDDEN", message: "Session is outside your assignment" });
        }
        const records = auth.attendanceRows($app, claims, sessionId, "check_in_time");
        if (claims.role === "student" && records.length === 0) {
            return c.json(403, { status: "error", code: "FORBIDDEN", message: "Session is outside your attendance history" });
        }

        const attendanceList = [];
        const totals = domain.count(records);
        const presentCount = totals.present;
        const absentCount = totals.absent;
        const lateCount = totals.late;
        const excusedCount = totals.excused;

        for (const rec of records) {
            let studentInfo = null;
            try {
                studentInfo = $app.findRecordById("students", rec.getString("student_id"));
            } catch (e) { /* skip */ }

            const status = rec.getString("status");

            attendanceList.push({
                student_id: rec.getString("student_id"),
                student_name: studentInfo ? studentInfo.getString("name_en") : "Unknown",
                student_name_ar: studentInfo ? studentInfo.getString("name_ar") : "غير معروف",
                student_id_number: studentInfo ? studentInfo.getString("student_id_number") : "",
                status: status,
                check_in_time: rec.getString("check_in_time"),
                verified: rec.getBool("verified")
            });
        }

        if (claims.role !== "student" && session.getString("status") === "Active") {
            const attendance = require(__hooks + "/attendance-service.js");
            const marked = new Set(records.map((record) => record.getString("student_id")));
            for (const studentId of attendance.rosterFor($app, session)) {
                if (marked.has(studentId)) continue;
                let student;
                try { student = $app.findRecordById("students", studentId); } catch (_) { continue; }
                attendanceList.push({
                    student_id: student.id,
                    student_name: student.getString("name_en"),
                    student_name_ar: student.getString("name_ar"),
                    student_id_number: student.getString("student_id_number"),
                    status: "Pending",
                    check_in_time: "",
                    verified: false,
                });
            }
        }

        const totalStudents = claims.role === "student" ? records.length : (session.getInt("total_students") || records.length);
        const attendancePercentage = session.getString("status") === "Closed"
            ? domain.percentage(presentCount + lateCount, presentCount + lateCount + absentCount)
            : 0;

        return c.json(200, {
            status: "ok",
            message: "Attendance report generated",
            report_type: "session",
            session: {
                id: session.getString("id"),
                start_time: session.getString("start_time"),
                end_time: session.getString("end_time"),
                status: session.getString("status")
            },
            subject: subject ? {
                code: subject.getString("code"),
                name_en: subject.getString("name_en"),
                name_ar: subject.getString("name_ar")
            } : null,
            group: group ? {
                name: group.getString("group_name"),
                section: group.getInt("section_number")
            } : null,
            professor: professor ? {
                name_en: professor.getString("name_en"),
                name_ar: professor.getString("name_ar")
            } : null,
            summary: {
                total_students: totalStudents,
                present: presentCount,
                late: lateCount,
                absent: absentCount,
                excused: excusedCount,
                attendance_percentage: attendancePercentage
            },
            records: attendanceList,
            data: {
                summary: {
                    total_students: totalStudents,
                    present: presentCount,
                    late: lateCount,
                    absent: absentCount,
                    excused: excusedCount,
                    attendance_percentage: attendancePercentage
                },
                records: attendanceList
            }
        });
    }

    // --- Mode 2: Subject report across date range ---
    if (subjectId) {
        let subject;
        try {
            subject = $app.findRecordById("subjects", subjectId);
        } catch (e) {
            return c.json(404, { status: "error", code: "SUBJECT_NOT_FOUND", message: "Subject not found" });
        }

        if (claims.role === "student") {
            const student = $app.findRecordById("students", claims.sub);
            const registeredCourses = require(__hooks + "/academic-model.js").subjectsForStudent($app, student);
            const enrolledSubjects = student.get("enrolled_subjects");

            let allowed = false;
            if (Array.isArray(registeredCourses) && registeredCourses.includes(subjectId)) {
                allowed = true;
            }
            if (!allowed && typeof registeredCourses === "string" && registeredCourses === subjectId) {
                allowed = true;
            }
            if (!allowed && Array.isArray(enrolledSubjects) && enrolledSubjects.includes(subjectId)) {
                allowed = true;
            }
            if (!allowed) {
                const rows = $app.findRecordsByFilter(
                    "attendance_records",
                    "student_id = {:studentId} && subject_id = {:subjectId}",
                    "",
                    1,
                    0,
                    { studentId: claims.sub, subjectId: subjectId }
                );
                allowed = rows.length > 0;
            }

            if (!allowed) {
                return c.json(403, {
                    status: "error",
                    code: "FORBIDDEN",
                    message: "You can only access your own subjects"
                });
            }
        }

        const schedules = auth.schedulesForSubject($app, claims, subjectId);
        if (schedules.length === 0 && (claims.role === "professor" || claims.role === "ta")) {
            return c.json(403, { status: "error", code: "FORBIDDEN", message: "Subject is outside your assignment" });
        }
        if (schedules.length === 0) {
            return c.json(200, {
                status: "ok",
                report_type: "subject",
                subject: { code: subject.getString("code"), name_en: subject.getString("name_en") },
                sessions: [],
                overall_attendance: 0
            });
        }

        // Build the subject sessions list by querying each schedule id.
        const sessions = [];
        for (const schedule of schedules) {
            const rows = domain.closedSessions($app, schedule.id, dateFrom, dateTo);
            for (const row of rows) {
                if (claims.role === "student" || auth.canReadSession(claims, row, schedule)) sessions.push(row);
            }
        }

        sessions.sort((a, b) => String(a.getString("start_time")).localeCompare(String(b.getString("start_time"))));

        let totalPresent = 0, totalAbsent = 0, totalLate = 0, totalExcused = 0;
        const sessionSummaries = [];

        for (const sess of sessions) {
            const records = auth.attendanceRows($app, claims, sess.id);
            if (claims.role === "student" && records.length === 0) continue;
            const { present: sp, absent: sa, late: sl, excused } = domain.count(records);
            totalPresent += sp; totalAbsent += sa; totalLate += sl;
            totalExcused += excused;
            sessionSummaries.push({
                session_id: sess.getString("id"),
                date: sess.getString("start_time"),
                status: sess.getString("status"),
                present: sp, absent: sa, late: sl, excused,
                total: sp + sa + sl
            });
        }

        const grandTotal = totalPresent + totalAbsent + totalLate;
        const overallPercentage = grandTotal > 0 ? Math.round(((totalPresent + totalLate) / grandTotal) * 100) : 0;

        return c.json(200, {
            status: "ok",
            message: "Attendance report generated",
            report_type: "subject",
            subject: { code: subject.getString("code"), name_en: subject.getString("name_en"), name_ar: subject.getString("name_ar") },
            date_range: { from: dateFrom || "all", to: dateTo || "all" },
            overall: { total_records: grandTotal, present: totalPresent, late: totalLate, absent: totalAbsent, excused: totalExcused, attendance_percentage: overallPercentage },
            sessions: sessionSummaries,
            data: {
                overall: { total_records: grandTotal, present: totalPresent, late: totalLate, absent: totalAbsent, excused: totalExcused, attendance_percentage: overallPercentage },
                sessions: sessionSummaries
            }
        });
    }

    return c.json(400, { status: "error", code: "MISSING_PARAMS", message: "Provide session_id or subject_id" });
});


// ============================================================
// GET /api/custom/student-warnings
// Query params: ?student_id=xxx
// ============================================================
routerAdd("GET", "/api/custom/student-warnings", (c) => {
    const queryValue = ((key) => {
        const info = c.requestInfo();
        const raw = info.query ? info.query[key] : "";
        if (Array.isArray(raw)) return String(raw[0] || "");
        return String(raw || "");
    });

    const claims = require(__hooks + "/portal-access.js").claims(c, ["student", "admin"]);
    if (!claims) {
        return c.json(401, {
            status: "error",
            code: "UNAUTHORIZED",
            message: "Authorization is required"
        });
    }

    const studentId = queryValue("student_id");

    if (!studentId) {
        return c.json(400, { status: "error", code: "MISSING_STUDENT_ID", message: "student_id is required" });
    }

    if (claims.role === "student" && claims.sub !== studentId) {
        return c.json(403, {
            status: "error",
            code: "FORBIDDEN",
            message: "You can only access your own warnings"
        });
    }

    let student;
    try {
        student = $app.findRecordById("students", studentId);
    } catch (e) {
        return c.json(404, { status: "error", code: "STUDENT_NOT_FOUND", message: "Student not found" });
    }

    const registeredCourses = require(__hooks + "/academic-model.js").subjectsForStudent($app, student);
    let courseIds = Array.isArray(registeredCourses) ? registeredCourses.filter(Boolean) : [];

    if (courseIds.length === 0) {
        const attendanceRows = $app.findRecordsByFilter(
            "attendance_records",
            "student_id = {:studentId}",
            "",
            0,
            0,
            { studentId: studentId }
        );
        const subjectSet = new Set();
        for (const row of attendanceRows) {
            const subjectId = row.getString("subject_id");
            if (subjectId) subjectSet.add(subjectId);
        }
        courseIds = Array.from(subjectSet);
    }

    if (courseIds.length === 0) {
        return c.json(200, {
            status: "ok",
            student_name: student.getString("name_en"),
            warnings: [],
            overall_status: "good"
        });
    }

    const warnings = [];
    let worstPercentage = 100;

    for (const courseId of courseIds) {
        let subject;
        try { subject = $app.findRecordById("subjects", courseId); } catch (e) { continue; }

        // Get all attendance records for this student + subject
        const records = $app.findRecordsByFilter(
            "attendance_records",
            "student_id = {:studentId} && subject_id = {:subjectId} && session_id.status = 'Closed'",
            "", 0, 0,
            { studentId: studentId, subjectId: courseId }
        );

        if (records.length === 0) continue;

        let present = 0, absent = 0, late = 0, excused = 0;
        for (const r of records) {
            const st = r.getString("status");
            if (st === "Present") present++;
            else if (st === "Absent") absent++;
            else if (st === "Late") late++;
            else if (st === "Excused") excused++;
        }

        const policy = require(__hooks + "/academic-model.js").policy($app);
        const totalSessions = present + absent + late;
        const attendedSessions = present + late; // Late still counts as attended
        const percentage = totalSessions > 0 ? (attendedSessions / totalSessions) * 100 : 100;

        if (percentage < worstPercentage) worstPercentage = percentage;

        let warningLevel = "none";
        let warningMessage = "";

        if (percentage < policy.critical) {
            warningLevel = "critical";
            warningMessage = "تحذير حرج: نسبة الحضور أقل من " + policy.critical + "% - قد يتم حرمانك من المادة";
        } else if (percentage < policy.danger) {
            warningLevel = "danger";
            warningMessage = "تحذير خطير: نسبة الحضور أقل من " + policy.danger + "%";
        } else if (percentage < policy.warning) {
            warningLevel = "warning";
            warningMessage = "تنبيه: نسبة الحضور أقل من " + policy.warning + "%";
        }

        if (warningLevel !== "none") {
            // Calculate how many absences left before next threshold
            let nextThreshold, nextLabel;
            if (percentage >= policy.danger) { nextThreshold = policy.danger; nextLabel = "danger (" + policy.danger + "%)"; }
            else if (percentage >= policy.critical) { nextThreshold = policy.critical; nextLabel = "critical (" + policy.critical + "%)"; }
            else { nextThreshold = 0; nextLabel = "denied"; }

            const maxAbsences = Math.floor(totalSessions * (1 - nextThreshold / 100));
            const currentAbsences = absent;
            const absencesLeft = Math.max(0, maxAbsences - currentAbsences);

            warnings.push({
                subject_code: subject.getString("code"),
                subject_name: subject.getString("name_en"),
                subject_name_ar: subject.getString("name_ar"),
                attendance_percentage: percentage,
                total_sessions: totalSessions,
                attended: attendedSessions,
                absences: absent,
                late_count: late,
                excused_count: excused,
                warning_level: warningLevel,
                warning_message: warningMessage,
                absences_left_before_next_threshold: absencesLeft,
                next_threshold_label: nextLabel
            });
        }
    }

    // Sort warnings by severity
    const severityOrder = { critical: 0, danger: 1, warning: 2 };
    warnings.sort((a, b) => severityOrder[a.warning_level] - severityOrder[b.warning_level]);

    let overallStatus = "good";
    if (worstPercentage < 50) overallStatus = "critical";
    else if (worstPercentage < 60) overallStatus = "danger";
    else if (worstPercentage < 75) overallStatus = "warning";

    return c.json(200, {
        status: "ok",
        message: "Student warning report generated",
        student_id: studentId,
        student_name: student.getString("name_en"),
        student_name_ar: student.getString("name_ar"),
        overall_status: overallStatus,
        warnings_count: warnings.length,
        warnings: warnings,
        data: {
            student_id: studentId,
            warnings: warnings,
            overall_status: overallStatus
        }
    });
});



