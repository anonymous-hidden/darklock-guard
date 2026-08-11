const modCommand = require('../src/commands/mod');

const ACTIONS = [
    {
        name: 'ban',
        handler: 'handleBan',
        actionability: 'bannable',
        actionCall: context => context.guild.members.ban
    },
    {
        name: 'kick',
        handler: 'handleKick',
        actionability: 'kickable',
        actionCall: context => context.targetMember.kick
    },
    {
        name: 'timeout',
        handler: 'handleTimeout',
        actionability: 'moderatable',
        actionCall: context => context.targetMember.timeout
    }
];

function createContext({
    actionability,
    targetId = 'target-user',
    ownerId = 'guild-owner',
    executorPosition = 20,
    botPosition = 30,
    targetPosition = 10,
    actionable = true
}) {
    const targetMember = {
        id: targetId,
        roles: { highest: { position: targetPosition } },
        bannable: true,
        kickable: true,
        moderatable: true,
        kick: jest.fn().mockResolvedValue(undefined),
        timeout: jest.fn().mockResolvedValue(undefined)
    };
    targetMember[actionability] = actionable;

    const targetUser = { id: targetId, username: 'Target User' };
    const guild = {
        id: 'guild-id',
        ownerId,
        members: {
            cache: new Map([[targetId, targetMember]]),
            fetch: jest.fn().mockResolvedValue(targetMember),
            ban: jest.fn().mockResolvedValue(undefined),
            me: { roles: { highest: { position: botPosition } } }
        }
    };
    const interaction = {
        guild,
        member: {
            id: 'moderator-id',
            permissions: { has: jest.fn().mockReturnValue(true) },
            roles: { highest: { position: executorPosition } }
        },
        user: { id: 'moderator-id', username: 'Moderator' },
        options: {
            getUser: jest.fn().mockReturnValue(targetUser),
            getString: jest.fn().mockReturnValue(null),
            getInteger: jest.fn(name => name === 'duration' ? 15 : 0)
        },
        reply: jest.fn().mockResolvedValue(undefined)
    };
    const bot = {
        database: { run: jest.fn().mockResolvedValue(undefined) },
        logger: { error: jest.fn() }
    };

    return { bot, guild, interaction, targetMember };
}

describe.each(ACTIONS)('/mod $name hierarchy enforcement', action => {
    test('denies a target with an equal or higher executor role', async () => {
        const context = createContext({
            actionability: action.actionability,
            executorPosition: 10,
            targetPosition: 10
        });

        await modCommand[action.handler](context.interaction, context.bot);

        expect(context.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(/equal or higher role/i),
            ephemeral: true
        }));
        expect(action.actionCall(context)).not.toHaveBeenCalled();
        expect(context.bot.database.run).not.toHaveBeenCalled();
    });

    test('denies the guild owner', async () => {
        const context = createContext({
            actionability: action.actionability,
            targetId: 'guild-owner',
            ownerId: 'guild-owner'
        });

        await modCommand[action.handler](context.interaction, context.bot);

        expect(context.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(/server owner/i),
            ephemeral: true
        }));
        expect(action.actionCall(context)).not.toHaveBeenCalled();
        expect(context.bot.database.run).not.toHaveBeenCalled();
    });

    test(`denies a target Discord reports as not ${action.actionability}`, async () => {
        const context = createContext({
            actionability: action.actionability,
            actionable: false
        });

        await modCommand[action.handler](context.interaction, context.bot);

        expect(context.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(new RegExp(`cannot ${action.name}`, 'i')),
            ephemeral: true
        }));
        expect(action.actionCall(context)).not.toHaveBeenCalled();
        expect(context.bot.database.run).not.toHaveBeenCalled();
    });

    test('denies a target at or above the bot role even if actionability is stale', async () => {
        const context = createContext({
            actionability: action.actionability,
            botPosition: 10,
            targetPosition: 10,
            actionable: true
        });

        await modCommand[action.handler](context.interaction, context.bot);

        expect(context.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringMatching(/equal or higher role than me/i),
            ephemeral: true
        }));
        expect(action.actionCall(context)).not.toHaveBeenCalled();
        expect(context.bot.database.run).not.toHaveBeenCalled();
    });

    test('allows a valid lower-role target to reach the Discord action', async () => {
        const context = createContext({
            actionability: action.actionability,
            executorPosition: 20,
            botPosition: 30,
            targetPosition: 10,
            actionable: true
        });

        await modCommand[action.handler](context.interaction, context.bot);

        expect(action.actionCall(context)).toHaveBeenCalledTimes(1);
        expect(context.bot.database.run).toHaveBeenCalledTimes(1);
        expect(context.interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
            embeds: expect.any(Array)
        }));
    });
});
