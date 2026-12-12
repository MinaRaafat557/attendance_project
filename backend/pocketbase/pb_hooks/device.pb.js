/// <reference path="../pb_data/types.d.ts" />

routerAdd("GET", "/api/device/v1/session/current", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        const service = require(__hooks + "/attendance-service.js");
        const result = service.deviceCurrent($app, routes.deviceToken(c), Date.now());
        return c.json(result.status, result.body);
    });
});

routerAdd("POST", "/api/device/v1/session/start", (c) => {
    const api = require(__hooks + "/device-request.js");
    return api.write(c, "start");
});

routerAdd("POST", "/api/device/v1/attendance", (c) => {
    const api = require(__hooks + "/device-request.js");
    return api.write(c, "attendance");
});

routerAdd("GET", "/api/device/v1/face-roster", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        const service = require(__hooks + "/attendance-service.js");
        const result = service.faceRoster($app, routes.deviceToken(c), Date.now());
        return c.json(result.status, result.body);
    });
});

routerAdd("POST", "/api/device/v1/face-attendance", (c) => {
    const api = require(__hooks + "/device-request.js");
    return api.write(c, "face");
});

routerAdd("POST", "/api/device/v1/session/close", (c) => {
    const api = require(__hooks + "/device-request.js");
    return api.write(c, "close");
});

routerAdd("POST", "/api/custom/admin/devices", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const service = require(__hooks + "/attendance-service.js");
        return routes.data(c, service.provisionDevice($app, c.requestInfo().body || {}), 201);
    });
});

routerAdd("POST", "/api/custom/admin/devices/{id}/revoke", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const service = require(__hooks + "/attendance-service.js");
        service.revokeDevice($app, c.request.pathValue("id"));
        return c.noContent(204);
    });
});

routerAdd("POST", "/api/custom/admin/instructor-pin", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const service = require(__hooks + "/attendance-service.js");
        const input = c.requestInfo().body || {};
        service.setPin($app, input.account_id, input.pin);
        return c.noContent(204);
    });
});

routerAdd("GET", "/api/custom/admin/instructor-pin", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const service = require(__hooks + "/attendance-service.js");
        return routes.data(c, service.instructorAccounts($app));
    });
});

routerAdd("GET", "/api/custom/admin/terminal-status", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        const principal = routes.requireRole(c, ["admin"]);
        const service = require(__hooks + "/attendance-service.js");
        return routes.data(c, service.terminalStatus($app, principal, c.requestInfo().query?.room_id, Date.now()));
    });
});

cronAdd("close_due_attendance_sessions", "* * * * *", () => {
    const service = require(__hooks + "/attendance-service.js");
    const now = Date.now();
    const failures = service.closeOverdue($app, now);
    $app.store().set("attendance_closure_errors", failures);
    $app.store().set("attendance_closure_at", now);
});

cronAdd("prune_attendance_operations", "20 * * * *", () => {
    const service = require(__hooks + "/attendance-service.js");
    service.expireOperations($app, Date.now());
});
