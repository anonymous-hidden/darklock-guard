'use strict';

const fs = require('fs');
const path = require('path');
const { validatePublicBugReport } = require('../darklock/admin-v4/public-bug-reports');

const ROOT = path.resolve(__dirname, '..');
const schemaSource = fs.readFileSync(path.join(ROOT, 'darklock/admin-v4/db/schema.js'), 'utf8');
const querySource = fs.readFileSync(path.join(ROOT, 'darklock/admin-v4/db/queries.js'), 'utf8');
const routeSource = fs.readFileSync(path.join(ROOT, 'darklock/admin-v4/routes.js'), 'utf8');

describe('admin task and bug workflow contracts', () => {
    test('migrations add structured task and bug fields without replacing existing tables', () => {
        expect(schemaSource).toContain("ALTER TABLE admin_tasks ADD COLUMN task_type");
        expect(schemaSource).toContain("ALTER TABLE admin_tasks ADD COLUMN severity");
        expect(schemaSource).toContain("ALTER TABLE admin_tasks ADD COLUMN links_json");
        expect(schemaSource).toContain("ALTER TABLE bug_reports_v2 ADD COLUMN reproduction_steps");
        expect(schemaSource).toContain("ALTER TABLE bug_reports_v2 ADD COLUMN expected_result");
        expect(schemaSource).toContain("ALTER TABLE bug_reports_v2 ADD COLUMN actual_result");
        expect(schemaSource).toContain('CREATE TABLE IF NOT EXISTS admin_bug_comments');
    });

    test('stored link fields are parsed as arrays and never interpolated into SQL', () => {
        expect(querySource).toContain('JSON.stringify(Array.isArray(links) ? links : [])');
        expect(querySource).toContain('parseStoredStringArray(links_json)');
        expect(querySource).toContain('parseStoredStringArray(attachment_urls_json)');
        expect(querySource).toContain('WHERE bug_report_id = ?');
    });

    test('assigned bug tester updates are constrained on the server', () => {
        expect(routeSource).toContain("role === 'bug_tester'");
        expect(routeSource).toContain('Only assigned bug testers can update this report');
        expect(routeSource).toContain('Assigned bug testers cannot change assignment or severity');
        expect(routeSource).toContain("hasCapability(assignee.role, 'bug_reports')");
    });

    test('task and bug links require credential-free HTTPS URLs', () => {
        expect(routeSource).toContain("parsed.protocol !== 'https:'");
        expect(routeSource).toContain('parsed.username || parsed.password');
        expect(routeSource).toContain('return [...new Set(links)]');
    });

    test('public reports accept bounded structured reproduction context', () => {
        const report = validatePublicBugReport({
            title: 'Search result does not open',
            description: 'The result remains selected but the page does not change.',
            reproduction_steps: '1. Search\n2. Select a result',
            expected_result: 'The selected result opens.',
            actual_result: 'Nothing changes.',
            browser: 'Firefox 150',
            device: 'Windows desktop',
        });

        expect(report).toMatchObject({
            reproduction_steps: '1. Search\n2. Select a result',
            expected_result: 'The selected result opens.',
            actual_result: 'Nothing changes.',
            browser: 'Firefox 150',
            device: 'Windows desktop',
        });
        expect(report.attachment_urls).toEqual([]);
    });
});
