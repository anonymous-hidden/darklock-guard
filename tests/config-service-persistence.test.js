'use strict';

jest.mock('../src/services/tier-enforcement', () => ({
    enforceTierLimits: async (_bot, _guildId, updates) => ({
        allowed: updates,
        blocked: [],
        tier: 'free',
        requiredTier: null
    }),
    resolveGuildEntitlement: async () => ({ tier: 'free' }),
    applyEntitlementMask: config => config
}));

const ConfigService = require('../src/services/ConfigService');
const Database = require('../src/database/database');

function createHarness({ writeResult, persisted = { guild_id: 'guild-1', anti_spam_enabled: 0 } } = {}) {
    let state = { ...persisted };
    const historyWrites = [];
    const database = {
        isValidConfigColumn: key => key === 'anti_spam_enabled',
        getGuildConfig: jest.fn(async () => ({ ...state })),
        updateGuildConfig: jest.fn(async (_guildId, updates) => {
            if (typeof writeResult === 'function') return writeResult(updates, state);
            if (writeResult) return writeResult;
            state = { ...state, ...updates };
            return {
                changes: 1,
                appliedKeys: Object.keys(updates),
                rejectedKeys: [],
                config: { ...state }
            };
        }),
        run: jest.fn(async (...args) => {
            historyWrites.push(args);
            return { changes: 1 };
        })
    };
    const bot = {
        database,
        logger: { warn: jest.fn(), error: jest.fn() },
        emitSettingChange: jest.fn(),
        dashboard: { broadcastToGuild: jest.fn() }
    };
    return { service: new ConfigService(bot), bot, database, historyWrites };
}

describe('ConfigService persistence contract', () => {
    test('fails closed when the configuration database is unavailable', async () => {
        const service = new ConfigService({});
        await expect(service.update('guild-1', { anti_spam_enabled: true }, 'user-1')).resolves.toEqual({
            success: false,
            errors: ['Configuration database is unavailable']
        });
    });

    test('rejects an unknown setting before attempting persistence', async () => {
        const { service, database } = createHarness();
        const result = await service.update('guild-1', { made_up_setting: true }, 'user-1');
        expect(result.success).toBe(false);
        expect(result.errors[0]).toMatch(/not a supported configuration setting/);
        expect(database.updateGuildConfig).not.toHaveBeenCalled();
    });

    test('does not emit success, history, or live events after a zero-row write', async () => {
        const { service, bot, historyWrites } = createHarness({
            writeResult: { changes: 0, appliedKeys: [], rejectedKeys: [], config: null }
        });
        const result = await service.update('guild-1', { anti_spam_enabled: true }, 'user-1');
        expect(result).toEqual({ success: false, errors: ['Configuration was not persisted'] });
        expect(historyWrites).toHaveLength(0);
        expect(bot.emitSettingChange).not.toHaveBeenCalled();
        expect(bot.dashboard.broadcastToGuild).not.toHaveBeenCalled();
    });

    test('does not report success when the read-back value differs', async () => {
        const { service, bot, historyWrites } = createHarness({
            writeResult: {
                changes: 1,
                appliedKeys: ['anti_spam_enabled'],
                rejectedKeys: [],
                config: { guild_id: 'guild-1', anti_spam_enabled: 0 }
            }
        });
        const result = await service.update('guild-1', { anti_spam_enabled: true }, 'user-1');
        expect(result.success).toBe(false);
        expect(result.errors[0]).toMatch(/verification failed/i);
        expect(historyWrites).toHaveLength(0);
        expect(bot.emitSettingChange).not.toHaveBeenCalled();
    });

    test('emits history and live updates from the persisted value exactly once', async () => {
        const { service, bot, historyWrites } = createHarness();
        const result = await service.update('guild-1', { anti_spam_enabled: true }, 'user-1');
        expect(result.success).toBe(true);
        expect(result.changedKeys).toEqual(['anti_spam_enabled']);
        expect(historyWrites).toHaveLength(1);
        expect(bot.emitSettingChange).toHaveBeenCalledTimes(1);
        expect(bot.emitSettingChange).toHaveBeenCalledWith(
            'guild-1',
            'user-1',
            'anti_spam_enabled',
            true,
            0,
            'config_service',
            expect.objectContaining({ mutationId: result.mutationId, historyRecorded: true })
        );
        expect(bot.dashboard.broadcastToGuild).toHaveBeenCalledTimes(1);
    });
});

describe('Database updateGuildConfig contract', () => {
    test('rejects a mixed valid and invalid update without running partial SQL', async () => {
        const database = new Database();
        database.run = jest.fn();

        const result = await database.updateGuildConfig('guild-1', {
            anti_spam_enabled: true,
            made_up_setting: true
        });

        expect(result).toEqual({
            changes: 0,
            appliedKeys: [],
            rejectedKeys: ['made_up_setting'],
            config: null
        });
        expect(database.run).not.toHaveBeenCalled();
    });

    test('the tracked moderation fields are writable', () => {
        for (const key of [
            'protected_roles',
            'escalation_warn_to_timeout',
            'escalation_timeout_to_kick',
            'escalation_kick_to_ban',
            'offense_decay_days'
        ]) {
            expect(Database.VALID_CONFIG_COLUMNS.has(key)).toBe(true);
        }
    });
});
