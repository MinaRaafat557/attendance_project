import reportFontUrl from "../assets/fonts/Amiri-Regular.ttf?url";

const API_BASE_URL = window.location.origin;
let csrfToken = "";

export class ApiError extends Error {
  constructor(message, status, code, payload) {
    super(message || "Request failed");
    this.name = "ApiError";
    this.status = status || 0;
    this.code = code || "REQUEST_FAILED";
    this.payload = payload;
  }
}

async function request(path, options = {}) {
  const { method = "GET", params, body, requiresAuth = true } = options;
  const url = new URL(path, API_BASE_URL);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (csrfToken && method !== "GET") headers["X-Attendance-CSRF"] = csrfToken;
  const response = await fetch(url, {
    method,
    headers,
    credentials: "same-origin",
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const content = await response.text();
  let payload = null;
  if (content && response.headers.get("content-type")?.includes("application/json")) payload = JSON.parse(content);
  if (!response.ok) {
    if (response.status === 401 && requiresAuth) {
      csrfToken = "";
      window.dispatchEvent(new Event("attendance-session-ended"));
    }
    throw new ApiError(payload?.message || `Request failed with status ${response.status}`,
      response.status, payload?.code, payload);
  }
  return payload;
}

export function getApiBaseUrl() {
  return API_BASE_URL;
}

export async function loginWithCustomAuth(role, email, password, remember) {
  const data = await request("/api/custom/auth/browser/login", {
    method: "POST", requiresAuth: false, body: { role, email, password, remember },
  });
  csrfToken = data.csrf;
  return data.user;
}

export async function revokeCustomSession() {
  await request("/api/custom/auth/browser/logout", { method: "POST", requiresAuth: false });
  csrfToken = "";
}

export async function fetchCurrentUser() {
  const data = await request("/api/custom/auth/browser/me", { requiresAuth: false });
  csrfToken = data.csrf;
  return data.user;
}

export function requestPasswordReset(email) {
  return request("/api/collections/portal_accounts/request-password-reset", {
    method: "POST", requiresAuth: false, body: { email },
  });
}

export function confirmPasswordReset(token, password, passwordConfirm) {
  return request("/api/collections/portal_accounts/confirm-password-reset", {
    method: "POST", requiresAuth: false, body: { token, password, passwordConfirm },
  });
}

export async function adminRecords(collection, options = {}) {
  const result = await request("/api/custom/admin/records/" + collection, options);
  return result?.data;
}

export async function academicRecords(resource, params = {}) {
  const result = await request("/api/custom/admin/academic/" + resource, { params });
  return result.data;
}

export async function saveAcademicRecord(resource, id, body) {
  const result = await request("/api/custom/admin/academic/" + resource + (id ? "/" + encodeURIComponent(id) : ""), {
    method: id ? "PATCH" : "POST", body,
  });
  return result.data;
}

export async function getAttendancePolicy() {
  const result = await request("/api/custom/attendance-policy");
  return result.data;
}

export async function getAdminStudentSessionIds(id) {
  const result = await request("/api/custom/admin/student-sessions/" + encodeURIComponent(id));
  return result.data;
}

export async function getProfessorCourses(professorId) {
  const payload = await request("/api/custom/professor/courses", {
    method: "GET",
    params: professorId ? { professor_id: professorId } : undefined,
  });
  return payload?.data?.courses || [];
}

export async function getProfessorSessions(subjectId) {
  const payload = await request("/api/custom/professor/sessions", {
    method: "GET",
    params: subjectId ? { subject_id: subjectId } : undefined,
  });
  return payload?.data?.sessions || [];
}

export async function getProfessorRecentAttendance(subjectId, limit = 20) {
  const payload = await request("/api/custom/professor/recent-attendance", {
    method: "GET",
    params: {
      subject_id: subjectId,
      limit,
    },
  });
  return payload?.data?.records || [];
}

export async function getStudentCourses(studentId) {
  const payload = await request("/api/custom/student/courses", {
    method: "GET",
    params: studentId ? { student_id: studentId } : undefined,
  });
  return payload?.data?.courses || [];
}

export async function getStudentHistory(courseId) {
  const payload = await request("/api/custom/student/history", {
    method: "GET",
    params: courseId ? { course_id: courseId } : undefined,
  });
  return payload?.data?.records || [];
}

export async function getStudentWarnings(studentId) {
  const payload = await request("/api/custom/student-warnings", {
    method: "GET",
    params: { student_id: studentId },
  });

  return {
    warnings: payload?.warnings || payload?.data?.warnings || [],
    overall_status: payload?.overall_status || payload?.data?.overall_status || "good",
    student_name: payload?.student_name || null,
    warnings_count: payload?.warnings_count || 0,
  };
}

export async function getAttendanceReport({ sessionId, subjectId, dateFrom, dateTo }) {
  const params = {
    session_id: sessionId,
    subject_id: subjectId,
    date_from: dateFrom,
    date_to: dateTo,
  };
  return request("/api/custom/attendance-report", {
    method: "GET",
    params,
  });
}

export async function bulkMarkAttendance(sessionId, status, studentIds, reason) {
  const payloadBody = {
    session_id: sessionId,
    status,
    reason,
  };

  if (Array.isArray(studentIds) && studentIds.length > 0) {
    payloadBody.student_ids = studentIds;
  }

  const payload = await request("/api/custom/attendance/bulk-mark", {
    method: "POST",
    body: payloadBody,
  });
  return payload?.data || null;
}

export async function markAttendance(sessionId, studentId, status, reason) {
  const payload = await request("/api/custom/record-attendance", {
    method: "POST",
    body: {
      session_id: sessionId,
      student_id: studentId,
      status,
      reason,
    },
  });
  return payload?.data || payload;
}

export async function getProfessorSchedule() {
  const payload = await request("/api/custom/professor/schedule", { method: "GET" });
  return payload?.data?.schedule || [];
}

export async function getProfessorDashboardStats() {
  const payload = await request("/api/custom/professor/dashboard-stats", { method: "GET" });
  return payload?.data || {};
}

export async function changePasscode(current_passcode, new_passcode) {
  const payload = await request("/api/custom/session/change-passcode", {
    method: "POST",
    body: { current_passcode, new_passcode },
  });
  return payload?.data || payload;
}

export async function listTerminalInstructors() {
  const result = await request("/api/custom/admin/instructor-pin");
  return result.data;
}

export function setTerminalPin(accountId, pin) {
  return request("/api/custom/admin/instructor-pin", {
    method: "POST", body: { account_id: accountId, pin },
  });
}

export async function getTerminalStatus(roomId) {
  const result = await request("/api/custom/admin/terminal-status", { params: { room_id: roomId } });
  return result.data;
}

export async function getTASubjects() {
  const payload = await request("/api/custom/ta/subjects", { method: "GET" });
  return payload?.data?.subjects || [];
}

export async function getTASessions(subjectId) {
  const payload = await request("/api/custom/ta/sessions", {
    method: "GET",
    params: subjectId ? { subject_id: subjectId } : undefined,
  });
  return payload?.data?.sessions || [];
}

export async function getTARecentAttendance(limit = 10) {
  const payload = await request("/api/custom/ta/recent-attendance", {
    method: "GET",
    params: { limit },
  });
  return payload?.data?.records || [];
}

export async function getTADashboardStats() {
  const payload = await request("/api/custom/ta/dashboard-stats", { method: "GET" });
  return payload?.data || {};
}

export async function getStudentDashboardStats() {
  const payload = await request("/api/custom/student/dashboard-stats", { method: "GET" });
  return payload?.data || {};
}

export async function getAdminSchedule(level, semester, academic_year) {
  const payload = await request("/api/custom/admin/schedule", {
    method: "GET",
    params: { level, semester, academic_year },
  });
  return payload?.data || { entries: [], grid: {} };
}

export async function saveAdminSchedule(scope, entries, baseVersionId) {
  const payload = await request("/api/custom/admin/schedule/save", {
    method: "POST",
    body: { ...scope, entries, base_version_id: baseVersionId },
  });
  return payload?.data || payload;
}

export async function publishScheduleVersion(version_id) {
  const payload = await request("/api/custom/admin/schedule/publish", {
    method: "POST",
    body: { version_id },
  });
  return payload?.data || payload;
}

export async function getAdminStudents(filters = {}) {
  const payload = await request("/api/custom/admin/students", {
    method: "GET",
    params: filters,
  });
  return payload?.data || { items: [], page: 1, per_page: 20, total_items: 0, total_pages: 1 };
}

export async function updateAdminStudent(id, body) {
  const payload = await request(`/api/custom/admin/student/${id}`, {
    method: "PATCH",
    body,
  });
  return payload?.data || payload;
}

export async function lookupFaceStudent(field, value) {
  const payload = await request("/api/custom/admin/face-enrollment/lookup", {
    method: "POST", body: { field, value },
  });
  return payload.data.student;
}

export async function issueFaceEnrollment(body) {
  const payload = await request("/api/custom/admin/face-enrollment", { method: "POST", body });
  return payload.data;
}

export async function getAdminTAs() {
  const payload = await request("/api/custom/admin/teaching-assistants", { method: "GET" });
  return payload?.data?.items || [];
}

export async function createAdminTA(body) {
  const payload = await request("/api/custom/admin/teaching-assistants", {
    method: "POST",
    body,
  });
  return payload?.data || payload;
}

export async function updateAdminTA(id, body) {
  const payload = await request(`/api/custom/admin/teaching-assistants/${id}`, {
    method: "PATCH",
    body,
  });
  return payload?.data || payload;
}

export async function deleteAdminTA(id) {
  return request(`/api/custom/admin/teaching-assistants/${id}`, {
    method: "DELETE",
  });
}

export async function getAttendanceExportData(session_id) {
  const payload = await request("/api/custom/attendance/export", {
    method: "GET",
    params: { session_id },
  });
  return payload?.data || { records: [] };
}

export async function getSubjectAttendanceExportData(subject_id, date_from, date_to) {
  const payload = await request("/api/custom/attendance/subject-export", {
    method: "GET",
    params: { subject_id, date_from, date_to },
  });
  return payload?.data || { sessions: [] };
}

function normalizeColumns(columns, rows) {
  if (Array.isArray(columns) && columns.length > 0) {
    return columns.map((column) => {
      if (typeof column === "string") {
        return { key: column, label: column };
      }
      return {
        key: column.key,
        label: column.label || column.key,
      };
    });
  }

  const first = Array.isArray(rows) && rows.length > 0 ? rows[0] : {};
  return Object.keys(first).map((key) => ({ key, label: key }));
}

function toExportRows(rows, columns) {
  return (rows || []).map((row) => {
    const mapped = {};
    for (const column of columns) {
      mapped[column.label] = row?.[column.key] ?? "";
    }
    return mapped;
  });
}

function exportDateStamp() {
  return new Date().toISOString().slice(0, 10);
}

export async function exportToExcel(data, columns, filename = "attendance-export") {
  const XLSX = await import("xlsx");
  const normalizedColumns = normalizeColumns(columns, data);
  const exportRows = toExportRows(data, normalizedColumns);

  const worksheet = XLSX.utils.json_to_sheet(exportRows, { skipHeader: false });
  const labels = normalizedColumns.map((column) => column.label);

  for (let index = 0; index < labels.length; index += 1) {
    const address = XLSX.utils.encode_cell({ r: 0, c: index });
    if (!worksheet[address]) continue;
    worksheet[address].s = {
      font: { bold: true },
      alignment: { horizontal: "center" },
    };
  }

  worksheet["!cols"] = labels.map((label) => {
    const maxCellLength = exportRows.reduce((max, row) => {
      const value = String(row[label] ?? "");
      return Math.max(max, value.length);
    }, String(label).length);

    return { wch: Math.min(40, Math.max(12, maxCellLength + 2)) };
  });

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Report");
  XLSX.writeFile(workbook, `${filename}-${exportDateStamp()}.xlsx`);
}

let reportFont;
function loadReportFont() {
  if (!reportFont) {
    reportFont = fetch(reportFontUrl).then(async (response) => {
      if (!response.ok) throw new Error("Could not load the report font");
      const bytes = new Uint8Array(await response.arrayBuffer());
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      }
      return btoa(binary);
    }).catch((error) => {
      reportFont = null;
      throw error;
    });
  }
  return reportFont;
}

export async function exportToPDF(data, arg2, arg3, arg4, arg5) {
  // Backward compatible argument parser:
  // 1) legacy: exportToPDF(rows, title, columns, filename, meta)
  // 2) spec:   exportToPDF(rows, columns, title, meta, filename)
  let title = "Attendance Report";
  let columns = [];
  let filename = "attendance-export";
  let meta = {};

  if (Array.isArray(arg2) || (arg2 && typeof arg2 === "object" && !Array.isArray(arg2) && "key" in arg2)) {
    columns = Array.isArray(arg2) ? arg2 : [arg2];
    title = typeof arg3 === "string" && arg3.trim() ? arg3 : "Attendance Report";
    meta = arg4 && typeof arg4 === "object" ? arg4 : {};
    filename = typeof arg5 === "string" && arg5.trim() ? arg5 : "attendance-export";
  } else {
    title = typeof arg2 === "string" && arg2.trim() ? arg2 : "Attendance Report";
    columns = Array.isArray(arg3) ? arg3 : [];
    filename = typeof arg4 === "string" && arg4.trim() ? arg4 : "attendance-export";
    meta = arg5 && typeof arg5 === "object" ? arg5 : {};
  }

  const normalizedColumns = normalizeColumns(columns, data);
  const rtl = /[\u0600-\u06ff]/.test(title);
  if (rtl) normalizedColumns.reverse();
  const headers = normalizedColumns.map((column) => column.label);
  const body = (data || []).map((row) => normalizedColumns.map((column) => row?.[column.key] ?? ""));

  const [{ default: jsPDF }, { default: autoTable }, font] = await Promise.all([
    import("jspdf"), import("jspdf-autotable"), loadReportFont(),
  ]);
  const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "a4" });
  doc.addFileToVFS("Amiri-Regular.ttf", font);
  doc.addFont("Amiri-Regular.ttf", "Amiri", "normal");
  doc.setFont("Amiri");
  const pageWidth = doc.internal.pageSize.getWidth();

  doc.setFontSize(14);
  doc.text("Higher Future Institute for Specialized Technological Studies", 40, 44);
  doc.setFontSize(12);
  doc.text(title || "Attendance Report", rtl ? pageWidth - 40 : 40, 66, { align: rtl ? "right" : "left" });

  const metaEntries = Object.entries(meta || {}).filter(([, value]) => value !== undefined && value !== null && value !== "");
  let metaY = 84;
  doc.setFontSize(10);
  for (const [key, value] of metaEntries) {
    if (rtl) {
      const label = `${key}:`;
      doc.text(label, pageWidth - 40, metaY, { align: "right" });
      doc.text(String(value), pageWidth - 46 - doc.getTextWidth(label), metaY, { align: "right" });
    } else {
      doc.text(`${key}: ${value}`, 40, metaY);
    }
    metaY += 14;
  }

  autoTable(doc, {
    startY: metaY + 8,
    head: [headers],
    body,
    styles: {
      font: "Amiri",
      fontSize: 9,
      cellPadding: 6,
      overflow: "linebreak",
      halign: rtl ? "right" : "left",
    },
    headStyles: {
      fillColor: [10, 15, 30],
      textColor: [255, 255, 255],
      fontStyle: "normal",
    },
    didParseCell({ cell }) {
      if (/[\u0600-\u06ff]/.test(cell.text.join(" "))) cell.styles.halign = "right";
    },
    alternateRowStyles: {
      fillColor: [246, 248, 252],
    },
    margin: { left: 40, right: 40 },
  });

  const totalPages = doc.internal.getNumberOfPages();
  for (let page = 1; page <= totalPages; page += 1) {
    doc.setPage(page);
    doc.setFontSize(9);
    doc.text(`Generated on ${exportDateStamp()}`, 40, 820);
    doc.text(`Page ${page} of ${totalPages}`, pageWidth - 110, 820);
  }

  doc.save(`${filename}-${exportDateStamp()}.pdf`);
}
