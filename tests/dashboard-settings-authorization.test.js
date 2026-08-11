'use strict';

const createSettingsRoutes = require('../src/dashboard/routes/settings');

const GUILD_ID = '123456789012345678';
const USER_ID = '876543210987654321';

const ROUTES = [
    {
        name: 'settings read',
        method: 'get',
        path: '/guilds/:guildId/settings',
        body: {}
    },
    {
        name: 'settings write',
        method: 'put',
        path: '/guilds/:guildId/settings',
        body: { prefix: '?' }
    },
    {
        name: 'features read',
        method: 'get',
        path: '/guilds/:guildId/features',
        body: {}
    },
    {
        name: 'feature write',
        method: 'post',
        path: '/guilds/:guildId/features/:feature',
        params: { feature: 'antiSpam' },
        body: { enabled: true }
    },
    {
        name: 'thresholds read',
        method: 'get',
        path: '/guilds/:guildId/thresholds',
        body: {}
    },
    {
        name: 'thresholds write',
        method: 'put',
        path: '/guilds/:guildId/thresholds',
        body: { spamMessageLimit: 7 }
    },
    {
        name: 'configuration export read',
        method: 'get',
        path: '/guilds/:guildId/export',
        body: {}
    }
];

const READ_ROUTES = ROUTES.filter(route => route.name.includes('read'));
const WRITE_ROUTES = ROUTES.filter(route => route.name.includes('write'));

function createDashboard(accessResult) {
    return {
        authenticateToken(_req, _res, next) {
            next();
        },
        validateCSRF(_req, _res, next) {
            next();
        },
        checkGuildAccess: jest.fn().mockResolvedValue(accessResult),
        bot: {
            configService: {
                get: jest.fn().mockResolvedValue({ prefix: '!' }),
                update: jest.fn().mockResolvedValue({ success: true })
            },
            database: {
                getGuildConfig: jest.fn().mockResolvedValue({ prefix: '!' }),
                updateGuildConfig: jest.fn().mockResolvedValue(undefined)
            },
            logger: null
        }
    };
}

function createResponse() {
    return {
        statusCode: 200,
        headers: {},
        status: jest.fn(function status(code) {
            this.statusCode = code;
            return this;
        }),
        json: jest.fn(function json(payload) {
            this.body = payload;
            return this;
        }),
        setHeader: jest.fn(function setHeader(name, value) {
            this.headers[name] = value;
        })
    };
}

function getRouteHandler(router, route) {
    const layer = router.stack.find(candidate => (
        candidate.route?.path === route.path &&
        candidate.route.methods[route.method]
    ));

    if (!layer) {
        throw new Error(`Missing ${route.method.toUpperCase()} ${route.path}`);
    }

    return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function invokeRoute(route, accessResult) {
    const dashboard = createDashboard(accessResult);
    const router = createSettingsRoutes(dashboard);
    const handler = getRouteHandler(router, route);
    const response = createResponse();
    const request = {
        params: { guildId: GUILD_ID, ...route.params },
        user: { userId: USER_ID, username: 'settings-admin' },
        body: route.body
    };

    await handler(request, response);
    return { dashboard, response };
}

function expectNoConfigAccess(dashboard) {
    expect(dashboard.bot.configService.get).not.toHaveBeenCalled();
    expect(dashboard.bot.configService.update).not.toHaveBeenCalled();
    expect(dashboard.bot.database.getGuildConfig).not.toHaveBeenCalled();
    expect(dashboard.bot.database.updateGuildConfig).not.toHaveBeenCalled();
}

describe('dashboard settings route authorization', () => {
    test.each(READ_ROUTES)('$name rejects an unauthorized access object', async route => {
        const { dashboard, response } = await invokeRoute(route, {
            authorized: false,
            reason: 'missing_permissions'
        });

        expect(dashboard.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID, false);
        expect(response.statusCode).toBe(403);
        expect(response.body).toEqual({ error: 'No access to this guild' });
        expectNoConfigAccess(dashboard);
    });

    test.each(WRITE_ROUTES)('$name rejects an unauthorized access object before mutation', async route => {
        const { dashboard, response } = await invokeRoute(route, {
            authorized: false,
            reason: 'missing_permissions'
        });

        expect(dashboard.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID);
        expect(response.statusCode).toBe(403);
        expect(response.body).toEqual({ error: 'No access to this guild' });
        expectNoConfigAccess(dashboard);
    });

    test.each(ROUTES)('$name accepts an explicitly authorized result object', async route => {
        const { response } = await invokeRoute(route, { authorized: true });

        expect(response.statusCode).toBe(200);
        expect(response.body).not.toEqual({ error: 'No access to this guild' });
    });

    test.each([
        ['empty object', {}],
        ['string authorized field', { authorized: 'true' }],
        ['numeric authorized field', { authorized: 1 }]
    ])('rejects a truthy %s', async (_label, accessResult) => {
        for (const route of [READ_ROUTES[0], WRITE_ROUTES[0]]) {
            const { dashboard, response } = await invokeRoute(route, accessResult);

            expect(response.statusCode).toBe(403);
            expectNoConfigAccess(dashboard);
        }
    });

    test.each([READ_ROUTES[0], WRITE_ROUTES[0]])('$name accepts legacy boolean true', async route => {
        const { response } = await invokeRoute(route, true);

        expect(response.statusCode).toBe(200);
        expect(response.body).not.toEqual({ error: 'No access to this guild' });
    });

    test.each([
        ['string true', 'true'],
        ['number one', 1]
    ])('rejects non-boolean compatibility value %s', async (_label, accessResult) => {
        const { dashboard, response } = await invokeRoute(READ_ROUTES[0], accessResult);

        expect(response.statusCode).toBe(403);
        expectNoConfigAccess(dashboard);
    });
});
