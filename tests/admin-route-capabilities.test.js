'use strict';

const fs = require('fs');
const path = require('path');

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const queries = require('../darklock/admin-v4/db/queries');
const middleware = require('../darklock/admin-v4/middleware');

const routesSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'admin-v4', 'routes.js'),
    'utf8'
);

function responseDouble() {
    return {
        statusCode: 200,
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

function declarationFor(method, route) {
    const marker = `router.${method}('${route}'`;
    const start = routesSource.indexOf(marker);
    expect(start).toBeGreaterThan(-1);
    return routesSource.slice(start, routesSource.indexOf('\n', start));
}

describe('admin v4 route capability enforcement', () => {
    test('every authenticated direct API route declares a canonical capability', () => {
        const protectedSource = routesSource.slice(routesSource.indexOf('router.use(MW.requireAuth)'));
        const directRoutes = protectedSource
            .split(/\r?\n/)
            .filter(line => /^router\.(get|post|put|patch|delete)\(/.test(line.trim()))
            .filter(line => !line.includes("router.get('/shell'"));

        expect(directRoutes.length).toBeGreaterThan(40);
        for (const declaration of directRoutes) {
            expect(declaration).toContain('MW.requirePermission(');
        }
    });

    test.each([
        ['get', '/accounts', 'accounts'],
        ['get', '/accounts/servers/search', 'accounts.server_lookup'],
        ['post', '/accounts/servers/:serverId/grant-premium', 'accounts.server_premium'],
        ['post', '/accounts/servers/:serverId/block', 'accounts.server_block'],
        ['post', '/tasks/request', 'tasks.request'],
        ['post', '/tasks', 'tasks.create'],
        ['post', '/tasks/:id/assign', 'tasks.assign'],
        ['delete', '/tasks/:id', 'tasks.delete'],
        ['post', '/bug-reports', 'bug_reports'],
        ['get', '/bug-reports/assignees', 'bug_reports.assign'],
        ['put', '/bug-reports/:id', 'bug_reports.manage'],
        ['post', '/bug-reports/:id/comments', 'bug_reports'],
        ['delete', '/bug-reports/:id', 'bug_reports.delete'],
        ['get', '/audit-logs', 'system_logs'],
        ['post', '/security/lockdown', 'security'],
        ['post', '/maintenance/toggle-all', 'maintenance']
    ])('%s %s requires %s', (method, route, capability) => {
        expect(declarationFor(method, route)).toContain(`MW.requirePermission('${capability}')`);
    });

    test('a broad legacy role cannot call a direct API without its capability', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(queries, 'getRolePermissions').mockResolvedValue([]);
        const response = responseDouble();
        const next = jest.fn();

        await middleware.requirePermission('security')({
            method: 'POST',
            originalUrl: '/security/maintenance',
            admin: { id: 'admin-without-security', role: 'admin', level: 70 }
        }, response, next);

        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
        expect(response.body).toMatchObject({ success: false, error: 'Permission denied' });
    });

    test('owner-only operations retain an explicit owner boundary', () => {
        expect(declarationFor('delete', '/roles/admins/:id')).toContain('MW.ownerOnly');
        expect(declarationFor('put', '/roles/permissions/:roleId')).toContain('MW.ownerOnly');

        const response = responseDouble();
        const next = jest.fn();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        middleware.ownerOnly({
            method: 'DELETE',
            originalUrl: '/roles/admins/admin-id',
            admin: { id: 'coowner-id', role: 'coowner', level: 90 }
        }, response, next);

        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
    });
});
