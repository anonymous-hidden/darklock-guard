'use strict';

const fs = require('fs');
const path = require('path');
const {
    buildPublicTelemetry,
    unavailablePublicTelemetry
} = require('../src/dashboard/public-telemetry');

function readyClient(guilds, ping = 42) {
    const cache = new Map(guilds.map((guild, index) => [String(index), guild]));
    return {
        isReady: () => true,
        user: { id: 'bot' },
        ws: { ping },
        guilds: { cache }
    };
}

describe('public telemetry', () => {
    test('reports observed values with accurate metric names', async () => {
        const database = {
            get: jest.fn(async sql => {
                if (sql.includes('action_logs')) return { count: 12 };
                return { guild_count: 99, membership_count: 9999 };
            })
        };
        const telemetry = await buildPublicTelemetry({
            client: readyClient([{ memberCount: 10 }, { memberCount: 25 }], 37.6),
            database
        }, { observedAt: '2026-08-10T10:00:00.000Z' });

        expect(telemetry).toMatchObject({
            success: true,
            partial: false,
            telemetryVersion: 2,
            observedAt: '2026-08-10T10:00:00.000Z',
            moderationActions: 12,
            connectedGuilds: 2,
            guildMemberships: 35,
            gatewayLatencyMs: 38,
            threatsBlocked: null,
            totalMembers: 35,
            guildsProtected: 2,
            responseTimeMs: 38
        });
        expect(telemetry.availability).toMatchObject({
            moderationActions: 'database',
            connectedGuilds: 'live',
            guildMemberships: 'live',
            gatewayLatencyMs: 'live'
        });
    });

    test('uses stored reach only when the Discord client is unavailable', async () => {
        const database = {
            get: jest.fn(async sql => {
                if (sql.includes('action_logs')) return { count: 0 };
                return { guild_count: 4, membership_count: 120 };
            })
        };
        const telemetry = await buildPublicTelemetry({ client: { ws: {} }, database });

        expect(telemetry.connectedGuilds).toBe(4);
        expect(telemetry.guildMemberships).toBe(120);
        expect(telemetry.gatewayLatencyMs).toBeNull();
        expect(telemetry.availability.connectedGuilds).toBe('database');
        expect(telemetry.partial).toBe(true);
    });

    test('source failures remain unavailable instead of becoming false zeroes', async () => {
        const telemetry = await buildPublicTelemetry({
            client: { isReady: () => false, ws: { ping: 15 } },
            database: { get: jest.fn().mockRejectedValue(new Error('private database detail')) }
        });

        expect(telemetry.moderationActions).toBeNull();
        expect(telemetry.connectedGuilds).toBeNull();
        expect(telemetry.guildMemberships).toBeNull();
        expect(telemetry.gatewayLatencyMs).toBeNull();
        expect(telemetry.partial).toBe(true);
        expect(JSON.stringify(telemetry)).not.toContain('private database detail');
    });

    test('unexpected endpoint failures have an explicit unavailable contract', () => {
        const telemetry = unavailablePublicTelemetry('2026-08-10T11:00:00.000Z');
        expect(telemetry.success).toBe(false);
        expect(telemetry.partial).toBe(true);
        expect(telemetry.connectedGuilds).toBeNull();
        expect(Object.values(telemetry.availability).every(value => value === 'unavailable')).toBe(true);
    });

    test('dashboard route delegates without synthetic random values', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
            'utf8'
        );
        const routeStart = source.indexOf("this.app.get('/api/public/stats'");
        const routeEnd = source.indexOf("this.app.get('/api/public/billing/plans'", routeStart);
        const route = source.slice(routeStart, routeEnd);

        expect(routeStart).toBeGreaterThan(-1);
        expect(route).toContain('buildPublicTelemetry(this.bot)');
        expect(route).toContain('unavailablePublicTelemetry()');
        expect(route).not.toContain('Math.random');
    });
});
