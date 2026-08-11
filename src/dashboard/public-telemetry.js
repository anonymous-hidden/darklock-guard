'use strict';

const MODERATION_ACTION_TYPES = Object.freeze([
    'BAN',
    'KICK',
    'TIMEOUT',
    'WARN',
    'DELETE_MESSAGE',
    'MUTE'
]);

function nonNegativeInteger(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

function isDiscordClientReady(client) {
    return typeof client?.isReady === 'function'
        ? client.isReady()
        : Boolean(client?.user);
}

function liveClientSnapshot(bot) {
    const client = bot?.client;
    const cache = client?.guilds?.cache;

    if (!isDiscordClientReady(client) || !cache || !Number.isSafeInteger(cache.size) || typeof cache.forEach !== 'function') {
        return null;
    }

    let guildMemberships = 0;
    let membershipCountsComplete = true;
    cache.forEach(guild => {
        const memberCount = nonNegativeInteger(guild?.memberCount);
        if (memberCount === null) {
            membershipCountsComplete = false;
            return;
        }
        guildMemberships += memberCount;
    });

    return {
        connectedGuilds: cache.size,
        guildMemberships: membershipCountsComplete ? guildMemberships : null
    };
}

async function databaseSnapshot(database) {
    const snapshot = {
        moderationActions: null,
        connectedGuilds: null,
        guildMemberships: null
    };
    if (!database?.get) return snapshot;

    try {
        const placeholders = MODERATION_ACTION_TYPES.map(() => '?').join(',');
        const row = await database.get(
            `SELECT COUNT(*) as count FROM action_logs WHERE action_type IN (${placeholders})`,
            MODERATION_ACTION_TYPES
        );
        snapshot.moderationActions = nonNegativeInteger(row?.count ?? row?.c);
    } catch {
        // A failed source remains unavailable instead of becoming a false zero.
    }

    try {
        const row = await database.get(`
            SELECT COUNT(*) as guild_count, SUM(member_count) as membership_count
            FROM guilds
            WHERE active = 1
        `);
        snapshot.connectedGuilds = nonNegativeInteger(row?.guild_count);
        snapshot.guildMemberships = row?.membership_count == null
            ? (snapshot.connectedGuilds === 0 ? 0 : null)
            : nonNegativeInteger(row.membership_count);
    } catch {
        // A failed source remains unavailable instead of becoming a false zero.
    }

    return snapshot;
}

function gatewayLatency(bot) {
    const client = bot?.client;
    if (!isDiscordClientReady(client)) return null;
    const rawValue = client?.ws?.ping;
    if (rawValue === null || rawValue === undefined || rawValue === '') return null;
    const value = Number(rawValue);
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

async function buildPublicTelemetry(bot, options = {}) {
    const observedAt = options.observedAt || new Date().toISOString();
    const clientSnapshot = liveClientSnapshot(bot);
    const storedSnapshot = await databaseSnapshot(bot?.database);
    const gatewayLatencyMs = gatewayLatency(bot);
    const processUptimeSeconds = Math.max(0, Math.floor(process.uptime()));

    const connectedGuilds = clientSnapshot?.connectedGuilds ?? storedSnapshot.connectedGuilds;
    const guildMemberships = clientSnapshot?.guildMemberships ?? storedSnapshot.guildMemberships;
    const moderationActions = storedSnapshot.moderationActions;
    const availability = {
        moderationActions: moderationActions === null ? 'unavailable' : 'database',
        connectedGuilds: connectedGuilds === null
            ? 'unavailable'
            : (clientSnapshot ? 'live' : 'database'),
        guildMemberships: guildMemberships === null
            ? 'unavailable'
            : (clientSnapshot?.guildMemberships !== null && clientSnapshot ? 'live' : 'database'),
        gatewayLatencyMs: gatewayLatencyMs === null ? 'unavailable' : 'live',
        processUptimeSeconds: 'local'
    };
    const partial = Object.values(availability).includes('unavailable');

    return {
        success: true,
        partial,
        telemetryVersion: 2,
        observedAt,
        moderationActions,
        connectedGuilds,
        guildMemberships,
        gatewayLatencyMs,
        processUptimeSeconds,
        availability,
        // Compatibility aliases retain the old shape without claiming that
        // every moderation action was a blocked threat.
        threatsBlocked: null,
        totalMembers: guildMemberships,
        guildsProtected: connectedGuilds,
        responseTimeMs: gatewayLatencyMs,
        uptime: processUptimeSeconds,
        timestamp: observedAt
    };
}

function unavailablePublicTelemetry(observedAt = new Date().toISOString()) {
    return {
        success: false,
        partial: true,
        telemetryVersion: 2,
        observedAt,
        moderationActions: null,
        connectedGuilds: null,
        guildMemberships: null,
        gatewayLatencyMs: null,
        processUptimeSeconds: null,
        availability: {
            moderationActions: 'unavailable',
            connectedGuilds: 'unavailable',
            guildMemberships: 'unavailable',
            gatewayLatencyMs: 'unavailable',
            processUptimeSeconds: 'unavailable'
        },
        threatsBlocked: null,
        totalMembers: null,
        guildsProtected: null,
        responseTimeMs: null,
        uptime: null,
        timestamp: observedAt
    };
}

module.exports = {
    MODERATION_ACTION_TYPES,
    buildPublicTelemetry,
    databaseSnapshot,
    liveClientSnapshot,
    unavailablePublicTelemetry
};
