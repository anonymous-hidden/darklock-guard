'use strict';

const registerLanguageRoutes = require('../src/dashboard/routes/language');
const { requireGuildAccess } = require('../src/dashboard/middleware/guildGuard');

function createHarness(languageSystem, options = {}) {
    const routes = { get: new Map(), put: new Map() };
    const app = {
        get: jest.fn((path, ...handlers) => routes.get.set(path, handlers)),
        put: jest.fn((path, ...handlers) => routes.put.set(path, handlers))
    };
    let dashboard;
    const guard = jest.fn((guardOptions) => options.useRealGuard
        ? requireGuildAccess(dashboard, guardOptions)
        : (_req, _res, next) => next());
    dashboard = {
        app,
        bot: { languageSystem, client: { guilds: { cache: new Map() } } },
        _requireGuildAccess: guard,
        getRequestUserId: jest.fn(() => 'dashboard-user'),
        checkGuildAccess: options.checkGuildAccess || jest.fn()
    };
    registerLanguageRoutes(dashboard);

    const response = {
        status: jest.fn(function status() { return this; }),
        json: jest.fn(function json() { return this; })
    };
    const next = jest.fn();

    return { routes, dashboard, guard, response, next };
}

describe('dashboard guild language routes', () => {
    test('GET is read-only guarded and returns the authoritative guild locale', async () => {
        const languageSystem = {
            supportedLanguages: ['en', 'es', 'fr', 'de', 'pt'],
            getLanguage: jest.fn().mockResolvedValue('fr')
        };
        const harness = createHarness(languageSystem);
        const handler = harness.routes.get.get('/api/guild/:guildId/language').at(-1);

        await handler({ guildId: 'guild-1' }, harness.response, harness.next);

        expect(harness.guard).toHaveBeenCalledWith({ readOnly: true });
        expect(languageSystem.getLanguage).toHaveBeenCalledWith('guild-1');
        expect(harness.response.json).toHaveBeenCalledWith({
            language: 'fr',
            supportedLanguages: ['en', 'es', 'fr', 'de', 'pt']
        });
        expect(harness.next).not.toHaveBeenCalled();
    });

    test('PUT uses the guarded authoritative save path and authenticated actor', async () => {
        const languageSystem = {
            supportedLanguages: ['en', 'es', 'fr', 'de', 'pt'],
            setLanguage: jest.fn().mockResolvedValue({ success: true, language: 'de' })
        };
        const harness = createHarness(languageSystem);
        const handler = harness.routes.put.get('/api/guild/:guildId/language').at(-1);

        await handler({ guildId: 'guild-1', body: { language: 'de' } }, harness.response, harness.next);

        expect(languageSystem.setLanguage).toHaveBeenCalledWith('guild-1', 'de', 'dashboard-user');
        expect(harness.response.json).toHaveBeenCalledWith({ success: true, language: 'de' });
    });

    test('PUT rejects unsupported locales without reporting success', async () => {
        const languageSystem = {
            supportedLanguages: ['en', 'es', 'fr', 'de', 'pt'],
            setLanguage: jest.fn().mockResolvedValue({
                success: false,
                error: "Language 'ja' is not supported. Available: en, es, fr, de, pt"
            })
        };
        const harness = createHarness(languageSystem);
        const handler = harness.routes.put.get('/api/guild/:guildId/language').at(-1);

        await handler({ guildId: 'guild-1', body: { language: 'ja' } }, harness.response, harness.next);

        expect(harness.response.status).toHaveBeenCalledWith(400);
        expect(harness.response.json).toHaveBeenCalledWith({
            error: "Language 'ja' is not supported. Available: en, es, fr, de, pt"
        });
    });

    test('async failures are delegated to the dashboard error middleware', async () => {
        const failure = new Error('database unavailable');
        const languageSystem = {
            supportedLanguages: ['en'],
            getLanguage: jest.fn().mockRejectedValue(failure)
        };
        const harness = createHarness(languageSystem);
        const handler = harness.routes.get.get('/api/guild/:guildId/language').at(-1);

        await handler({ guildId: 'guild-1' }, harness.response, harness.next);

        expect(harness.next).toHaveBeenCalledWith(failure);
    });

    test('the real write guard fails closed before a language mutation', async () => {
        const guildId = '12345678901234567';
        const languageSystem = {
            supportedLanguages: ['en', 'de'],
            setLanguage: jest.fn()
        };
        const checkGuildAccess = jest.fn().mockResolvedValue({
            authorized: false,
            error: 'Server access denied'
        });
        const harness = createHarness(languageSystem, { useRealGuard: true, checkGuildAccess });
        const middleware = harness.routes.put.get('/api/guild/:guildId/language')[0];
        const req = {
            params: { guildId },
            query: {},
            body: { language: 'de' },
            user: { userId: 'user-1', role: 'member' }
        };

        await middleware(req, harness.response, harness.next);

        expect(checkGuildAccess).toHaveBeenCalledWith('user-1', guildId, true);
        expect(harness.response.status).toHaveBeenCalledWith(403);
        expect(harness.response.json).toHaveBeenCalledWith({ error: 'Server access denied' });
        expect(harness.next).not.toHaveBeenCalled();
        expect(languageSystem.setLanguage).not.toHaveBeenCalled();
    });

    test('the real read guard grants viewer access and binds the validated guild id', async () => {
        const guildId = '12345678901234567';
        const checkGuildAccess = jest.fn().mockResolvedValue({
            authorized: true,
            accessType: 'viewer'
        });
        const harness = createHarness(
            { supportedLanguages: ['en'], getLanguage: jest.fn() },
            { useRealGuard: true, checkGuildAccess }
        );
        const middleware = harness.routes.get.get('/api/guild/:guildId/language')[0];
        const req = {
            params: { guildId },
            query: {},
            body: {},
            user: { userId: 'user-1', role: 'member' }
        };

        await middleware(req, harness.response, harness.next);

        expect(checkGuildAccess).toHaveBeenCalledWith('user-1', guildId, false);
        expect(req.guildId).toBe(guildId);
        expect(req.guildAccess).toEqual(expect.objectContaining({ accessType: 'viewer' }));
        expect(harness.next).toHaveBeenCalledTimes(1);
    });
});
