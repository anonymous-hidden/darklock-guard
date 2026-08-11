'use strict';

const assert = require('node:assert/strict');
const { describe, it, mock } = require('node:test');
const { Collection, PermissionFlagsBits } = require('discord.js');
const VerificationService = require('../src/services/VerificationService');

function role(id, position = 1, permissions = []) {
    return { id, position, managed: false, permissions: { has: permission => permissions.includes(permission) } };
}

function fixture() {
    const verified = role('10000000000000001');
    const unverified = role('10000000000000002');
    const memberRoles = new Collection([[unverified.id, unverified]]);
    const member = {
        id: '20000000000000001',
        user: { id: '20000000000000001', username: 'member', bot: false, createdTimestamp: Date.now() - 864000000, avatar: 'avatar' },
        roles: {
            cache: memberRoles,
            add: mock.fn(async id => memberRoles.set(id, verified)),
            remove: mock.fn(async id => memberRoles.delete(id))
        },
        send: mock.fn(async () => {})
    };
    const guild = {
        id: '30000000000000001', name: 'Test Guild', memberCount: 2,
        roles: { cache: new Collection([[verified.id, verified], [unverified.id, unverified]]) },
        members: {
            me: { permissions: { has: permission => [PermissionFlagsBits.ManageRoles, PermissionFlagsBits.ManageChannels].includes(permission) }, roles: { highest: { position: 10 } } },
            fetch: mock.fn(async () => member)
        },
        channels: { cache: new Collection([['40000000000000001', { id: '40000000000000001', isTextBased: () => true }]]) }
    };
    member.guild = guild;
    const bot = {
        client: { guilds: { cache: new Collection([[guild.id, guild]]) } },
        database: { run: mock.fn(async () => ({ lastID: 1 })), get: mock.fn(), all: mock.fn(async () => []) },
        logger: { info: mock.fn(), warn: mock.fn(), error: mock.fn() },
        discordLogger: { logSecurity: mock.fn(async () => true), logMember: mock.fn(async () => true) }
    };
    const service = new VerificationService(bot);
    const config = {
        verification_enabled: true, verification_method: 'button',
        verified_role_id: verified.id, unverified_role_id: unverified.id,
        verification_channel_id: '40000000000000001', verification_dm_result: false,
        verified_welcome_message: ''
    };
    service.getConfig = mock.fn(async () => config);
    service.getPendingSession = mock.fn(async () => ({ id: 1, status: 'pending', method: 'button' }));
    service.setSessionStatus = mock.fn(async () => {});
    service.logVerification = mock.fn(async () => {});
    service.sendWelcomeMessage = mock.fn(async () => {});
    return { service, guild, member, verified, unverified, config, bot };
}

describe('VerificationService', () => {
    it('normalizes only supported methods', () => {
        const { service } = fixture();
        assert.equal(service.normalizeMethod('captcha'), 'code');
        assert.equal(service.normalizeMethod('approval'), 'staff');
        assert.equal(service.normalizeMethod('question'), 'rules');
        assert.equal(service.normalizeMethod('reaction'), 'button');
    });

    it('hashes codes without retaining plaintext', () => {
        const { service } = fixture();
        const hash = service.hashCode('AbC234');
        assert.equal(hash.length, 64);
        assert.equal(hash.includes('ABC234'), false);
        assert.equal(service.hashCode('abc234'), hash);
    });

    it('rejects dangerous and unmanageable roles', () => {
        const { service, guild, verified } = fixture();
        verified.permissions.has = permission => permission === PermissionFlagsBits.Administrator;
        assert.match(service.roleProblem(guild, verified.id, 'Verified role', true), /dangerous permissions/);
        verified.permissions.has = () => false;
        verified.position = 11;
        assert.match(service.roleProblem(guild, verified.id, 'Verified role', true), /below the DarkLock role/);
    });

    it('reports missing roles and missing Manage Roles clearly', () => {
        const { service, guild, verified } = fixture();
        assert.match(service.roleProblem(guild, '99999999999999999', 'Verified role', true), /no longer exists/);
        guild.members.me.permissions.has = () => false;
        assert.match(service.roleProblem(guild, verified.id, 'Verified role', true), /needs Manage Roles/);
    });

    it('reports missing moderation permissions for configured automatic actions', () => {
        const { service, guild, config } = fixture();
        config.verification_timeout_action = 'timeout';
        config.verification_deny_action = 'kick';
        const health = service.validateSetup(guild, config);
        assert.match(health.errors.join(' '), /Moderate Members/);
        assert.match(health.errors.join(' '), /Kick Members/);
    });

    it('grants verified and removes unverified through one completion path', async () => {
        const { service, guild, member, verified, unverified } = fixture();
        const result = await service.completeVerification(guild.id, member.id, 'button');
        assert.equal(result.verified, true);
        assert.deepEqual(member.roles.add.mock.calls[0].arguments, [verified.id, 'Verified via button']);
        assert.deepEqual(member.roles.remove.mock.calls[0].arguments, [unverified.id, 'Verified via button']);
        assert.equal(service.setSessionStatus.mock.callCount(), 1);
        assert.equal(service.setSessionStatus.mock.calls[0].arguments[1], 'verified');
    });

    it('does not crash when no unverified role is configured', async () => {
        const { service, guild, member, config } = fixture();
        config.unverified_role_id = null;
        const result = await service.completeVerification(guild.id, member.id, 'button');
        assert.equal(result.verified, true);
        assert.equal(result.removedUnverified, false);
    });

    it('requires the configured staff role or moderation permission', () => {
        const { service } = fixture();
        const interaction = { member: { permissions: { has: () => false }, roles: { cache: new Collection([['50000000000000001', {}]]) } } };
        assert.equal(service.hasStaffPermission(interaction, { verification_staff_role_id: '50000000000000001' }), true);
        assert.equal(service.hasStaffPermission(interaction, { verification_staff_role_id: '50000000000000002' }), false);
    });

    it('builds distinct instructions for every supported method', () => {
        const { service, config } = fixture();
        const descriptions = new Set();
        for (const method of ['button', 'code', 'staff', 'rules', 'web']) {
            const panel = service.buildPanel({ ...config, verification_method: method, verification_embed_title: 'Verify', verification_embed_description: 'Continue.', verification_button_label: 'Verify' });
            descriptions.add(panel.embeds[0].data.description);
            assert.equal(panel.components[0].components[0].data.custom_id, 'darklock_verify_start');
            assert.equal(panel.components[0].components.length, ['code', 'web'].includes(method) ? 2 : 1);
        }
        assert.equal(descriptions.size, 5);
    });

    it('restricts the unverified role to viewing only the verification channel', async () => {
        const { service, guild, unverified, config } = fixture();
        const verificationOverrides = { edit: mock.fn(async () => {}) };
        const otherOverrides = { edit: mock.fn(async () => {}) };
        unverified.setPermissions = mock.fn(async () => {});
        guild.channels.cache = new Collection([
            [config.verification_channel_id, { id: config.verification_channel_id, isTextBased: () => true, permissionOverwrites: verificationOverrides }],
            ['40000000000000002', { id: '40000000000000002', isTextBased: () => true, permissionOverwrites: otherOverrides }]
        ]);
        await service.restrictUnverifiedRole(guild, { ...config, verification_staff_role_id: '50000000000000001' });
        assert.deepEqual(unverified.setPermissions.mock.calls[0].arguments[0], []);
        assert.equal(verificationOverrides.edit.mock.calls[0].arguments[1].ViewChannel, true);
        assert.equal(verificationOverrides.edit.mock.calls[0].arguments[1].SendMessages, false);
        assert.equal(otherOverrides.edit.mock.calls[0].arguments[1].ViewChannel, false);
    });

    it('posts a short-lived channel fallback when a code DM is unavailable', async () => {
        const { service, member, config } = fixture();
        const fallbackMessage = { delete: mock.fn(async () => {}) };
        const fallbackChannel = { id: config.verification_channel_id, isTextBased: () => true, send: mock.fn(async () => fallbackMessage) };
        const interaction = { channel: fallbackChannel, showModal: mock.fn(async () => {}) };
        member.send = mock.fn(async () => { throw new Error('DMs disabled'); });
        let sessionLookupCount = 0;
        service.getPendingSession = mock.fn(async () => {
            sessionLookupCount += 1;
            return sessionLookupCount === 1 ? null : { id: 55, method: 'code', expires_at: new Date(Date.now() + 60000).toISOString() };
        });
        service.createSession = mock.fn(async () => ({ code: 'ABC234' }));
        await service.startCodeChallenge(interaction, member, { ...config, verification_method: 'code' }, true);
        assert.match(fallbackChannel.send.mock.calls[0].arguments[0].content, /ABC234/);
        assert.equal(interaction.showModal.mock.callCount(), 1);
    });

    it('keeps the web verification fallback link ephemeral in the channel', async () => {
        const { service, member } = fixture();
        const interaction = { reply: mock.fn(async payload => payload), deferred: false, replied: false };
        service.getPendingSession = mock.fn(async () => ({ id: 77, method: 'web', token: 'private-token' }));
        await service.startWebChallenge(interaction, member, true);
        const payload = interaction.reply.mock.calls[0].arguments[0];
        assert.equal(payload.flags, 64);
        assert.match(payload.components[0].components[0].data.url, /private-token/);
    });

    it('persists join deadlines but allows a disabled deadline', async () => {
        const { service, guild, member, bot } = fixture();
        const disabled = await service.createIntakeDeadline(guild.id, member.id, 0, 10);
        assert.equal(disabled, null);
        assert.equal(bot.database.run.mock.callCount(), 0);

        const deadline = await service.createIntakeDeadline(guild.id, member.id, 15, 10);
        assert.equal(deadline.method, 'intake');
        assert.ok(new Date(deadline.expiresAt).getTime() > Date.now());
        assert.equal(bot.database.run.mock.callCount(), 2);
    });

    it('uses fallback expiry only for code and web challenges', async () => {
        const { service, guild, member } = fixture();
        const staff = await service.createSession(guild.id, member.id, 'staff');
        const code = await service.createSession(guild.id, member.id, 'code');
        assert.equal(staff.expiresAt, null);
        assert.ok(new Date(code.expiresAt).getTime() > Date.now());
        assert.equal(code.code.length, 6);
    });

    it('enforces a persisted failed-attempt cooldown before creating a new challenge', async () => {
        const { service, guild, member } = fixture();
        service.getLatestSession = mock.fn(async () => ({
            status: 'failed',
            cooldown_until: new Date(Date.now() + 60000).toISOString()
        }));
        service.createSession = mock.fn(async () => {});
        const interaction = {
            customId: 'darklock_verify_start',
            guild,
            user: member.user,
            reply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.handleVerifyButton(interaction);
        assert.equal(service.createSession.mock.callCount(), 0);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /Try again/);
    });

    it('does not grant roles when the member leaves mid-verification', async () => {
        const { service, guild, member } = fixture();
        guild.members.fetch = mock.fn(async () => null);
        const interaction = {
            customId: 'darklock_verify_start',
            guild,
            user: member.user,
            reply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.handleVerifyButton(interaction);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /no longer a member/);
        assert.equal(member.roles.add.mock.callCount(), 0);
    });

    it('treats duplicate completion as idempotent', async () => {
        const { service, guild, member, verified } = fixture();
        member.roles.cache.set(verified.id, verified);
        service.getPendingSession = mock.fn(async () => null);
        const result = await service.completeVerification(guild.id, member.id, 'button');
        assert.equal(result.alreadyVerified, true);
        assert.equal(member.roles.add.mock.callCount(), 0);
    });

    it('accepts a valid single-use code through the modal path', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'code';
        config.verification_max_attempts = 3;
        config.verification_cooldown = 30;
        service.getPendingSession = mock.fn(async () => ({
            id: 9,
            method: 'code',
            code_hash: service.hashCode('ABC234'),
            attempts: 0,
            expires_at: new Date(Date.now() + 60000).toISOString()
        }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            customId: `darklock_verify_code_${guild.id}_9`,
            guild,
            user: member.user,
            fields: { getTextInputValue: () => 'abc234' },
            reply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.handleCodeModalSubmit(interaction);
        assert.equal(service.completeVerification.mock.callCount(), 1);
        assert.equal(service.completeVerification.mock.calls[0].arguments[0], guild.id);
    });

    it('expires a submitted code without verifying the member', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'code';
        service.getPendingSession = mock.fn(async () => ({
            id: 10, method: 'code', code_hash: service.hashCode('ABC234'),
            expires_at: new Date(Date.now() - 1000).toISOString()
        }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            customId: `darklock_verify_code_${guild.id}_10`, guild, user: member.user,
            fields: { getTextInputValue: () => 'ABC234' },
            reply: mock.fn(async payload => payload), deferred: false, replied: false
        };
        await service.handleCodeModalSubmit(interaction);
        assert.equal(service.completeVerification.mock.callCount(), 0);
        assert.equal(service.setSessionStatus.mock.calls[0].arguments[1], 'expired');
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /expired/);
    });

    it('records a failed code attempt and enforces the configured cooldown', async () => {
        const { service, guild, member, config, bot } = fixture();
        config.verification_method = 'code';
        config.verification_max_attempts = 3;
        config.verification_cooldown = 45;
        service.getPendingSession = mock.fn(async () => ({
            id: 11, method: 'code', code_hash: service.hashCode('ABC234'), attempts: 0,
            expires_at: new Date(Date.now() + 60000).toISOString()
        }));
        const interaction = {
            customId: `darklock_verify_code_${guild.id}_11`, guild, user: member.user,
            fields: { getTextInputValue: () => 'XYZ789' },
            reply: mock.fn(async payload => payload), deferred: false, replied: false
        };
        await service.handleCodeModalSubmit(interaction);
        const update = bot.database.run.mock.calls.find(call => String(call.arguments[0]).includes('cooldown_until'));
        assert.ok(update);
        assert.equal(update.arguments[1][0], 1);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /2 attempt/);
    });

    it('routes rules acceptance through the unified completion path', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'rules';
        service.getPendingSession = mock.fn(async () => ({ id: 4, method: 'rules' }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            customId: `darklock_verify_rules_accept_${guild.id}_4`,
            guild,
            user: member.user,
            update: mock.fn(async payload => payload)
        };
        await service.handleRulesAction(interaction);
        assert.equal(service.completeVerification.mock.callCount(), 1);
        assert.equal(interaction.update.mock.callCount(), 1);
    });

    it('requires live staff authorization and an active request to approve', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'staff';
        config.verification_staff_role_id = '50000000000000001';
        service.getPendingSession = mock.fn(async () => ({ id: 5, method: 'staff' }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            guild,
            user: { id: '70000000000000001', username: 'staff' },
            member: {
                permissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
                roles: { cache: new Collection() }
            },
            message: { edit: mock.fn(async () => {}) },
            deferReply: mock.fn(async () => {}),
            editReply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.handleStaffApproval(interaction, member.id, true);
        assert.equal(service.completeVerification.mock.callCount(), 1);
        assert.equal(interaction.message.edit.mock.callCount(), 1);
    });

    it('denies an active staff request without granting roles', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'staff';
        config.verification_deny_action = 'none';
        service.getPendingSession = mock.fn(async () => ({ id: 6, method: 'staff' }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            guild,
            user: { id: '70000000000000001', username: 'staff' },
            member: {
                permissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
                roles: { cache: new Collection() }
            },
            message: { edit: mock.fn(async () => {}) },
            deferReply: mock.fn(async () => {}), editReply: mock.fn(async payload => payload),
            deferred: false, replied: false
        };
        await service.handleStaffApproval(interaction, member.id, false);
        assert.equal(service.completeVerification.mock.callCount(), 0);
        assert.equal(service.setSessionStatus.mock.calls[0].arguments[1], 'denied');
        assert.match(interaction.editReply.mock.calls[0].arguments[0], /Denied/);
    });

    it('creates a personal web verification link from an active token', async () => {
        const { service, member } = fixture();
        service.getPendingSession = mock.fn(async () => ({ id: 7, method: 'web', token: 'private-token' }));
        const interaction = {
            reply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.startWebChallenge(interaction, member);
        const dm = member.send.mock.calls.at(-1).arguments[0];
        assert.match(dm.embeds[0].data.description, /\/verify\/private-token$/);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /sent to your DMs/);
    });

    it('rejects a stale staff approval control bound to an older session', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'staff';
        service.getPendingSession = mock.fn(async () => ({ id: 12, method: 'staff' }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            customId: `darklock_verify_staff_approve_${member.id}_11`,
            isButton: () => true,
            guild,
            user: { id: '70000000000000001', username: 'staff' },
            member: {
                permissions: { has: permission => permission === PermissionFlagsBits.ManageGuild },
                roles: { cache: new Collection() }
            },
            reply: mock.fn(async payload => payload),
            deferred: false,
            replied: false
        };
        await service.handleStaffButton(interaction);
        assert.equal(service.completeVerification.mock.callCount(), 0);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /expired/);
    });

    it('rejects legacy verification panels without granting a role', async () => {
        const { service, guild, member } = fixture();
        service.createSession = mock.fn(async () => {});
        const interaction = {
            customId: 'verify_button', guild, user: member.user,
            reply: mock.fn(async payload => payload), deferred: false, replied: false
        };
        await service.handleVerifyButton(interaction);
        assert.equal(service.createSession.mock.callCount(), 0);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /legacy/);
    });

    it('rejects a stale rules control bound to another session', async () => {
        const { service, guild, member, config } = fixture();
        config.verification_method = 'rules';
        service.getPendingSession = mock.fn(async () => ({ id: 14, method: 'rules' }));
        service.completeVerification = mock.fn(async () => ({ verified: true }));
        const interaction = {
            customId: `darklock_verify_rules_accept_${guild.id}_13`, guild, user: member.user,
            reply: mock.fn(async payload => payload), deferred: false, replied: false
        };
        await service.handleRulesAction(interaction);
        assert.equal(service.completeVerification.mock.callCount(), 0);
        assert.match(interaction.reply.mock.calls[0].arguments[0].content, /expired/);
    });
});
