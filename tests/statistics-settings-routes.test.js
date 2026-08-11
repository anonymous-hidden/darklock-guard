'use strict';

const registerStatisticsSettingsRoutes = require('../src/dashboard/routes/statistics-settings');

function createHarness(options = {}) {
    const routes = { get: new Map(), put: new Map() };
    const app = {
        get: jest.fn((path, ...handlers) => routes.get.set(path, handlers)),
        put: jest.fn((path, ...handlers) => routes.put.set(path, handlers))
    };
    const configService = options.configService || {
        get: jest.fn().mockResolvedValue({ optional_stats_disabled: 0 }),
        update: jest.fn().mockResolvedValue({ success: true })
    };
    const analyticsManager = { setOptionalStatsDisabled: jest.fn() };
    const guard = jest.fn(() => (_req, _res, next) => next());
    const dashboard = {
        app,
        bot: {
            configService,
            analyticsManager,
            database: options.database || {
                get: jest.fn(),
                updateGuildConfig: jest.fn()
            }
        },
        _requireGuildAccess: guard,
        getRequestUserId: jest.fn(() => 'dashboard-user')
    };
    registerStatisticsSettingsRoutes(dashboard);
    const response = {
        status: jest.fn(function status() { return this; }),
        json: jest.fn(function json() { return this; })
    };
    const next = jest.fn();
    return { routes, dashboard, guard, configService, analyticsManager, response, next };
}

describe('dashboard statistics settings routes', () => {
    test('GET is read-only guarded and returns the authoritative guild preference', async () => {
        const harness = createHarness({
            configService: {
                get: jest.fn().mockResolvedValue({ optional_stats_disabled: 1 }),
                update: jest.fn()
            }
        });
        const handler = harness.routes.get.get('/api/guild/:guildId/statistics-settings').at(-1);

        await handler({ guildId: 'guild-1' }, harness.response, harness.next);

        expect(harness.guard).toHaveBeenCalledWith({ readOnly: true });
        expect(harness.configService.get).toHaveBeenCalledWith('guild-1', true);
        expect(harness.response.json).toHaveBeenCalledWith(expect.objectContaining({
            success: true,
            guildId: 'guild-1',
            disabled: true,
            status: 'disabled'
        }));
    });

    test('PUT requires an administrator and persists through ConfigService', async () => {
        const harness = createHarness();
        const handler = harness.routes.put.get('/api/guild/:guildId/statistics-settings').at(-1);

        await handler(
            { guildId: 'guild-1', body: { disabled: true } },
            harness.response,
            harness.next
        );

        expect(harness.guard).toHaveBeenCalledWith({ adminOnly: true });
        expect(harness.configService.update).toHaveBeenCalledWith(
            'guild-1',
            { optional_stats_disabled: true },
            'dashboard-user'
        );
        expect(harness.analyticsManager.setOptionalStatsDisabled).toHaveBeenCalledWith('guild-1', true);
        expect(harness.response.json).toHaveBeenCalledWith(expect.objectContaining({ disabled: true }));
    });

    test.each([undefined, null, 1, 'true', {}])('PUT rejects a non-boolean disabled value: %p', async value => {
        const harness = createHarness();
        const handler = harness.routes.put.get('/api/guild/:guildId/statistics-settings').at(-1);

        await handler(
            { guildId: 'guild-1', body: { disabled: value } },
            harness.response,
            harness.next
        );

        expect(harness.response.status).toHaveBeenCalledWith(400);
        expect(harness.configService.update).not.toHaveBeenCalled();
    });

    test('PUT reports persistence failures without changing the live collector', async () => {
        const harness = createHarness({
            configService: {
                get: jest.fn(),
                update: jest.fn().mockResolvedValue({ success: false, errors: ['write failed'] })
            }
        });
        const handler = harness.routes.put.get('/api/guild/:guildId/statistics-settings').at(-1);

        await handler(
            { guildId: 'guild-1', body: { disabled: true } },
            harness.response,
            harness.next
        );

        expect(harness.response.status).toHaveBeenCalledWith(500);
        expect(harness.analyticsManager.setOptionalStatsDisabled).not.toHaveBeenCalled();
    });
});
