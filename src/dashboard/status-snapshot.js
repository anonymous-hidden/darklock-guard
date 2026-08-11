'use strict';

function nonNegativeInteger(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function clientIsReady(client) {
    return typeof client?.isReady === 'function'
        ? client.isReady()
        : Boolean(client?.user);
}

function gatewayLatencyMs(client) {
    if (!clientIsReady(client)) return null;
    const latency = Number(client?.ws?.ping);
    return Number.isFinite(latency) && latency >= 0 ? Math.round(latency) : null;
}

function service({
    name,
    description,
    status,
    statusText,
    icon,
    responseTimeMs = null,
    availability
}) {
    return {
        name,
        description,
        status,
        statusText,
        icon,
        responseTimeMs,
        responseTime: responseTimeMs === null ? 'Unavailable' : `${responseTimeMs}ms`,
        uptime: null,
        uptimeText: 'Historical uptime is not collected.',
        availability
    };
}

async function probeDatabase(database, now = () => Date.now()) {
    if (typeof database?.get !== 'function') {
        return { available: false, responseTimeMs: null };
    }

    const startedAt = now();
    try {
        const row = await database.get('SELECT 1 AS ok');
        const responseTimeMs = Math.max(0, Math.round(now() - startedAt));
        return {
            available: Number(row?.ok) === 1,
            responseTimeMs
        };
    } catch {
        return { available: false, responseTimeMs: null };
    }
}

async function loadSecurityEventMetrics(database) {
    const unavailable = {
        available: false,
        total24h: null,
        highSeverity24h: null
    };
    if (typeof database?.get !== 'function') return unavailable;

    try {
        const [totalRow, highRow] = await Promise.all([
            database.get(`
                SELECT COUNT(*) AS total
                FROM security_logs
                WHERE created_at > datetime('now', '-24 hours')
            `),
            database.get(`
                SELECT COUNT(*) AS total
                FROM security_logs
                WHERE created_at > datetime('now', '-24 hours')
                  AND severity IN ('high', 'critical')
            `)
        ]);
        const total24h = nonNegativeInteger(totalRow?.total);
        const highSeverity24h = nonNegativeInteger(highRow?.total);
        if (total24h === null || highSeverity24h === null) return unavailable;

        return {
            available: true,
            total24h,
            highSeverity24h
        };
    } catch {
        return unavailable;
    }
}

function overallStatus(services) {
    if (services.some(item => item.status === 'down' || item.status === 'degraded')) {
        return 'degraded';
    }
    if (services.some(item => item.status !== 'operational')) return 'partial';
    return 'operational';
}

async function buildDashboardStatusSnapshot(bot, options = {}) {
    const observedAt = options.observedAt || new Date().toISOString();
    const now = options.now || (() => Date.now());
    const client = bot?.client;
    const ready = clientIsReady(client);
    const latencyMs = gatewayLatencyMs(client);
    const botStatus = !ready
        ? 'degraded'
        : (latencyMs !== null && latencyMs > 500 ? 'degraded' : 'operational');
    const databaseProbe = await probeDatabase(bot?.database, now);
    const eventMetrics = databaseProbe.available
        ? await loadSecurityEventMetrics(bot?.database)
        : await loadSecurityEventMetrics(null);
    const scannerLoaded = Boolean(
        bot?.securityScanner
        && typeof bot.securityScanner.scanServer === 'function'
    );
    const guildCount = ready
        ? nonNegativeInteger(client?.guilds?.cache?.size)
        : null;
    const memoryUsageMB = Math.max(
        0,
        Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
    );

    const services = [
        service({
            name: 'Discord Bot',
            description: 'Current Discord gateway connection',
            status: botStatus,
            statusText: !ready
                ? 'Unavailable'
                : (botStatus === 'degraded' ? 'High latency' : 'Connected'),
            icon: 'fas fa-robot',
            responseTimeMs: latencyMs,
            availability: ready ? 'live' : 'unavailable'
        }),
        service({
            name: 'Web Dashboard',
            description: 'Current authenticated dashboard request',
            status: 'operational',
            statusText: 'Responding',
            icon: 'fas fa-gauge-high',
            availability: 'current_request'
        }),
        service({
            name: 'Database',
            description: 'Current persistence-layer probe',
            status: databaseProbe.available ? 'operational' : 'unknown',
            statusText: databaseProbe.available ? 'Responding' : 'Unavailable',
            icon: 'fas fa-database',
            responseTimeMs: databaseProbe.responseTimeMs,
            availability: databaseProbe.available ? 'live_probe' : 'unavailable'
        }),
        service({
            name: 'Security Scanner',
            description: 'On-demand scanner component',
            status: scannerLoaded ? 'operational' : 'unknown',
            statusText: scannerLoaded ? 'Loaded' : 'Unavailable',
            icon: 'fas fa-shield-halved',
            availability: scannerLoaded ? 'local_component' : 'unavailable'
        })
    ];
    const overall = overallStatus(services);
    const partial = overall !== 'operational' || !eventMetrics.available || guildCount === null;

    return {
        success: true,
        partial,
        telemetryVersion: 2,
        observedAt,
        overall,
        overallUptime: null,
        totalServers: guildCount,
        threatsBlocked24h: null,
        health: {
            status: botStatus === 'operational' ? 'healthy' : 'warning',
            ready,
            gatewayPing: latencyMs,
            memoryUsageMB
        },
        availability: {
            discordBot: ready ? 'live' : 'unavailable',
            webDashboard: 'current_request',
            database: databaseProbe.available ? 'live_probe' : 'unavailable',
            securityScanner: scannerLoaded ? 'local_component' : 'unavailable',
            securityEvents: eventMetrics.available ? 'database' : 'unavailable',
            incidents: 'unavailable',
            scheduledMaintenance: 'unavailable'
        },
        services,
        metrics: {
            securityEvents: eventMetrics,
            // Compatibility field: security log entries are not equivalent to
            // confirmed threats blocked, so the old threat metric is unavailable.
            threats: {
                available: false,
                total24h: null,
                high24h: null
            }
        },
        incidents: [],
        scheduledMaintenance: []
    };
}

module.exports = {
    buildDashboardStatusSnapshot,
    clientIsReady,
    gatewayLatencyMs,
    loadSecurityEventMetrics,
    probeDatabase
};
