'use strict';

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const queries = require('../darklock/admin-v4/db/queries');
const middleware = require('../darklock/admin-v4/middleware');
const db = require('../darklock/utils/database');
const AdminSessions = require('../darklock/services/AdminSessionService');
const jwt = require('jsonwebtoken');

function responseDouble() {
    return {
        statusCode: 200,
        headers: {},
        setHeader(name, value) { this.headers[name] = value; },
        clearCookie: jest.fn(),
        redirect: jest.fn(),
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

describe('admin capability middleware', () => {
    test('declared owner capabilities do not depend on database availability', async () => {
        const lookup = jest.spyOn(queries, 'getRolePermissions').mockRejectedValue(new Error('database unavailable'));
        const next = jest.fn();
        await middleware.requirePermission('app_updates')({
            admin: { id: 'owner-id', role: 'owner' },
            method: 'POST',
            originalUrl: '/app-updates'
        }, responseDouble(), next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(lookup).not.toHaveBeenCalled();
    });

    test('unknown capabilities are denied even for owner', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        const response = responseDouble();
        const next = jest.fn();
        await middleware.requirePermission('not.declared')({
            admin: { id: 'owner-id', role: 'owner' },
            method: 'POST',
            originalUrl: '/unknown'
        }, response, next);
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
    });

    test('authorization lookup failures fail closed with a diagnosable service response', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(queries, 'getRolePermissions').mockRejectedValue(new Error('db failed for person@example.com'));
        const response = responseDouble();
        const next = jest.fn();
        await middleware.requirePermission('app_updates')({
            admin: { id: 'admin-id', role: 'admin' },
            method: 'POST',
            originalUrl: '/app-updates'
        }, response, next);
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(503);
        expect(response.body).toEqual({ success: false, error: 'Authorization service unavailable' });
    });

    test('attaches a bounded correlation identifier to request and response', () => {
        const request = { headers: { 'x-request-id': 'request_12345678' } };
        const response = responseDouble();
        const next = jest.fn();
        middleware.attachRequestContext(request, response, next);
        expect(request.correlationId).toBe('request_12345678');
        expect(response.headers['X-Correlation-Id']).toBe('request_12345678');
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('rejects an otherwise valid token after the admin authentication epoch changes', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(jwt, 'verify').mockReturnValue({
            adminId: 'admin-id',
            type: 'admin',
            authEpoch: 2,
            jti: 'session-id'
        });
        jest.spyOn(db, 'get').mockResolvedValue({
            id: 'admin-id',
            email: 'redacted@example.test',
            role: 'admin',
            active: 1,
            auth_epoch: 3
        });
        const request = {
            cookies: { [AdminSessions.getCookieName()]: 'signed-token' },
            headers: { accept: 'application/json' },
            method: 'GET',
            originalUrl: '/api/v4/admin/overview'
        };
        const response = responseDouble();
        const next = jest.fn();

        await middleware.requireAuth(request, response, next);

        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(401);
        expect(response.body).toEqual({ success: false, error: 'Invalid or expired session' });
        expect(response.clearCookie).toHaveBeenCalledWith('admin_token', expect.any(Object));
    });

    test('uses the current database role when an admin epoch is still valid', async () => {
        jest.spyOn(jwt, 'verify').mockReturnValue({
            adminId: 'admin-id',
            type: 'admin',
            authEpoch: 4,
            jti: 'session-id'
        });
        jest.spyOn(db, 'get')
            .mockResolvedValueOnce({
                id: 'admin-id',
                email: 'redacted@example.test',
                role: 'mod',
                active: 1,
                auth_epoch: 4
            })
            .mockResolvedValueOnce({ active: 1 });
        const request = {
            cookies: { [AdminSessions.getCookieName()]: 'signed-token' },
            headers: { accept: 'application/json' },
            method: 'GET',
            originalUrl: '/api/v4/admin/overview'
        };
        const response = responseDouble();
        const next = jest.fn();

        await middleware.requireAuth(request, response, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(request.admin.role).toBe('mod');
    });

    test('audit middleware stores no raw email, IP address, or user agent', async () => {
        const audit = jest.spyOn(queries, 'logAudit').mockResolvedValue(undefined);
        const request = {
            method: 'POST',
            originalUrl: '/settings',
            params: {},
            headers: { 'user-agent': 'Browser person@example.com' },
            ip: '192.168.1.42',
            admin: { id: 'admin-id', email: 'person@example.com', role: 'admin' },
            correlationId: 'request_abcdefgh'
        };
        const response = responseDouble();
        middleware.auditLog('settings')(request, response, jest.fn());
        response.json({ success: true });
        await new Promise(resolve => setImmediate(resolve));

        expect(audit).toHaveBeenCalledTimes(1);
        const payload = audit.mock.calls[0][0];
        expect(payload.admin_email).toBeNull();
        expect(payload.ip_address).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(payload.user_agent).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(JSON.stringify(payload)).not.toContain('person@example.com');
        expect(JSON.stringify(payload)).not.toContain('192.168.1.42');
    });
});
