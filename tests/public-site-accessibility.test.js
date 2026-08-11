'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const sitePages = [
    'website/index.html',
    'src/dashboard/views/site/add-bot.html',
    'src/dashboard/views/site/bug-reports.html',
    'src/dashboard/views/site/documentation.html',
    'src/dashboard/views/site/features.html',
    'src/dashboard/views/site/pricing.html',
    'src/dashboard/views/site/privacy.html',
    'src/dashboard/views/site/security.html',
    'src/dashboard/views/site/sitemap.html',
    'src/dashboard/views/site/support.html',
    'src/dashboard/views/site/terms.html',
    'src/dashboard/views/site/updates.html',
];
const platformPages = [
    'darklock/views/home.html',
    'darklock/views/docs.html',
    'darklock/views/downloads.html',
    'darklock/views/polls.html',
    'darklock/views/privacy.html',
    'darklock/views/ridgeline.html',
    'darklock/views/security.html',
    'darklock/views/status.html',
    'darklock/views/terms.html',
];
const activePages = [...sitePages, ...platformPages];

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function getAttribute(tag, name) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = tag.match(new RegExp(`\\s${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
    return match ? match[1] ?? match[2] ?? '' : null;
}

function tags(html, tagName) {
    return html.match(new RegExp(`<${tagName}\\b[^>]*>`, 'gi')) || [];
}

function stripNonContent(html) {
    return html
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<script\b[\s\S]*?<\/script>/gi, '')
        .replace(/<style\b[\s\S]*?<\/style>/gi, '');
}

function flattenKeys(value, prefix = '', output = []) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        Object.keys(value).sort().forEach((key) => {
            flattenKeys(value[key], prefix ? `${prefix}.${key}` : key, output);
        });
        return output;
    }
    output.push(prefix);
    return output;
}

function localizedElementsWithMarkup(html) {
    const offenders = [];
    const opening = /<([a-z][\w-]*)\b([^>]*\bdata-i18n=(?:"[^"]+"|'[^']+')[^>]*)>/gi;
    let match;
    while ((match = opening.exec(html))) {
        const closing = `</${match[1]}>`;
        const closingIndex = html.indexOf(closing, opening.lastIndex);
        if (closingIndex < 0) continue;
        const content = html.slice(opening.lastIndex, closingIndex);
        if (/<[a-z][^>]*>/i.test(content)) offenders.push(match[0]);
    }
    return offenders;
}

describe('active public page accessibility contracts', () => {
    test.each(activePages)('%s has a language, one main landmark, and a working skip link', (relativePath) => {
        const html = read(relativePath);
        expect(html).toMatch(/<html\b[^>]*\blang=(?:"[^"]+"|'[^']+')/i);
        expect(tags(html, 'main')).toHaveLength(1);

        const skipLink = tags(html, 'a').find((tag) => /\bskip-link\b/i.test(getAttribute(tag, 'class') || ''));
        expect(skipLink).toBeDefined();
        const target = (getAttribute(skipLink, 'href') || '').replace(/^#/, '');
        expect(target).not.toBe('');
        expect(html).toMatch(new RegExp(`\\bid=(?:"|')${target}(?:"|')`, 'i'));
    });

    test.each(activePages)('%s gives every image an alt attribute', (relativePath) => {
        const images = tags(read(relativePath), 'img');
        images.forEach((image) => expect(getAttribute(image, 'alt')).not.toBeNull());
    });

    test.each(activePages)('%s protects links that open a new tab', (relativePath) => {
        const externalTargets = tags(read(relativePath), 'a')
            .filter((tag) => (getAttribute(tag, 'target') || '').toLowerCase() === '_blank');
        externalTargets.forEach((tag) => {
            const rel = (getAttribute(tag, 'rel') || '').toLowerCase().split(/\s+/);
            expect(rel).toEqual(expect.arrayContaining(['noopener', 'noreferrer']));
        });
    });

    test.each(activePages)('%s has one h1 and no skipped content heading levels', (relativePath) => {
        const content = stripNonContent(read(relativePath));
        const headings = [...content.matchAll(/<h([1-6])\b([^>]*)>/gi)]
            .filter((match) => !/\brole=(?:"|')presentation(?:"|')/i.test(match[2]))
            .map((match) => Number(match[1]));
        expect(headings.filter((level) => level === 1)).toHaveLength(1);
        for (let index = 1; index < headings.length; index += 1) {
            expect(headings[index] - headings[index - 1]).toBeLessThanOrEqual(1);
        }
    });

    test.each([
        'src/dashboard/views/site/bug-reports.html',
        'darklock/views/polls.html',
    ])('%s explicitly labels every form field', (relativePath) => {
        const html = read(relativePath);
        const controls = html.match(/<(?:input|select|textarea)\b[^>]*>/gi) || [];
        controls.forEach((control) => {
            if (/\btype=(?:"|')(?:hidden|submit|button)(?:"|')/i.test(control)) return;
            const id = getAttribute(control, 'id');
            const hasAccessibleName = getAttribute(control, 'aria-label') !== null
                || getAttribute(control, 'aria-labelledby') !== null
                || (id && new RegExp(`<label\\b[^>]*\\bfor=(?:"|')${id}(?:"|')`, 'i').test(html));
            expect(hasAccessibleName).toBe(true);
        });
    });
});

describe('interactive public page regressions', () => {
    test.each(activePages)('%s uses supported localized attribute bindings', (relativePath) => {
        const html = read(relativePath);
        expect(html).not.toMatch(/data-public-i18n-(?:aria-label|placeholder|content)/i);
        expect(localizedElementsWithMarkup(html)).toEqual([]);
    });

    test('poll filters, choices, and create form use keyboard-native controls and a real dialog', () => {
        const html = read('darklock/views/polls.html');
        expect(html).toMatch(/role="tablist"/);
        expect(html).toMatch(/role="tabpanel"/);
        expect(html).toMatch(/role="dialog"[^>]*aria-modal="true"/);
        expect(html).toMatch(/aria-labelledby="createPollTitle"/);
        expect(html).toMatch(/class="poll-option[^"`]*"[^`]*data-poll-id/);
        expect(html).toMatch(/event\.key === 'Escape'/);
        expect(html).toMatch(/event\.key !== 'Tab'/);
        expect(html).toMatch(/'X-CSRF-Token': getCookie\('_csrf_token'\)/);
        expect(html).toMatch(/'X-CSRF-Token': getCookie\('csrf_token'\)/);
        expect(html).not.toMatch(/\bonclick\s*=/i);
        expect(html).not.toMatch(/\balert\s*\(/);
    });

    test('updates history exposes tab state and changelog expansion without inline handlers', () => {
        const html = read('src/dashboard/views/site/updates.html');
        expect(html).toMatch(/class="history-tabs" role="tablist"/);
        expect(html).toMatch(/id="historyList" role="tabpanel"/);
        expect(html).toMatch(/aria-expanded="false" aria-controls="changelog-/);
        expect(html).toMatch(/function safeDownloadUrl/);
        expect(html).not.toMatch(/\bonclick\s*=/i);
    });

    test.each(['website/js/site.js', 'darklock/public/js/site-fx.js'])('%s supports keyboard language navigation and localized accessible names', (relativePath) => {
        const script = read(relativePath);
        expect(script).toMatch(/ArrowDown/);
        expect(script).toMatch(/ArrowUp/);
        expect(script).toMatch(/\bHome\b/);
        expect(script).toMatch(/\bEnd\b/);
        expect(script).toMatch(/data-i18n-aria-label/);
        expect(script).toMatch(/document\.documentElement\.lang/);
    });

    test.each(['website/css/site.css', 'darklock/public/css/main.css'])('%s preserves focus and reduced-motion support', (relativePath) => {
        const css = read(relativePath);
        expect(css).toMatch(/:focus-visible/);
        expect(css).toMatch(/\.sr-only/);
        expect(css).toMatch(/prefers-reduced-motion:\s*reduce/);
    });
});

describe('public locale integrity', () => {
    const localeDir = path.join(root, 'darklock', 'public', 'locales');
    const supported = ['de.json', 'en.json', 'es.json', 'fr.json', 'pt.json'];

    test('only supported locale files are active', () => {
        expect(fs.readdirSync(localeDir).filter((name) => name.endsWith('.json')).sort()).toEqual(supported);
    });

    test('all supported locales parse and have exact key parity', () => {
        const parsed = Object.fromEntries(supported.map((name) => [name, JSON.parse(fs.readFileSync(path.join(localeDir, name), 'utf8'))]));
        const expectedKeys = flattenKeys(parsed['en.json']);
        for (const [name, locale] of Object.entries(parsed)) {
            expect(flattenKeys(locale)).toEqual(expectedKeys);
            for (const key of expectedKeys) {
                const value = key.split('.').reduce((current, part) => current?.[part], locale);
                expect(typeof value).toBe('string');
                expect(value.trim()).not.toBe('');
            }
        }
    });
});
