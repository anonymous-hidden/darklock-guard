'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const INDEX_PATH = path.join(ROOT, 'src/dashboard/views/index-modern.html');
const ANALYTICS_PATH = path.join(ROOT, 'src/dashboard/views/analytics-modern.html');
const HELP_PATH = path.join(ROOT, 'src/dashboard/views/help-modern.html');
const FOUNDATION_PATH = path.join(ROOT, 'src/dashboard/public/css/dashboard-foundation.css');

const indexHtml = fs.readFileSync(INDEX_PATH, 'utf8');
const analyticsHtml = fs.readFileSync(ANALYTICS_PATH, 'utf8');
const helpHtml = fs.readFileSync(HELP_PATH, 'utf8');

function inlineScripts(html) {
    return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
        .map(match => match[1]);
}

function countFunction(html, name) {
    const pattern = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`, 'g');
    return (html.match(pattern) || []).length;
}

describe('dashboard shell accessibility and resilience', () => {
    test.each([
        ['main dashboard', indexHtml],
        ['analytics dashboard', analyticsHtml],
        ['dashboard help', helpHtml]
    ])('%s scripts parse without debug or native-dialog fallbacks', (_label, html) => {
        inlineScripts(html).forEach(source => expect(() => new Function(source)).not.toThrow());
        expect(html).not.toMatch(/console\.(?:log|debug|warn|error)/);
        expect(html).not.toMatch(/\b(?:alert|prompt|confirm)\s*\(/);
    });

    test.each([
        ['main dashboard', indexHtml, 'dashboardMain'],
        ['analytics dashboard', analyticsHtml, 'analyticsMain'],
        ['dashboard help', helpHtml, 'helpMain']
    ])('%s has keyboard-reachable shell controls', (_label, html, mainId) => {
        expect(html).toContain(`class="dashboard-skip-link" href="#${mainId}"`);
        expect(html).toContain(`class="main-content" id="${mainId}" tabindex="-1"`);
        expect(html).toMatch(/<button type="button" class="server-current"[^>]*aria-haspopup="menu"/);
        expect(html).toContain('aria-controls="serverDropdown"');
        expect(html).toContain('role="menu" aria-label="Available servers"');
        expect(html).toContain('aria-label="Open dashboard settings"');
        expect(html).toContain('aria-label="Sign out of DarkLock"');
    });

    test('main dashboard has one secure access-code implementation', () => {
        expect(countFunction(indexHtml, 'openAccessCodeModal')).toBe(1);
        expect(countFunction(indexHtml, 'closeAccessCodeModal')).toBe(1);
        expect(countFunction(indexHtml, 'redeemAccessCode')).toBe(1);
        expect(indexHtml).toContain('aria-labelledby="accessCodeModalTitle"');
        expect(indexHtml).toContain('createDialogKeyHandler(modal, closeAccessCodeModal)');
    });

    test('quick actions use an in-product reset confirmation and normalized storage', () => {
        expect(indexHtml).toContain('id="quickActionsResetConfirm"');
        expect(indexHtml).toContain('confirmQuickActionsReset');
        expect(indexHtml).toContain('new Set(parsed.filter');
        expect(indexHtml).toContain('slice(0, 6)');
        expect(indexHtml).toContain('role="dialog" aria-modal="true" aria-labelledby="quickActionsModalTitle"');
    });

    test('dashboard failures use safe, actionable copy', () => {
        expect(indexHtml).toContain("support.rel = 'noopener noreferrer'");
        expect(analyticsHtml).toContain("support.rel = 'noopener noreferrer'");
        expect(indexHtml).not.toContain('${error.message}');
        expect(analyticsHtml).not.toContain('${escapeHtml(error.message');
        expect(analyticsHtml).toContain('No data has been invented or substituted.');
    });

    test('analytics filters expose their selected state', () => {
        expect(analyticsHtml).toContain('data-range="7d" aria-pressed="true"');
        expect(analyticsHtml).toContain("btn.setAttribute('aria-pressed', String(isActive))");
    });

    test('help offers an accessible search and a real support handoff', () => {
        expect(helpHtml).toContain('<label class="dl-sr-only" for="searchInput">');
        expect(helpHtml).toContain('id="helpSearchStatus" role="status" aria-live="polite"');
        expect(helpHtml).toContain('https://discord.gg/Vsq9PUTrgb');
        expect(helpHtml).toContain('href="/site/bug-reports"');
        expect(helpHtml).toContain("listEl.replaceChildren(...options)");
        expect(helpHtml).not.toMatch(/server-dropdown-item[^\n]*onclick=/);
    });

    test('shared foundation styles skip links and custom server buttons', () => {
        const css = fs.readFileSync(FOUNDATION_PATH, 'utf8');
        expect(css).toContain('.dashboard-skip-link:focus');
        expect(css).toContain('.server-dropdown-item:focus-visible');
        expect(css).toContain('.server-dropdown-add-btn:focus-visible');
        expect(css).toContain('.dashboard-support-card');
        expect(css).toContain('background: transparent;');
    });
});
