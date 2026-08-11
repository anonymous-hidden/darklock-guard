'use strict';

const fs = require('fs');
const path = require('path');

jest.mock('../darklock/admin-v4/db/queries', () => ({
    createBugReport: jest.fn(),
}));

const queries = require('../darklock/admin-v4/db/queries');
const {
    submitPublicBugReport,
    validatePublicBugReport,
} = require('../darklock/admin-v4/public-bug-reports');

function createResponse() {
    return {
        headers: {},
        payload: null,
        statusCode: 200,
        setHeader(name, value) {
            this.headers[name] = value;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.payload = payload;
            return this;
        },
    };
}

describe('public bug report intake', () => {
    test('normalizes bounded text and excludes request metadata from persistence', () => {
        expect(validatePublicBugReport({
            source: 'APP',
            severity: 'HIGH',
            reporter: '  Reporter  ',
            email: ' USER@Example.com ',
            title: '  A report  ',
            description: '  Details\nMore details  ',
            environment: 'Windows',
        })).toEqual({
            source: 'app',
            severity: 'high',
            reporter: 'Reporter',
            email: 'user@example.com',
            title: 'A report',
            description: 'Details\nMore details',
            app_version: null,
            environment: 'Windows',
            reproduction_steps: null,
            expected_result: null,
            actual_result: null,
            browser: null,
            device: null,
            attachment_urls: [],
            logs: null,
            user_agent: null,
            ip_address: null,
        });
    });

    test.each([
        [{}, /title is required/i],
        [{ title: 'Title', description: 'Details', source: 'internal' }, /source is invalid/i],
        [{ title: 'Title', description: 'Details', severity: 'urgent' }, /severity is invalid/i],
        [{ title: 'Title', description: 'Details', email: 'not-an-email' }, /email is invalid/i],
        [{ title: 'x'.repeat(161), description: 'Details' }, /title is too long/i],
        [{ title: 'Title', description: 'bad\u0000text' }, /invalid characters/i],
        [{ title: { nested: true }, description: 'Details' }, /title must be text/i],
    ])('rejects malformed public input %#', (body, expected) => {
        expect(() => validatePublicBugReport(body)).toThrow(expected);
    });

    test('returns only the new identifier after persistence', async () => {
        queries.createBugReport.mockResolvedValue({
            id: 42,
            email: 'private@example.invalid',
            description: 'private report body',
        });
        const req = {
            body: { title: 'Title', description: 'Details' },
            headers: { 'user-agent': 'Should not persist' },
            ip: '203.0.113.20',
        };
        const res = createResponse();

        await submitPublicBugReport(req, res);

        expect(res.statusCode).toBe(201);
        expect(res.payload).toEqual({ success: true, id: 42 });
        expect(res.headers['X-Correlation-Id']).toBeTruthy();
        expect(queries.createBugReport).toHaveBeenCalledWith(expect.objectContaining({
            user_agent: null,
            ip_address: null,
        }));
    });

    test('returns a generic database failure without report data', async () => {
        const logSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        queries.createBugReport.mockRejectedValue(new Error('database path and private value'));
        const req = {
            body: { title: 'Title', description: 'Details' },
            headers: {},
        };
        const res = createResponse();

        await submitPublicBugReport(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.payload).toEqual({ success: false, error: 'Failed to submit bug report' });
        expect(logSpy).toHaveBeenCalledTimes(1);
    });

    test('registers public intake before authenticated admin routes in both server modes', () => {
        const root = path.join(__dirname, '..');
        const serverSource = fs.readFileSync(path.join(root, 'darklock', 'server.js'), 'utf8');
        const dashboardSource = fs.readFileSync(path.join(root, 'src', 'dashboard', 'dashboard.js'), 'utf8');
        const publicRegistrations = [...serverSource.matchAll(/registerPublicBugReportRoutes\((?:this\.app|existingApp)\)/g)];

        expect(publicRegistrations).toHaveLength(2);
        expect(publicRegistrations[0].index).toBeLessThan(serverSource.indexOf("this.app.use('/api/v4/admin', adminV4Routes)"));
        expect(publicRegistrations[1].index).toBeLessThan(serverSource.indexOf("existingApp.use('/api/v4/admin', adminV4Routes)"));
        expect(dashboardSource).not.toContain("this.app.get('/api/admin/bug-reports'");
        expect(dashboardSource).not.toContain('this.submitBugReport.bind(this)');
    });

    test('management routes validate input and confirm destructive deletion', () => {
        const root = path.join(__dirname, '..');
        const routesSource = fs.readFileSync(
            path.join(root, 'darklock', 'admin-v4', 'routes.js'),
            'utf8'
        );
        const dashboardSource = fs.readFileSync(
            path.join(root, 'darklock', 'admin-v4', 'views', 'dashboard.html'),
            'utf8'
        );
        const deleteStart = routesSource.indexOf("router.delete('/bug-reports/:id'");
        const deleteDeclaration = routesSource.slice(deleteStart, routesSource.indexOf('\n', deleteStart));

        expect(routesSource).toContain('BUG_REPORT_STATUSES.has(status)');
        expect(routesSource).toContain('BUG_REPORT_SEVERITIES.has(severity)');
        expect(routesSource).toContain('Math.min(Math.max(requestedLimit, 1), 100)');
        expect(deleteDeclaration).toContain('MW.requireConfirmation');
        expect(dashboardSource).toContain("body: JSON.stringify({ confirm: true })");
    });
});
