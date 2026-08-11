'use strict';

const SetupWizard = require('../src/utils/SetupWizard');
const { wizardHandlers } = require('../src/commands/handlers');

describe('setup wizard persistence', () => {
    test('starts a durable session using the canonical setup_wizard columns', async () => {
        const database = { run: jest.fn().mockResolvedValue({ changes: 1 }) };
        const wizard = new SetupWizard({
            database,
            logger: { error: jest.fn() },
            user: { displayAvatarURL: () => null }
        });
        wizard.showWelcomeStep = jest.fn().mockResolvedValue();
        const interaction = {
            guild: { id: 'guild-1' },
            user: { id: 'user-1' },
            member: { permissions: { has: () => true } },
            reply: jest.fn()
        };

        await wizard.startSetup(interaction);

        expect(database.run).toHaveBeenCalledTimes(1);
        expect(database.run.mock.calls[0][0]).toMatch(/started_by[\s\S]*configuration/);
        expect(database.run.mock.calls[0][0]).not.toMatch(/setup_data/);
        expect(database.run.mock.calls[0][1]).toEqual(['guild-1', 'user-1']);
        expect(wizard.activeSetups.has('guild-1')).toBe(true);
    });

    test('completes with an upsert that preserves required ownership fields', async () => {
        const database = { run: jest.fn().mockResolvedValue({ changes: 1 }) };
        const wizard = new SetupWizard({ database, logger: { error: jest.fn() } });
        wizard.activeSetups.set('guild-1', {
            userId: 'user-1',
            data: { security: true, tickets: true }
        });
        const interaction = {
            guild: { id: 'guild-1' },
            update: jest.fn().mockResolvedValue()
        };

        await wizard.finishSetup(interaction);

        const [sql, params] = database.run.mock.calls[0];
        expect(sql).toMatch(/started_by[\s\S]*configuration/);
        expect(sql).not.toMatch(/setup_data/);
        expect(params).toEqual([
            'guild-1',
            'user-1',
            JSON.stringify({ security: true, tickets: true })
        ]);
        expect(wizard.activeSetups.has('guild-1')).toBe(false);
    });

    test('status reads the canonical configuration column', async () => {
        const interaction = {
            guild: { id: 'guild-1' },
            reply: jest.fn().mockResolvedValue()
        };
        const bot = {
            database: {
                get: jest.fn().mockResolvedValue({
                    guild_id: 'guild-1',
                    current_step: 6,
                    total_steps: 6,
                    completed_at: '2026-08-10T12:00:00.000Z',
                    configuration: JSON.stringify({ security: true })
                })
            },
            logger: { error: jest.fn() }
        };

        await wizardHandlers.status(interaction, bot);

        expect(interaction.reply).toHaveBeenCalledTimes(1);
        expect(interaction.reply.mock.calls[0][0].embeds).toHaveLength(1);
        expect(bot.logger.error).not.toHaveBeenCalled();
    });
});
