'use strict';

jest.mock('../src/services/entitlements', () => ({
    getEntitlementService: jest.fn()
}));

const { getEntitlementService } = require('../src/services/entitlements');
const createBackupRoutes = require('../src/dashboard/routes/backups');

const GUILD_ID = '123456789012345678';
const USER_ID = '876543210987654321';
const BACKUP_ID = 'backup-001';

const ROUTES = [
    {
        name: 'backup list',
        method: 'get',
        path: '/guilds/:guildId/backups',
        params: { guildId: GUILD_ID }
    },
    {
        name: 'backup details',
        method: 'get',
        path: '/guilds/:guildId/backups/:backupId',
        params: { guildId: GUILD_ID, backupId: BACKUP_ID }
    },
    {
        name: 'backup creation',
        method: 'post',
        path: '/guilds/:guildId/backups',
        params: { guildId: GUILD_ID },
        body: { description: 'Direct API test' }
    },
    {
        name: 'backup deletion',
        method: 'delete',
        path: '/guilds/:guildId/backups/:backupId',
        params: { guildId: GUILD_ID, backupId: BACKUP_ID }
    },
    {
        name: 'backup verification',
        method: 'get',
        path: '/guilds/:guildId/backups/:backupId/verify',
        params: { guildId: GUILD_ID, backupId: BACKUP_ID }
    }
];

const MUTATION_ROUTES = ROUTES.filter(route => route.method === 'post' || route.method === 'delete');
const READ_ROUTES = ROUTES.filter(route => route.method === 'get');

function createDashboard(accessResult = { authorized: true }) {
    const backup = {
        id: BACKUP_ID,
        backup_type: 'manual',
        created_by: USER_ID,
        description: 'Test backup',
        size_bytes: 1024,
        includes: JSON.stringify({ roles: true, channels: true, settings: true }),
        checksum: 'checksum',
        created_at: '2026-08-07T12:00:00.000Z'
    };

    return {
        authenticateToken: jest.fn((_req, _res, next) => next()),
        validateCSRF: jest.fn((_req, _res, next) => next()),
        checkGuildAccess: jest.fn().mockResolvedValue(accessResult),
        bot: {
            logger: null,
            client: {
                guilds: {
                    cache: new Map([[GUILD_ID, { id: GUILD_ID, name: 'Test Guild' }]])
                }
            },
            serverBackup: {
                listBackups: jest.fn().mockResolvedValue([backup]),
                checkDuplicateBackup: jest.fn().mockResolvedValue({ isDuplicate: false }),
                createBackup: jest.fn().mockResolvedValue({
                    success: true,
                    backupId: BACKUP_ID,
                    size: 1024,
                    includes: { roles: true, channels: true, settings: true },
                    checksum: 'checksum'
                }),
                deleteBackup: jest.fn().mockResolvedValue(true),
                getBackupDataWithVerification: jest.fn().mockResolvedValue({
                    data: {
                        guildName: 'Test Guild',
                        data: {
                            roles: [],
                            channels: { categories: [], channels: [] },
                            settings: {}
                        }
                    },
                    integrity: {
                        valid: true,
                        legacy: false,
                        reason: null,
                        storedChecksum: 'stored-checksum',
                        computedChecksum: 'computed-checksum'
                    }
                })
            }
        }
    };
}

function createResponse() {
    return {
        statusCode: 200,
        body: undefined,
        status: jest.fn(function status(code) {
            this.statusCode = code;
            return this;
        }),
        json: jest.fn(function json(payload) {
            this.body = payload;
            return this;
        })
    };
}

function findRoute(router, route) {
    const layer = router.stack.find(candidate => (
        candidate.route?.path === route.path &&
        candidate.route.methods[route.method]
    ));

    if (!layer) throw new Error(`Missing ${route.method.toUpperCase()} ${route.path}`);
    return layer.route.stack;
}

async function dispatchRoute(stack, req, res, index = 0) {
    if (index >= stack.length) return;

    const handler = stack[index].handle;
    let downstream = null;
    const next = error => {
        if (error) throw error;
        downstream = dispatchRoute(stack, req, res, index + 1);
        return downstream;
    };

    await handler(req, res, next);
    if (downstream) await downstream;
}

async function invokeRoute(route, { accessResult = { authorized: true } } = {}) {
    const dashboard = createDashboard(accessResult);
    const router = createBackupRoutes(dashboard);
    const response = createResponse();
    const request = {
        app: { locals: { bot: dashboard.bot } },
        params: route.params,
        body: route.body || {},
        user: { userId: USER_ID }
    };

    await dispatchRoute(findRoute(router, route), request, response);
    return { dashboard, request, response };
}

function expectNoBackupOperation(dashboard) {
    for (const operation of Object.values(dashboard.bot.serverBackup)) {
        expect(operation).not.toHaveBeenCalled();
    }
}

describe('dashboard backup authorization and entitlement enforcement', () => {
    let getGuildEntitlement;

    beforeEach(() => {
        getGuildEntitlement = jest.fn().mockResolvedValue({
            allowed: true,
            tier: 'pro',
            state: 'current',
            source: 'stripe'
        });
        getEntitlementService.mockReturnValue({ getGuildEntitlement });
    });

    test.each(ROUTES)('$name rejects a foreign guild before plan lookup', async route => {
        const { dashboard, response } = await invokeRoute(route, {
            accessResult: { authorized: false, error: 'missing_permissions' }
        });

        expect(response.statusCode).toBe(403);
        expect(response.body).toEqual({ error: 'No access to this guild' });
        expect(dashboard.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID);
        expect(getGuildEntitlement).not.toHaveBeenCalled();
        expectNoBackupOperation(dashboard);
    });

    test.each([
        ['empty object', {}],
        ['string authorization', { authorized: 'true' }],
        ['numeric authorization', { authorized: 1 }]
    ])('rejects a truthy but invalid access result: %s', async (_label, accessResult) => {
        const { dashboard, response } = await invokeRoute(ROUTES[0], { accessResult });

        expect(response.statusCode).toBe(403);
        expect(getGuildEntitlement).not.toHaveBeenCalled();
        expectNoBackupOperation(dashboard);
    });

    test.each(ROUTES)('$name rejects a Free guild server-side', async route => {
        getGuildEntitlement.mockResolvedValue({
            allowed: false,
            tier: 'free',
            state: 'current',
            source: 'missing'
        });

        const { dashboard, response } = await invokeRoute(route);

        expect(response.statusCode).toBe(403);
        expect(response.body).toMatchObject({
            code: 'TIER_LIMIT_EXCEEDED',
            currentTier: 'free',
            requiredTier: 'pro'
        });
        expectNoBackupOperation(dashboard);
    });

    test.each(ROUTES)('$name returns 503 when entitlement resolution is unavailable', async route => {
        getGuildEntitlement.mockResolvedValue({
            allowed: false,
            tier: 'free',
            state: 'unavailable',
            source: 'unavailable'
        });

        const { dashboard, response } = await invokeRoute(route);

        expect(response.statusCode).toBe(503);
        expect(response.body).toMatchObject({
            code: 'ENTITLEMENT_UNAVAILABLE',
            requiredTier: 'pro'
        });
        expectNoBackupOperation(dashboard);
    });

    test.each(ROUTES)('$name allows an authorized Pro guild', async route => {
        const { dashboard, response } = await invokeRoute(route);

        expect(response.statusCode).toBe(200);
        expect(response.body).toMatchObject({ success: true });
        expect(dashboard.authenticateToken).toHaveBeenCalledTimes(1);
        expect(dashboard.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID);
        expect(getGuildEntitlement).toHaveBeenCalledWith(GUILD_ID);
    });

    test('allows an authorized Enterprise guild', async () => {
        getGuildEntitlement.mockResolvedValue({
            allowed: true,
            tier: 'enterprise',
            state: 'current',
            source: 'stripe'
        });

        const { response } = await invokeRoute(ROUTES[0]);

        expect(response.statusCode).toBe(200);
        expect(response.body).toMatchObject({ success: true });
    });

    test.each(MUTATION_ROUTES)('$name retains CSRF validation', async route => {
        const { dashboard, response } = await invokeRoute(route);

        expect(response.statusCode).toBe(200);
        expect(dashboard.validateCSRF).toHaveBeenCalledTimes(1);
    });

    test.each(READ_ROUTES)('$name remains read-only and does not invoke CSRF validation', async route => {
        const { dashboard, response } = await invokeRoute(route);

        expect(response.statusCode).toBe(200);
        expect(dashboard.validateCSRF).not.toHaveBeenCalled();
    });
});
