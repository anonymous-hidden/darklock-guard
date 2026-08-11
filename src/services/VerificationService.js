'use strict';

const crypto = require('crypto');
const { generateAlphanumericCode } = require('../security/verification-code');
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    EmbedBuilder,
    MessageFlags,
    ModalBuilder,
    PermissionFlagsBits,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');

const SUPPORTED_METHODS = new Set(['button', 'code', 'staff', 'rules', 'web']);
const ACTIVE_STATUSES = ['pending', 'awaiting_approval'];
const DEFAULT_TITLE = 'Verify to enter';
const DEFAULT_DESCRIPTION = 'Confirm that you are ready to follow the server rules. Once verified, you will receive access to the rest of the server.';

class VerificationService {
    constructor(bot) {
        this.bot = bot;
        this.cooldowns = new Map();
        this.joinIntake = new Map();
        this.defaultCooldownMs = 3000;
    }

    async initialize() {
        const db = this.bot.database;
        if (!db) return;

        await db.run(`
            CREATE TABLE IF NOT EXISTS verification_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                method TEXT NOT NULL,
                code_hash TEXT,
                token TEXT UNIQUE,
                status TEXT NOT NULL DEFAULT 'pending',
                attempts INTEGER NOT NULL DEFAULT 0,
                risk_score INTEGER NOT NULL DEFAULT 0,
                expires_at DATETIME,
                cooldown_until DATETIME,
                challenge_sent_at DATETIME,
                request_message_id TEXT,
                request_channel_id TEXT,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                completed_at DATETIME,
                completed_by TEXT
            )
        `);
        await db.run(`
            CREATE TABLE IF NOT EXISTS verification_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT,
                method TEXT,
                action TEXT NOT NULL,
                status TEXT NOT NULL,
                staff_id TEXT,
                reason TEXT,
                channel_id TEXT,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.run(`
            CREATE TABLE IF NOT EXISTS verification_panels (
                guild_id TEXT PRIMARY KEY,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_audit_guild ON verification_audit(guild_id, created_at)');

        const columns = {
            verification_staff_role_id: 'TEXT',
            verification_staff_channel_id: 'TEXT',
            verification_max_attempts: 'INTEGER DEFAULT 3',
            verification_cooldown: 'INTEGER DEFAULT 30',
            verification_timeout_minutes: 'INTEGER DEFAULT 0',
            verification_timeout_action: "TEXT DEFAULT 'none'",
            verification_deny_action: "TEXT DEFAULT 'none'",
            verification_min_account_age_days: 'INTEGER DEFAULT 0',
            verification_bot_action: "TEXT DEFAULT 'ignore'",
            verification_bypass_roles: "TEXT DEFAULT '[]'",
            verification_bypass_users: "TEXT DEFAULT '[]'",
            verification_dm_instructions: 'INTEGER DEFAULT 1',
            verification_dm_result: 'INTEGER DEFAULT 1',
            verification_delete_response_after_success: 'INTEGER DEFAULT 0',
            verification_embed_title: `TEXT DEFAULT '${DEFAULT_TITLE}'`,
            verification_embed_description: `TEXT DEFAULT '${DEFAULT_DESCRIPTION.replace(/'/g, "''")}'`,
            verification_button_label: "TEXT DEFAULT 'Verify'",
            verification_rules_text: "TEXT DEFAULT 'I have read and agree to follow the server rules.'",
            verified_welcome_channel_id: 'TEXT',
            verified_welcome_message: "TEXT DEFAULT 'You are verified. Welcome in.'"
        };
        const existing = new Set((await db.all('PRAGMA table_info(guild_configs)')).map(column => column.name));
        for (const [name, definition] of Object.entries(columns)) {
            if (!existing.has(name)) await db.run(`ALTER TABLE guild_configs ADD COLUMN ${name} ${definition}`);
        }

        const sessionColumns = new Set((await db.all('PRAGMA table_info(verification_sessions)')).map(column => column.name));
        for (const [name, definition] of Object.entries({
            code_hash: 'TEXT', token: 'TEXT', attempts: 'INTEGER DEFAULT 0', risk_score: 'INTEGER DEFAULT 0',
            expires_at: 'DATETIME', cooldown_until: 'DATETIME', challenge_sent_at: 'DATETIME',
            request_message_id: 'TEXT', request_channel_id: 'TEXT', updated_at: 'DATETIME',
            completed_at: 'DATETIME', completed_by: 'TEXT'
        })) {
            if (!sessionColumns.has(name)) await db.run(`ALTER TABLE verification_sessions ADD COLUMN ${name} ${definition}`);
        }
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_sessions_active ON verification_sessions(guild_id, user_id, status)');
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_sessions_token ON verification_sessions(token)');
        this.bot.logger?.info('[VerificationService] Verification storage ready');
    }

    normalizeMethod(method) {
        const value = String(method || 'button').trim().toLowerCase();
        if (value === 'captcha') return 'code';
        if (value === 'manual' || value === 'approval' || value === 'staff_approval') return 'staff';
        if (value === 'question' || value === 'rules_accept') return 'rules';
        return SUPPORTED_METHODS.has(value) ? value : 'button';
    }

    getVerificationBaseUrl() {
        const candidates = [process.env.WEB_VERIFY_BASE_URL, process.env.VERIFICATION_BASE_URL, process.env.BASE_URL, process.env.DOMAIN];
        for (const raw of candidates) {
            if (!raw) continue;
            try {
                const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
                if (url.hostname === 'admin.darklock.net' || url.hostname.startsWith('admin.')) continue;
                return url.origin;
            } catch (_) {}
        }
        return process.env.NODE_ENV === 'production' ? 'https://darklock.net' : 'http://localhost:3001';
    }

    buildWebVerifyUrl(token) {
        return `${this.getVerificationBaseUrl()}/verify/${encodeURIComponent(token)}`;
    }

    parseList(value) {
        if (Array.isArray(value)) return value.map(String);
        try {
            const parsed = JSON.parse(value || '[]');
            return Array.isArray(parsed) ? parsed.map(String) : [];
        } catch (_) {
            return [];
        }
    }

    async getConfig(guildId, refresh = false) {
        const raw = this.bot.configService
            ? await this.bot.configService.get(guildId, refresh)
            : await this.bot.database.getGuildConfig(guildId);
        const numberOr = (value, fallback) => {
            const parsed = Number(value);
            return Number.isFinite(parsed) ? parsed : fallback;
        };
        return {
            ...raw,
            verification_method: this.normalizeMethod(raw?.verification_method),
            verification_enabled: !!raw?.verification_enabled,
            verification_max_attempts: Math.max(1, Math.min(10, numberOr(raw?.verification_max_attempts, 3))),
            verification_cooldown: Math.max(0, Math.min(3600, numberOr(raw?.verification_cooldown, 30))),
            verification_timeout_minutes: Math.max(0, Math.min(10080, numberOr(raw?.verification_timeout_minutes, 0))),
            verification_min_account_age_days: Math.max(0, Math.min(3650, numberOr(raw?.verification_min_account_age_days, 0))),
            verification_timeout_action: ['none', 'kick', 'timeout'].includes(raw?.verification_timeout_action) ? raw.verification_timeout_action : 'none',
            verification_deny_action: ['none', 'kick', 'timeout'].includes(raw?.verification_deny_action) ? raw.verification_deny_action : 'none',
            verification_bot_action: raw?.verification_bot_action === 'require' ? 'require' : 'ignore',
            verification_bypass_roles: this.parseList(raw?.verification_bypass_roles),
            verification_bypass_users: this.parseList(raw?.verification_bypass_users),
            verification_dm_instructions: raw?.verification_dm_instructions !== 0,
            verification_dm_result: raw?.verification_dm_result !== 0,
            verification_delete_response_after_success: raw?.verification_delete_response_after_success === 1 || raw?.verification_delete_response_after_success === true,
            verification_embed_title: String(raw?.verification_embed_title || DEFAULT_TITLE).slice(0, 256),
            verification_embed_description: String(raw?.verification_embed_description || raw?.custom_verification_message || DEFAULT_DESCRIPTION).slice(0, 4000),
            verification_button_label: String(raw?.verification_button_label || 'Verify').slice(0, 80),
            verification_rules_text: String(raw?.verification_rules_text || 'I have read and agree to follow the server rules.').slice(0, 1500)
        };
    }

    roleProblem(guild, roleId, label, required) {
        if (!roleId) return required ? `${label} is not configured.` : null;
        const role = guild.roles.cache.get(roleId);
        if (!role) return `${label} no longer exists.`;
        if (role.managed || role.id === guild.id) return `${label} cannot be managed by DarkLock.`;
        if (role.permissions.has(PermissionFlagsBits.Administrator) || role.permissions.has(PermissionFlagsBits.ManageGuild) || role.permissions.has(PermissionFlagsBits.ManageRoles)) {
            return `${label} has dangerous permissions and cannot be used for verification.`;
        }
        const me = guild.members.me;
        if (!me?.permissions.has(PermissionFlagsBits.ManageRoles)) return 'DarkLock needs Manage Roles.';
        if (role.position >= me.roles.highest.position) return `${label} must be below the DarkLock role.`;
        return null;
    }

    validateSetup(guild, config) {
        const errors = [];
        const verifiedProblem = this.roleProblem(guild, config.verified_role_id, 'Verified role', true);
        const unverifiedProblem = this.roleProblem(guild, config.unverified_role_id, 'Unverified role', false);
        if (verifiedProblem) errors.push(verifiedProblem);
        if (unverifiedProblem) errors.push(unverifiedProblem);
        const channel = config.verification_channel_id ? guild.channels.cache.get(config.verification_channel_id) : null;
        if (!channel?.isTextBased?.()) errors.push('Verification channel is missing or is not text-based.');
        if (config.verification_method === 'staff') {
            if (!config.verification_staff_role_id || !guild.roles.cache.has(config.verification_staff_role_id)) {
                errors.push('Staff approval role is required for staff approval verification.');
            }
            const staffChannel = config.verification_staff_channel_id ? guild.channels.cache.get(config.verification_staff_channel_id) : null;
            if (!staffChannel?.isTextBased?.()) errors.push('Staff approval channel is required for staff approval verification.');
        }
        const configuredActions = [config.verification_timeout_action, config.verification_deny_action];
        if (configuredActions.includes('timeout') && !guild.members.me?.permissions.has(PermissionFlagsBits.ModerateMembers)) {
            errors.push('DarkLock needs Moderate Members for verification timeout actions.');
        }
        if (configuredActions.includes('kick') && !guild.members.me?.permissions.has(PermissionFlagsBits.KickMembers)) {
            errors.push('DarkLock needs Kick Members for verification kick actions.');
        }
        return { valid: errors.length === 0, errors };
    }

    calculateRiskScore(member) {
        const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
        let score = ageDays < 1 ? 45 : ageDays < 7 ? 25 : ageDays < 30 ? 10 : 0;
        if (!member.user.avatar) score += 15;
        if (/admin|moderator|support|official|nitro/i.test(member.user.username)) score += 20;
        if (/\d{5,}/.test(member.user.username)) score += 10;
        return Math.min(100, score);
    }

    shouldBypass(member, config) {
        if (member.user.bot && config.verification_bot_action === 'ignore') return 'bot account';
        const bypassUsers = Array.isArray(config.verification_bypass_users) ? config.verification_bypass_users : [];
        const bypassRoles = Array.isArray(config.verification_bypass_roles) ? config.verification_bypass_roles : [];
        if (bypassUsers.includes(member.id)) return 'configured user bypass';
        if (member.roles.cache.some(role => bypassRoles.includes(role.id))) return 'configured role bypass';
        return null;
    }

    async createSession(guildId, userId, method, riskScore = 0) {
        const config = await this.getConfig(guildId);
        const normalized = this.normalizeMethod(method);
        const code = normalized === 'code' ? this.generateCode() : null;
        const token = normalized === 'web' ? crypto.randomBytes(24).toString('hex') : null;
        const configuredMinutes = Number(config.verification_timeout_minutes) || 0;
        const fallbackMinutes = normalized === 'code' || normalized === 'web' ? 10 : 0;
        const expiryMinutes = configuredMinutes > 0 ? configuredMinutes : fallbackMinutes;
        const expiresAt = expiryMinutes > 0
            ? new Date(Date.now() + expiryMinutes * 60000).toISOString()
            : null;
        await this.bot.database.run(
            `DELETE FROM verification_sessions
             WHERE guild_id = ? AND user_id = ? AND status IN ('pending', 'awaiting_approval')`,
            [guildId, userId]
        );
        const result = await this.bot.database.run(
            `INSERT INTO verification_sessions
             (guild_id, user_id, method, code_hash, token, status, attempts, risk_score, expires_at)
             VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
            [guildId, userId, normalized, code ? this.hashCode(code) : null, token, riskScore, expiresAt]
        );
        return { id: result?.lastID, guildId, userId, method: normalized, code, token, riskScore, expiresAt };
    }

    generateCode() {
        return generateAlphanumericCode(6);
    }

    hashCode(code) {
        return crypto.createHash('sha256').update(String(code).trim().toUpperCase()).digest('hex');
    }

    async getPendingSession(guildId, userId) {
        return this.bot.database.get(
            `SELECT * FROM verification_sessions WHERE guild_id = ? AND user_id = ?
             AND status IN ('pending', 'awaiting_approval') ORDER BY id DESC LIMIT 1`,
            [guildId, userId]
        );
    }

    async getLatestSession(guildId, userId) {
        return this.bot.database.get(
            'SELECT * FROM verification_sessions WHERE guild_id = ? AND user_id = ? ORDER BY id DESC LIMIT 1',
            [guildId, userId]
        );
    }

    async createIntakeDeadline(guildId, userId, timeoutMinutes, riskScore = 0) {
        if (!(timeoutMinutes > 0)) return null;
        const expiresAt = new Date(Date.now() + timeoutMinutes * 60000).toISOString();
        await this.bot.database.run(
            `DELETE FROM verification_sessions
             WHERE guild_id = ? AND user_id = ? AND status IN ('pending', 'awaiting_approval')`,
            [guildId, userId]
        );
        const result = await this.bot.database.run(
            `INSERT INTO verification_sessions
             (guild_id, user_id, method, status, attempts, risk_score, expires_at)
             VALUES (?, ?, 'intake', 'pending', 0, ?, ?)`,
            [guildId, userId, riskScore, expiresAt]
        );
        return { id: result?.lastID, guildId, userId, method: 'intake', expiresAt };
    }

    async getSessionByToken(token) {
        return this.bot.database.get(
            `SELECT * FROM verification_sessions WHERE token = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`,
            [token]
        );
    }

    async setSessionStatus(session, status, completedBy = null) {
        if (!session?.id) return;
        await this.bot.database.run(
            `DELETE FROM verification_sessions WHERE guild_id = ? AND user_id = ? AND status = ? AND id != ?`,
            [session.guild_id || session.guildId, session.user_id || session.userId, status, session.id]
        );
        await this.bot.database.run(
            `UPDATE verification_sessions SET status = ?, completed_by = ?,
             completed_at = CASE WHEN ? IN ('verified', 'failed', 'denied', 'expired') THEN CURRENT_TIMESTAMP ELSE completed_at END,
             updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [status, completedBy, status, session.id]
        );
    }

    async setPendingSessionsStatus(guildId, userId, status, completedBy = null) {
        const sessions = await this.bot.database.all(
            `SELECT * FROM verification_sessions WHERE guild_id = ? AND user_id = ?
             AND status IN ('pending', 'awaiting_approval') ORDER BY id DESC`,
            [guildId, userId]
        );
        if (!sessions?.length) return;
        await this.setSessionStatus(sessions[0], status, completedBy);
        for (const duplicate of sessions.slice(1)) {
            await this.bot.database.run('DELETE FROM verification_sessions WHERE id = ?', [duplicate.id]);
        }
    }

    async expireGuildSessions(guildId, completedBy = null) {
        const sessions = await this.bot.database.all(
            `SELECT * FROM verification_sessions
             WHERE guild_id = ? AND status IN ('pending', 'awaiting_approval')`,
            [guildId]
        );
        const guild = this.bot.client.guilds.cache.get(guildId);
        for (const session of sessions || []) {
            await this.setSessionStatus(session, 'expired', completedBy);
            if (!guild || !session.request_channel_id || !session.request_message_id) continue;
            const channel = guild.channels.cache.get(session.request_channel_id);
            const message = channel?.messages?.fetch
                ? await channel.messages.fetch(session.request_message_id).catch(() => null)
                : null;
            if (message?.edit) await message.edit({ components: [] }).catch(() => {});
        }
        return sessions?.length || 0;
    }

    async logVerification(guild, data) {
        if (!guild?.id) return false;
        const action = String(data.action || 'verification_event').slice(0, 80);
        await this.bot.database.run(
            `INSERT INTO verification_audit (guild_id, user_id, method, action, status, staff_id, reason, channel_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [guild.id, data.userId || null, data.method || null, action, data.status || 'recorded', data.staffId || null,
                data.reason ? String(data.reason).slice(0, 500) : null, data.channelId || null]
        ).catch(() => {});

        const user = data.user || (data.userId ? { id: data.userId } : null);
        const payload = {
            event: action,
            title: data.title || action.replace(/_/g, ' ').replace(/\b\w/g, char => char.toUpperCase()),
            user,
            userId: data.userId,
            severity: data.severity || 'Low',
            action: data.result || data.status,
            reason: data.reason,
            channel: data.channelId,
            module: 'Verification',
            details: `Method: ${data.method || 'unknown'}${data.staffId ? `\nStaff: <@${data.staffId}>` : ''}`
        };
        await this.bot.discordLogger?.logSecurity?.(guild, payload).catch(() => {});
        if (['verification_completed', 'verification_roles_changed'].includes(action)) {
            await this.bot.discordLogger?.logMember?.(guild, {
                event: action,
                title: data.title || 'Member Verified',
                user,
                userId: data.userId,
                verification: `${data.status || 'verified'} via ${data.method || 'unknown'}`,
                executor: data.staffId ? { id: data.staffId } : null,
                changes: data.reason
            }).catch(() => {});
        }
    }

    buildPanel(config) {
        const methodText = {
            button: 'Click Verify below to confirm you are ready to follow the server rules.',
            code: 'Use Verify to receive a short code by DM, or Verify here if you cannot use DMs.',
            staff: 'Click Request review. A staff member will approve or deny your request.',
            rules: 'Click Review rules, then accept the server rules to continue.',
            web: 'Use Verify to receive a private link by DM, or Verify here if you cannot use DMs.'
        }[config.verification_method];
        const embed = new EmbedBuilder()
            .setColor(0x4f7dd9)
            .setTitle(config.verification_embed_title)
            .setDescription(`${config.verification_embed_description}\n\n${methodText}`)
            .setFooter({ text: 'DarkLock Verification' });
        const label = config.verification_method === 'staff' ? 'Request review'
            : config.verification_method === 'rules' ? 'Review rules' : config.verification_button_label;
        const button = new ButtonBuilder().setCustomId('darklock_verify_start').setLabel(label).setStyle(ButtonStyle.Primary);
        const buttons = [button];
        if (['code', 'web'].includes(config.verification_method)) {
            buttons.push(new ButtonBuilder()
                .setCustomId('darklock_verify_channel')
                .setLabel('Verify here')
                .setStyle(ButtonStyle.Secondary));
        }
        return { embeds: [embed], components: [new ActionRowBuilder().addComponents(buttons)] };
    }

    async getPanelRecord(guildId) {
        return this.bot.database.get(
            'SELECT guild_id, channel_id, message_id FROM verification_panels WHERE guild_id = ?',
            [guildId]
        ).catch(() => null);
    }

    async savePanelRecord(guildId, channelId, messageId) {
        await this.bot.database.run(`
            INSERT INTO verification_panels (guild_id, channel_id, message_id, updated_at)
            VALUES (?, ?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(guild_id) DO UPDATE SET
                channel_id = excluded.channel_id,
                message_id = excluded.message_id,
                updated_at = CURRENT_TIMESTAMP
        `, [guildId, channelId, messageId]);
    }

    assertPanelPermissions(guild, channel) {
        const permissions = channel.permissionsFor?.(guild.members.me);
        if (!permissions) return;
        const missing = [
            [PermissionFlagsBits.ViewChannel, 'View Channel'],
            [PermissionFlagsBits.SendMessages, 'Send Messages'],
            [PermissionFlagsBits.EmbedLinks, 'Embed Links']
        ].filter(([permission]) => !permissions.has(permission)).map(([, label]) => label);
        if (missing.length) throw new Error(`DarkLock needs ${missing.join(', ')} in ${channel}.`);
    }

    async postPanel(guild, channel, actorId = null) {
        const config = await this.getConfig(guild.id, true);
        const validation = this.validateSetup(guild, config);
        if (!validation.valid) throw new Error(validation.errors.join(' '));
        if (!channel?.isTextBased?.()) throw new Error('Verification channel is missing or is not text-based.');
        this.assertPanelPermissions(guild, channel);

        const panel = this.buildPanel(config);
        const existing = await this.getPanelRecord(guild.id);
        if (existing && String(existing.channel_id) === String(channel.id) && channel.messages?.fetch) {
            const existingMessage = await channel.messages.fetch(existing.message_id).catch(() => null);
            if (existingMessage?.edit) {
                const message = await existingMessage.edit(panel);
                await this.savePanelRecord(guild.id, channel.id, message.id);
                await this.logVerification(guild, {
                    action: 'verification_panel_updated', status: 'updated', method: config.verification_method,
                    staffId: actorId, channelId: channel.id, result: `Panel ${message.id} updated`
                });
                return message;
            }
        }

        const message = await channel.send(panel);
        await this.savePanelRecord(guild.id, channel.id, message.id);
        await this.logVerification(guild, {
            action: 'verification_panel_created', status: 'created', method: config.verification_method,
            staffId: actorId, channelId: channel.id, result: `Panel ${message.id} created`
        });
        return message;
    }

    async handleMemberJoin(member) {
        const intakeKey = `${member.guild.id}:${member.id}`;
        const previousIntake = this.joinIntake.get(intakeKey) || 0;
        if (Date.now() - previousIntake < 15000) return;
        this.joinIntake.set(intakeKey, Date.now());
        const config = await this.getConfig(member.guild.id);
        if (!config.verification_enabled) return;
        const validation = this.validateSetup(member.guild, config);
        if (!validation.valid) {
            await this.logVerification(member.guild, {
                action: 'verification_failed', status: 'configuration_error', method: config.verification_method,
                user: member.user, userId: member.id, reason: validation.errors.join(' '), severity: 'High'
            });
            return;
        }
        const bypass = this.shouldBypass(member, config);
        if (bypass) {
            await this.createSession(member.guild.id, member.id, config.verification_method, this.calculateRiskScore(member));
            await this.completeVerification(member.guild.id, member.id, config.verification_method);
            await this.logVerification(member.guild, {
                action: 'verification_bypass_used', status: 'bypassed', method: config.verification_method,
                user: member.user, userId: member.id, reason: bypass
            });
            return;
        }

        const accountAgeDays = (Date.now() - member.user.createdTimestamp) / 86400000;
        await this.assignUnverifiedRole(member, config);
        await this.createIntakeDeadline(
            member.guild.id,
            member.id,
            config.verification_timeout_minutes,
            this.calculateRiskScore(member)
        );
        if (accountAgeDays < config.verification_min_account_age_days) {
            await this.logVerification(member.guild, {
                action: 'verification_failed', status: 'blocked', method: config.verification_method,
                user: member.user, userId: member.id,
                reason: `Account age ${accountAgeDays.toFixed(1)}d is below ${config.verification_min_account_age_days}d`
            });
            if (config.verification_dm_result) {
                await member.send(
                    `Verification is unavailable because your account does not meet the ${config.verification_min_account_age_days}-day minimum age.`
                ).catch(() => {});
            }
            return;
        }

        await this.logVerification(member.guild, {
            action: 'verification_started', status: 'pending', method: config.verification_method,
            user: member.user, userId: member.id, reason: `Risk score ${this.calculateRiskScore(member)}`
        });
        if (config.verification_dm_instructions) {
            await member.send({
                embeds: [new EmbedBuilder()
                    .setColor(0x4f7dd9)
                    .setTitle(config.verification_embed_title)
                    .setDescription(`Return to **${member.guild.name}** and use the verification panel to continue.`)]
            }).catch(() => {});
        }
    }

    async assignUnverifiedRole(member, config) {
        if (!config.unverified_role_id) return false;
        const problem = this.roleProblem(member.guild, config.unverified_role_id, 'Unverified role', false);
        if (problem) {
            await this.logVerification(member.guild, {
                action: 'verification_role_error', status: 'failed', method: config.verification_method,
                user: member.user, userId: member.id, reason: problem, severity: 'High'
            });
            return false;
        }
        await member.roles.add(config.unverified_role_id, 'DarkLock verification intake');
        return true;
    }

    async restrictUnverifiedRole(guild, config) {
        const role = guild.roles.cache.get(config.unverified_role_id);
        const verificationChannel = guild.channels.cache.get(config.verification_channel_id);
        if (!role || !verificationChannel?.isTextBased?.()) throw new Error('The selected unverified role or verification channel is unavailable.');
        if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
            throw new Error('DarkLock needs Manage Channels to restrict the unverified role.');
        }
        if (role.id === config.verified_role_id || role.id === config.verification_staff_role_id) {
            throw new Error('The unverified role must be different from the verified and staff review roles.');
        }
        if (typeof role.setPermissions !== 'function') throw new Error('DarkLock cannot clear permissions from the selected unverified role.');

        await role.setPermissions([], 'DarkLock verification role restriction');
        const denyAccess = {
            ViewChannel: false,
            SendMessages: false,
            SendMessagesInThreads: false,
            AddReactions: false,
            CreatePublicThreads: false,
            CreatePrivateThreads: false,
            Connect: false,
            Speak: false
        };
        const verificationAccess = { ...denyAccess, ViewChannel: true };
        const channels = [...guild.channels.cache.values()];
        const failures = [];
        for (const channel of channels) {
            if (!channel?.permissionOverwrites?.edit) continue;
            const permissions = channel.id === verificationChannel.id ? verificationAccess : denyAccess;
            try {
                await channel.permissionOverwrites.edit(role.id, permissions, 'DarkLock verification role restriction');
            } catch (error) {
                failures.push(channel.id);
            }
        }
        if (failures.length) throw new Error(`DarkLock could not update ${failures.length} channel permission override(s).`);
    }

    isRateLimited(guildId, userId) {
        const key = userId === undefined ? String(guildId) : `${guildId}:${userId}`;
        const until = this.cooldowns.get(key) || 0;
        if (until && until <= Date.now()) this.cooldowns.delete(key);
        return until > Date.now();
    }

    recordAttempt(guildId, userId, cooldownMs = this.defaultCooldownMs) {
        const key = userId === undefined ? String(guildId) : `${guildId}:${userId}`;
        this.cooldowns.set(key, Date.now() + Math.max(0, Number(cooldownMs) || 0));
    }

    async safeReply(interaction, payload) {
        const normalized = typeof payload === 'string' ? { content: payload } : payload;
        normalized.flags ??= MessageFlags.Ephemeral;
        if (interaction.deferred && !interaction.replied) {
            const editPayload = { ...normalized };
            delete editPayload.flags;
            return interaction.editReply(editPayload);
        }
        if (interaction.replied) return interaction.followUp(normalized);
        return interaction.reply(normalized);
    }

    async sendSuccessReply(interaction, config, content = "You're verified. Welcome in.") {
        const reply = await this.safeReply(interaction, content);
        if (config.verification_delete_response_after_success && typeof interaction.deleteReply === 'function') {
            const timer = setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
            timer.unref?.();
        }
        return reply;
    }

    async handleVerifyButton(interaction) {
        if (!['darklock_verify_start', 'darklock_verify_channel'].includes(interaction.customId)) {
            return this.safeReply(interaction, 'This legacy verification panel has expired. Ask staff to post the current panel.');
        }
        const guild = interaction.guild;
        if (!guild) return this.safeReply(interaction, 'Verification must be started from the server verification panel.');
        const config = await this.getConfig(guild.id, true);
        if (!config.verification_enabled) return this.safeReply(interaction, 'Verification is currently disabled.');
        if (this.isRateLimited(guild.id, interaction.user.id)) return this.safeReply(interaction, 'Please wait a few seconds before trying again.');
        this.recordAttempt(guild.id, interaction.user.id);

        const member = await guild.members.fetch(interaction.user.id).catch(() => null);
        if (!member) return this.safeReply(interaction, 'You are no longer a member of this server.');
        if (config.verified_role_id && member.roles.cache.has(config.verified_role_id)) return this.safeReply(interaction, "You're already verified.");

        const validation = this.validateSetup(guild, config);
        if (!validation.valid) {
            await this.logVerification(guild, { action: 'verification_failed', status: 'configuration_error', method: config.verification_method, user: member.user, userId: member.id, reason: validation.errors.join(' ') });
            return this.safeReply(interaction, 'Verification is not configured correctly. Please contact server staff.');
        }
        const bypass = this.shouldBypass(member, config);
        if (bypass) return this.completeVerification(guild.id, member.id, config.verification_method, null, interaction);

        const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
        if (ageDays < config.verification_min_account_age_days) {
            await this.logVerification(guild, {
                action: 'verification_failed', status: 'blocked', method: config.verification_method,
                user: member.user, userId: member.id,
                reason: `Account age ${ageDays.toFixed(1)}d is below ${config.verification_min_account_age_days}d`
            });
            return this.safeReply(interaction, `Your account must be at least ${config.verification_min_account_age_days} day(s) old to verify.`);
        }

        const method = config.verification_method;
        const useChannelFallback = interaction.customId === 'darklock_verify_channel';
        if (useChannelFallback && !['code', 'web'].includes(method)) {
            return this.safeReply(interaction, 'This verification option is no longer available. Use the main verification button.');
        }
        const latest = await this.getLatestSession(guild.id, member.id);
        if (latest?.status === 'failed' && latest.cooldown_until && new Date(latest.cooldown_until).getTime() > Date.now()) {
            return this.safeReply(interaction, `Try again <t:${Math.ceil(new Date(latest.cooldown_until).getTime() / 1000)}:R>.`);
        }
        await this.logVerification(guild, {
            action: 'verification_started', status: 'pending', method,
            user: member.user, userId: member.id, channelId: interaction.channelId || null,
            reason: 'Member used the current verification panel'
        });
        if (method === 'button') {
            await this.createSession(guild.id, member.id, method, this.calculateRiskScore(member));
            await this.completeVerification(guild.id, member.id, method, null, interaction);
            return this.sendSuccessReply(interaction, config);
        }
        if (method === 'code') return this.startCodeChallenge(interaction, member, config, useChannelFallback);
        if (method === 'staff') return this.startStaffRequest(interaction, member, config);
        if (method === 'rules') return this.startRulesChallenge(interaction, member, config);
        if (method === 'web') return this.startWebChallenge(interaction, member, useChannelFallback);
        return this.safeReply(interaction, 'This verification method is unavailable. Please contact staff.');
    }

    async startCodeChallenge(interaction, member, config, useChannelFallback = false) {
        let session = await this.getPendingSession(member.guild.id, member.id);
        if (!session || session.method !== 'code' || new Date(session.expires_at).getTime() <= Date.now()) {
            const created = await this.createSession(member.guild.id, member.id, 'code', this.calculateRiskScore(member));
            session = await this.getPendingSession(member.guild.id, member.id);
            const sent = useChannelFallback ? false : await member.send({
                embeds: [new EmbedBuilder().setColor(0x4f7dd9).setTitle('Your verification code')
                    .setDescription(`Enter **${created.code}** in the verification form for **${member.guild.name}**.\n\nThis code expires soon and can only be used once.`)]
            }).then(() => true).catch(() => false);
            if (!sent) {
                const fallbackChannel = interaction.channel;
                const fallbackMessage = fallbackChannel?.id === config.verification_channel_id && fallbackChannel.isTextBased?.()
                    ? await fallbackChannel.send({ content: `${member}, your temporary verification code is **${created.code}**. It will be deleted in 60 seconds.` }).catch(() => null)
                    : null;
                if (!fallbackMessage) {
                    await this.setSessionStatus(session, 'failed');
                    await this.logVerification(member.guild, { action: 'verification_failed', status: 'failed', method: 'code', user: member.user, userId: member.id, reason: 'Could not deliver verification code by DM or configured verification channel' });
                    return this.safeReply(interaction, 'I could not deliver your code. Enable server DMs, then try again.');
                }
                const deleteTimer = setTimeout(() => fallbackMessage.delete().catch(() => {}), 60000);
                deleteTimer.unref?.();
                await this.logVerification(member.guild, { action: 'verification_code_channel_fallback', status: 'delivered', method: 'code', user: member.user, userId: member.id, channelId: fallbackChannel.id, reason: 'DM delivery unavailable; temporary code posted for 60 seconds' });
            }
            await this.bot.database.run('UPDATE verification_sessions SET challenge_sent_at = CURRENT_TIMESTAMP WHERE id = ?', [session.id]);
        }

        const modal = new ModalBuilder().setCustomId(`darklock_verify_code_${member.guild.id}_${session.id}`).setTitle('Enter verification code');
        const input = new TextInputBuilder().setCustomId('verification_code').setLabel('Code from your DarkLock DM')
            .setStyle(TextInputStyle.Short).setRequired(true).setMinLength(6).setMaxLength(6).setPlaceholder('ABC234');
        modal.addComponents(new ActionRowBuilder().addComponents(input));
        return interaction.showModal(modal);
    }

    async startRulesChallenge(interaction, member, config) {
        await this.createSession(member.guild.id, member.id, 'rules', this.calculateRiskScore(member));
        const session = await this.getPendingSession(member.guild.id, member.id);
        const embed = new EmbedBuilder().setColor(0x4f7dd9).setTitle('Review the rules').setDescription(config.verification_rules_text);
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`darklock_verify_rules_accept_${member.guild.id}_${session.id}`).setLabel('I agree').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`darklock_verify_rules_cancel_${member.guild.id}_${session.id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );
        return this.safeReply(interaction, { embeds: [embed], components: [row] });
    }

    async handleRulesAction(interaction) {
        const parts = interaction.customId.split('_');
        if (parts[0] !== 'darklock' || parts[1] !== 'verify' || parts[2] !== 'rules') {
            return this.safeReply(interaction, 'This legacy verification control has expired. Use the current verification panel.');
        }
        const action = parts[3];
        const guildId = parts[4];
        const expectedSessionId = parts[5];
        if (!['accept', 'cancel'].includes(action)) return this.safeReply(interaction, 'This verification control is invalid.');
        if (guildId !== interaction.guild?.id) return this.safeReply(interaction, 'This verification request is no longer valid.');
        const config = await this.getConfig(guildId, true);
        if (!config.verification_enabled || config.verification_method !== 'rules') return this.safeReply(interaction, 'This verification panel is no longer active.');
        const session = await this.getPendingSession(guildId, interaction.user.id);
        if (!session || session.method !== 'rules' || String(session.id) !== expectedSessionId) return this.safeReply(interaction, 'Your verification request expired. Start again from the panel.');
        if (action === 'cancel') {
            await this.setSessionStatus(session, 'failed');
            await this.logVerification(interaction.guild, {
                action: 'verification_failed', status: 'cancelled', method: 'rules',
                user: interaction.user, userId: interaction.user.id,
                channelId: interaction.channelId || null, reason: 'Member cancelled rules acceptance'
            });
            return interaction.update({ content: 'Verification was cancelled.', embeds: [], components: [] });
        }
        await this.completeVerification(guildId, interaction.user.id, 'rules', null, interaction);
        const reply = await interaction.update({ content: "You're verified. Welcome in.", embeds: [], components: [] });
        if (config.verification_delete_response_after_success && typeof interaction.deleteReply === 'function') {
            const timer = setTimeout(() => interaction.deleteReply().catch(() => {}), 5000);
            timer.unref?.();
        }
        return reply;
    }

    async startStaffRequest(interaction, member, config) {
        let session = await this.getPendingSession(member.guild.id, member.id);
        if (!session || session.method !== 'staff') {
            await this.createSession(member.guild.id, member.id, 'staff', this.calculateRiskScore(member));
            session = await this.getPendingSession(member.guild.id, member.id);
        }
        if (session.request_message_id) return this.safeReply(interaction, 'Your verification request is already waiting for staff review.');
        await this.bot.database.run("UPDATE verification_sessions SET status = 'awaiting_approval', updated_at = CURRENT_TIMESTAMP WHERE id = ?", [session.id]);
        const sent = await this.notifyStaff(member, session, config);
        if (!sent) return this.safeReply(interaction, 'The staff review channel is unavailable. Please contact server staff.');
        return this.safeReply(interaction, 'Your verification request was sent to staff. You will be notified when it is reviewed.');
    }

    async notifyStaff(member, session, config) {
        if (config.verification_method !== 'staff') return false;
        const channel = member.guild.channels.cache.get(config.verification_staff_channel_id);
        if (!channel?.isTextBased?.()) return false;
        const accountAgeDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400000);
        const embed = new EmbedBuilder().setColor(session.risk_score >= 60 ? 0xd97706 : 0x4f7dd9)
            .setTitle('Verification review')
            .setDescription(`${member} requested access to the server.`)
            .addFields(
                { name: 'User', value: `${member.user.username}\n\`${member.id}\``, inline: true },
                { name: 'Account age', value: `${accountAgeDays} day(s)`, inline: true },
                { name: 'Joined', value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`, inline: true },
                { name: 'Method', value: 'Staff approval', inline: true },
                { name: 'Risk summary', value: `Heuristic score: ${session.risk_score || 0}/100`, inline: false }
            ).setThumbnail(member.user.displayAvatarURL()).setTimestamp();
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`darklock_verify_staff_approve_${member.id}_${session.id}`).setLabel('Approve').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(`darklock_verify_staff_deny_${member.id}_${session.id}`).setLabel('Deny').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setLabel('Open profile').setStyle(ButtonStyle.Link).setURL(`https://discord.com/users/${member.id}`)
        );
        const message = await channel.send({ embeds: [embed], components: [row] }).catch(() => null);
        if (!message) {
            await this.logVerification(member.guild, {
                action: 'verification_failed', status: 'delivery_error', method: 'staff',
                user: member.user, userId: member.id, channelId: channel.id,
                reason: 'Could not create the staff approval card'
            });
            return false;
        }
        await this.bot.database.run(
            'UPDATE verification_sessions SET request_message_id = ?, request_channel_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [message.id, channel.id, session.id]
        );
        await this.logVerification(member.guild, { action: 'verification_staff_approval_requested', status: 'awaiting_approval', method: 'staff', user: member.user, userId: member.id, channelId: channel.id });
        return true;
    }

    hasStaffPermission(interaction, config) {
        if (interaction.member.permissions.has(PermissionFlagsBits.Administrator) ||
            interaction.member.permissions.has(PermissionFlagsBits.ManageGuild) ||
            interaction.member.permissions.has(PermissionFlagsBits.ModerateMembers)) return true;
        return !!config.verification_staff_role_id && interaction.member.roles.cache.has(config.verification_staff_role_id);
    }

    async handleStaffButton(interaction) {
        const parts = interaction.customId.split('_');
        if (parts[0] !== 'darklock' || parts[1] !== 'verify' || parts[2] !== 'staff' ||
            !['approve', 'deny'].includes(parts[3])) {
            return this.safeReply(interaction, 'This legacy staff approval control has expired. Review the current request instead.');
        }
        return this.handleStaffApproval(interaction, parts[4], parts[3] === 'approve', parts[5]);
    }

    async handleStaffApproval(interaction, targetId, approve, expectedSessionId = null) {
        const config = await this.getConfig(interaction.guild.id, true);
        if (!config.verification_enabled || config.verification_method !== 'staff') {
            return this.safeReply(interaction, 'Staff approval verification is no longer active.');
        }
        if (!this.hasStaffPermission(interaction, config)) return this.safeReply(interaction, 'You do not have permission to review verification requests.');
        const session = await this.getPendingSession(interaction.guild.id, targetId);
        if (!session || session.method !== 'staff') return this.safeReply(interaction, 'This verification request is no longer active.');
        if (interaction.isButton?.() && (!expectedSessionId || String(session.id) !== String(expectedSessionId))) {
            return this.safeReply(interaction, 'This staff approval control has expired. Review the current request instead.');
        }
        const member = await interaction.guild.members.fetch(targetId).catch(() => null);
        if (!member) {
            await this.setSessionStatus(session, 'expired', interaction.user.id);
            return this.safeReply(interaction, 'The member is no longer in this server.');
        }
        if (!interaction.deferred && !interaction.replied) {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        }
        if (approve) {
            await this.completeVerification(interaction.guild.id, targetId, 'staff', interaction.user.id, interaction);
            await this.logVerification(interaction.guild, {
                action: 'verification_approved_by_staff', status: 'approved', method: 'staff',
                user: member.user, userId: member.id, staffId: interaction.user.id
            });
            await this.postStaffDecision(interaction.guild, config, member, interaction.user, true);
            if (interaction.message?.edit) await interaction.message.edit({ components: [] }).catch(() => {});
            return interaction.editReply(`Approved ${member.user.username}.`);
        }

        await this.setSessionStatus(session, 'denied', interaction.user.id);
        let appliedAction = 'none';
        if (config.verification_deny_action === 'kick' && member.kickable) {
            await member.kick(`Verification denied by ${interaction.user.username}`);
            appliedAction = 'kick';
        }
        if (config.verification_deny_action === 'timeout' && member.moderatable) {
            await member.timeout(10 * 60000, `Verification denied by ${interaction.user.username}`);
            appliedAction = 'timeout';
        }
        if (config.verification_dm_result) await member.send('Verification was denied. Contact server staff if you believe this was a mistake.').catch(() => {});
        await this.logVerification(interaction.guild, { action: 'verification_denied', status: 'denied', method: 'staff', user: member.user, userId: member.id, staffId: interaction.user.id, reason: `Configured action: ${config.verification_deny_action}; applied: ${appliedAction}` });
        await this.postStaffDecision(interaction.guild, config, member, interaction.user, false, appliedAction);
        if (appliedAction !== 'none') {
            await this.logVerification(interaction.guild, {
                action: appliedAction === 'kick' ? 'verification_user_kicked' : 'verification_user_timed_out',
                status: 'applied', method: 'staff', user: member.user, userId: member.id,
                staffId: interaction.user.id, reason: 'Applied after staff denial'
            });
        }
        if (interaction.message?.edit) await interaction.message.edit({ components: [] }).catch(() => {});
        return interaction.editReply(`Denied ${member.user.username}.`);
    }

    async postStaffDecision(guild, config, member, staffUser, approved, appliedAction = 'none') {
        const channel = guild.channels.cache.get(config.verification_staff_channel_id);
        if (!channel?.isTextBased?.()) return false;
        const outcome = approved ? 'Approved' : 'Denied';
        const embed = new EmbedBuilder()
            .setColor(approved ? 0x3fa66b : 0xd94f4f)
            .setTitle(`Verification ${outcome}`)
            .setDescription(`${member} was **${outcome.toLowerCase()}** by ${staffUser}.`)
            .addFields(
                { name: 'Member', value: `${member.user.username}\n\`${member.id}\``, inline: true },
                { name: 'Reviewed by', value: `${staffUser.username}\n\`${staffUser.id}\``, inline: true },
                { name: 'Action', value: approved ? 'Verified' : appliedAction === 'none' ? 'No additional action' : appliedAction, inline: true }
            )
            .setTimestamp();
        return channel.send({ embeds: [embed] }).then(() => true).catch(() => false);
    }

    async startWebChallenge(interaction, member, useChannelFallback = false) {
        let session = await this.getPendingSession(member.guild.id, member.id);
        if (!session || session.method !== 'web') {
            await this.createSession(member.guild.id, member.id, 'web', this.calculateRiskScore(member));
            session = await this.getPendingSession(member.guild.id, member.id);
        }
        const url = this.buildWebVerifyUrl(session.token);
        if (!useChannelFallback) {
            const sent = await member.send({
                embeds: [new EmbedBuilder().setColor(0x4f7dd9).setTitle('Continue your verification')
                    .setDescription(`Open your personal verification link for **${member.guild.name}**: ${url}`)]
            }).then(() => true).catch(() => false);
            if (sent) return this.safeReply(interaction, 'A private verification link was sent to your DMs.');
            return this.safeReply(interaction, 'I could not send a DM. Use **Verify here** on the verification panel instead.');
        }
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setLabel('Open secure verification').setStyle(ButtonStyle.Link).setURL(url)
        );
        return this.safeReply(interaction, { content: 'Continue in the secure DarkLock verification page.', components: [row] });
    }

    async handleCodeModalSubmit(interaction) {
        const parts = interaction.customId.split('_');
        if (parts[0] !== 'darklock' || parts[1] !== 'verify' || parts[2] !== 'code') {
            return this.safeReply(interaction, 'This legacy verification form has expired. Use the current verification panel.');
        }
        const guildId = parts[3];
        const expectedSessionId = parts[4];
        if (!/^\d{17,20}$/.test(guildId)) return this.safeReply(interaction, 'This verification request is invalid.');
        const config = await this.getConfig(guildId, true);
        if (!config.verification_enabled || config.verification_method !== 'code') return this.safeReply(interaction, 'This code challenge is no longer active.');
        const session = await this.getPendingSession(guildId, interaction.user.id);
        if (!session || session.method !== 'code' || String(session.id) !== expectedSessionId) return this.safeReply(interaction, 'Your code expired. Start again from the verification panel.');
        if (session.expires_at && new Date(session.expires_at).getTime() <= Date.now()) {
            await this.setSessionStatus(session, 'expired');
            await this.logVerification(this.bot.client.guilds.cache.get(guildId), {
                action: 'verification_code_expired', status: 'expired', method: 'code',
                user: interaction.user, userId: interaction.user.id, reason: 'Code challenge expired before submission'
            });
            return this.safeReply(interaction, 'Your code expired. Start again from the verification panel.');
        }
        if (session.cooldown_until && new Date(session.cooldown_until).getTime() > Date.now()) {
            return this.safeReply(interaction, `Try again <t:${Math.ceil(new Date(session.cooldown_until).getTime() / 1000)}:R>.`);
        }
        const submitted = interaction.fields.getTextInputValue('verification_code');
        if (!crypto.timingSafeEqual(Buffer.from(this.hashCode(submitted)), Buffer.from(String(session.code_hash || '').padEnd(64, '0').slice(0, 64)))) {
            const attempts = Number(session.attempts || 0) + 1;
            const failed = attempts >= config.verification_max_attempts;
            const cooldownUntil = new Date(Date.now() + config.verification_cooldown * 1000).toISOString();
            await this.bot.database.run(
                `UPDATE verification_sessions SET attempts = ?, cooldown_until = ?, status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
                [attempts, cooldownUntil, failed ? 'failed' : 'pending', session.id]
            );
            await this.logVerification(this.bot.client.guilds.cache.get(guildId), {
                action: failed ? 'verification_max_attempts_reached' : 'verification_cooldown_triggered', status: failed ? 'failed' : 'pending',
                method: 'code', user: interaction.user, userId: interaction.user.id,
                reason: failed ? 'Maximum failed attempts reached' : `Attempt ${attempts} of ${config.verification_max_attempts}`
            });
            if (failed) {
                const guild = this.bot.client.guilds.cache.get(guildId);
                await this.logVerification(guild, {
                    action: 'verification_failed', status: 'failed', method: 'code',
                    user: interaction.user, userId: interaction.user.id,
                    reason: 'Maximum failed attempts reached'
                });
                const member = await guild?.members.fetch(interaction.user.id).catch(() => null);
                if (config.verification_dm_result && member) {
                    await member.send('Verification failed. Try again after the cooldown or contact server staff.').catch(() => {});
                }
                return this.safeReply(interaction, 'Verification failed. Contact staff or wait for the server policy to allow another attempt.');
            }
            return this.safeReply(interaction, `That code was not correct. ${config.verification_max_attempts - attempts} attempt(s) remain.`);
        }
        await this.completeVerification(guildId, interaction.user.id, 'code', null, interaction);
        return this.sendSuccessReply(interaction, config);
    }

    async completeVerification(guildId, userId, method, completedBy = null, interaction = null) {
        const guild = this.bot.client.guilds.cache.get(guildId);
        if (!guild) throw new Error('Server is unavailable.');
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) throw new Error('Member is no longer in the server.');
        const config = await this.getConfig(guildId, true);
        const session = await this.getPendingSession(guildId, userId);
        if (!session && !(config.verified_role_id && member.roles.cache.has(config.verified_role_id))) throw new Error('No active verification challenge.');
        if (!session && config.verified_role_id && member.roles.cache.has(config.verified_role_id)) {
            return { verified: true, alreadyVerified: true, removedUnverified: false };
        }
        const problem = this.roleProblem(guild, config.verified_role_id, 'Verified role', true);
        if (problem) throw new Error(problem);

        const alreadyVerified = member.roles.cache.has(config.verified_role_id);
        if (!alreadyVerified) await member.roles.add(config.verified_role_id, `Verified via ${method}`);
        let removedUnverified = false;
        if (config.unverified_role_id && member.roles.cache.has(config.unverified_role_id)) {
            const unverifiedProblem = this.roleProblem(guild, config.unverified_role_id, 'Unverified role', false);
            if (!unverifiedProblem) {
                await member.roles.remove(config.unverified_role_id, `Verified via ${method}`);
                removedUnverified = true;
            }
        }
        if (session) await this.setSessionStatus(session, 'verified', completedBy || userId);
        await this.bot.database.run(
            `UPDATE verification_queue SET status = 'completed', completed_at = CURRENT_TIMESTAMP
             WHERE guild_id = ? AND user_id = ? AND status = 'pending'`,
            [guildId, userId]
        ).catch(() => {});
        await this.logVerification(guild, {
            action: 'verification_completed', title: 'Member verified', status: 'verified', method,
            user: member.user, userId, staffId: completedBy,
            channelId: interaction?.channelId || null,
            reason: `Verified role granted${removedUnverified ? '; unverified role removed' : ''}`
        });
        await this.logVerification(guild, {
            action: 'verification_roles_changed', title: 'Verification roles updated', status: 'updated', method,
            user: member.user, userId, staffId: completedBy,
            channelId: interaction?.channelId || null,
            reason: `Granted ${config.verified_role_id}${removedUnverified ? `; removed ${config.unverified_role_id}` : ''}`
        });
        if (config.verification_dm_result) await member.send("You're verified. Welcome in.").catch(() => {});
        await this.sendWelcomeMessage(member, config);
        return { verified: true, alreadyVerified, removedUnverified };
    }

    async sendWelcomeMessage(member, config) {
        const channelId = config.verified_welcome_channel_id || config.welcome_channel;
        if (!channelId || !config.verified_welcome_message) return;
        const channel = member.guild.channels.cache.get(channelId);
        if (!channel?.isTextBased?.()) return;
        const content = String(config.verified_welcome_message)
            .replace(/{user}/g, member.toString()).replace(/{username}/g, member.user.username)
            .replace(/{server}/g, member.guild.name).replace(/{memberCount}/g, String(member.guild.memberCount));
        await channel.send({ content }).catch(() => {});
    }

    async resetUser(guildId, userId, actorId) {
        const guild = this.bot.client.guilds.cache.get(guildId);
        await this.setPendingSessionsStatus(guildId, userId, 'expired', actorId);
        await this.bot.database.run('DELETE FROM verification_sessions WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
        const member = await guild?.members.fetch(userId).catch(() => null);
        const config = guild ? await this.getConfig(guildId, true) : null;
        if (member && config) {
            if (config.verified_role_id && member.roles.cache.has(config.verified_role_id)) await member.roles.remove(config.verified_role_id, 'Verification reset');
            await this.assignUnverifiedRole(member, config);
        }
        if (guild) await this.logVerification(guild, { action: 'verification_reset', status: 'reset', method: config?.verification_method, userId, staffId: actorId });
    }

    async cleanupExpired() {
        const sessions = await this.bot.database.all(
            `SELECT * FROM verification_sessions WHERE status IN ('pending', 'awaiting_approval')
             AND expires_at IS NOT NULL AND expires_at <= CURRENT_TIMESTAMP`
        );
        for (const session of sessions || []) {
            const guild = this.bot.client.guilds.cache.get(session.guild_id);
            await this.setSessionStatus(session, 'expired');
            if (!guild) continue;
            if (session.request_channel_id && session.request_message_id) {
                const requestChannel = guild.channels.cache.get(session.request_channel_id);
                const requestMessage = requestChannel?.messages?.fetch
                    ? await requestChannel.messages.fetch(session.request_message_id).catch(() => null)
                    : null;
                if (requestMessage?.edit) await requestMessage.edit({ components: [] }).catch(() => {});
            }
            const config = await this.getConfig(guild.id);
            const member = await guild.members.fetch(session.user_id).catch(() => null);
            if (session.method === 'code') {
                await this.logVerification(guild, {
                    action: 'verification_code_expired', status: 'expired', method: 'code',
                    user: member?.user, userId: session.user_id,
                    reason: 'Code challenge reached its expiry time'
                });
            }
            if (member && config.verification_dm_result) {
                await member.send('Your verification request expired. Contact server staff if you still need access.').catch(() => {});
            }
            let appliedAction = 'none';
            if (member && config.verification_timeout_action === 'kick' && member.kickable) {
                await member.kick('Verification expired');
                appliedAction = 'kick';
            } else if (member && config.verification_timeout_action === 'timeout' && member.moderatable) {
                await member.timeout(10 * 60000, 'Verification expired');
                appliedAction = 'timeout';
            }
            const timeoutEvent = appliedAction === 'kick'
                ? 'verification_user_kicked'
                : appliedAction === 'timeout'
                    ? 'verification_user_timed_out'
                    : 'verification_expired';
            await this.logVerification(guild, {
                action: timeoutEvent,
                status: 'expired', method: session.method === 'intake' ? config.verification_method : session.method, userId: session.user_id,
                reason: `Configured timeout action: ${config.verification_timeout_action}; applied: ${appliedAction}`
            });
        }
        return sessions?.length || 0;
    }

    async handleEmojiVerify(interaction) {
        return this.safeReply(interaction, 'This legacy verification challenge is no longer supported. Use the current verification panel.');
    }

    async handleSequenceVerify(interaction) {
        return this.safeReply(interaction, 'This legacy verification challenge is no longer supported. Use the current verification panel.');
    }
}

VerificationService.SUPPORTED_METHODS = SUPPORTED_METHODS;
module.exports = VerificationService;
