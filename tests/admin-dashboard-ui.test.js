'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'admin-v4', 'views', 'dashboard.html'),
    'utf8'
);

function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    return source.slice(from, to);
}

describe('admin dashboard UI contracts', () => {
    test('the shell exposes accessible landmarks and semantic navigation', () => {
        expect(source).toContain('class="skip-link" href="#adminContent"');
        expect(source).toContain('<main class="content" id="adminContent" tabindex="-1">');
        expect(source).toContain('aria-label="Admin navigation"');
        expect(source).toContain('button.type = \'button\'');
        expect(source).toContain("button.setAttribute('aria-current'");
        expect(source).toContain('aria-controls="sidebar"');
    });

    test('dialogs trap focus, restore focus, and expose live status safely', () => {
        expect(source).toContain('role="dialog" aria-modal="true"');
        expect(source).toContain("if (event.key === 'Escape')");
        expect(source).toContain('modalFocusableElements()');
        expect(source).toContain('returnFocus?.isConnected');
        expect(source).toContain('role="status" aria-live="polite"');
        expect(source).toContain("text.textContent = String(msg || '')");
        expect(source).not.toContain('window.dlToast');
    });

    test('task actions and fields follow server-issued capabilities', () => {
        const tasks = section('//  TAB: TASKS', '//  TAB 4: ROLES & ACCESS');
        expect(tasks).toContain("hasAdminCapability('tasks.request')");
        expect(tasks).toContain("hasAdminCapability('tasks.create')");
        expect(tasks).toContain("hasAdminCapability('tasks.assign')");
        expect(tasks).toContain("hasAdminCapability('tasks.delete')");
        expect(tasks).toContain('TASK_STATUS_OPTIONS');
        expect(tasks).toContain('mTaskSeverity');
        expect(tasks).toContain('mTaskLinks');
        expect(tasks).toContain('mTaskComment');
        expect(tasks).not.toContain("confirm('Delete this task?')");
    });

    test('bug queue exposes structured reports, assignment, and comments', () => {
        const bugs = section('//  TAB 6: BUG REPORTS', '//  TAB 7: SYSTEM LOGS');
        expect(bugs).toContain('mBugReproduction');
        expect(bugs).toContain('mBugExpected');
        expect(bugs).toContain('mBugActual');
        expect(bugs).toContain('mBugEnvironment');
        expect(bugs).toContain('mBugAttachments');
        expect(bugs).toContain("hasAdminCapability('bug_reports.assign')");
        expect(bugs).toContain("hasAdminCapability('bug_reports.delete')");
        expect(bugs).toContain('/comments`');
        expect(bugs).not.toContain("confirm('Delete this bug report?')");
    });

    test('workflow links are restricted to credential-free HTTPS URLs', () => {
        expect(source).toContain("parsed.protocol === 'https:'");
        expect(source).toContain('!parsed.username && !parsed.password');
        expect(source).toContain('rel="noopener noreferrer"');
        expect(source).toContain('escAttr(href)');
    });

    test('all inline scripts remain syntactically valid', () => {
        const scripts = [...source.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
        expect(scripts.length).toBeGreaterThan(0);
        for (const [, script] of scripts) expect(() => new Function(script)).not.toThrow();
    });
});
