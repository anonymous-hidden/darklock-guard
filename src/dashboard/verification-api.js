'use strict';

const express = require('express');

const KEYS = [
    'verification_enabled', 'verification_method', 'verification_channel_id',
    'verified_role_id', 'unverified_role_id', 'verification_staff_role_id',
    'verification_staff_channel_id', 'verification_max_attempts', 'verification_cooldown',
    'verification_timeout_minutes', 'verification_timeout_action', 'verification_deny_action',
    'verification_min_account_age_days', 'verification_bot_action', 'verification_bypass_roles',
    'verification_bypass_users', 'verification_dm_instructions', 'verification_dm_result',
    'verification_delete_response_after_success',
    'verification_embed_title', 'verification_embed_description', 'verification_button_label',
    'verification_rules_text', 'verified_welcome_channel_id', 'verified_welcome_message'
];

function uniqueIds(value) {
    if (!Array.isArray(value)) return [];
    const result = [...new Set(value.map(String).filter(id => /^\d{17,20}$/.test(id)))];
    if (result.length > 50) throw new TypeError('Bypass lists can contain at most 50 entries');
    return result;
}

module.exports = dashboard => {
    const router = express.Router({ mergeParams: true });

    async function getLoggingWarning(guildId) {
        const settings = await dashboard.bot.discordLogger?.getSettings?.(guildId, true);
        if (settings?.logging_enabled && settings?.log_security_enabled &&
            (settings?.log_channel_security || settings?.log_channel_default)) return null;
        return 'Verification audit records will still be stored, but Discord security logs need an enabled destination channel in Notifications.';
    }

    async function context(req, res) {
        const guildId = req.params.guildId;
        const userId = req.user?.discordId || req.user?.userId;
        const access = await dashboard.checkGuildAccess(userId, guildId, true);
        if (!access.authorized) {
            res.status(403).json({ error: access.error });
            return null;
        }
        const service = dashboard.bot.verificationService;
        const guild = dashboard.bot.client.guilds.cache.get(guildId);
        if (!service || !guild) {
            res.status(503).json({ error: 'Server is unavailable to DarkLock' });
            return null;
        }
        return { guildId, userId, service, guild };
    }

    router.get('/', async (req, res) => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            const config = await ctx.service.getConfig(ctx.guildId, true);
            const settings = Object.fromEntries(KEYS.map(key => [key, config[key] ?? null]));
            return res.json({
                settings,
                supportedMethods: ['button', 'code', 'staff', 'rules', 'web'],
                webAvailable: true,
                health: ctx.service.validateSetup(ctx.guild, config),
                loggingWarning: await getLoggingWarning(ctx.guildId)
            });
        } catch (error) {
            dashboard.bot.logger?.error?.('Verification settings load failed:', error);
            return res.status(500).json({ error: 'Failed to load verification settings' });
        }
    });

    router.patch('/', async (req, res) => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
            const current = await ctx.service.getConfig(ctx.guildId, true);
            const methods = new Set(['button', 'code', 'staff', 'rules', 'web']);
            const actions = new Set(['none', 'kick', 'timeout']);
            const snowflake = value => value && /^\d{17,20}$/.test(String(value)) ? String(value) : null;
            const updates = {
                verification_enabled: body.verification_enabled === true || body.verification_enabled === 1 ? 1 : 0,
                verification_method: methods.has(body.verification_method) ? body.verification_method : current.verification_method,
                verification_channel_id: snowflake(body.verification_channel_id),
                verified_role_id: snowflake(body.verified_role_id),
                unverified_role_id: snowflake(body.unverified_role_id),
                verification_staff_role_id: snowflake(body.verification_staff_role_id),
                verification_staff_channel_id: snowflake(body.verification_staff_channel_id),
                verification_max_attempts: Math.max(1, Math.min(10, Number(body.verification_max_attempts) || 3)),
                verification_cooldown: Math.max(0, Math.min(3600, Number(body.verification_cooldown) || 0)),
                verification_timeout_minutes: Math.max(0, Math.min(10080, Number(body.verification_timeout_minutes) || 0)),
                verification_timeout_action: actions.has(body.verification_timeout_action) ? body.verification_timeout_action : 'none',
                verification_deny_action: actions.has(body.verification_deny_action) ? body.verification_deny_action : 'none',
                verification_min_account_age_days: Math.max(0, Math.min(3650, Number(body.verification_min_account_age_days) || 0)),
                verification_bot_action: body.verification_bot_action === 'require' ? 'require' : 'ignore',
                verification_bypass_roles: JSON.stringify(uniqueIds(body.verification_bypass_roles)),
                verification_bypass_users: JSON.stringify(uniqueIds(body.verification_bypass_users)),
                verification_dm_instructions: body.verification_dm_instructions === false || body.verification_dm_instructions === 0 ? 0 : 1,
                verification_dm_result: body.verification_dm_result === false || body.verification_dm_result === 0 ? 0 : 1,
                verification_delete_response_after_success: body.verification_delete_response_after_success === true || body.verification_delete_response_after_success === 1 ? 1 : 0,
                verification_embed_title: String(body.verification_embed_title || 'Verify to enter').trim().slice(0, 256),
                verification_embed_description: String(body.verification_embed_description || '').trim().slice(0, 4000),
                verification_button_label: String(body.verification_button_label || 'Verify').trim().slice(0, 80),
                verification_rules_text: String(body.verification_rules_text || '').trim().slice(0, 1500),
                verified_welcome_channel_id: snowflake(body.verified_welcome_channel_id),
                verified_welcome_message: String(body.verified_welcome_message || '').trim().slice(0, 2000)
            };
            if (!updates.verification_embed_description) return res.status(400).json({ error: 'Embed description is required' });
            if (updates.verification_method === 'rules' && !updates.verification_rules_text) return res.status(400).json({ error: 'Rules text is required for rules verification' });
            if (updates.verification_channel_id && !ctx.guild.channels.cache.get(updates.verification_channel_id)?.isTextBased?.()) return res.status(400).json({ error: 'Verification channel is invalid' });
            if (updates.verification_staff_channel_id && !ctx.guild.channels.cache.get(updates.verification_staff_channel_id)?.isTextBased?.()) return res.status(400).json({ error: 'Staff approval channel is invalid' });
            const candidate = {
                ...current,
                ...updates,
                verification_bypass_roles: JSON.parse(updates.verification_bypass_roles),
                verification_bypass_users: JSON.parse(updates.verification_bypass_users)
            };
            const health = ctx.service.validateSetup(ctx.guild, candidate);
            if (updates.verification_enabled && !health.valid) return res.status(400).json({ error: health.errors.join(' ') });
            if (updates.verification_method === 'staff' && (!updates.verification_staff_role_id || !updates.verification_staff_channel_id)) {
                return res.status(400).json({ error: 'Staff approval requires a staff role and staff channel' });
            }

            if (dashboard.bot.configService?.update) {
                const saved = await dashboard.bot.configService.update(ctx.guildId, updates, ctx.userId);
                if (!saved.success) throw new TypeError((saved.errors || ['Verification settings were rejected']).join(' '));
            } else {
                await dashboard.bot.database.updateGuildConfig(ctx.guildId, updates);
                dashboard.bot.configService?.invalidate?.(ctx.guildId);
            }
            if (['verification_enabled', 'verification_method', 'verified_role_id', 'unverified_role_id',
                'verification_channel_id', 'verification_staff_role_id', 'verification_staff_channel_id']
                .some(key => String(current[key] || '') !== String(updates[key] || ''))) {
                await ctx.service.expireGuildSessions(ctx.guildId, ctx.userId);
            }
            const changed = Object.keys(updates).filter(key => String(current[key] ?? '') !== String(updates[key] ?? ''));
            await ctx.service.logVerification(ctx.guild, {
                action: 'verification_config_changed', status: 'saved', method: updates.verification_method,
                staffId: ctx.userId, channelId: updates.verification_channel_id,
                reason: changed.length ? `Changed: ${changed.join(', ')}` : 'No effective changes'
            });
            const specificEvents = [
                ['verification_method', 'verification_method_changed'],
                ['verified_role_id', 'verification_role_changed'],
                ['unverified_role_id', 'verification_role_changed'],
                ['verification_channel_id', 'verification_channel_changed']
            ];
            for (const [key, action] of specificEvents) {
                if (!changed.includes(key)) continue;
                await ctx.service.logVerification(ctx.guild, {
                    action, status: 'saved', method: updates.verification_method,
                    staffId: ctx.userId, channelId: updates.verification_channel_id,
                    reason: `${key} changed from ${current[key] || 'none'} to ${updates[key] || 'none'}`
                });
            }
            let panel = null;
            let panelError = null;
            if (updates.verification_enabled && health.valid) {
                const channel = ctx.guild.channels.cache.get(updates.verification_channel_id);
                try {
                    const message = await ctx.service.postPanel(ctx.guild, channel, ctx.userId);
                    panel = { messageId: message.id, channelId: channel.id, url: message.url || null };
                } catch (error) {
                    panelError = error.message || 'Verification settings were saved, but the panel could not be deployed.';
                    dashboard.bot.logger?.warn?.(`Verification panel deployment failed for ${ctx.guildId}: ${panelError}`);
                }
            }
            return res.json({
                success: true,
                settings: await ctx.service.getConfig(ctx.guildId, true),
                health,
                loggingWarning: await getLoggingWarning(ctx.guildId),
                panel,
                panelError
            });
        } catch (error) {
            dashboard.bot.logger?.error?.('Verification settings save failed:', error);
            return res.status(error instanceof TypeError ? 400 : 500).json({ error: error.message || 'Failed to save verification settings' });
        }
    });

    router.post('/panel', async (req, res) => {
        try {
            const ctx = await context(req, res);
            if (!ctx) return;
            const config = await ctx.service.getConfig(ctx.guildId, true);
            const channelId = String(req.body?.channelId || config.verification_channel_id || '');
            const channel = ctx.guild.channels.cache.get(channelId);
            if (!channel?.isTextBased?.()) return res.status(400).json({ error: 'Verification channel is invalid' });
            const message = await ctx.service.postPanel(ctx.guild, channel, ctx.userId);
            return res.json({ success: true, messageId: message.id, channelId: channel.id, url: message.url });
        } catch (error) {
            return res.status(400).json({ error: error.message || 'Failed to post verification panel' });
        }
    });

    return router;
};
