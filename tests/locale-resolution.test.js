'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const {
    DEFAULT_LOCALE,
    getSupportedLocaleCodes,
    normalizeLocale
} = require('../src/i18n/locale-registry');
const { loadLocale, t } = require('../locale');

const ROOT_LOCALE_DIR = path.join(__dirname, '..', 'locale');
const DASHBOARD_LOCALE_DIR = path.join(__dirname, '..', 'src', 'dashboard', 'public', 'locale');
const SUPPORTED = ['en', 'es', 'fr', 'de', 'pt'];

function placeholders(value) {
    return [...String(value).matchAll(/\{\{([^}]+)\}\}/g)]
        .map((match) => match[1])
        .sort();
}

function assertLocaleParity(directory, expectedCount) {
    const english = JSON.parse(fs.readFileSync(path.join(directory, 'en.json'), 'utf8'));
    expect(Object.keys(english)).toHaveLength(expectedCount);

    for (const locale of SUPPORTED) {
        const candidate = JSON.parse(fs.readFileSync(path.join(directory, `${locale}.json`), 'utf8'));
        expect(Object.keys(candidate).sort()).toEqual(Object.keys(english).sort());
        for (const key of Object.keys(english)) {
            expect(placeholders(candidate[key])).toEqual(placeholders(english[key]));
        }
    }
}

function loadDashboardLanguageModule({ selectedGuildId = 'guild-a', fetch }) {
    const storage = new Map([['selectedGuildId', selectedGuildId]]);
    const localStorage = {
        getItem: jest.fn((key) => storage.get(key) ?? null),
        setItem: jest.fn((key, value) => storage.set(key, String(value))),
        removeItem: jest.fn((key) => storage.delete(key))
    };
    const document = {
        readyState: 'loading',
        addEventListener: jest.fn(),
        querySelectorAll: jest.fn(() => []),
        documentElement: { lang: 'en' }
    };
    const window = { addEventListener: jest.fn() };
    const module = { exports: {} };
    const context = vm.createContext({
        module,
        exports: module.exports,
        fetch,
        localStorage,
        document,
        window,
        setInterval: jest.fn(),
        console: { log: jest.fn(), error: jest.fn() }
    });

    const source = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'dashboard', 'public', 'js', 'language-loader.js'),
        'utf8'
    );
    vm.runInContext(source, context, { filename: 'language-loader.js' });

    return { api: module.exports, localStorage, storage };
}

describe('locale registry and fallback behavior', () => {
    test('the registry exposes only the fully supported locales', () => {
        expect(getSupportedLocaleCodes()).toEqual(SUPPORTED);
        expect(DEFAULT_LOCALE).toBe('en');
        expect(normalizeLocale('pt-BR')).toBe('pt');
        expect(normalizeLocale('ja')).toBe('en');
    });

    test('bot and dashboard locale assets have exact key and placeholder parity', () => {
        assertLocaleParity(ROOT_LOCALE_DIR, 211);
        assertLocaleParity(DASHBOARD_LOCALE_DIR, 71);
    });

    test('a missing individual translation falls back to English', () => {
        const key = 'errors.operationFailed';
        const english = loadLocale('en');
        const spanish = loadLocale('es');
        const original = spanish[key];

        try {
            delete spanish[key];
            expect(t('es', key)).toBe(english[key]);
        } finally {
            spanish[key] = original;
        }
    });

    test('dashboard language caching is isolated by guild', async () => {
        const localeAssets = {
            en: { probe: 'English' },
            es: { probe: 'Spanish' },
            de: { probe: 'German' }
        };
        const fetch = jest.fn(async (url) => {
            if (url.startsWith('/locale/')) {
                const locale = url.split('/').pop().replace('.json', '');
                return { ok: true, json: async () => localeAssets[locale] || {} };
            }

            const guildId = url.split('/')[3];
            return {
                ok: true,
                json: async () => ({ language: guildId === 'guild-a' ? 'es' : 'de' })
            };
        });
        const harness = loadDashboardLanguageModule({ fetch });

        await expect(harness.api.loadGuildLanguage(true)).resolves.toBe('es');
        expect(harness.api.t('probe')).toBe('Spanish');

        harness.localStorage.setItem('selectedGuildId', 'guild-b');
        await expect(harness.api.loadGuildLanguage(false)).resolves.toBe('de');
        expect(harness.api.t('probe')).toBe('German');

        const apiRequests = fetch.mock.calls
            .map(([url]) => url)
            .filter((url) => url.startsWith('/api/guild/'));
        expect(apiRequests).toEqual([
            '/api/guild/guild-a/language',
            '/api/guild/guild-b/language'
        ]);
    });

    test('failed dashboard locale assets can be retried', async () => {
        let attempts = 0;
        const fetch = jest.fn(async (url) => {
            if (url === '/locale/fr.json') {
                attempts += 1;
                if (attempts === 1) return { ok: false, status: 503 };
                return { ok: true, json: async () => ({ probe: 'French' }) };
            }
            return { ok: true, json: async () => ({}) };
        });
        const harness = loadDashboardLanguageModule({ fetch });

        await expect(harness.api.loadLocaleAsset('fr')).resolves.toEqual({});
        await expect(harness.api.loadLocaleAsset('fr')).resolves.toEqual({ probe: 'French' });
        expect(attempts).toBe(2);
    });
});
