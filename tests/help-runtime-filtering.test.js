'use strict';

const {
    PermissionFlagsBits,
    PermissionsBitField,
    SlashCommandBuilder
} = require('discord.js');
const helpCommand = require('../src/commands/utility/help');
const { handleHelpInteraction } = require('../src/core/interactions/helpV2Handler');

function command(name, description = `${name} description`, configure = null) {
    const builder = new SlashCommandBuilder().setName(name).setDescription(description);
    configure?.(builder);
    return { data: builder, execute: jest.fn() };
}

function source(commandModule, value) {
    Object.defineProperty(commandModule, '_darklockSourceCategory', { value });
    return commandModule;
}

function interactionWithPermissions(...permissions) {
    const memberPermissions = new PermissionsBitField(permissions);
    return {
        client: { commands: new Map() },
        guild: { id: '222222222222222222' },
        guildId: '222222222222222222',
        member: { permissions: memberPermissions },
        memberPermissions,
        user: { id: '111111111111111111' }
    };
}

describe('runtime-derived help command inventory', () => {
    test('flattens the registered subcommand and group structure', () => {
        const setup = command('setup', 'Configure DarkLock', (builder) => builder
            .addSubcommand((sub) => sub.setName('start').setDescription('Start setup'))
            .addSubcommandGroup((group) => group
                .setName('template')
                .setDescription('Templates')
                .addSubcommand((sub) => sub.setName('apply').setDescription('Apply a template'))));

        expect(helpCommand.flattenCommandPaths(setup)).toEqual([
            expect.objectContaining({ name: '/setup start', group: null, subcommand: 'start' }),
            expect.objectContaining({ name: '/setup template apply', group: 'template', subcommand: 'apply' })
        ]);
    });

    test('hides legacy aliases, commands lacking Discord permissions, and denied paid commands', async () => {
        const ping = source(command('ping'), 'utility');
        const schedule = source(command('schedule'), 'utility');
        schedule.requiredPlan = 'enterprise';
        const settings = source(command('settings', 'Settings', (builder) =>
            builder.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)), 'admin');
        const legacy = source(command('warn'), 'moderation');
        legacy.isLegacyStandalone = true;

        const interaction = interactionWithPermissions(PermissionFlagsBits.SendMessages);
        const commands = new Map([
            ['ping', ping],
            ['schedule', schedule],
            ['settings', settings],
            ['warn', legacy]
        ]);
        interaction.client.commands = commands;
        const bot = {
            commands,
            getRequiredPlanForCommand: (_pathInteraction, item) => item.requiredPlan || null,
            checkCommandPlanAccess: jest.fn().mockResolvedValue({ allowed: false }),
            logger: { warn: jest.fn() }
        };

        const utility = await helpCommand.resolveAvailableCommands('utility', interaction, bot);
        const setup = await helpCommand.resolveAvailableCommands('setup', interaction, bot);
        const moderation = await helpCommand.resolveAvailableCommands('moderation', interaction, bot);

        expect(utility.map((item) => item.name)).toEqual(['/ping']);
        expect(setup).toEqual([]);
        expect(moderation).toEqual([]);
        expect(bot.checkCommandPlanAccess).toHaveBeenCalledTimes(1);
    });

    test('honors custom command permissions and runtime feature state', async () => {
        const analytics = source(command('analytics'), 'utility');
        analytics.feature = 'analytics';
        const commands = new Map([['analytics', analytics]]);
        const interaction = interactionWithPermissions(PermissionFlagsBits.Administrator);
        const bot = {
            commands,
            permissionManager: { isAllowed: jest.fn().mockResolvedValue(true) },
            isFeatureEnabledForGuild: jest.fn().mockResolvedValue(false),
            getRequiredPlanForCommand: jest.fn().mockReturnValue(null),
            logger: { warn: jest.fn() }
        };

        await expect(helpCommand.resolveAvailableCommands('utility', interaction, bot))
            .resolves.toEqual([]);
        expect(bot.permissionManager.isAllowed).toHaveBeenCalledWith(expect.objectContaining({
            commandName: 'analytics'
        }));
        expect(bot.isFeatureEnabledForGuild).toHaveBeenCalledWith(
            '222222222222222222',
            'analytics'
        );
    });

    test('splits command listings within Discord embed field limits', () => {
        const rows = Array.from({ length: 80 }, (_, index) => ({
            name: `/command-${index}`,
            description: 'A clear description of this registered command.'
        }));
        const fields = helpCommand.buildCommandFields(rows);

        expect(fields.length).toBeGreaterThan(1);
        expect(fields.every((field) => field.value.length <= 1024)).toBe(true);
    });
});

describe('help support-ticket persistence', () => {
    function modalInteraction() {
        const cache = {
            get: jest.fn().mockReturnValue(null),
            find: jest.fn().mockReturnValue(null)
        };
        return {
            customId: `${helpCommand.ID_MODAL}security`,
            guild: { channels: { cache } },
            guildId: '222222222222222222',
            user: {
                id: '111111111111111111',
                username: 'tester',
                send: jest.fn().mockResolvedValue(undefined),
                displayAvatarURL: jest.fn().mockReturnValue('https://cdn.example/avatar.png')
            },
            fields: {
                getTextInputValue: jest.fn((field) => ({
                    subject: 'Security configuration help',
                    category: 'Security',
                    description: 'Please help me review these settings safely.'
                })[field])
            },
            deferReply: jest.fn().mockResolvedValue(undefined),
            editReply: jest.fn().mockResolvedValue(undefined),
            isModalSubmit: () => true,
            replied: false,
            deferred: true
        };
    }

    test('uses the migrated guild-scoped help-ticket service', async () => {
        const interaction = modalInteraction();
        const bot = {
            helpTicketSystem: {
                createTicket: jest.fn().mockResolvedValue({
                    ticketId: 'HELP-ABCDEF-20260810'
                })
            },
            database: { get: jest.fn().mockResolvedValue(null) },
            logger: { error: jest.fn(), warn: jest.fn() }
        };

        await expect(handleHelpInteraction(interaction, bot)).resolves.toBe(true);

        expect(bot.helpTicketSystem.createTicket).toHaveBeenCalledWith(
            '111111111111111111',
            '222222222222222222',
            'security_help',
            'Security configuration help',
            expect.stringContaining('Please help me review these settings safely.'),
            'normal'
        );
        expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
            embeds: expect.any(Array)
        }));
    });

    test('does not claim success when the canonical service cannot persist', async () => {
        const interaction = modalInteraction();
        const bot = {
            helpTicketSystem: { createTicket: jest.fn().mockResolvedValue(null) },
            logger: { error: jest.fn(), warn: jest.fn() }
        };

        await handleHelpInteraction(interaction, bot);

        expect(interaction.editReply).toHaveBeenCalledWith({
            content: 'The support ticket could not be saved. No ticket was created.'
        });
        expect(interaction.user.send).not.toHaveBeenCalled();
    });
});
