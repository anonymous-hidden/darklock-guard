'use strict';

jest.mock('../src/services/entitlements', () => ({
    getEntitlementService: jest.fn()
}));

const { getEntitlementService } = require('../src/services/entitlements');
const channelAccessEvent = require('../src/events/channelAccessHandler');
const voiceStateEvent = require('../src/core/events/voiceStateUpdate');
const handleReactionRoleButton = require('../src/events/reactionRoleButtons');
const messageReactionAddEvent = require('../src/events/messageReactionAdd');
const messageReactionRemoveEvent = require('../src/events/messageReactionRemove');
const guildMemberAddEvent = require('../src/events/guildMemberAdd');
const ModMail = require('../src/systems/modmail');
const WebhookProtection = require('../src/security/webhookprotection');

const GUILD_ID = '123456789012345678';

function entitlement({ tier = 'free', state = 'current', allowed = false } = {}) {
    return { tier, state, allowed, source: state === 'current' ? 'test' : 'unavailable' };
}

function logger() {
    return {
        debug: jest.fn(),
        error: jest.fn(),
        info: jest.fn(),
        warn: jest.fn()
    };
}

describe('persistent paid feature entitlement enforcement', () => {
    let guildHasTier;

    beforeEach(() => {
        jest.clearAllMocks();
        guildHasTier = jest.fn().mockResolvedValue(entitlement());
        getEntitlementService.mockReturnValue({ guildHasTier });
    });

    describe('channel access', () => {
        test('requires current Enterprise before reading a persistent panel', async () => {
            const interaction = {
                customId: 'channel_access_panel-1',
                guild: { id: GUILD_ID },
                reply: jest.fn().mockResolvedValue(undefined)
            };
            const bot = {
                database: { get: jest.fn() },
                logger: logger()
            };

            await channelAccessEvent.handleChannelAccessButton(interaction, bot);

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'enterprise');
            expect(bot.database.get).not.toHaveBeenCalled();
            expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
                content: expect.stringContaining('currently unavailable'),
                ephemeral: true
            }));
        });

        test('fails closed when entitlement state is unavailable on select', async () => {
            guildHasTier.mockResolvedValue(entitlement({ state: 'unavailable' }));
            const interaction = {
                customId: 'channel_access_select_panel-1',
                guild: { id: GUILD_ID },
                values: ['role-1'],
                deferUpdate: jest.fn().mockResolvedValue(undefined),
                editReply: jest.fn().mockResolvedValue(undefined)
            };
            const bot = {
                database: { get: jest.fn() },
                logger: logger()
            };

            await channelAccessEvent.handleChannelAccessSelect(interaction, bot);

            expect(interaction.deferUpdate).toHaveBeenCalledTimes(1);
            expect(bot.database.get).not.toHaveBeenCalled();
            expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
                content: expect.stringContaining('currently unavailable'),
                components: []
            }));
        });

        test('continues to panel lookup for current Enterprise', async () => {
            guildHasTier.mockResolvedValue(entitlement({ tier: 'enterprise', allowed: true }));
            const interaction = {
                customId: 'channel_access_panel-1',
                guild: { id: GUILD_ID },
                reply: jest.fn().mockResolvedValue(undefined)
            };
            const bot = {
                database: { get: jest.fn().mockResolvedValue(null) },
                logger: logger()
            };

            await channelAccessEvent.handleChannelAccessButton(interaction, bot);

            expect(bot.database.get).toHaveBeenCalledWith(
                expect.stringContaining('channel_access_panels'),
                ['panel-1', GUILD_ID]
            );
            expect(interaction.reply).toHaveBeenCalledWith(expect.objectContaining({
                content: expect.stringContaining('no longer exists')
            }));
        });
    });

    describe('voice monitoring', () => {
        function voiceBot() {
            return {
                analyticsManager: { trackVoiceActivity: jest.fn().mockResolvedValue(undefined) },
                logger: logger(),
                voiceMonitor: { handleVoiceUpdate: jest.fn().mockResolvedValue(undefined) }
            };
        }

        test('runs monitoring only for current Enterprise while preserving analytics', async () => {
            guildHasTier.mockResolvedValue(entitlement({ tier: 'enterprise', allowed: true }));
            const bot = voiceBot();
            const oldState = { guild: { id: GUILD_ID } };
            const newState = { guild: { id: GUILD_ID } };

            await voiceStateEvent.execute(oldState, newState, bot);

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'enterprise');
            expect(bot.voiceMonitor.handleVoiceUpdate).toHaveBeenCalledWith(oldState, newState);
            expect(bot.analyticsManager.trackVoiceActivity).toHaveBeenCalledWith(oldState, newState);
        });

        test('skips monitoring on billing failure without suppressing analytics', async () => {
            guildHasTier.mockRejectedValue(new Error('billing unavailable'));
            const bot = voiceBot();
            const oldState = { guild: { id: GUILD_ID } };
            const newState = { guild: { id: GUILD_ID } };

            await voiceStateEvent.execute(oldState, newState, bot);

            expect(bot.voiceMonitor.handleVoiceUpdate).not.toHaveBeenCalled();
            expect(bot.analyticsManager.trackVoiceActivity).toHaveBeenCalledTimes(1);
            expect(bot.logger.warn).toHaveBeenCalledWith(expect.stringContaining('paid monitoring skipped'));
        });
    });

    describe('reaction roles and autoroles', () => {
        test('checks current Pro before a legacy reaction panel can add a role', async () => {
            const database = {
                get: jest.fn().mockResolvedValueOnce(null),
                run: jest.fn()
            };
            const guild = {
                id: GUILD_ID,
                members: { fetch: jest.fn() },
                roles: { cache: new Map() }
            };
            const reaction = {
                partial: false,
                client: {
                    bot: { logger: logger() },
                    database
                },
                message: { guild }
            };

            await messageReactionAddEvent.execute(reaction, { bot: false, id: 'user-1' });

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'pro');
            expect(database.get).toHaveBeenCalledTimes(1);
            expect(guild.members.fetch).not.toHaveBeenCalled();
        });

        test('checks current Pro before reaction-role configuration or role mutation', async () => {
            const configService = { resolveEffective: jest.fn() };
            const database = { get: jest.fn(), getGuildConfig: jest.fn() };
            const interaction = {
                client: { bot: { configService, logger: logger() }, database },
                customId: 'rr_panel-1_987654321098765432',
                deferReply: jest.fn().mockResolvedValue(undefined),
                editReply: jest.fn().mockResolvedValue(undefined),
                guild: { id: GUILD_ID },
                isButton: () => true
            };

            await handleReactionRoleButton(interaction);

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'pro');
            expect(configService.resolveEffective).not.toHaveBeenCalled();
            expect(database.get).not.toHaveBeenCalled();
            expect(interaction.editReply).toHaveBeenCalledWith({
                content: expect.stringContaining('currently unavailable')
            });
        });

        test('checks current Pro before a legacy reaction panel can remove a role', async () => {
            const database = { get: jest.fn() };
            const guild = {
                id: GUILD_ID,
                members: { fetch: jest.fn() },
                roles: { cache: new Map() }
            };
            const reaction = {
                partial: false,
                client: { bot: { logger: logger() }, database },
                message: { id: 'message-1', guild }
            };

            await messageReactionRemoveEvent.execute(reaction, { bot: false, id: 'user-1' });

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'pro');
            expect(database.get).not.toHaveBeenCalled();
            expect(guild.members.fetch).not.toHaveBeenCalled();
        });

        test('keeps the configuration check separate after current Pro passes', async () => {
            guildHasTier.mockResolvedValue(entitlement({ tier: 'pro', allowed: true }));
            const configService = {
                resolveEffective: jest.fn().mockResolvedValue({ reaction_roles_enabled: true })
            };
            const database = {
                get: jest.fn().mockResolvedValue(null),
                getGuildConfig: jest.fn()
            };
            const interaction = {
                client: { bot: { configService, logger: logger() }, database },
                customId: 'rr_panel-1_987654321098765432',
                deferReply: jest.fn().mockResolvedValue(undefined),
                editReply: jest.fn().mockResolvedValue(undefined),
                guild: { id: GUILD_ID },
                isButton: () => true
            };

            await handleReactionRoleButton(interaction);

            expect(configService.resolveEffective).toHaveBeenCalledWith(GUILD_ID);
            expect(database.get).toHaveBeenCalledWith(
                expect.stringContaining('reaction_role_panels'),
                ['panel-1', GUILD_ID]
            );
        });

        test('keeps standard delayed autorole assignment available on Free', async () => {
            jest.useFakeTimers();
            try {
                const bot = {
                    configService: {
                        resolveEffective: jest.fn().mockResolvedValue({
                            autorole_enabled: true,
                            autorole_bypass_bots: false,
                            autorole_delay_seconds: 1,
                            verification_enabled: false,
                            welcome_enabled: false
                        })
                    },
                    database: { all: jest.fn() },
                    logger: logger()
                };
                const member = {
                    guild: {
                        id: GUILD_ID,
                        name: 'Test Guild',
                        members: { me: { roles: { highest: { position: 10 } } } },
                        roles: { cache: new Map() }
                    },
                    roles: { add: jest.fn() },
                    user: { bot: false, username: 'member' }
                };

                await guildMemberAddEvent.execute(member, bot);
                expect(guildHasTier).not.toHaveBeenCalled();

                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                expect(guildHasTier).not.toHaveBeenCalled();
                expect(bot.database.all).toHaveBeenCalledWith(
                    'SELECT role_id FROM autoroles WHERE guild_id = ?',
                    [GUILD_ID]
                );
                expect(member.roles.add).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('ModMail', () => {
        function modmailBot(db = {}) {
            return {
                client: {
                    guilds: { fetch: jest.fn() },
                    users: { fetch: jest.fn() },
                    user: { id: 'bot-user' }
                },
                database: { db },
                logger: logger()
            };
        }

        test('filters enabled configurations by current Pro entitlement', async () => {
            const db = {
                all: jest.fn((_sql, _params, callback) => callback(null, [
                    { guild_id: 'free-guild', enabled: 1 },
                    { guild_id: 'pro-guild', enabled: 1 }
                ]))
            };
            guildHasTier.mockImplementation(async guildId => guildId === 'pro-guild'
                ? entitlement({ tier: 'pro', allowed: true })
                : entitlement());
            const modmail = new ModMail(modmailBot(db));

            await expect(modmail.getEnabledGuilds()).resolves.toEqual([
                { guild_id: 'pro-guild', enabled: 1 }
            ]);
            expect(guildHasTier).toHaveBeenCalledWith('free-guild', 'pro');
            expect(guildHasTier).toHaveBeenCalledWith('pro-guild', 'pro');
        });

        test('does not forward or mutate a ticket when Pro is not current', async () => {
            guildHasTier.mockResolvedValue(entitlement({ state: 'unavailable' }));
            const db = { run: jest.fn() };
            const bot = modmailBot(db);
            const modmail = new ModMail(bot);
            modmail.getTicket = jest.fn().mockResolvedValue({
                guild_id: GUILD_ID,
                status: 'open',
                user_id: 'user-1'
            });
            const message = {
                attachments: new Map(),
                author: { id: 'user-1' },
                content: 'hello'
            };

            await expect(modmail.forwardToThread(message, {
                guildId: GUILD_ID,
                threadId: 'thread-1',
                ticketId: 1
            })).resolves.toBe(false);
            await expect(modmail.forwardToUser(message, 1)).resolves.toBe(false);
            await expect(modmail.claimTicket(1, 'staff-1')).resolves.toBe(false);

            expect(bot.client.guilds.fetch).not.toHaveBeenCalled();
            expect(bot.client.users.fetch).not.toHaveBeenCalled();
            expect(db.run).not.toHaveBeenCalled();
        });

        test('allows ticket closure as cleanup after downgrade or provider outage', async () => {
            guildHasTier.mockResolvedValue(entitlement({ state: 'unavailable' }));
            const db = {
                run: jest.fn((_sql, _params, callback) => callback.call({ changes: 1 }, null))
            };
            const bot = modmailBot(db);
            bot.client.users.fetch.mockRejectedValue(new Error('offline'));
            bot.client.guilds.fetch.mockRejectedValue(new Error('offline'));
            const modmail = new ModMail(bot);
            modmail.activeSessions.set('user-1', { guildId: GUILD_ID, ticketId: 1 });
            modmail.getTicket = jest.fn().mockResolvedValue({
                guild_id: GUILD_ID,
                status: 'open',
                user_id: 'user-1'
            });

            await expect(modmail.closeTicket(1, 'staff-1', 'Resolved', 'guild-1')).resolves.toBe(true);

            expect(guildHasTier).not.toHaveBeenCalled();
            expect(db.run).toHaveBeenCalledWith(
                expect.stringContaining("SET status = 'closed'"),
                ['staff-1', 'Resolved', 1, 'guild-1'],
                expect.any(Function)
            );
            expect(modmail.activeSessions.has('user-1')).toBe(false);
        });

        test('forwards an existing session when current Pro passes', async () => {
            guildHasTier.mockResolvedValue(entitlement({ tier: 'pro', allowed: true }));
            const bot = modmailBot({});
            const channel = { send: jest.fn().mockResolvedValue(undefined) };
            bot.client.guilds.fetch.mockResolvedValue({
                channels: { fetch: jest.fn().mockResolvedValue(channel) }
            });
            const modmail = new ModMail(bot);
            modmail.logMessage = jest.fn().mockResolvedValue(undefined);
            const message = {
                attachments: new Map(),
                author: {
                    displayAvatarURL: () => 'https://example.com/avatar.png',
                    id: 'user-1',
                    username: 'member'
                },
                content: 'hello',
                react: jest.fn().mockResolvedValue(undefined)
            };

            await expect(modmail.forwardToThread(message, {
                guildId: GUILD_ID,
                threadId: 'thread-1',
                ticketId: 1
            })).resolves.toBe(true);

            expect(bot.client.guilds.fetch).toHaveBeenCalledWith(GUILD_ID);
            expect(channel.send).toHaveBeenCalledTimes(1);
            expect(modmail.logMessage).toHaveBeenCalledWith(1, 'user-1', 'user', 'hello', []);
        });
    });

    describe('webhook protection safety fallback', () => {
        function protection() {
            const bot = {
                database: { db: {} },
                logger: logger()
            };
            const instance = new WebhookProtection(bot);
            instance.getConfig = jest.fn().mockResolvedValue({
                enabled: 1,
                rate_limit: 10,
                rate_window: 60
            });
            instance.isWhitelisted = jest.fn().mockResolvedValue(false);
            instance.logActivity = jest.fn().mockResolvedValue(undefined);
            return { bot, instance };
        }

        test('does not run for a current Free guild', async () => {
            const { instance } = protection();

            await expect(instance.checkMessage({
                guildId: GUILD_ID,
                webhookId: 'webhook-1'
            })).resolves.toEqual({ allowed: true });

            expect(guildHasTier).toHaveBeenCalledWith(GUILD_ID, 'pro');
            expect(instance.isWhitelisted).not.toHaveBeenCalled();
        });

        test('preserves an already-enabled protection while billing is unavailable', async () => {
            guildHasTier.mockResolvedValue(entitlement({ state: 'unavailable' }));
            const { instance } = protection();

            await expect(instance.checkMessage({
                guildId: GUILD_ID,
                webhookId: 'webhook-1'
            })).resolves.toEqual({ allowed: true });

            expect(instance.isWhitelisted).toHaveBeenCalledWith(GUILD_ID, 'webhook-1');
        });

        test('does not consult billing for a disabled protection', async () => {
            guildHasTier.mockResolvedValue(entitlement({ state: 'unavailable' }));
            const { instance } = protection();
            instance.getConfig.mockResolvedValue({ enabled: 0 });

            await expect(instance.checkMessage({
                guildId: GUILD_ID,
                webhookId: 'webhook-1'
            })).resolves.toEqual({ allowed: true });

            expect(guildHasTier).not.toHaveBeenCalled();
            expect(instance.isWhitelisted).not.toHaveBeenCalled();
        });
    });
});
