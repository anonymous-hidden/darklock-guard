'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
    ANNOUNCEMENT_CHANNEL_KEY,
    BOOLEAN_KEYS,
    CHANNEL_KEYS,
    publicNotificationSettings,
    normalizeNotificationInput
} = require('../src/dashboard/notification-settings');
const ConfigService = require('../src/services/ConfigService');

const CHANNEL_ID = '223456789012345678';

function makeGuild() {
    const channel = { id: CHANNEL_ID, isTextBased: () => true };
    return {
        channels: {
            cache: new Map([[CHANNEL_ID, channel]]),
            async fetch(id) { return String(id) === CHANNEL_ID ? channel : null; }
        }
    };
}

test('public notification settings expose only the wired logging contract', () => {
    const settings = publicNotificationSettings({
        logging_enabled: true,
        log_security_enabled: true,
        log_channel_default: CHANNEL_ID,
        webhook_primary: 'https://discord.com/api/webhooks/1/secret',
        email_address: 'private@example.com'
    });

    assert.equal(settings.logging_enabled, true);
    assert.equal(settings.log_security_enabled, true);
    assert.equal(settings.log_channel_default, CHANNEL_ID);
    assert.equal(settings.log_message_enabled, false);
    assert.equal(settings.log_message_content_enabled, false);
    assert.equal(Object.hasOwn(settings, 'webhook_primary'), false);
    assert.equal(Object.hasOwn(settings, 'email_address'), false);
    assert.deepEqual(
        Object.keys(settings).sort(),
        ['logging_style', 'global_announcement_mode', ANNOUNCEMENT_CHANNEL_KEY, ...BOOLEAN_KEYS, ...CHANNEL_KEYS].sort()
    );
});

test('notification input normalizes booleans, style, and server-owned channels', async () => {
    const input = {
        logging_enabled: true,
        log_security_enabled: true,
        log_message_enabled: false,
        log_message_content_enabled: false,
        logging_style: 'detailed',
        log_channel_default: CHANNEL_ID,
        global_announcement_channel_id: CHANNEL_ID,
        global_announcement_mode: 'critical'
    };
    const result = await normalizeNotificationInput(input, makeGuild());

    assert.equal(result.logging_enabled, true);
    assert.equal(result.log_security_enabled, true);
    assert.equal(result.log_message_enabled, false);
    assert.equal(result.log_message_content_enabled, false);
    assert.equal(result.logging_style, 'detailed');
    assert.equal(result.log_channel_default, CHANNEL_ID);
    assert.equal(result.log_channel_security, '');
    assert.equal(result.global_announcement_channel_id, CHANNEL_ID);
    assert.equal(result.global_announcement_mode, 'critical');
});

test('notification input rejects channels outside the selected server', async () => {
    await assert.rejects(
        normalizeNotificationInput({ log_channel_default: '923456789012345678' }, makeGuild()),
        /unavailable|text-based/i
    );
});

test('notification input rejects unsupported log styles', async () => {
    await assert.rejects(
        normalizeNotificationInput({ logging_style: 'raw-json' }, makeGuild()),
        /invalid logging style/i
    );
});

test('notification input rejects unsupported platform update modes', async () => {
    await assert.rejects(
        normalizeNotificationInput({ global_announcement_mode: 'force-every-channel' }, makeGuild()),
        /invalid darklock updates delivery mode/i
    );
});

test('dashboard routes wire load, save, reset, and category tests to the logging service', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'), 'utf8');
    assert.match(source, /get\('\/api\/settings\/notifications'/);
    assert.match(source, /post\('\/api\/settings\/notifications'/);
    assert.match(source, /post\('\/api\/settings\/notifications\/reset'/);
    assert.match(source, /post\('\/api\/settings\/notifications\/:category\/test'/);
    assert.match(source, /configService\.update\(guild\.id/);
    assert.match(source, /discordLogger\.sendTestLog\(guild, category\)/);
    assert.match(source, /settings:\s*publicNotificationSettings\(previous\)/);
    assert.match(source, /global_announcement_channel_id:\s*current\.global_announcement_channel_id/);
    assert.match(source, /global_announcement_mode:\s*current\.global_announcement_mode/);
    assert.match(source, /log_channel_invite:\s*''/);
    assert.match(source, /log_channel_webhook:\s*''/);
    assert.match(source, /log_channel_voice:\s*''/);
});

test('notification page exposes dedicated invite, webhook, and voice channel routes', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'views', 'setup-notifications.html'), 'utf8');
    for (const key of ['log_channel_invite', 'log_channel_webhook', 'log_channel_voice']) {
        assert.match(source, new RegExp(`id=["']${key}["']`));
        assert.equal(CHANNEL_KEYS.includes(key), true);
    }
});

test('notification page exposes one explicit platform updates channel and delivery mode', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'views', 'setup-notifications.html'), 'utf8');
    assert.match(source, /id=["']global_announcement_channel_id["']/);
    assert.match(source, /id=["']global_announcement_mode["']/);
    assert.match(source, /Critical security notices only/);
});

test('ConfigService does not write sensitive settings into audit history', async () => {
    const writes = [];
    const service = new ConfigService({
        database: { async run(...args) { writes.push(args); } },
        logger: { warn() {} }
    });

    await service.saveHistory('guild', 'admin', 'notification_settings', {}, { webhook_primary: 'secret' });
    await service.saveHistory('guild', 'admin', 'anti_spam_enabled', false, true);

    assert.equal(writes.length, 1);
    assert.match(writes[0][0], /INSERT INTO settings_history/);
});
