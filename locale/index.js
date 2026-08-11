const fs = require('fs');
const path = require('path');
const {
  DEFAULT_LOCALE,
  getSupportedLocaleCodes,
  normalizeLocale
} = require('../src/i18n/locale-registry');

const LOCALE_DIR = __dirname;
const cache = {};

function loadLocale(lang) {
  const normalized = normalizeLocale(lang);
  if (cache[normalized]) return cache[normalized];
  const file = path.join(LOCALE_DIR, `${normalized}.json`);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    cache[normalized] = JSON.parse(raw);
  } catch (e) {
    cache[normalized] = {};
  }
  return cache[normalized];
}

const base = loadLocale(DEFAULT_LOCALE);
getSupportedLocaleCodes().forEach(loadLocale);

function interpolate(str, vars) {
  if (!vars) return str;
  return str.replace(/\{{2}(\w+)\}{2}/g, (_, key) => (key in vars ? String(vars[key]) : `{{${key}}}`));
}

function resolveKey(langObj, key) {
  // Support nested dotted keys
  if (key in langObj) return langObj[key];
  const parts = key.split('.');
  let cur = langObj;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in cur) {
      cur = cur[p];
    } else {
      return undefined;
    }
  }
  return typeof cur === 'string' ? cur : undefined;
}

function t(lang, key, vars) {
  const normalized = normalizeLocale(lang);
  const langObj = loadLocale(normalized) || {};
  let template = resolveKey(langObj, key);
  if (!template) {
    template = resolveKey(base, key);
  }
  if (!template) return key; // debugging fallback
  return interpolate(template, vars);
}

module.exports = { t, loadLocale, getSupportedLocaleCodes, normalizeLocale };
