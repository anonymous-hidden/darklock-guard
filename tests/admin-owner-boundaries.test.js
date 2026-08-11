'use strict';

const fs = require('fs');
const path = require('path');

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const middleware = require('../darklock/admin-v4/middleware');

function source(file) {
    return fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
}

function routeDeclaration(routesSource, method, route) {
    const marker = `router.${method}('${route}'`;
    const start = routesSource.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    return routesSource.slice(start, routesSource.indexOf('\n', start));
}

function responseDouble() {
    return {
        status: jest.fn(function status(code) {
            this.statusCode = code;
            return this;
        }),
        json: jest.fn(function json(body) {
            this.body = body;
            return this;
        })
    };
}

describe('admin owner boundaries', () => {
    const routesSource = source('darklock/admin-v4/routes.js');
    const dashboardSource = source('darklock/admin-v4/views/dashboard.html');
    const hardwareSource = source('darklock/routes/api/hardware.js');
    const roomControlSource = source('darklock/routes/room-control-admin.js');
    const serverSource = source('darklock/server.js');
    const teamSource = source('darklock/routes/team-management.js');
    const updatesSource = source('darklock/routes/platform/admin-updates.js');

    test('admin account mutations require server-side boundaries and confirmation', () => {
        const create = routeDeclaration(routesSource, 'post', '/roles/admins');
        const update = routeDeclaration(routesSource, 'put', '/roles/admins/:id');
        const remove = routeDeclaration(routesSource, 'delete', '/roles/admins/:id');
        const permissions = routeDeclaration(routesSource, 'put', '/roles/permissions/:roleId');

        for (const declaration of [create, update, remove, permissions]) {
            expect(declaration).toContain('MW.requireConfirmation');
            expect(declaration).toContain('MW.sensitiveActionLimiter');
        }
        expect(create).toContain('MW.ownerOrCoowner');
        expect(update).toContain('MW.ownerOrCoowner');
        expect(remove).toContain('MW.ownerOnly');
        expect(permissions).toContain('MW.ownerOnly');
    });

    test('normal role management cannot create, transfer, demote, or delete the owner', () => {
        const editStart = dashboardSource.indexOf('function showEditAdmin');
        const editEnd = dashboardSource.indexOf('async function updateAdminRole', editStart);
        const roleEditor = dashboardSource.slice(editStart, editEnd);

        expect(routesSource).toContain("const validRoles = ['helper', 'bug_tester', 'pr', 'mod', 'admin', 'coowner'];");
        expect(routesSource).toContain("if (target.role === 'owner' || role === 'owner')");
        expect(routesSource).toContain("if (target.role === 'owner') return res.status(403)");
        expect(routesSource).toContain("req.admin.role !== 'owner' && (target.role === 'coowner' || role === 'coowner')");
        expect(roleEditor).not.toContain('option value="owner"');
        expect(roleEditor).toContain('option value="coowner"');
    });

    test('owner-only and confirmation middleware reject direct API bypasses', () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const ownerResponse = responseDouble();
        const ownerNext = jest.fn();
        middleware.ownerOnly({ admin: { id: 'coowner', role: 'coowner' } }, ownerResponse, ownerNext);
        expect(ownerResponse.status).toHaveBeenCalledWith(403);
        expect(ownerNext).not.toHaveBeenCalled();

        const confirmationResponse = responseDouble();
        const confirmationNext = jest.fn();
        middleware.requireConfirmation({ body: {}, headers: {} }, confirmationResponse, confirmationNext);
        expect(confirmationResponse.status).toHaveBeenCalledWith(400);
        expect(confirmationNext).not.toHaveBeenCalled();

        const confirmedNext = jest.fn();
        middleware.requireConfirmation({ body: { confirm: true }, headers: {} }, responseDouble(), confirmedNext);
        expect(confirmedNext).toHaveBeenCalledTimes(1);
    });

    test('hardware management is capability gated and enrollment mutations are owner-only', () => {
        expect(serverSource).toContain("adminSecurityMiddleware.requirePermission('security')");
        expect(serverSource).toContain('adminSecurityMiddleware.requireCSRF');
        expect(serverSource.match(/use\('\/api\/admin\/hardware', hardwareAdminAccess, hardwareApiRoutes\)/g)).toHaveLength(2);
        expect(hardwareSource).toContain("router.post('/cards/register-hash', ownerMutation");
        expect(hardwareSource).toContain("router.post('/cards/enroll', ownerMutation");
        expect(hardwareSource).toContain("router.post('/challenge', ownerMutation");
        expect(hardwareSource).toContain("if (process.env.NODE_ENV === 'production')");
        expect(hardwareSource).toContain('adminMiddleware.requireConfirmation');
    });

    test('legacy update APIs use canonical admin identity, audit, and destructive confirmation', () => {
        const remove = routeDeclaration(updatesSource, 'delete', '/admin/updates/:id');

        expect(updatesSource).toContain("adminMiddleware.requirePermission('platform_updates')");
        expect(updatesSource).toContain("adminMiddleware.auditLog('platform_updates')");
        expect(updatesSource).toContain('createdByAdmin: req.admin.id');
        expect(updatesSource).not.toContain('req.user.userId');
        expect(remove).toContain('adminMiddleware.ownerOrCoowner');
        expect(remove).toContain('adminMiddleware.requireConfirmation');
        expect(updatesSource).not.toMatch(/sendUpdateEmail[^\n]*console\.(log|error)/);
    });

    test('legacy team management uses canonical capabilities instead of email-based authorization', () => {
        expect(teamSource).toContain('adminMiddleware.attachRequestContext');
        expect(teamSource).toContain("adminMiddleware.auditLog('team_management')");
        expect(teamSource).toContain("adminMiddleware.requirePermission('roles.create')");
        expect(teamSource).toContain("adminMiddleware.requirePermission('roles.edit')");
        expect(teamSource).toContain("adminMiddleware.requirePermission('roles.remove')");
        expect(teamSource).toContain('adminMiddleware.requireConfirmation');
        expect(teamSource).toContain('adminMiddleware.ownerOnly');
        expect(teamSource).not.toContain('SELECT * FROM team_members WHERE email = ? AND is_active = 1');
        expect(teamSource).not.toContain('req.userEmail');
        expect(teamSource).toContain('typeof value !== \'boolean\'');
    });

    test('room control is owner-only, capability gated, CSRF protected, and confirmed', () => {
        expect(serverSource).toContain("adminSecurityMiddleware.requirePermission('security')");
        expect(serverSource).toContain('adminSecurityMiddleware.ownerOnly');
        expect(serverSource).toContain("this.app.use('/admin/room-control', roomControlAdminAccess");
        expect(serverSource).toContain("this.app.get('/api/admin/legacy/dashboard', legacyAdminOverviewAccess");
        expect(roomControlSource.match(/adminMiddleware\.requireConfirmation/g)?.length).toBe(3);
        expect(roomControlSource).toContain("'X-CSRF-Token': getCookie('csrf_token')");
        expect(roomControlSource).toContain('JSON.stringify({ id, confirm: true })');
        expect(roomControlSource).toContain('JSON.stringify({ confirm: true })');
        expect(roomControlSource).toContain("escHtml(data.label || '—')");
        expect(roomControlSource).toContain('escHtml(actionLabel(l.action))');
    });
});
