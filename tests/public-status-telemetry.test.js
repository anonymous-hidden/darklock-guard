'use strict';

const fs = require('fs');
const path = require('path');
const {
    buildBotReachMetrics,
    normalizeServiceRecord
} = require('../darklock/utils/status-telemetry');

function readyClient(guilds, uptime = 15000) {
    const cache = new Map(guilds.map((guild, index) => [String(index), guild]));
    return {
        isReady: () => true,
        user: { id: 'bot' },
        uptime,
        guilds: { cache }
    };
}

describe('public platform status telemetry', () => {
    test('reports live reach and observed bot uptime without inventing a percentage', () => {
        const result = buildBotReachMetrics({
            client: readyClient([{ memberCount: 12 }, { memberCount: 8 }], 98765),
            nowMs: Date.parse('2026-08-10T12:00:00.000Z')
        });

        expect(result).toMatchObject({
            success: true,
            partial: false,
            source: 'live',
            connectedGuilds: 2,
            guildMemberships: 20,
            botUptimeSeconds: 98,
            servers: 2,
            users: 20,
            botUptime: 98,
            uptime: null
        });
    });

    test('uses only a fresh persisted snapshot when the client is unavailable', () => {
        const nowMs = Date.parse('2026-08-10T12:00:00.000Z');
        const result = buildBotReachMetrics({
            client: { isReady: () => false },
            snapshot: {
                exists: true,
                online: true,
                timestampMs: nowMs - 5000,
                guildCount: 4,
                userCount: 120
            },
            nowMs,
            staleMs: 30000
        });

        expect(result.source).toBe('recent_snapshot');
        expect(result.connectedGuilds).toBe(4);
        expect(result.guildMemberships).toBe(120);
        expect(result.botUptimeSeconds).toBeNull();
        expect(result.partial).toBe(true);
    });

    test('stale persisted counts become unavailable instead of false live data', () => {
        const nowMs = Date.parse('2026-08-10T12:00:00.000Z');
        const result = buildBotReachMetrics({
            snapshot: {
                exists: true,
                online: true,
                timestampMs: nowMs - 120000,
                guildCount: 9,
                userCount: 500
            },
            nowMs,
            staleMs: 30000
        });

        expect(result.source).toBe('stale_snapshot');
        expect(result.connectedGuilds).toBeNull();
        expect(result.guildMemberships).toBeNull();
        expect(result.success).toBe(false);

        const missingTimestamp = buildBotReachMetrics({ snapshot: {
            exists: true,
            online: true,
            timestampMs: null,
            guildCount: 9,
            userCount: 500
        }, nowMs, staleMs: 30000 });
        expect(missingTimestamp.source).toBe('stale_snapshot');
        expect(missingTimestamp.sourceObservedAt).toBeNull();
    });

    test('stale online service records become unknown while explicit outages survive', () => {
        const nowMs = Date.parse('2026-08-10T12:00:00.000Z');
        const staleOnline = normalizeServiceRecord({
            service_name: 'api',
            status: 'online',
            last_check: '2026-08-10T11:55:00.000Z'
        }, { nowMs, staleMs: 90000 });
        const explicitOffline = normalizeServiceRecord({
            service_name: 'relay',
            status: 'offline',
            last_check: '2026-08-10T11:55:00.000Z'
        }, { nowMs, staleMs: 90000 });
        const runtimeVerified = normalizeServiceRecord({
            service_name: 'api',
            status: 'online',
            last_check: '2026-08-10T11:55:00.000Z',
            runtime: { reachable: true }
        }, { nowMs, staleMs: 90000 });

        expect(staleOnline.status).toBe('unknown');
        expect(staleOnline.telemetry.stale).toBe(true);
        expect(explicitOffline.status).toBe('offline');
        expect(runtimeVerified.status).toBe('online');
    });

    test('status page presents a current snapshot rather than fake history', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'darklock', 'views', 'status.html'),
            'utf8'
        );
        expect(source).toContain('Current Check Snapshot');
        expect(source).not.toContain('90-Day Uptime Pattern');
        expect(source).not.toContain('previous 89 days');
        expect(source).not.toMatch(/for\s*\([^)]*<\s*90/);
        expect(source).not.toContain("'/api/status'");
        expect(source).toContain('connectedGuilds');
        expect(source).toContain('guildMemberships');

        const inlineScripts = Array.from(source.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi));
        inlineScripts.forEach(match => expect(() => new Function(match[1])).not.toThrow());
    });

    test('all public bot stats routes use the shared fail-closed metrics builder', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'darklock', 'server.js'),
            'utf8'
        );
        expect((source.match(/sendPublicBotStats\(res, this\.discordBot\)/g) || []).length).toBeGreaterThanOrEqual(3);
        expect(source).not.toContain('uptimePercent');
        expect(source).not.toContain('!snapshot.exists ||');
        expect(source).not.toMatch(/services:\s*runtimeBotService\s*\?\s*\[runtimeBotService\]\s*:\s*\[\s*\{[^}]*status:\s*'online'/s);
    });
});
