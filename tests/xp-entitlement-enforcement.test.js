'use strict';

const WebDashboard = require('../src/web/server');

const GUILD_ID = '123456789012345678';

function response() {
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
        }),
        send: jest.fn(function send(payload) {
            this.body = payload;
            return this;
        })
    };
}

function routeStack(dashboard, routePath) {
    const layer = dashboard.app._router.stack.find(candidate => candidate.route?.path === routePath);
    if (!layer) throw new Error(`Missing route ${routePath}`);
    return layer.route.stack;
}

async function dispatch(stack, req, res, index = 0) {
    if (index >= stack.length) return;
    let downstream;
    const next = error => {
        if (error) throw error;
        downstream = dispatch(stack, req, res, index + 1);
        return downstream;
    };
    await stack[index].handle(req, res, next);
    if (downstream) await downstream;
}

function createDashboard() {
    const database = {
        getFullLeaderboard: jest.fn().mockResolvedValue([{
            user_id: '876543210987654321',
            xp: 100,
            level: 2,
            total_messages: 8,
            progress_percent: 20
        }])
    };
    const client = {
        users: {
            fetch: jest.fn().mockResolvedValue({
                username: 'tester',
                globalName: 'Tester',
                displayAvatarURL: () => 'https://example.test/avatar.png'
            })
        }
    };
    return {
        database,
        dashboard: new WebDashboard(database, client, 0)
    };
}

describe('Free XP leaderboard boundary', () => {
    async function invoke(guildId = GUILD_ID) {
        const fixture = createDashboard();
        const res = response();
        await dispatch(
            routeStack(fixture.dashboard, '/api/leaderboard/:guildId'),
            { params: { guildId } },
            res
        );
        return { ...fixture, res };
    }

    test('the basic leaderboard remains available without a paid entitlement', async () => {
        const { database, res } = await invoke();

        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({ success: true });
        expect(res.body.data).toHaveLength(1);
        expect(database.getFullLeaderboard).toHaveBeenCalledWith(GUILD_ID);
    });

    test('invalid guild ids are rejected before leaderboard data access', async () => {
        const { database, res } = await invoke('not-a-guild');

        expect(res.statusCode).toBe(400);
        expect(res.body).toMatchObject({ success: false, error: 'Invalid guild ID' });
        expect(database.getFullLeaderboard).not.toHaveBeenCalled();
    });
});
