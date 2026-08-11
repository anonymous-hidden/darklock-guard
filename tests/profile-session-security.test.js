'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'routes', 'profile.js'),
    'utf8'
);

describe('profile credential and session security', () => {
    test('database password changes revoke every canonical session and require reauthentication', () => {
        const passwordRoute = source.slice(
            source.indexOf("router.put('/api/password'"),
            source.indexOf("router.get('/api/security'")
        );

        expect(passwordRoute).toContain('getUserRecord(req.user.userId)');
        expect(passwordRoute).toContain('await hashPassword(newPassword)');
        expect(passwordRoute).toContain('await revokeAllSessionsAfterSecurityChange(source, user.id)');
        expect(passwordRoute).toContain('finishSecurityChange(req, res');
        expect(passwordRoute).toContain("if (source === 'db')");
    });

    test('legacy profile updates cannot bypass the protected email-change route', () => {
        const genericUpdateRoute = source.slice(
            source.indexOf("router.put('/api/update'"),
            source.indexOf("router.put('/api/password'")
        );
        const emailRoute = source.slice(source.indexOf("router.put('/api/email'"));

        expect(genericUpdateRoute).toContain("Object.prototype.hasOwnProperty.call(req.body || {}, 'email')");
        expect(genericUpdateRoute).not.toContain('user.email =');
        expect(emailRoute).toContain('await revokeAllSessionsAfterSecurityChange(source, user.id)');
    });

    test('2FA security changes revoke sessions before returning credentials or success', () => {
        const enableRoute = source.slice(
            source.indexOf("router.post('/api/2fa/verify'"),
            source.indexOf("router.post('/api/2fa/disable'")
        );
        const disableRoute = source.slice(
            source.indexOf("router.post('/api/2fa/disable'"),
            source.indexOf("router.get('/api/2fa/status'")
        );
        const regenerateRoute = source.slice(
            source.indexOf("router.post('/api/2fa/regenerate-backup'"),
            source.indexOf("router.post('/api/2fa/verify-backup'")
        );

        for (const route of [enableRoute, disableRoute, regenerateRoute]) {
            expect(route).toContain('await revokeAllSessionsAfterSecurityChange(');
            expect(route).toContain('finishSecurityChange(');
        }
        expect(source).toContain('authModule.clearAuthCookie(res, req)');
    });

    test('2FA setup requires password verification in the same request', () => {
        const setupRoute = source.slice(
            source.indexOf("router.post('/api/2fa/setup'"),
            source.indexOf("router.post('/api/2fa/verify'")
        );
        expect(setupRoute).toContain('if (!password)');
        expect(setupRoute).toContain('await isPasswordValid(password, user.password)');
        expect(setupRoute).not.toContain('isRecentlyVerified');
        expect(setupRoute).not.toContain('markVerified');
    });

    test('password confirmations accept Argon2id and legacy hashes', () => {
        expect(source).toContain("require('../services/PasswordHasher')");
        expect(source).not.toMatch(/bcrypt\.compare\((?:currentPassword|password),\s*user\.password\)/);
    });

    test('profile 2FA routes never read or write plaintext secret fields directly', () => {
        expect(source).toContain("require('../services/TwoFactorSecretStore')");
        expect(source).not.toContain('two_factor_secret: secret.base32');
        expect(source).not.toContain('user.twoFactorPendingSecret =');
        expect(source).not.toMatch(/secret:\s*(?:user\.twoFactorSecret|user\.two_factor_secret)/);
    });

    test('security event logs do not include profile identifiers or email values', () => {
        const logStatements = source.match(/console\.log\([^\n]+/g) || [];
        expect(logStatements.join('\n')).not.toMatch(/user\.(?:username|email)/);
        expect(logStatements.join('\n')).not.toContain('${newEmail}');
    });

    test('profile images are content-validated and stored under random names', () => {
        expect(source).toContain("require('../../src/security/UploadValidator')");
        expect(source).toContain('validateUpload({');
        expect(source).toContain("flag: 'wx'");
        expect(source).toContain('limitInputPixels: 40_000_000');
        expect(source).not.toMatch(/(?:avatar|banner)-?\$\{user\.id\}-?\$\{Date\.now\(\)\}/);
    });
});
