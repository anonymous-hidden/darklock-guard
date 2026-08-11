'use strict';

const {
    requireGuildAccess,
    resolveRequestGuildId
} = require('../src/dashboard/middleware/guildGuard');

const GUILD_ID = '123456789012345678';
const OTHER_GUILD_ID = '223456789012345678';
const USER_ID = '323456789012345678';

function response() {
    return {
        statusCode: 200,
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

function dashboard(access = { authorized: true, accessType: 'discord_permissions' }) {
    return {
        checkGuildAccess: jest.fn().mockResolvedValue(access),
        bot: { client: { guilds: { cache: new Map() } } }
    };
}

async function invoke({ access, request = {}, options = {} } = {}) {
    const target = dashboard(access);
    const req = {
        user: { userId: USER_ID, role: 'member' },
        params: {},
        query: {},
        body: {},
        headers: {},
        ...request
    };
    const res = response();
    const next = jest.fn();
    await requireGuildAccess(target, options)(req, res, next);
    return { target, req, res, next };
}

describe('central dashboard guild guard', () => {
    test('resolves compatible selectors and rejects conflicting guild IDs', () => {
        expect(resolveRequestGuildId({
            params: { guildId: GUILD_ID },
            query: { serverId: GUILD_ID },
            headers: { 'x-guild-id': GUILD_ID }
        })).toMatchObject({ guildId: GUILD_ID, conflict: false });

        expect(resolveRequestGuildId({
            params: { guildId: GUILD_ID },
            body: { guildId: OTHER_GUILD_ID }
        })).toMatchObject({ guildId: null, conflict: true });
    });

    test('stops conflicting selectors before authorization', async () => {
        const result = await invoke({
            request: {
                params: { guildId: GUILD_ID },
                body: { serverId: OTHER_GUILD_ID }
            }
        });

        expect(result.res.statusCode).toBe(400);
        expect(result.res.body.code).toBe('GUILD_ID_CONFLICT');
        expect(result.target.checkGuildAccess).not.toHaveBeenCalled();
        expect(result.next).not.toHaveBeenCalled();
    });

    test('accepts a header selector and attaches the authorized guild', async () => {
        const result = await invoke({
            request: { headers: { 'x-server-id': GUILD_ID } }
        });

        expect(result.target.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID, true);
        expect(result.req.guildId).toBe(GUILD_ID);
        expect(result.next).toHaveBeenCalledTimes(1);
    });

    test('read-only routes request viewer-compatible authorization', async () => {
        const result = await invoke({
            request: { query: { guildId: GUILD_ID } },
            options: { readOnly: true }
        });

        expect(result.target.checkGuildAccess).toHaveBeenCalledWith(USER_ID, GUILD_ID, false);
        expect(result.next).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['missing result', null],
        ['empty result', {}],
        ['string authorization', { authorized: 'true' }],
        ['numeric authorization', { authorized: 1 }]
    ])('fails closed for %s', async (_label, access) => {
        const result = await invoke({
            access,
            request: { query: { guildId: GUILD_ID } }
        });

        expect(result.res.statusCode).toBe(403);
        expect(result.next).not.toHaveBeenCalled();
    });

    test('supports the legacy exact boolean success contract only', async () => {
        const result = await invoke({
            access: true,
            request: { query: { guildId: GUILD_ID } }
        });

        expect(result.next).toHaveBeenCalledTimes(1);
    });
});
