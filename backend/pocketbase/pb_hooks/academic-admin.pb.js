routerAdd("GET", "/api/custom/admin/academic/{resource}", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const catalog = require(__hooks + "/academic-admin.js");
        return routes.data(c, catalog.list($app, c.request.pathValue("resource"), c.requestInfo().query || {}));
    });
});

routerAdd("POST", "/api/custom/admin/academic/{resource}", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        const who = routes.requireRole(c, ["admin"]);
        const catalog = require(__hooks + "/academic-admin.js");
        return routes.data(c, catalog.save($app, who, c.request.pathValue("resource"), "", c.requestInfo().body), 201);
    });
});

routerAdd("PATCH", "/api/custom/admin/academic/{resource}/{id}", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        const who = routes.requireRole(c, ["admin"]);
        const catalog = require(__hooks + "/academic-admin.js");
        return routes.data(c, catalog.save($app, who, c.request.pathValue("resource"), c.request.pathValue("id"), c.requestInfo().body));
    });
});

routerAdd("GET", "/api/custom/attendance-policy", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin", "professor", "ta", "student"]);
        return routes.data(c, require(__hooks + "/academic-model.js").policy($app));
    });
});

routerAdd("GET", "/api/custom/admin/student-sessions/{id}", (c) => {
    const routes = require(__hooks + "/attendance-routes.js");
    return routes.run(c, () => {
        routes.requireRole(c, ["admin"]);
        const id = c.request.pathValue("id");
        const d = require(__hooks + "/attendance-domain.js");
        if (!d.validId(id)) d.fail(400, "INVALID_STUDENT", "Select a valid student");
        const marks = $app.findRecordsByFilter("attendance_records", "student_id = {:id}", "", 0, 0, { id });
        return routes.data(c, marks.map((mark) => mark.getString("session_id")));
    });
});
