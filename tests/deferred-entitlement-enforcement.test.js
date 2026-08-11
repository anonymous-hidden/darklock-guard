'use strict';

const mockGuildHasTier = jest.fn();
const mockClearCache = jest.fn();

jest.mock('../src/services/entitlements', () => ({
    getEntitlementService: jest.fn(() => ({
        clearCache: mockClearCache,
        guildHasTier: mockGuildHasTier
    }))
}));

const ScheduledActions = require('../src/systems/scheduledactions');
const ServerBackupSystem = require('../src/systems/serverbackup');
const readyEvent = require('../src/events/ready');

function entitlement({ tier = 'free', state = 'current', allowed = false, reason = 'No paid plan' } = {}) {
    return { tier, state, allowed, reason };
}

function makeBot(guilds = []) {
    const cache = new Map(guilds.map(guild => [guild.id, guild]));
    return {
        database: { db: {} },
        client: {
            guilds: {
                cache,
                fetch: jest.fn(async id => cache.get(String(id)) || null)
            }
        },
        backupManager: { createBackup: jest.fn().mockResolvedValue(undefined) },
        logger: {
            debug: jest.fn(),
            error: jest.fn(),
            info: jest.fn(),
            warn: jest.fn()
        }
    };
}

function scheduledAction(overrides = {}) {
    return {
        id: 41,
        guild_id: 'guild-1',
        action_type: 'announcement',
        repeat_interval: null,
        repeat_unit: null,
        repeat_count: 0,
        max_repeats: null,
        ...overrides
    };
}

beforeEach(() => {
    mockGuildHasTier.mockReset();
    mockClearCache.mockReset();
});

describe('scheduled action execution-time entitlement checks', () => {
    test('pauses a paid action after plan lapse without executing or marking it complete', async () => {
        mockGuildHasTier.mockResolvedValue(entitlement({ reason: 'Subscription expired' }));
        const bot = makeBot([{ id: 'guild-1' }]);
        const system = new ScheduledActions(bot);
        system.executeAnnouncement = jest.fn().mockResolvedValue(true);
        system.markActionComplete = jest.fn();
        system.markActionFailed = jest.fn();

        const result = await system.executeAction(scheduledAction());

        expect(result).toMatchObject({ paused: true });
        expect(mockClearCache).toHaveBeenCalledWith('guild-1');
        expect(mockGuildHasTier).toHaveBeenCalledWith('guild-1', 'enterprise');
        expect(system.executeAnnouncement).not.toHaveBeenCalled();
        expect(system.markActionComplete).not.toHaveBeenCalled();
        expect(system.markActionFailed).not.toHaveBeenCalled();
    });

    test('maps resolver failures to unavailable and fails closed for paid actions', async () => {
        mockGuildHasTier.mockRejectedValue(new Error('billing database offline'));
        const bot = makeBot([{ id: 'guild-1' }]);
        const system = new ScheduledActions(bot);
        system.executeAnnouncement = jest.fn().mockResolvedValue(true);
        system.markActionComplete = jest.fn();

        const result = await system.executeAction(scheduledAction());

        expect(result).toMatchObject({
            paused: true,
            entitlement: { allowed: false, state: 'unavailable' }
        });
        expect(system.executeAnnouncement).not.toHaveBeenCalled();
        expect(system.markActionComplete).not.toHaveBeenCalled();
    });

    test.each(['unban', 'unmute', 'remove_role', 'unlock', 'unlock_channel'])(
        'continues the %s safety action during an entitlement outage',
        async actionType => {
            mockGuildHasTier.mockResolvedValue(entitlement({
                state: 'unavailable',
                reason: 'billing database offline'
            }));
            const bot = makeBot([{ id: 'guild-1' }]);
            const system = new ScheduledActions(bot);
            const executorName = {
                unban: 'executeUnban',
                unmute: 'executeUnmute',
                remove_role: 'executeRemoveRole',
                unlock: 'executeUnlockChannel',
                unlock_channel: 'executeUnlockChannel'
            }[actionType];
            system[executorName] = jest.fn().mockResolvedValue(true);
            system.markActionComplete = jest.fn().mockResolvedValue(true);

            await system.executeAction(scheduledAction({ action_type: actionType }));

            expect(system[executorName]).toHaveBeenCalledTimes(1);
            expect(system.markActionComplete).toHaveBeenCalledTimes(1);
        }
    );

    test('re-resolves entitlement before scheduling a repeat', async () => {
        mockGuildHasTier
            .mockResolvedValueOnce(entitlement({ tier: 'enterprise', allowed: true, reason: 'Active' }))
            .mockResolvedValueOnce(entitlement({ reason: 'Subscription expired' }));
        const bot = makeBot([{ id: 'guild-1' }]);
        const system = new ScheduledActions(bot);
        system.executeAnnouncement = jest.fn().mockResolvedValue(true);
        system.markActionComplete = jest.fn().mockResolvedValue(true);
        system.scheduleRepeat = jest.fn().mockResolvedValue(true);

        await system.executeAction(scheduledAction({
            repeat_interval: 1,
            repeat_unit: 'hours',
            max_repeats: 3
        }));

        expect(system.executeAnnouncement).toHaveBeenCalledTimes(1);
        expect(system.markActionComplete).toHaveBeenCalledTimes(1);
        expect(mockGuildHasTier).toHaveBeenCalledTimes(2);
        expect(mockClearCache).toHaveBeenCalledTimes(2);
        expect(system.scheduleRepeat).not.toHaveBeenCalled();
    });
});

describe('automatic backup entitlement checks', () => {
    test.each([
        entitlement({ reason: 'Subscription expired' }),
        entitlement({ state: 'unavailable', reason: 'billing database offline' })
    ])('pauses automatic backup before guild or file access for %#', async access => {
        mockGuildHasTier.mockResolvedValue(access);
        const bot = makeBot([{ id: 'guild-1' }]);
        const system = new ServerBackupSystem(bot);

        const result = await system.createBackup('guild-1', { type: 'auto' });

        expect(result).toMatchObject({ success: false, paused: true });
        expect(bot.client.guilds.fetch).not.toHaveBeenCalled();
        expect(mockGuildHasTier).toHaveBeenCalledWith('guild-1', 'pro');
    });

    test('treats an automatic-backup resolver exception as unavailable', async () => {
        mockGuildHasTier.mockRejectedValue(new Error('billing database offline'));
        const bot = makeBot([{ id: 'guild-1' }]);
        const system = new ServerBackupSystem(bot);

        const result = await system.createBackup('guild-1', { type: 'auto' });

        expect(result).toMatchObject({
            success: false,
            paused: true,
            entitlementState: 'unavailable'
        });
        expect(bot.client.guilds.fetch).not.toHaveBeenCalled();
    });

    test('allows a current Pro automatic backup to reach the backup operation', async () => {
        mockGuildHasTier.mockResolvedValue(entitlement({ tier: 'pro', allowed: true, reason: 'Active' }));
        const bot = makeBot();
        const system = new ServerBackupSystem(bot);

        const result = await system.createBackup('guild-1', { type: 'auto' });

        expect(result).toEqual({ success: false, error: 'Guild not found' });
        expect(bot.client.guilds.fetch).toHaveBeenCalledWith('guild-1');
    });

    test('continues an anti-nuke safety snapshot during an entitlement outage', async () => {
        mockGuildHasTier.mockResolvedValue(entitlement({
            state: 'unavailable',
            reason: 'billing database offline'
        }));
        const bot = makeBot();
        const system = new ServerBackupSystem(bot);

        const result = await system.createBackup('guild-1', {
            type: 'auto',
            safetyRecovery: true,
            createdBy: 'antinuke-system'
        });

        expect(result).toEqual({ success: false, error: 'Guild not found' });
        expect(mockGuildHasTier).not.toHaveBeenCalled();
        expect(bot.client.guilds.fetch).toHaveBeenCalledWith('guild-1');
    });
});

describe('ready-event backup sweep', () => {
    test('gates every guild independently and backs up only current paid guilds', async () => {
        const guilds = [
            { id: 'pro-guild' },
            { id: 'free-guild' },
            { id: 'unavailable-guild' },
            { id: 'throwing-guild' }
        ];
        const bot = makeBot(guilds);
        mockGuildHasTier.mockImplementation(async guildId => {
            if (guildId === 'pro-guild') {
                return entitlement({ tier: 'pro', allowed: true, reason: 'Active' });
            }
            if (guildId === 'unavailable-guild') {
                return entitlement({ state: 'unavailable', reason: 'billing database offline' });
            }
            if (guildId === 'throwing-guild') {
                throw new Error('resolver crashed');
            }
            return entitlement();
        });

        const result = await readyEvent.runEntitledAutomaticBackups(bot);

        expect(result).toEqual({ created: 1, paused: 3, failed: 0 });
        expect(bot.backupManager.createBackup).toHaveBeenCalledTimes(1);
        expect(bot.backupManager.createBackup).toHaveBeenCalledWith('pro-guild', 'auto');
        expect(mockClearCache.mock.calls.map(([guildId]) => guildId)).toEqual(
            guilds.map(guild => guild.id)
        );
    });

    test('continues checking paid guilds after one backup operation fails', async () => {
        const bot = makeBot([{ id: 'guild-1' }, { id: 'guild-2' }]);
        mockGuildHasTier.mockResolvedValue(
            entitlement({ tier: 'enterprise', allowed: true, reason: 'Active' })
        );
        bot.backupManager.createBackup
            .mockRejectedValueOnce(new Error('storage unavailable'))
            .mockResolvedValueOnce(undefined);

        const result = await readyEvent.runEntitledAutomaticBackups(bot);

        expect(result).toEqual({ created: 1, paused: 0, failed: 1 });
        expect(bot.backupManager.createBackup).toHaveBeenCalledTimes(2);
    });
});
