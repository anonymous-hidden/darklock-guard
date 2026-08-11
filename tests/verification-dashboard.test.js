'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const createVerificationApi = require('../src/dashboard/verification-api');

test('verification API exposes load, save, and real panel routes', () => {
    const router = createVerificationApi({
        checkGuildAccess: async () => ({ authorized: false }),
        bot: { client: { guilds: { cache: new Map() } } }
    });
    const routes = router.stack
        .filter(layer => layer.route)
        .map(layer => `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`);
    assert.deepEqual(routes, ['GET /', 'PATCH /', 'POST /panel']);
});

test('verification setup page only advertises implemented methods', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/dashboard/views/setup-verification.html'), 'utf8');
    for (const method of ['button', 'code', 'staff', 'rules', 'web']) {
        assert.match(html, new RegExp(`value="${method}"`));
    }
    for (const removed of ['reaction', 'sequence', 'auto', 'captcha']) {
        assert.doesNotMatch(html, new RegExp(`value="${removed}"`));
    }
    assert.match(html, /\/api\/guild\/\$\{guildId\}\/verification/);
    assert.match(html, /verification\/panel/);
    assert.match(html, /verification_delete_response_after_success/);
    assert.match(html, /Save and deploy panel/);
    assert.match(html, /Refresh verification panel/);
    assert.match(html, /@media \(max-width: 900px\)/);
    assert.match(html, /@media \(max-width: 640px\)/);
    assert.match(html, /grid-template-columns: minmax\(0, 1fr\) 340px/);
});

test('verification help does not advertise removed legacy commands or methods', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/dashboard/views/help-modern.html'), 'utf8');
    assert.doesNotMatch(html, /Captcha Verification|\/verification mode|\/verification role|verified_setup/);
    assert.match(html, /\/verification panel/);
});

test('verification slash command only exposes configure, panel, and status', () => {
    const command = require('../src/commands/security/verification');
    const options = command.data.toJSON().options;
    assert.deepEqual(options.map(option => option.name), ['configure', 'panel', 'status']);
    const configure = options.find(option => option.name === 'configure');
    assert.ok(configure.options.every(option => option.required === true));
});

test('every verification interaction router recognizes the channel fallback button', () => {
    for (const file of [
        '../src/bot.js',
        '../src/events/interactionHandler.js',
        '../src/core/events/interactionCreate.js'
    ]) {
        const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
        assert.match(source, /darklock_verify_channel/);
    }
});

test('verification dashboard saves canonical settings and loads them back', async () => {
    const guildId = '30000000000000001';
    const channelId = '40000000000000001';
    const verifiedRoleId = '50000000000000001';
    let stored = {
        verification_enabled: false,
        verification_method: 'button',
        verification_embed_description: 'Confirm you are ready.'
    };
    const service = {
        getConfig: async () => ({ ...stored }),
        validateSetup: () => ({ valid: true, errors: [] }),
        logVerification: async () => {},
        expireGuildSessions: async () => 0,
        postPanel: async (_guild, channel) => ({ id: '70000000000000001', url: `https://discord.invalid/channels/${channel.id}/70000000000000001` })
    };
    const guild = {
        id: guildId,
        channels: { cache: new Map([[channelId, { id: channelId, isTextBased: () => true }]]) },
        roles: { cache: new Map([[verifiedRoleId, { id: verifiedRoleId }]]) }
    };
    const dashboard = {
        checkGuildAccess: async () => ({ authorized: true }),
        bot: {
            verificationService: service,
            client: { guilds: { cache: new Map([[guildId, guild]]) } },
            database: {
                updateGuildConfig: async (_guildId, updates) => { stored = { ...stored, ...updates }; },
                run: async () => {}
            },
            configService: {
                update: async (_guildId, updates) => {
                    stored = { ...stored, ...updates };
                    return { success: true, config: stored };
                },
                invalidate: () => {}
            },
            discordLogger: {
                getSettings: async () => ({
                    logging_enabled: true,
                    log_security_enabled: true,
                    log_channel_security: channelId
                })
            },
            logger: { error: () => {} }
        }
    };
    const router = createVerificationApi(dashboard);
    const handler = method => router.stack.find(layer => layer.route?.methods?.[method] && layer.route.path === '/').route.stack[0].handle;
    const response = () => ({
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.payload = payload; return payload; }
    });

    const saveRes = response();
    await handler('patch')({
        params: { guildId },
        user: { discordId: '60000000000000001' },
        body: {
            verification_enabled: true,
            verification_method: 'button',
            verification_channel_id: channelId,
            verified_role_id: verifiedRoleId,
            verification_embed_title: 'Verify to enter',
            verification_embed_description: 'Confirm you are ready.',
            verification_button_label: 'Verify',
            verification_max_attempts: 3,
            verification_cooldown: 30,
            verification_timeout_minutes: 0,
            verification_timeout_action: 'none',
            verification_deny_action: 'none',
            verification_delete_response_after_success: true
        }
    }, saveRes);
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.payload.success, true);
    assert.equal(stored.verification_channel_id, channelId);
    assert.equal(stored.verified_role_id, verifiedRoleId);
    assert.equal(saveRes.payload.panel.channelId, channelId);

    const loadRes = response();
    await handler('get')({ params: { guildId }, user: { discordId: '60000000000000001' } }, loadRes);
    assert.equal(loadRes.statusCode, 200);
    assert.equal(loadRes.payload.settings.verification_enabled, 1);
    assert.equal(loadRes.payload.settings.verification_timeout_minutes, 0);
    assert.equal(loadRes.payload.settings.verification_delete_response_after_success, 1);
    assert.equal(loadRes.payload.loggingWarning, null);
});
