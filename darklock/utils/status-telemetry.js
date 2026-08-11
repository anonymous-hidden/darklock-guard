'use strict';

const ONLINE_STATUSES = new Set(['online', 'ok', 'up', 'operational', 'healthy']);
const DEGRADED_STATUSES = new Set(['degraded', 'partial_outage', 'warning']);
const OFFLINE_STATUSES = new Set(['offline', 'down', 'major_outage', 'outage', 'unhealthy']);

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

function liveReachSnapshot(client) {
    const cache = client?.guilds?.cache;
    if (!clientIsReady(client) || !cache || !Number.isSafeInteger(cache.size) || typeof cache.forEach !== 'function') {
        return null;
    }

    let guildMemberships = 0;
    let complete = true;
    cache.forEach(guild => {
        const count = nonNegativeInteger(guild?.memberCount);
        if (count === null) {
            complete = false;
            return;
        }
        guildMemberships += count;
    });

    const uptimeMs = Number(client?.uptime);
    return {
        connectedGuilds: cache.size,
        guildMemberships: complete ? guildMemberships : null,
        botUptimeSeconds: Number.isFinite(uptimeMs) && uptimeMs >= 0
            ? Math.floor(uptimeMs / 1000)
            : null
    };
}

function buildBotReachMetrics({ client, snapshot, nowMs = Date.now(), staleMs = 30000 } = {}) {
    const observedAt = new Date(nowMs).toISOString();
    const live = liveReachSnapshot(client);
    let source = 'unavailable';
    let sourceObservedAt = null;
    let botOnline = null;
    let connectedGuilds = null;
    let guildMemberships = null;
    let botUptimeSeconds = null;

    if (live) {
        source = 'live';
        sourceObservedAt = observedAt;
        botOnline = true;
        connectedGuilds = live.connectedGuilds;
        guildMemberships = live.guildMemberships;
        botUptimeSeconds = live.botUptimeSeconds;
    } else {
        const rawTimestampMs = snapshot?.timestampMs;
        const timestampMs = rawTimestampMs === null || rawTimestampMs === undefined
            ? Number.NaN
            : Number(rawTimestampMs);
        const snapshotAgeMs = Number.isFinite(timestampMs) ? Math.max(0, nowMs - timestampMs) : null;
        const fresh = snapshotAgeMs !== null && snapshotAgeMs <= staleMs;
        if (snapshot?.exists && fresh) {
            source = 'recent_snapshot';
            sourceObservedAt = new Date(timestampMs).toISOString();
            botOnline = typeof snapshot?.online === 'boolean' ? snapshot.online : null;
            connectedGuilds = nonNegativeInteger(snapshot?.guildCount);
            guildMemberships = nonNegativeInteger(snapshot?.userCount);
        } else if (snapshot?.exists) {
            source = 'stale_snapshot';
            sourceObservedAt = Number.isFinite(timestampMs) ? new Date(timestampMs).toISOString() : null;
            botOnline = typeof snapshot?.online === 'boolean' ? snapshot.online : null;
        }
    }

    const availability = {
        connectedGuilds: connectedGuilds === null ? 'unavailable' : source,
        guildMemberships: guildMemberships === null ? 'unavailable' : source,
        botUptimeSeconds: botUptimeSeconds === null ? 'unavailable' : 'live'
    };
    const success = connectedGuilds !== null || guildMemberships !== null || botUptimeSeconds !== null;
    const partial = source !== 'live' || Object.values(availability).includes('unavailable');

    return {
        success,
        partial,
        metricsVersion: 2,
        source,
        observedAt,
        sourceObservedAt,
        botOnline,
        connectedGuilds,
        guildMemberships,
        botUptimeSeconds,
        availability,
        // Compatibility aliases use truthful values and never synthesize a percentage.
        servers: connectedGuilds,
        users: guildMemberships,
        botUptime: botUptimeSeconds,
        uptime: null,
        timestamp: observedAt
    };
}

function normalizeStatus(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (ONLINE_STATUSES.has(normalized)) return 'online';
    if (DEGRADED_STATUSES.has(normalized)) return 'degraded';
    if (OFFLINE_STATUSES.has(normalized)) return 'offline';
    if (normalized === 'maintenance') return 'maintenance';
    return 'unknown';
}

function normalizeServiceRecord(service, { nowMs = Date.now(), staleMs = 90000 } = {}) {
    const normalized = normalizeStatus(service?.status);
    const timestampMs = Date.parse(service?.last_check || service?.last_checked || '');
    const ageMs = Number.isNaN(timestampMs) ? null : Math.max(0, nowMs - timestampMs);
    const runtimeVerified = service?.runtime?.reachable === true
        || service?.runtime?.botPortOpen === true;
    const onlineFresh = runtimeVerified || (ageMs !== null && ageMs <= staleMs);
    const status = normalized === 'online' && !onlineFresh ? 'unknown' : normalized;
    const stale = normalized === 'online' && !onlineFresh;

    return {
        ...service,
        service_name: String(service?.service_name || 'unknown'),
        display_name: String(service?.display_name || service?.service_name || 'Service'),
        status,
        status_message: stale
            ? 'The last successful service check is stale or missing.'
            : (service?.status_message || null),
        last_check: service?.last_check || service?.last_checked || null,
        telemetry: {
            ...(service?.telemetry || {}),
            stale,
            ageSeconds: ageMs === null ? null : Math.floor(ageMs / 1000),
            runtimeVerified
        }
    };
}

function normalizeServiceRecords(services, options) {
    return (Array.isArray(services) ? services : []).map(service => normalizeServiceRecord(service, options));
}

module.exports = {
    buildBotReachMetrics,
    clientIsReady,
    liveReachSnapshot,
    normalizeServiceRecord,
    normalizeServiceRecords,
    normalizeStatus
};
