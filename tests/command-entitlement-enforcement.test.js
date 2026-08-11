'use strict';

jest.mock('sqlite3', () => ({
    verbose: () => ({
        Database: class FakeDatabase {
            get(_sql, callback) { callback(null, null); }
            close() {}
        }
    })
}));

const interactionEvent = require('../src/core/events/interactionCreate');
const {
    COMMAND_PLAN_REQUIREMENTS,
    SUBCOMMAND_PLAN_REQUIREMENTS
} = require('../src/services/plan-catalog');

const GUILD_ID = '222222222222222222';

function command(name = 'backup') {
    return {
        data: { name },
        cooldown: 0.001,
        execute: jest.fn().mockResolvedValue(undefined)
    };
}

function botWith(commandModule, access) {
    return {
        commands: new Map([[commandModule.data.name, commandModule]]),
        cooldowns: new Map(),
        isFeatureBlocked: jest.fn().mockResolvedValue(false),
        checkCommandPlanAccess: jest.fn().mockResolvedValue(access),
        broadcastConsole: jest.fn(),
        logger: {
            logCommand: jest.fn().mockResolvedValue(undefined),
            logError: jest.fn().mockResolvedValue(undefined)
        }
    };
}

function chatInteraction(commandName = 'backup') {
    return {
        commandName,
        guild: { id: GUILD_ID, name: 'Test Server' },
        user: { id: '111111111111111111', username: 'tester' },
        channel: { id: '333333333333333333' },
        options: { data: [] },
        replied: false,
        deferred: false,
        isRepliable: () => true,
        isAutocomplete: () => false,
        isChatInputCommand: () => true,
        isMessageContextMenuCommand: () => false,
        isUserContextMenuCommand: () => false,
        isButton: () => false,
        isStringSelectMenu: () => false,
        isModalSubmit: () => false,
        reply: jest.fn().mockResolvedValue(undefined),
        followUp: jest.fn().mockResolvedValue(undefined)
    };
}

beforeEach(() => {
    jest.useFakeTimers();
});

afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
});

describe('canonical command plan definitions', () => {
    test('keeps direct Pro and Enterprise commands in one catalog', () => {
        expect(COMMAND_PLAN_REQUIREMENTS.backup).toBe('pro');
        expect(COMMAND_PLAN_REQUIREMENTS.serverbackup).toBe('pro');
        expect(COMMAND_PLAN_REQUIREMENTS.xp).toBe('pro');
        expect(COMMAND_PLAN_REQUIREMENTS.selfrole).toBe('pro');
        expect(COMMAND_PLAN_REQUIREMENTS.channelaccess).toBe('enterprise');
        expect(COMMAND_PLAN_REQUIREMENTS.schedule).toBe('enterprise');
    });

    test('paid subcommands cannot inherit a free parent accidentally', () => {
        expect(SUBCOMMAND_PLAN_REQUIREMENTS.antinuke.config).toBe('pro');
        expect(SUBCOMMAND_PLAN_REQUIREMENTS.analytics.export).toBe('pro');
    });
});

describe('command dispatcher paid-action boundary', () => {
    test('direct invocation does not execute when the canonical plan gate denies it', async () => {
        const module = command();
        const bot = botWith(module, {
            allowed: false,
            required: 'pro',
            tier: 'free',
            message: 'This server requires Pro.'
        });
        const interaction = chatInteraction();

        await interactionEvent.execute(interaction, bot);

        expect(bot.checkCommandPlanAccess).toHaveBeenCalledWith(interaction, module);
        expect(module.execute).not.toHaveBeenCalled();
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: 'This server requires Pro.'
        }));
    });

    test('entitlement outage also stops command execution', async () => {
        const module = command();
        const bot = botWith(module, {
            allowed: false,
            required: 'pro',
            unavailable: true,
            message: 'Plan verification is temporarily unavailable.'
        });
        const interaction = chatInteraction();

        await interactionEvent.execute(interaction, bot);

        expect(module.execute).not.toHaveBeenCalled();
        expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('temporarily unavailable')
        }));
    });

    test('authorization, entitlement, and configuration checks remain separate', async () => {
        const module = command();
        module.feature = 'backup';
        const bot = botWith(module, { allowed: true, required: 'pro', tier: 'pro' });
        bot.permissionManager = { isAllowed: jest.fn().mockResolvedValue(true) };
        bot.isFeatureEnabledForGuild = jest.fn().mockResolvedValue(true);
        const interaction = chatInteraction();

        await interactionEvent.execute(interaction, bot);

        expect(bot.checkCommandPlanAccess).toHaveBeenCalledTimes(1);
        expect(bot.permissionManager.isAllowed).toHaveBeenCalledWith(interaction);
        expect(bot.isFeatureEnabledForGuild).toHaveBeenCalledWith(GUILD_ID, 'backup');
        expect(module.execute).toHaveBeenCalledWith(interaction, bot);
    });
});
