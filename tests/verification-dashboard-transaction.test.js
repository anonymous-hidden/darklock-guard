'use strict';

jest.mock('../darklock/server', () => class DarklockPlatform {});
const SecurityDashboard = require('../src/dashboard/dashboard');

const GUILD_ID = '123456789012345678';
const USER_ID = '223456789012345678';
const ROLE_ID = '323456789012345678';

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

function dashboard({ addRole = jest.fn().mockResolvedValue(undefined), row = null } = {}) {
    const target = Object.create(SecurityDashboard.prototype);
    const member = {
        roles: {
            cache: new Map(),
            add: addRole,
            remove: jest.fn().mockResolvedValue(undefined)
        },
        kickable: true,
        bannable: true,
        kick: jest.fn().mockResolvedValue(undefined),
        ban: jest.fn().mockResolvedValue(undefined)
    };
    const guild = {
        members: {
            me: { permissions: { has: jest.fn().mockReturnValue(true) } },
            fetch: jest.fn().mockResolvedValue(member)
        },
        roles: { cache: new Map([[ROLE_ID, { id: ROLE_ID, editable: true }]]) }
    };
    target.bot = {
        client: { guilds: { cache: new Map([[GUILD_ID, guild]]) } },
        database: {
            get: jest.fn().mockResolvedValue(row || {
                id: '7',
                guild_id: GUILD_ID,
                user_id: USER_ID,
                status: 'pending'
            }),
            getGuildConfig: jest.fn().mockResolvedValue({ verified_role_id: ROLE_ID }),
            run: jest.fn().mockResolvedValue({ changes: 1 })
        },
        logger: { error: jest.fn(), warn: jest.fn() },
        eventEmitter: null
    };
    target.broadcastToGuild = jest.fn();
    return { target, member };
}

function request(body = {}) {
    return {
        guildId: GUILD_ID,
        params: { id: '7' },
        body,
        user: { userId: '423456789012345678' }
    };
}

describe('dashboard verification completion ordering', () => {
    test('scopes queue lookup and completion to the authorized guild', async () => {
        const { target } = dashboard();
        const res = response();

        await target.approveVerification(request(), res);

        expect(target.bot.database.get).toHaveBeenCalledWith(
            expect.stringContaining('guild_id = ?'),
            ['7', GUILD_ID]
        );
        expect(target.bot.database.run).toHaveBeenCalledWith(
            expect.stringContaining("status = 'completed'"),
            ['7', GUILD_ID]
        );
        expect(res.statusCode).toBe(200);
    });

    test('does not mark completed when the required role mutation fails', async () => {
        const addRole = jest.fn().mockRejectedValue(new Error('Missing Permissions'));
        const { target } = dashboard({ addRole });
        const res = response();

        await target.approveVerification(request(), res);

        expect(target.bot.database.run).not.toHaveBeenCalled();
        expect(res.statusCode).toBe(500);
        expect(res.body.error).toBe('Failed to approve verification');
    });

    test('rejects unsupported deny actions before any Discord or database mutation', async () => {
        const { target, member } = dashboard();
        const res = response();

        await target.denyVerification(request({ action: 'delete-server' }), res);

        expect(res.statusCode).toBe(400);
        expect(target.bot.database.get).not.toHaveBeenCalled();
        expect(target.bot.database.run).not.toHaveBeenCalled();
        expect(member.kick).not.toHaveBeenCalled();
        expect(member.ban).not.toHaveBeenCalled();
    });
});
