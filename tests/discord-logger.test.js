'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AuditLogEvent, Collection } = require('discord.js');
const DiscordLogger = require('../src/systems/DiscordLogger');

const GUILD_ID = '123456789012345678';
const DEFAULT_CHANNEL_ID = '223456789012345678';
const CATEGORY_CHANNEL_ID = '323456789012345678';
const USER_ID = '423456789012345678';

function makeChannel(id) {
    return {
        id,
        name: `logs-${id.slice(0, 3)}`,
        isTextBased: () => true,
        permissionsFor: () => ({ has: () => true }),
        sendCalls: [],
        async send(payload) {
            this.sendCalls.push(payload);
            return payload;
        }
    };
}

function makeHarness(notificationSettings = {}, configOverrides = {}) {
    const defaultChannel = makeChannel(DEFAULT_CHANNEL_ID);
    const categoryChannel = makeChannel(CATEGORY_CHANNEL_ID);
    const cache = new Map([
        [DEFAULT_CHANNEL_ID, defaultChannel],
        [CATEGORY_CHANNEL_ID, categoryChannel]
    ]);
    const config = {
        guild_id: GUILD_ID,
        notification_settings: JSON.stringify(notificationSettings),
        ...configOverrides
    };
    const db = {
        async getGuildConfig() { return config; },
        async get() { return null; }
    };
    const warnings = [];
    const bot = {
        database: db,
        logger: {
            warn(message) { warnings.push(message); },
            debug() {}
        }
    };
    const guild = {
        id: GUILD_ID,
        name: 'DarkLock Test Guild',
        memberCount: 42,
        channels: {
            cache,
            async fetch(id) { return cache.get(String(id)) || null; }
        },
        members: {
            me: { permissions: { has: () => true } }
        },
        async fetchAuditLogs() { return { entries: new Map() }; }
    };
    const logger = new DiscordLogger(bot);
    bot.discordLogger = logger;
    return { logger, bot, guild, config, defaultChannel, categoryChannel, warnings, cache };
}

function embedJson(channel, index = 0) {
    const embed = channel.sendCalls[index]?.embeds?.[0];
    return typeof embed?.toJSON === 'function' ? embed.toJSON() : embed?.data || embed;
}

test('new message and voice logging remain disabled without explicit settings', async () => {
    const { logger } = makeHarness();
    const settings = await logger.getSettings(GUILD_ID);
    assert.equal(settings.logging_enabled, false);
    assert.equal(settings.log_message_enabled, false);
    assert.equal(settings.log_voice_enabled, false);
    assert.equal(settings.log_message_content_enabled, false);
});

test('security logs use the configured category channel before the fallback', async () => {
    const { logger, guild, defaultChannel, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_security_enabled: true,
        log_channel_default: DEFAULT_CHANNEL_ID,
        log_channel_security: CATEGORY_CHANNEL_ID
    });

    const sent = await logger.logSecurity(guild, {
        event: 'anti_nuke_triggered',
        title: 'Anti-Nuke Alert',
        userId: USER_ID,
        severity: 'Critical',
        action: 'Quarantined',
        reason: 'Three channel deletes in twenty seconds',
        module: 'Anti-Nuke'
    });

    assert.equal(sent, true);
    assert.equal(categoryChannel.sendCalls.length, 1);
    assert.equal(defaultChannel.sendCalls.length, 0);
    assert.equal(embedJson(categoryChannel).title, 'Anti-Nuke Alert');
});

test('category logs fall back to the default channel when no category channel is set', async () => {
    const { logger, guild, defaultChannel } = makeHarness({
        logging_enabled: true,
        log_member_enabled: true,
        log_channel_default: DEFAULT_CHANNEL_ID
    });

    const sent = await logger.logMember(guild, {
        event: 'member_joined',
        title: 'Member Joined',
        userId: USER_ID,
        memberType: 'Human'
    });

    assert.equal(sent, true);
    assert.equal(defaultChannel.sendCalls.length, 1);
});

test('disabled categories do not send even when a channel exists', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_security_enabled: false,
        log_channel_security: CATEGORY_CHANNEL_ID
    });

    const sent = await logger.logSecurity(guild, { event: 'raid_detected', userId: USER_ID });
    assert.equal(sent, false);
    assert.equal(categoryChannel.sendCalls.length, 0);
});

test('message previews redact webhook URLs, tokens, and credential assignments', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_message_enabled: true,
        log_message_content_enabled: true,
        log_channel_message: CATEGORY_CHANNEL_ID
    });
    const message = {
        id: '523456789012345678',
        guild,
        channelId: CATEGORY_CHANNEL_ID,
        channel: categoryChannel,
        author: { id: USER_ID, username: 'member', bot: false },
        content: 'password=hunter2 https://discord.com/api/webhooks/123456789012345678/very-secret-token',
        attachments: new Map(),
        createdTimestamp: Date.now()
    };

    await logger.logMessageDelete(message);
    const fields = embedJson(categoryChannel).fields;
    const preview = fields.find(field => field.name === 'Message Preview')?.value || '';
    assert.match(preview, /password=\[redacted\]/i);
    assert.match(preview, /\[redacted webhook\]/i);
    assert.doesNotMatch(preview, /hunter2|very-secret-token/i);
});

test('message metadata still logs when message content logging is off', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_message_enabled: true,
        log_message_content_enabled: false,
        log_channel_message: CATEGORY_CHANNEL_ID
    });
    const message = {
        id: '623456789012345678',
        guild,
        channelId: CATEGORY_CHANNEL_ID,
        channel: categoryChannel,
        author: { id: USER_ID, username: 'member', bot: false },
        content: 'private message text',
        attachments: new Map(),
        createdTimestamp: Date.now()
    };

    await logger.logMessageDelete(message);
    const fields = embedJson(categoryChannel).fields;
    assert.equal(fields.find(field => field.name === 'Content')?.value, 'Hidden by the message content setting');
    assert.equal(fields.some(field => /private message text/.test(field.value)), false);
});

test('bulk message deletion produces one aggregated card', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_message_enabled: true,
        log_channel_message: CATEGORY_CHANNEL_ID
    });
    categoryChannel.guild = guild;
    const messages = new Map([
        ['1', { author: { id: USER_ID }, attachments: new Map() }],
        ['2', { author: { id: '723456789012345678' }, attachments: new Map([['a', {}]]) }]
    ]);

    await logger.logMessageDeleteBulk(messages, categoryChannel);
    assert.equal(categoryChannel.sendCalls.length, 1);
    assert.match(embedJson(categoryChannel).fields.find(field => field.name === 'Metadata').value, /2 messages, 2 authors, 1 attachments/);
});

test('test logs can verify routing while the category and master toggles are off', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: false,
        log_security_enabled: false,
        log_channel_security: CATEGORY_CHANNEL_ID
    });

    const sent = await logger.sendTestLog(guild, 'security');
    assert.equal(sent, true);
    assert.equal(categoryChannel.sendCalls.length, 1);
    assert.equal(embedJson(categoryChannel).title, 'Security Log Test');
});

test('every exposed category can send a routed test card', async () => {
    const categories = ['moderation', 'security', 'audit', 'member', 'message', 'ticket', 'dashboard', 'invite', 'webhook', 'voice'];
    for (const category of categories) {
        const { logger, guild, defaultChannel } = makeHarness({
            logging_enabled: false,
            log_channel_default: DEFAULT_CHANNEL_ID
        });
        assert.equal(await logger.sendTestLog(guild, category), true, category);
        assert.equal(defaultChannel.sendCalls.length, 1, category);
        assert.equal(embedJson(defaultChannel).title, `${logger._titleFromAction(category)} Log Test`, category);
    }
});

test('missing or deleted channels fail gracefully without sending', async () => {
    const { logger, guild, warnings } = makeHarness({
        logging_enabled: true,
        log_audit_enabled: true,
        log_channel_audit: '823456789012345678'
    });

    const sent = await logger.logAudit(guild, {
        event: 'channel_deleted',
        object: '#general'
    });
    assert.equal(sent, false);
    assert.equal(warnings.length, 1);
});

test('invite, webhook, and voice categories use their dedicated channels', async () => {
    for (const category of ['invite', 'webhook', 'voice']) {
        const { logger, guild, defaultChannel, categoryChannel } = makeHarness({
            logging_enabled: true,
            [`log_${category}_enabled`]: true,
            log_channel_default: DEFAULT_CHANNEL_ID,
            [`log_channel_${category}`]: CATEGORY_CHANNEL_ID
        });
        assert.equal(await logger.sendTestLog(guild, category), true);
        assert.equal(categoryChannel.sendCalls.length, 1, category);
        assert.equal(defaultChannel.sendCalls.length, 0, category);
    }
});

test('normal message logging skips active private ticket channels', async () => {
    const { logger, bot, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_message_enabled: true,
        log_message_content_enabled: true,
        log_channel_message: CATEGORY_CHANNEL_ID
    });
    categoryChannel.guild = guild;
    bot.database.get = async sql => /active_tickets/i.test(sql) ? { channel_id: CATEGORY_CHANNEL_ID } : null;
    logger.db = bot.database;

    const sent = await logger.logMessageDelete({
        id: '923456789012345678',
        guild,
        channel: categoryChannel,
        channelId: categoryChannel.id,
        author: { id: USER_ID, username: 'member', bot: false },
        content: 'private ticket content',
        attachments: new Map()
    });

    assert.equal(sent, false);
    assert.equal(categoryChannel.sendCalls.length, 0);
});

test('security modules can attribute a filtered deletion without a duplicate helper log', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_message_enabled: true,
        log_channel_message: CATEGORY_CHANNEL_ID
    });
    const message = {
        id: '933456789012345678',
        guild,
        channel: categoryChannel,
        channelId: categoryChannel.id,
        author: { id: USER_ID, username: 'member', bot: false },
        content: 'blocked content',
        attachments: new Map()
    };

    logger.markMessageRemoval(message, {
        event: 'word_filter_message_deleted',
        title: 'Word Filter Message Removed',
        module: 'Word Filter'
    });
    await logger.logMessageDelete(message);

    const embed = embedJson(categoryChannel);
    assert.equal(embed.title, 'Word Filter Message Removed');
    assert.match(embed.fields.find(field => field.name === 'Metadata').value, /Removed by Word Filter/);
    assert.equal(categoryChannel.sendCalls.length, 1);
});

test('dashboard changes are grouped and sensitive values are redacted', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_dashboard_enabled: true,
        log_channel_dashboard: CATEGORY_CHANNEL_ID
    });

    await logger.logDashboard(guild, {
        event: 'security_settings_updated',
        adminId: USER_ID,
        setting: 'Security settings',
        before: { anti_spam_enabled: false, api_token: 'old-secret' },
        after: { anti_spam_enabled: true, api_token: 'new-secret' }
    });

    const changes = embedJson(categoryChannel).fields.find(field => field.name === 'Changes').value;
    assert.match(changes, /Anti Spam Enabled/);
    assert.match(changes, /\[redacted\]/);
    assert.doesNotMatch(changes, /old-secret|new-secret/);
});

test('member removal resolves a recent audit kick as moderation instead of leave', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_moderation_enabled: true,
        log_member_enabled: true,
        log_channel_moderation: CATEGORY_CHANNEL_ID,
        log_channel_member: DEFAULT_CHANNEL_ID
    });
    guild.fetchAuditLogs = async () => ({
        entries: {
            find(predicate) {
                const entry = {
                    createdTimestamp: Date.now(),
                    target: { id: USER_ID },
                    executor: { id: '983456789012345678', username: 'moderator' },
                    reason: 'Rule violation',
                    action: 20
                };
                return predicate(entry) ? entry : null;
            }
        }
    });

    await logger.logMemberLeave({
        id: USER_ID,
        guild,
        user: { id: USER_ID, username: 'member' },
        joinedTimestamp: Date.now() - 1000
    });

    assert.equal(categoryChannel.sendCalls.length, 1);
    assert.equal(embedJson(categoryChannel).title, 'Member Kicked');
});

test('voice mute changes log even when the member stays in the same channel', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_voice_enabled: true,
        log_channel_voice: CATEGORY_CHANNEL_ID
    });
    const member = { id: USER_ID, user: { id: USER_ID, username: 'member' } };
    const channel = { id: '993456789012345678' };
    await logger.logVoiceState(
        { guild, member, channel, channelId: channel.id, serverMute: false, serverDeaf: false, selfMute: false, selfDeaf: false },
        { guild, member, channel, channelId: channel.id, serverMute: true, serverDeaf: false, selfMute: false, selfDeaf: false }
    );

    const embed = embedJson(categoryChannel);
    assert.equal(embed.title, 'Voice Channel State Changed');
    assert.match(embed.fields.find(field => field.name === 'Changes').value, /Server mute: On/);
});

test('username and global-name changes are logged for shared guilds', async () => {
    const { logger, bot, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_member_enabled: true,
        log_channel_member: CATEGORY_CHANNEL_ID
    });
    guild.members.cache = new Collection([[USER_ID, { id: USER_ID }]]);
    bot.client = { guilds: { cache: new Collection([[guild.id, guild]]) } };

    await logger.logUserUpdate(
        { id: USER_ID, username: 'old-name', globalName: 'Old Name' },
        { id: USER_ID, username: 'new-name', globalName: 'New Name' }
    );

    const embed = embedJson(categoryChannel);
    assert.equal(embed.title, 'Member Name Changed');
    assert.match(embed.fields.find(field => field.name === 'Changes').value, /Username: old-name -> new-name/);
    assert.match(embed.fields.find(field => field.name === 'Changes').value, /Global name: Old Name -> New Name/);
});

test('webhook updates resolve create, update, and delete audit actions', async () => {
    const { logger, guild, categoryChannel } = makeHarness({
        logging_enabled: true,
        log_webhook_enabled: true,
        log_channel_webhook: CATEGORY_CHANNEL_ID
    });
    categoryChannel.guild = guild;
    guild.fetchAuditLogs = async ({ type }) => ({
        entries: new Collection(type === AuditLogEvent.WebhookCreate ? [[
            'entry',
            {
                createdTimestamp: Date.now(),
                target: { id: 'webhook' },
                executor: { id: USER_ID, username: 'admin' },
                reason: null,
                action: AuditLogEvent.WebhookCreate
            }
        ]] : [])
    });

    await logger.logWebhookUpdate(categoryChannel);
    assert.equal(embedJson(categoryChannel).title, 'Webhook Created');
});
