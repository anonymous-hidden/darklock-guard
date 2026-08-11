'use strict';

const AnalyticsManager = require('../src/utils/AnalyticsManager');

function createManager(databaseOverrides = {}) {
    const database = {
        get: jest.fn().mockResolvedValue({ optional_stats_disabled: 0 }),
        run: jest.fn().mockResolvedValue({ changes: 1 }),
        all: jest.fn().mockResolvedValue([]),
        ...databaseOverrides
    };
    const bot = {
        database,
        logger: {
            error: jest.fn(),
            warn: jest.fn(),
            debug: jest.fn()
        },
        dashboard: { broadcastToGuild: jest.fn() },
        eventEmitter: {
            emitAnalytics: jest.fn(),
            emitCommandUsed: jest.fn(),
            emitMemberJoin: jest.fn(),
            emitMemberLeave: jest.fn()
        },
        client: { guilds: { cache: new Map() } }
    };
    const manager = new AnalyticsManager(bot);
    return { manager, bot, database };
}

describe('AnalyticsManager optional statistics privacy', () => {
    beforeEach(() => {
        jest.spyOn(AnalyticsManager.prototype, 'startCleanupInterval').mockImplementation(() => {});
    });

    test('does not persist or broadcast optional message analytics when disabled', async () => {
        const { manager, bot, database } = createManager({
            get: jest.fn().mockResolvedValue({ optional_stats_disabled: 1 })
        });
        const message = {
            guild: { id: 'guild-1' },
            author: { id: 'user-1', bot: false },
            channel: { id: 'channel-1' },
            content: 'private activity'
        };

        await manager.trackMessage(message);

        expect(database.run).not.toHaveBeenCalled();
        expect(bot.dashboard.broadcastToGuild).not.toHaveBeenCalled();
        expect(bot.eventEmitter.emitAnalytics).not.toHaveBeenCalled();
    });

    test('guards every optional activity writer before collecting identifiers', async () => {
        const { manager, bot, database } = createManager({
            get: jest.fn().mockResolvedValue({ optional_stats_disabled: 1 })
        });
        const inviteFetch = jest.fn();
        const guild = { id: 'guild-1', invites: { fetch: inviteFetch } };

        await manager.trackCommand({
            guild,
            user: { id: 'user-1' },
            commandName: 'help',
            options: { getSubcommand: () => null },
            createdTimestamp: Date.now()
        });
        await manager.trackMemberJoin({
            guild,
            user: { id: 'user-1', createdTimestamp: Date.now() }
        });
        await manager.trackMemberLeave({
            guild,
            user: { id: 'user-1' },
            joinedTimestamp: Date.now()
        });
        await manager.trackReaction({
            message: { guild, channel: { id: 'channel-1' }, id: 'message-1' },
            emoji: { name: 'check' }
        }, { id: 'user-1', bot: false });
        await manager.trackVoiceActivity(
            { channel: null },
            { guild, id: 'user-1', channel: { id: 'voice-1' } }
        );

        expect(database.run).not.toHaveBeenCalled();
        expect(inviteFetch).not.toHaveBeenCalled();
        expect(bot.eventEmitter.emitCommandUsed).not.toHaveBeenCalled();
        expect(bot.eventEmitter.emitMemberJoin).not.toHaveBeenCalled();
        expect(bot.eventEmitter.emitMemberLeave).not.toHaveBeenCalled();
    });

    test('fails closed when the guild preference cannot be read', async () => {
        const { manager, database } = createManager({
            get: jest.fn().mockRejectedValue(new Error('database unavailable'))
        });

        await manager.trackMessage({
            guild: { id: 'guild-1' },
            author: { id: 'user-1', bot: false },
            channel: { id: 'channel-1' },
            content: 'message'
        });

        expect(database.run).not.toHaveBeenCalled();
    });

    test('records optional analytics while collection is enabled', async () => {
        const { manager, bot, database } = createManager();

        await manager.trackMessage({
            guild: { id: 'guild-1' },
            author: { id: 'user-1', bot: false },
            channel: { id: 'channel-1' },
            content: 'message'
        });

        expect(database.run).toHaveBeenCalledTimes(1);
        expect(bot.dashboard.broadcastToGuild).toHaveBeenCalledTimes(1);
        expect(bot.eventEmitter.emitAnalytics).toHaveBeenCalledTimes(1);
    });

    test('updating the preference clears cached live and in-memory guild counters', () => {
        const { manager } = createManager();
        manager.liveCounters.set('guild-1', { messages: 4 });
        manager.metrics.messages.set('guild-1-10', { count: 4, users: new Set(['user-1']) });
        manager.metrics.messages.set('guild-2-10', { count: 2, users: new Set(['user-2']) });

        manager.setOptionalStatsDisabled('guild-1', true);

        expect(manager.liveCounters.has('guild-1')).toBe(false);
        expect(manager.metrics.messages.has('guild-1-10')).toBe(false);
        expect(manager.metrics.messages.has('guild-2-10')).toBe(true);
    });

    test('global bot health metrics remain independent from guild opt-out', async () => {
        const { manager, database } = createManager({
            get: jest.fn().mockResolvedValue({ optional_stats_disabled: 1 })
        });

        await manager.trackBotMetrics();

        expect(database.run).toHaveBeenCalledTimes(1);
        expect(database.run.mock.calls[0][0]).toContain('INSERT INTO bot_metrics');
    });
});
