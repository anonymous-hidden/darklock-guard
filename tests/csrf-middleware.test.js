'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
jest.mock('../darklock/server', () => class DarklockPlatform {});
const {
    csrfCookie,
    csrfProtection,
    CSRF_COOKIE_NAME,
} = require('../darklock/middleware/csrf');
const SecurityDashboard = require('../src/dashboard/dashboard');

function responseDouble() {
    return {
        cookie: jest.fn(),
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
    };
}

describe('platform CSRF middleware', () => {
    test('dashboard exposes the constructor-bound CSRF validator', () => {
        const token = crypto.randomBytes(32).toString('hex');
        const res = responseDouble();
        const next = jest.fn();

        expect(typeof SecurityDashboard.prototype.validateCSRF).toBe('function');
        SecurityDashboard.prototype.validateCSRF({
            cookies: { csrf_token: token },
            headers: { 'x-csrf-token': token },
        }, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(res.status).not.toHaveBeenCalled();
    });

    test('every constructor-bound dashboard handler exists on the prototype', () => {
        const source = fs.readFileSync(path.join(__dirname, '../src/dashboard/dashboard.js'), 'utf8');
        const boundHandlers = [...source.matchAll(/this\.([A-Za-z0-9_]+)\.bind\(this\)/g)]
            .map((match) => match[1]);
        const missingHandlers = [...new Set(boundHandlers)]
            .filter((name) => typeof SecurityDashboard.prototype[name] !== 'function');

        expect(missingHandlers).toEqual([]);
    });

    test('issues a host-only strict cookie when missing', () => {
        const req = { cookies: {} };
        const res = responseDouble();
        const next = jest.fn();
        csrfCookie(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(req.csrfToken).toMatch(/^[a-f0-9]{64}$/);
        expect(res.cookie).toHaveBeenCalledWith(CSRF_COOKIE_NAME, req.csrfToken, expect.objectContaining({
            httpOnly: false,
            sameSite: 'strict',
            path: '/',
        }));
        expect(res.cookie.mock.calls[0][2]).not.toHaveProperty('domain');
    });

    test('allows safe methods without a token', () => {
        const next = jest.fn();
        csrfProtection({ method: 'GET', headers: {} }, responseDouble(), next);
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('accepts a matching well-formed token', () => {
        const token = crypto.randomBytes(32).toString('hex');
        const next = jest.fn();
        csrfProtection({
            method: 'POST',
            cookies: { [CSRF_COOKIE_NAME]: token },
            headers: { 'x-csrf-token': token, 'sec-fetch-site': 'same-origin' },
        }, responseDouble(), next);
        expect(next).toHaveBeenCalledTimes(1);
    });

    test('rejects missing, malformed, mismatched, and cross-site tokens', () => {
        const token = crypto.randomBytes(32).toString('hex');
        const cases = [
            { method: 'POST', cookies: {}, headers: {} },
            { method: 'POST', cookies: { [CSRF_COOKIE_NAME]: 'short' }, headers: { 'x-csrf-token': 'short' } },
            { method: 'POST', cookies: { [CSRF_COOKIE_NAME]: token }, headers: { 'x-csrf-token': crypto.randomBytes(32).toString('hex') } },
            { method: 'POST', cookies: { [CSRF_COOKIE_NAME]: token }, headers: { 'x-csrf-token': token, 'sec-fetch-site': 'cross-site' } },
        ];

        for (const req of cases) {
            const res = responseDouble();
            const next = jest.fn();
            csrfProtection(req, res, next);
            expect(next).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(403);
        }
    });
});
