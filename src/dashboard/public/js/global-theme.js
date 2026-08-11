/* Shared dashboard appearance loader. */
(function () {
    'use strict';

    const dashboardRoute = /^\/(?:dashboard|setup|analytics|logs|help|tickets|updates|console|command-permissions|status|access-code|access-generator|access-share|verify-2fa|landing)(?:\/|$)/;
    if (!dashboardRoute.test(window.location.pathname)) return;

    const STORAGE_KEY = 'darklock.dashboard.preferences';
    const ACCENTS = new Set(['#4f7cff', '#22a06b', '#0f9fd6', '#c47a16', '#c13c4a']);
    const DEFAULTS = Object.freeze({
        theme: 'dark',
        accentColor: '#4f7cff',
        fontScale: 100,
        compactMode: false,
        reduceMotion: false,
        highContrast: false,
        dashboardAlerts: true,
        desktopNotifications: false
    });

    function cloneDefaults() {
        return { ...DEFAULTS };
    }

    function normalize(input) {
        const candidate = input && typeof input === 'object' ? input : {};
        const theme = ['dark', 'light', 'system', 'auto'].includes(candidate.theme)
            ? candidate.theme === 'auto' ? 'system' : candidate.theme
            : DEFAULTS.theme;
        const accentColor = ACCENTS.has(candidate.accentColor) ? candidate.accentColor : DEFAULTS.accentColor;
        const fontScale = Number(candidate.fontScale);

        return {
            ...cloneDefaults(),
            theme,
            accentColor,
            fontScale: [90, 100, 110, 120].includes(fontScale) ? fontScale : DEFAULTS.fontScale,
            compactMode: Boolean(candidate.compactMode),
            reduceMotion: Boolean(candidate.reduceMotion),
            highContrast: Boolean(candidate.highContrast),
            dashboardAlerts: candidate.dashboardAlerts !== false,
            desktopNotifications: Boolean(candidate.desktopNotifications)
        };
    }

    function readCache() {
        try {
            return normalize(JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'));
        } catch (_) {
            return cloneDefaults();
        }
    }

    function writeCache(settings) {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(normalize(settings)));
        } catch (_) {
            // Appearance still works if storage is unavailable.
        }
    }

    function hexToRgb(hex) {
        const value = hex.slice(1);
        return {
            r: Number.parseInt(value.slice(0, 2), 16),
            g: Number.parseInt(value.slice(2, 4), 16),
            b: Number.parseInt(value.slice(4, 6), 16)
        };
    }

    function ensureFoundation() {
        if (document.querySelector('link[href="/css/dashboard-foundation.css"]')) return;
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/css/dashboard-foundation.css';
        document.head.appendChild(link);
    }

    function resolvedTheme(settings) {
        if (settings.theme !== 'system') return settings.theme;
        return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }

    function apply(settings) {
        const safe = normalize(settings);
        const root = document.documentElement;
        const accent = hexToRgb(safe.accentColor);

        root.dataset.dashboardTheme = resolvedTheme(safe);
        root.style.setProperty('--dl-accent', safe.accentColor);
        root.style.setProperty('--dl-accent-hover', `rgb(${Math.max(0, accent.r - 20)}, ${Math.max(0, accent.g - 20)}, ${Math.max(0, accent.b - 20)})`);
        root.style.setProperty('--dl-accent-soft', `rgba(${accent.r}, ${accent.g}, ${accent.b}, 0.16)`);
        root.style.setProperty('--dl-accent-border', `rgba(${accent.r}, ${accent.g}, ${accent.b}, 0.5)`);
        root.style.fontSize = `${safe.fontScale}%`;

        if (document.body) {
            document.body.classList.toggle('compact-mode', safe.compactMode);
            document.body.classList.toggle('reduce-motion', safe.reduceMotion);
            document.body.classList.toggle('high-contrast', safe.highContrast);
        }

        document.dispatchEvent(new CustomEvent('darklock:appearance-changed', { detail: safe }));
        return safe;
    }

    async function loadServerSettings() {
        try {
            const response = await fetch('/api/user/settings', { credentials: 'include' });
            if (!response.ok) return null;
            const payload = await response.json();
            if (!payload?.success || !payload.settings) return null;
            const settings = normalize(payload.settings);
            writeCache(settings);
            apply(settings);
            return settings;
        } catch (_) {
            return null;
        }
    }

    const cached = readCache();
    ensureFoundation();
    apply(cached);

    window.DarkLockAppearance = {
        accents: [...ACCENTS],
        defaults: cloneDefaults,
        normalize,
        read: readCache,
        write: writeCache,
        apply,
        loadServerSettings
    };

    document.addEventListener('DOMContentLoaded', () => {
        apply(cached);
        loadServerSettings();
    }, { once: true });

    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
        const settings = readCache();
        if (settings.theme === 'system') apply(settings);
    });
}());
