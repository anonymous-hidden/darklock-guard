'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const publicClaimSurfaces = [
    'darklock/views/landing.html',
    'darklock/views/themes/theme-1-glass/home.html',
    'darklock/views/themes/theme-1-glass/dashboard.html',
    'darklock/views/themes/theme-2-minimal/home.html',
    'darklock/views/themes/theme-2-minimal/dashboard.html',
    'darklock/views/themes/theme-3-neon/home.html',
    'darklock/views/themes/theme-3-neon/dashboard.html',
    'src/dashboard/views/site/index.html',
    'src/dashboard/views/site/features.html',
    'src/dashboard/views/site/add-bot.html',
    'src/dashboard/views/site/updates.html',
    'src/dashboard/views/help-modern.html'
];

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function parseInlineScripts(relativePath) {
    const html = read(relativePath);
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
    scripts.forEach((match) => {
        expect(() => new Function(match[1])).not.toThrow(); // eslint-disable-line no-new-func
    });
}

describe('public product claims stay evidence-based', () => {
    const unsupportedClaims = /99\.9+%|<\s*100\s*ms|bot live now|all systems nominal|system online|\b0 threats\b|gdpr compliant|coppa compliant|fully compliant|enterprise-grade|military-grade|tamper-proof|all data (?:is|are) encrypted at rest/i;

    test.each(publicClaimSurfaces)('%s contains no fixed operational or unsupported assurance claim', (relativePath) => {
        expect(read(relativePath)).not.toMatch(unsupportedClaims);
    });

    test('standalone landing obtains statistics from the canonical platform endpoint', () => {
        const html = read('darklock/views/landing.html');

        expect(html).toContain('/platform/api/stats');
        expect(html).toContain('Illustrative preview');
        expect(html).toContain('id="stripUptime">--');
        expect(html).not.toContain('Math.random');
    });

    test.each([
        'darklock/views/themes/theme-1-glass/dashboard.html',
        'darklock/views/themes/theme-2-minimal/dashboard.html',
        'darklock/views/themes/theme-3-neon/dashboard.html'
    ])('%s renders live status or an explicit unavailable state', (relativePath) => {
        const html = read(relativePath);

        expect(html).toContain('/platform/api/public/status');
        expect(html).toContain('Checking');
        expect(html).toContain('Unavailable');
        expect(html).not.toContain('Math.random');
        parseInlineScripts(relativePath);
    });

    test('legacy site status URL is a transparent canonical redirect', () => {
        const html = read('src/dashboard/views/site/status.html');

        expect(html).toMatch(/http-equiv="refresh"[^>]*url=\/platform\/status/i);
        expect(html).toMatch(/rel="canonical" href="https:\/\/darklock\.net\/platform\/status"/i);
        expect(html).not.toMatch(/uptime-bar|Math\.random|99\.9+%/i);
    });

    test('the main public root opens Platform without removing the legacy site', () => {
        const dashboard = read('src/dashboard/dashboard.js');
        const platform = read('darklock/server.js');

        expect(dashboard).toMatch(/this\.app\.get\('\/'[\s\S]{0,160}res\.redirect\('\/platform'\)/);
        expect(platform).toMatch(/this\.app\.get\('\/'[\s\S]{0,160}res\.redirect\('\/platform'\)/);
        expect(dashboard).toContain("this.app.use('/site', express.static(");
    });

    test('privacy page avoids fixed retention and blanket encryption promises', () => {
        const html = read('src/dashboard/views/site/privacy.html');

        expect(html).not.toMatch(/(?:30|90|365)[-\s]day (?:retention|backup|log)/i);
        expect(html).not.toMatch(/all data (?:is|are) encrypted/i);
        expect(html).toContain('/site/bug-reports');
    });

    test('standalone landing inline scripts remain syntactically valid', () => {
        parseInlineScripts('darklock/views/landing.html');
    });
});
