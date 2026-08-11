'use strict';

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const fs = require('fs');
const path = require('path');
const db = require('../darklock/utils/database');
const AdminSessions = require('../darklock/services/AdminSessionService');

const authSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'routes', 'admin-auth.js'), 'utf8');
const middlewareSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'admin-v4', 'middleware.js'), 'utf8');

describe('admin session security', () => {
    const originalNodeEnv = process.env.NODE_ENV;

    afterEach(() => {
        process.env.NODE_ENV = originalNodeEnv;
    });

    test('production uses a host-only secure cookie and removes legacy domain cookies', () => {
        process.env.NODE_ENV = 'production';
        const response = { cookie: jest.fn(), clearCookie: jest.fn() };

        AdminSessions.setCookie(response, 'signed-admin-token', 60_000);

        expect(response.cookie).toHaveBeenCalledWith(
            '__Host-darklock_admin',
            'signed-admin-token',
            expect.objectContaining({
                httpOnly: true,
                secure: true,
                sameSite: 'strict',
                path: '/',
                maxAge: 60_000,
            })
        );
        expect(response.cookie.mock.calls[0][2]).not.toHaveProperty('domain');
        expect(response.clearCookie).toHaveBeenCalledWith(
            'admin_token',
            expect.objectContaining({ domain: '.darklock.net', secure: true })
        );
    });

    test('stores only a hash of the JWT identifier and revokes by that hash', async () => {
        const run = jest.spyOn(db, 'run').mockResolvedValue({ changes: 1 });
        const jti = 'raw-session-identifier-that-must-not-be-stored';

        await AdminSessions.registerSession({
            adminId: 'admin-id',
            authEpoch: 4,
            jti,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        await expect(AdminSessions.revokeSession({ jti })).resolves.toBe(true);

        const serializedCalls = JSON.stringify(run.mock.calls);
        expect(serializedCalls).not.toContain(jti);
        expect(serializedCalls).toContain(AdminSessions.hashJti(jti));
    });

    test('active sessions are bound to admin, epoch, expiry, and revocation state', async () => {
        const lookup = jest.spyOn(db, 'get').mockResolvedValue({ active: 1 });
        await expect(AdminSessions.isSessionActive({
            adminId: 'admin-id',
            authEpoch: 7,
            jti: 'session-jti',
        })).resolves.toBe(true);

        expect(lookup.mock.calls[0][0]).toContain('auth_epoch = ?');
        expect(lookup.mock.calls[0][0]).toContain('revoked_at IS NULL');
        expect(lookup.mock.calls[0][0]).toContain('expires_at > ?');
        expect(JSON.stringify(lookup.mock.calls[0][1])).not.toContain('session-jti');
    });

    test('admin JWTs contain no email or role claims and RFID sessions use the shorter lifetime', () => {
        const tokenFunction = authSource.slice(
            authSource.indexOf('function generateAdminToken'),
            authSource.indexOf('function verifyAdminToken')
        );
        expect(tokenFunction).toContain('adminId: admin.id');
        expect(tokenFunction).toContain('authEpoch: Number(admin.auth_epoch || 0)');
        expect(tokenFunction).not.toContain('email:');
        expect(tokenFunction).not.toContain('role:');
        expect(authSource).toContain('await setAdminSessionCookie(res, admin, 60 * 60 * 1000)');
    });

    test('required second factor fails closed and signout revokes the server-side session', () => {
        expect(authSource).toContain('if (admin.require_2fa && !admin.rfid_card_name)');
        const signout = authSource.slice(authSource.indexOf("router.post('/signout'"));
        expect(signout).toContain('await AdminSessions.revokeSession(decoded)');
        expect(middlewareSource).toContain('await AdminSessions.isSessionActive(decoded)');
        expect(middlewareSource).not.toContain("req.cookies?.admin_token");
    });
});
