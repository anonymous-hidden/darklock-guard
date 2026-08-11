'use strict';

const fs = require('fs');
const path = require('path');
const {
    buildDashboardStatusSnapshot,
    gatewayLatencyMs,
    probeDatabase
} = require('../src/dashboard/status-snapshot');

function readyClient({ ping = 42, guildCount = 2 } = {}) {
    const cache = new Map(
        Array.from({ length: guildCount }, (_, index) => [String(index), { id: String(index) }])
    );
    return {
        isReady: () => true,
        user: { id: 'bot' },
        ws: { ping },
        guilds: { cache }
    };
}

function healthyDatabase() {
    return {
        get: jest.fn(async sql => {
            if (sql.includes('SELECT 1 AS ok')) return { ok: 1 };
            if (sql.includes("severity IN ('high', 'critical')")) return { total: 3 };
            if (sql.includes('security_logs')) return { total: 11 };
            throw new Error('Unexpected query');
        })
    };
}

describe('authenticated dashboard status snapshot', () => {
    test('reports only directly observed service state', async () => {
        const snapshot = await buildDashboardStatusSnapshot({
            client: readyClient({ ping: 31.6, guildCount: 4 }),
            database: healthyDatabase(),
            securityScanner: { scanServer() {} }
        }, {
            observedAt: '2026-08-10T15:00:00.000Z',
            now: jest.fn().mockReturnValueOnce(100).mockReturnValueOnce(107)
        });

        expect(snapshot).toMatchObject({
            success: true,
            partial: false,
            telemetryVersion: 2,
            observedAt: '2026-08-10T15:00:00.000Z',
            overall: 'operational',
            overallUptime: null,
            totalServers: 4,
            threatsBlocked24h: null,
            health: {
                status: 'healthy',
                ready: true,
                gatewayPing: 32
            },
            metrics: {
                securityEvents: {
                    available: true,
                    total24h: 11,
                    highSeverity24h: 3
                },
                threats: {
                    available: false,
                    total24h: null,
                    high24h: null
                }
            },
            incidents: [],
            scheduledMaintenance: []
        });
        expect(snapshot.services.every(item => item.uptime === null)).toBe(true);
        expect(snapshot.services.find(item => item.name === 'Database')).toMatchObject({
            status: 'operational',
            responseTimeMs: 7,
            availability: 'live_probe'
        });
    });

    test('keeps failed and missing sources unavailable instead of returning zero', async () => {
        const snapshot = await buildDashboardStatusSnapshot({
            client: { isReady: () => false, ws: { ping: 12 } },
            database: { get: jest.fn().mockRejectedValue(new Error('private detail')) }
        });

        expect(snapshot.success).toBe(true);
        expect(snapshot.partial).toBe(true);
        expect(snapshot.overall).toBe('degraded');
        expect(snapshot.totalServers).toBeNull();
        expect(snapshot.metrics.securityEvents).toEqual({
            available: false,
            total24h: null,
            highSeverity24h: null
        });
        expect(snapshot.availability.database).toBe('unavailable');
        expect(JSON.stringify(snapshot)).not.toContain('private detail');
    });

    test('marks an observed high gateway latency as degraded', async () => {
        const snapshot = await buildDashboardStatusSnapshot({
            client: readyClient({ ping: 650, guildCount: 1 }),
            database: healthyDatabase(),
            securityScanner: { scanServer() {} }
        });

        expect(snapshot.overall).toBe('degraded');
        expect(snapshot.health.status).toBe('warning');
        expect(snapshot.services[0]).toMatchObject({
            status: 'degraded',
            statusText: 'High latency',
            responseTimeMs: 650
        });
    });

    test('event-query failures do not invalidate a successful database probe', async () => {
        const database = {
            get: jest.fn(async sql => {
                if (sql.includes('SELECT 1 AS ok')) return { ok: 1 };
                throw new Error('events unavailable');
            })
        };
        const snapshot = await buildDashboardStatusSnapshot({
            client: readyClient(),
            database,
            securityScanner: { scanServer() {} }
        });

        expect(snapshot.services.find(item => item.name === 'Database').status).toBe('operational');
        expect(snapshot.metrics.securityEvents.available).toBe(false);
        expect(snapshot.partial).toBe(true);
    });

    test('normalizes invalid gateway and database probe values', async () => {
        expect(gatewayLatencyMs({ isReady: () => true, ws: { ping: -1 } })).toBeNull();
        expect(gatewayLatencyMs({ isReady: () => false, ws: { ping: 10 } })).toBeNull();
        await expect(probeDatabase(null)).resolves.toEqual({
            available: false,
            responseTimeMs: null
        });
    });

    test('dashboard endpoint delegates to the truthful snapshot builder', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
            'utf8'
        );
        const start = source.indexOf('    async getPublicStatus(req, res)');
        const end = source.indexOf('    // NEW: Security logs endpoint', start);
        const method = source.slice(start, end);

        expect(start).toBeGreaterThan(-1);
        expect(method).toContain('buildDashboardStatusSnapshot(this.bot)');
        expect(method).not.toContain('security_logs');
        expect(method).not.toMatch(/99\.9+%/);
        expect(method).not.toContain("status: 'resolved'");
    });

    test('legacy dashboard status template contains no generated history or fake chart', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'dashboard', 'views', 'status.html'),
            'utf8'
        );

        expect(source).toContain('historical observations needed');
        expect(source).toContain('No notice feed available');
        expect(source).not.toContain('Math.random');
        expect(source).not.toContain('generateUptimeHistory');
        expect(source).not.toContain('responseChart');
        expect(source).not.toContain('All systems operating normally');
        expect(source).not.toContain('Get RSS Feed');
        expect(source).not.toMatch(/99\.9+%/);
    });
});
