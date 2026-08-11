'use strict';

const fs = require('fs');
const path = require('path');
const registerUserSettingsRoutes = require('../src/dashboard/routes/user-settings');

const ROOT = path.join(__dirname, '..');

function createHarness(database = {}) {
    const routes = { get: new Map(), post: new Map() };
    const app = {
        get: jest.fn((route, handler) => routes.get.set(route, handler)),
        post: jest.fn((route, handler) => routes.post.set(route, handler))
    };
    const dashboard = {
        app,
        bot: {
            database: {
                get: jest.fn().mockResolvedValue(null),
                run: jest.fn().mockResolvedValue(undefined),
                ...database
            },
            logger: { error: jest.fn() }
        }
    };
    const response = {
        status: jest.fn(function status() { return this; }),
        json: jest.fn(function json() { return this; })
    };
    registerUserSettingsRoutes(dashboard);
    return { routes, dashboard, response };
}

describe('dashboard user settings', () => {
    test('normalization discards unknown and invalid appearance values', () => {
        expect(registerUserSettingsRoutes.normalizeDashboardPreferences({
            theme: 'javascript:alert(1)',
            accentColor: 'url(evil)',
            fontScale: 999,
            compactMode: 'true',
            reduceMotion: true,
            unknown: 'discard me'
        })).toEqual({
            ...registerUserSettingsRoutes.DASHBOARD_DEFAULTS,
            reduceMotion: true
        });
    });

    test('GET returns normalized preferences from the reserved user scope', async () => {
        const get = jest.fn().mockResolvedValue({
            preferences_json: JSON.stringify({ theme: 'light', accentColor: '#22a06b' })
        });
        const harness = createHarness({ get });

        await harness.routes.get.get('/api/user/settings')(
            { user: { userId: 'user-1' } },
            harness.response
        );

        expect(get).toHaveBeenCalledWith(
            expect.stringContaining('FROM user_preferences'),
            ['user-1', '__dashboard__']
        );
        expect(harness.response.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            settings: expect.objectContaining({ theme: 'light', accentColor: '#22a06b' })
        }));
    });

    test('POST persists only allowlisted values', async () => {
        const run = jest.fn().mockResolvedValue(undefined);
        const harness = createHarness({ run });

        await harness.routes.post.get('/api/user/settings')(
            {
                user: { discordId: 'user-2' },
                body: { theme: 'auto', accentColor: '#c13c4a', fontScale: 110, highContrast: true, injected: '<script>' }
            },
            harness.response
        );

        const parameters = run.mock.calls[0][1];
        const stored = JSON.parse(parameters[2]);
        expect(parameters.slice(0, 2)).toEqual(['user-2', '__dashboard__']);
        expect(stored).toEqual(expect.objectContaining({
            theme: 'system',
            accentColor: '#c13c4a',
            fontScale: 110,
            highContrast: true
        }));
        expect(stored).not.toHaveProperty('injected');
    });

    test('routes reject requests without an authenticated user identity', async () => {
        const harness = createHarness();

        await harness.routes.get.get('/api/user/settings')({ user: null }, harness.response);

        expect(harness.response.status).toHaveBeenCalledWith(401);
        expect(harness.dashboard.bot.database.get).not.toHaveBeenCalled();
    });

    test('settings panel exposes only backed controls and an accessible delete confirmation', () => {
        const panel = fs.readFileSync(path.join(ROOT, 'src/dashboard/public/js/settings-panel.js'), 'utf8');
        const appearance = fs.readFileSync(path.join(ROOT, 'src/dashboard/public/js/global-theme.js'), 'utf8');

        expect(panel).toContain('Do not collect server statistics');
        expect(panel).toContain('Turning this on disables optional server statistics and may make charts, trends, and analytics unavailable.');
        expect(panel).toContain('data-delete-confirm');
        expect(panel).toContain('aria-live="polite"');
        expect(panel).not.toMatch(/window\.(?:alert|confirm|prompt)\s*\(/);
        expect(panel).not.toContain('/api/user/profile');
        expect(panel).not.toContain('/api/user/sessions');
        expect(panel).not.toContain('/api/2fa/discord/status');
        expect(panel).not.toMatch(/console\.(?:log|warn|error)/);
        expect(panel).toContain("fetch('/api/csrf-token'");
        expect(panel).toContain('window.SecureAuth?.fetch');
        expect(appearance).toContain("fetch('/api/user/settings'");
        expect(appearance).toContain('if (!dashboardRoute.test(window.location.pathname)) return;');
        expect(appearance).not.toMatch(/dashboardRoute\s*=.*site/);
    });
});
