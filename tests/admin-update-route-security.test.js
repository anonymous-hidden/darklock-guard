'use strict';

const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const queries = require('../darklock/admin-v4/db/queries');
const middleware = require('../darklock/admin-v4/middleware');

function responseDouble() {
    return {
        statusCode: 200,
        status: jest.fn(function status(code) {
            this.statusCode = code;
            return this;
        }),
        json: jest.fn().mockReturnThis(),
    };
}

describe('admin update upload route security', () => {
    test('rejects unauthenticated and insufficient-role requests', () => {
        const unauthenticatedResponse = responseDouble();
        const unauthenticatedNext = jest.fn();
        middleware.adminOrAbove({}, unauthenticatedResponse, unauthenticatedNext);
        expect(unauthenticatedNext).not.toHaveBeenCalled();
        expect(unauthenticatedResponse.status).toHaveBeenCalledWith(401);

        const forbiddenResponse = responseDouble();
        const forbiddenNext = jest.fn();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        middleware.adminOrAbove({
            method: 'POST',
            originalUrl: '/app-updates/upload',
            admin: { id: 'moderator', email: 'redacted@example.test', role: 'mod', level: 50 },
        }, forbiddenResponse, forbiddenNext);
        expect(forbiddenNext).not.toHaveBeenCalled();
        expect(forbiddenResponse.status).toHaveBeenCalledWith(403);
    });

    test('denies an admin when the canonical app-updates capability is absent', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        jest.spyOn(queries, 'getRolePermissions').mockResolvedValue([
            { permission: 'app_updates', granted: 0 },
        ]);
        const response = responseDouble();
        const next = jest.fn();
        await middleware.requirePermission('app_updates')({
            admin: { id: 'admin-without-capability', role: 'admin' },
        }, response, next);
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
    });

    test('rejects a missing CSRF token before upload handling', () => {
        const response = responseDouble();
        const next = jest.fn();
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        middleware.requireCSRF({
            method: 'POST',
            originalUrl: '/app-updates/upload',
            headers: {},
            body: {},
            admin: { id: 'admin-csrf', email: 'redacted@example.test' },
        }, response, next);
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(403);
    });

    test('rate limits repeated sensitive upload attempts', async () => {
        const app = express();
        app.use((req, res, next) => {
            req.admin = { id: 'admin-upload-rate-limit' };
            next();
        });
        app.post('/upload', middleware.sensitiveActionLimiter, (req, res) => res.status(204).end());
        const server = http.createServer(app);
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();
        try {
            const statuses = [];
            for (let index = 0; index < 16; index += 1) {
                const response = await fetch(`http://127.0.0.1:${port}/upload`, { method: 'POST' });
                statuses.push(response.status);
            }
            expect(statuses.slice(0, 15).every(status => status === 204)).toBe(true);
            expect(statuses[15]).toBe(429);
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    test('wires the upload route behind auth, capability, CSRF, and sensitive rate limits', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'admin-v4', 'routes.js'), 'utf8');
        const csrfIndex = source.indexOf('router.use(MW.requireCSRF)');
        const uploadIndex = source.indexOf("router.post('/app-updates/upload'");
        const uploadDeclaration = source.slice(uploadIndex, uploadIndex + 260);
        expect(csrfIndex).toBeGreaterThan(-1);
        expect(uploadIndex).toBeGreaterThan(csrfIndex);
        expect(uploadDeclaration).toContain('MW.adminOrAbove');
        expect(uploadDeclaration).toContain("MW.requirePermission('app_updates')");
        expect(uploadDeclaration).toContain('MW.sensitiveActionLimiter');
        expect(source).not.toContain('multer.diskStorage');
    });
});
