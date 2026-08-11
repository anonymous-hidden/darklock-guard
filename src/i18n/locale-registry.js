'use strict';

const DEFAULT_LOCALE = 'en';

const LOCALES = Object.freeze([
    Object.freeze({ code: 'en', name: 'English', native: 'English', flag: '\u{1F1EC}\u{1F1E7}' }),
    Object.freeze({ code: 'es', name: 'Spanish', native: 'Espa\u00f1ol', flag: '\u{1F1EA}\u{1F1F8}' }),
    Object.freeze({ code: 'fr', name: 'French', native: 'Fran\u00e7ais', flag: '\u{1F1EB}\u{1F1F7}' }),
    Object.freeze({ code: 'de', name: 'German', native: 'Deutsch', flag: '\u{1F1E9}\u{1F1EA}' }),
    Object.freeze({ code: 'pt', name: 'Portuguese', native: 'Portugu\u00eas', flag: '\u{1F1E7}\u{1F1F7}' })
]);

const LOCALE_BY_CODE = new Map(LOCALES.map((locale) => [locale.code, locale]));

function normalizeLocale(value) {
    const candidate = String(value || '').trim().toLowerCase().split(/[-_]/, 1)[0];
    return LOCALE_BY_CODE.has(candidate) ? candidate : DEFAULT_LOCALE;
}

function isSupportedLocale(value) {
    return LOCALE_BY_CODE.has(String(value || '').trim().toLowerCase());
}

function getLocaleInfo(value) {
    return LOCALE_BY_CODE.get(normalizeLocale(value));
}

function getSupportedLocaleCodes() {
    return LOCALES.map((locale) => locale.code);
}

function getDiscordLocaleChoices() {
    return LOCALES.map((locale) => ({
        name: `${locale.flag} ${locale.native}`,
        value: locale.code
    }));
}

module.exports = {
    DEFAULT_LOCALE,
    LOCALES,
    normalizeLocale,
    isSupportedLocale,
    getLocaleInfo,
    getSupportedLocaleCodes,
    getDiscordLocaleChoices
};
