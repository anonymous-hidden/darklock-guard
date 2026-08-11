'use strict';

const {
    AuditLogEvent,
    EmbedBuilder,
    PermissionFlagsBits
} = require('discord.js');
const {
    isSensitiveLogKey,
    sanitizeForLog,
    sanitizeLogString
} = require('../security/LogSanitizer');

const CATEGORIES = Object.freeze({
    moderation: { enabled: 'log_moderation_enabled', channel: 'log_channel_moderation', color: '#e85d3f', footer: 'DarkLock Moderation' },
    security: { enabled: 'log_security_enabled', channel: 'log_channel_security', color: '#e0a11b', footer: 'DarkLock Security' },
    audit: { enabled: 'log_audit_enabled', channel: 'log_channel_audit', color: '#4f7dd9', footer: 'DarkLock Server Audit' },
    member: { enabled: 'log_member_enabled', channel: 'log_channel_member', color: '#3fa66b', footer: 'DarkLock Members' },
    message: { enabled: 'log_message_enabled', channel: 'log_channel_message', color: '#875fc7', footer: 'DarkLock Messages' },
    ticket: { enabled: 'log_ticket_enabled', channel: 'log_channel_ticket', color: '#5865c7', footer: 'DarkLock Tickets' },
    dashboard: { enabled: 'log_dashboard_enabled', channel: 'log_channel_dashboard', color: '#199eb3', footer: 'DarkLock Dashboard' },
    invite: { enabled: 'log_invite_enabled', channel: 'log_channel_invite', color: '#4f7dd9', footer: 'DarkLock Invites' },
    webhook: { enabled: 'log_webhook_enabled', channel: 'log_channel_webhook', color: '#d0782d', footer: 'DarkLock Webhooks' },
    voice: { enabled: 'log_voice_enabled', channel: 'log_channel_voice', color: '#6b7280', footer: 'DarkLock Voice' }
});

const MODERATION_EVENTS = new Set([
    'ban', 'unban', 'kick', 'timeout', 'timeout_removed', 'warn', 'warning',
    'strike', 'quarantine', 'unquarantine', 'purge', 'slowmode', 'lock',
    'unlock', 'lockdown', 'unlockdown', 'mod_note_added', 'mod_note_removed',
    'appeal_created', 'appeal_accepted', 'appeal_denied', 'case_created',
    'case_edited', 'case_deleted'
]);

const SENSITIVE_KEY = /(token|secret|password|credential|api[_-]?key|authorization|cookie|notification_settings)/i;

class DiscordLogger {
    constructor(bot) {
        this.bot = bot;
        this.db = bot.database;
        this._configCache = new Map();
        this._queues = new Map();
        this._burst = new Map();
        this._duplicates = new Map();
        this._channelWarnings = new Map();
        this._messageRemovalContexts = new Map();
        this._dashboardBatches = new Map();
        this._dashboardSuppressions = new Map();
        this.CACHE_TTL = 30 * 1000;
        this.BURST_WINDOW_MS = 60 * 1000;
        this.BURST_LIMITS = {
            moderation: 20,
            security: 15,
            audit: 12,
            member: 15,
            message: 8,
            ticket: 15,
            dashboard: 12,
            invite: 8,
            webhook: 8,
            voice: 5
        };
    }

    _parseJson(value) {
        if (!value) return {};
        if (typeof value === 'object') return value;
        try { return JSON.parse(value); } catch { return {}; }
    }

    _hasOwn(obj, key) {
        return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
    }

    _bool(value, fallback = false) {
        if (value === undefined || value === null) return fallback;
        if (typeof value === 'string') return !['0', 'false', 'off', 'no', ''].includes(value.toLowerCase());
        return !!value;
    }

    async _getGuildSettings(guildId, forceRefresh = false) {
        const key = String(guildId);
        const cached = this._configCache.get(key);
        if (!forceRefresh && cached && Date.now() < cached.expire) return cached;

        let config = {};
        try {
            config = this.bot.configService
                ? await this.bot.configService.get(key, forceRefresh)
                : await this.db.getGuildConfig(key);
        } catch (_) {
            config = await this.db.getGuildConfig(key).catch(() => ({}));
        }

        const custom = await this.db.get(
            'SELECT * FROM guild_customization WHERE guild_id = ?', [key]
        ).catch(() => null) || {};
        const raw = this._parseJson(config?.notification_settings);

        const first = (...values) => values.find(value => value !== undefined && value !== null && value !== '');
        const anyConfiguredChannel = !!first(
            raw.log_channel_default,
            raw.log_channel_moderation,
            raw.log_channel_security,
            config.log_channel_id,
            config.logs_channel_id,
            config.mod_log_channel,
            config.alert_channel
        );

        const normalized = {
            ...raw,
            logging_enabled: this._hasOwn(raw, 'logging_enabled')
                ? this._bool(raw.logging_enabled)
                : anyConfiguredChannel,
            logging_style: ['compact', 'standard', 'detailed'].includes(raw.logging_style)
                ? raw.logging_style
                : (this._bool(custom.log_compact || raw.log_compact) ? 'compact' : 'standard'),
            log_message_content_enabled: this._hasOwn(raw, 'log_message_content_enabled')
                ? this._bool(raw.log_message_content_enabled)
                : this._bool(raw.log_show_content, false),
            log_moderation_enabled: this._hasOwn(raw, 'log_moderation_enabled')
                ? this._bool(raw.log_moderation_enabled)
                : this._bool(custom.mod_logging, true),
            log_security_enabled: this._hasOwn(raw, 'log_security_enabled')
                ? this._bool(raw.log_security_enabled)
                : this._bool(raw.notify_security_alerts, true),
            log_audit_enabled: this._hasOwn(raw, 'log_audit_enabled')
                ? this._bool(raw.log_audit_enabled)
                : this._bool(custom.log_roles || custom.log_channels, false),
            log_member_enabled: this._hasOwn(raw, 'log_member_enabled')
                ? this._bool(raw.log_member_enabled)
                : this._bool(custom.log_members, true),
            log_message_enabled: this._hasOwn(raw, 'log_message_enabled')
                ? this._bool(raw.log_message_enabled)
                : this._bool(custom.log_edits || custom.log_deletes, false),
            log_ticket_enabled: this._hasOwn(raw, 'log_ticket_enabled')
                ? this._bool(raw.log_ticket_enabled)
                : this._bool(raw.notify_new_tickets, true),
            log_dashboard_enabled: this._hasOwn(raw, 'log_dashboard_enabled')
                ? this._bool(raw.log_dashboard_enabled)
                : this._bool(raw.notify_settings_changes, true),
            log_invite_enabled: this._hasOwn(raw, 'log_invite_enabled')
                ? this._bool(raw.log_invite_enabled)
                : this._bool(raw.granular_events?.invite_create || raw.granular_events?.invite_delete, false),
            log_webhook_enabled: this._hasOwn(raw, 'log_webhook_enabled')
                ? this._bool(raw.log_webhook_enabled)
                : this._bool(raw.granular_events?.webhook_update, false),
            log_voice_enabled: this._hasOwn(raw, 'log_voice_enabled')
                ? this._bool(raw.log_voice_enabled)
                : this._bool(raw.granular_events?.voice, false),
            log_channel_default: first(raw.log_channel_default, config.log_channel_id, config.logs_channel_id),
            log_channel_moderation: first(raw.log_channel_moderation, config.mod_log_channel),
            log_channel_security: first(raw.log_channel_security, raw.automod_log_channel, config.alert_channel),
            log_channel_audit: first(raw.log_channel_audit, raw.server_changes_channel),
            log_channel_member: first(raw.log_channel_member, raw.join_leave_channel),
            log_channel_message: first(raw.log_channel_message, raw.message_log_channel),
            log_channel_ticket: first(raw.log_channel_ticket, config.ticket_log_channel),
            log_channel_dashboard: first(raw.log_channel_dashboard),
            log_channel_invite: first(raw.log_channel_invite),
            log_channel_webhook: first(raw.log_channel_webhook),
            log_channel_voice: first(raw.log_channel_voice),
            granular_events: raw.granular_events && typeof raw.granular_events === 'object'
                ? raw.granular_events
                : {}
        };

        const result = { config: config || {}, custom, notif: normalized, expire: Date.now() + this.CACHE_TTL };
        this._configCache.set(key, result);
        return result;
    }

    async getSettings(guildId, forceRefresh = false) {
        return (await this._getGuildSettings(guildId, forceRefresh)).notif;
    }

    _eventEnabled(settings, category, eventKey) {
        const meta = CATEGORIES[category];
        if (!meta || !settings.logging_enabled || !settings[meta.enabled]) return false;
        if (eventKey && this._hasOwn(settings.granular_events, eventKey)) {
            return this._bool(settings.granular_events[eventKey]);
        }
        return true;
    }

    async _resolveChannel(guild, category, settings) {
        const meta = CATEGORIES[category];
        if (!meta) return null;

        const ids = [settings[meta.channel], settings.log_channel_default]
            .filter(Boolean)
            .map(String)
            .filter((id, index, list) => list.indexOf(id) === index);

        for (const id of ids) {
            let channel = guild.channels.cache.get(id) || null;
            if (!channel && guild.channels.fetch) {
                channel = await guild.channels.fetch(id).catch(() => null);
            }
            if (!channel?.isTextBased?.()) continue;

            const permissions = channel.permissionsFor?.(guild.members.me);
            if (!permissions?.has(PermissionFlagsBits.ViewChannel) ||
                !permissions?.has(PermissionFlagsBits.SendMessages) ||
                !permissions?.has(PermissionFlagsBits.EmbedLinks)) {
                continue;
            }
            return channel;
        }

        const warningKey = `${guild.id}:${category}:${ids.join(',') || 'unset'}`;
        const lastWarning = this._channelWarnings.get(warningKey) || 0;
        if (Date.now() - lastWarning > 10 * 60 * 1000) {
            this._channelWarnings.set(warningKey, Date.now());
            this.bot.logger?.warn?.(
                `[DiscordLogger] No usable ${category} log channel for guild ${guild.id}; ` +
                'the channel is unset, deleted, or missing View Channel/Send Messages/Embed Links.'
            );
        }
        return null;
    }

    _allowBurst(guildId, category) {
        const limit = this.BURST_LIMITS[category] || 10;
        const key = `${guildId}:${category}`;
        const cutoff = Date.now() - this.BURST_WINDOW_MS;
        const recent = (this._burst.get(key) || []).filter(timestamp => timestamp > cutoff);
        if (recent.length >= limit) {
            this._burst.set(key, recent);
            return false;
        }
        recent.push(Date.now());
        this._burst.set(key, recent);
        return true;
    }

    _isDuplicate(key, ttlMs = 5000) {
        if (!key) return false;
        const now = Date.now();
        const previous = this._duplicates.get(key) || 0;
        this._duplicates.set(key, now);
        if (this._duplicates.size > 500) {
            for (const [entry, timestamp] of this._duplicates) {
                if (now - timestamp > 30000) this._duplicates.delete(entry);
            }
        }
        return now - previous < ttlMs;
    }

    _enqueue(key, operation) {
        const previous = this._queues.get(key) || Promise.resolve();
        const next = previous.catch(() => {}).then(operation);
        this._queues.set(key, next);
        next.finally(() => {
            if (this._queues.get(key) === next) this._queues.delete(key);
        }).catch(() => {});
        return next;
    }

    async _send(guild, category, embed, options = {}) {
        if (!guild || !CATEGORIES[category]) return false;
        const settings = options.settings || await this.getSettings(guild.id);
        if (!options.force && !this._eventEnabled(settings, category, options.eventKey)) return false;
        if (!options.force && this._isDuplicate(options.dedupeKey)) return false;
        if (!options.force && !this._allowBurst(guild.id, category)) return false;

        const channel = await this._resolveChannel(guild, category, settings);
        if (!channel) return false;

        return this._enqueue(`${guild.id}:${category}`, async () => {
            try {
                await channel.send({ embeds: [embed] });
                return true;
            } catch (error) {
                this.bot.logger?.warn?.(`[DiscordLogger] Failed to send ${category} log in ${guild.id}: ${error.message}`);
                return false;
            }
        });
    }

    _sanitize(value, maxLength = 1024) {
        if (value === undefined || value === null || value === '') return 'Unknown';
        let text = sanitizeLogString(value)
            .replace(/https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[^\s)]+/gi, '[redacted webhook]')
            .replace(/```/g, "'''")
            .trim();
        if (!text) text = 'Unknown';
        return text.slice(0, maxLength);
    }

    _safeValue(value, maxLength = 1024) {
        if (Array.isArray(value)) return this._sanitize(value.join(', '), maxLength);
        if (value && typeof value === 'object') {
            const parts = [];
            for (const [key, item] of Object.entries(value)) {
                if (this._isSensitiveKey(key) || /content|raw|body|payload/i.test(key)) continue;
                if (item === undefined || item === null || typeof item === 'object') continue;
                parts.push(`${key.replace(/_/g, ' ')}: ${this._sanitize(item, 180)}`);
                if (parts.length >= 8) break;
            }
            return parts.length ? this._sanitize(parts.join('\n'), maxLength) : 'Recorded internally';
        }
        return this._sanitize(value, maxLength);
    }

    _isSensitiveKey(key) {
        const normalized = String(key || '').toLowerCase();
        if (isSensitiveLogKey(normalized) || SENSITIVE_KEY.test(normalized)) return true;
        if (normalized === 'log_channel_webhook') return false;
        return /webhook.*(?:url|token|secret)|^(?:webhook|external_webhook|webhook_primary)$/.test(normalized);
    }

    sanitizeAuditData(value) {
        return sanitizeForLog(value, { maxArrayLength: 20 });
    }

    _dashboardChanges(before, after) {
        const oldData = before && typeof before === 'object' && !Array.isArray(before) ? before : {};
        const newData = after && typeof after === 'object' && !Array.isArray(after) ? after : {};
        const keys = [...new Set([...Object.keys(oldData), ...Object.keys(newData)])];
        return keys
            .filter(key => JSON.stringify(oldData[key]) !== JSON.stringify(newData[key]))
            .map(key => ({
                key,
                before: this._isSensitiveKey(key) ? '[redacted]' : oldData[key],
                after: this._isSensitiveKey(key) ? '[redacted]' : newData[key]
            }));
    }

    _user(userOrId) {
        if (!userOrId) return 'Unknown';
        const id = userOrId.id || userOrId.user?.id || (typeof userOrId === 'string' ? userOrId : null);
        const name = userOrId.username || userOrId.user?.username || userOrId.displayName || null;
        const mentionable = /^\d{16,20}$/.test(String(id || ''));
        if (mentionable && name) return `${this._sanitize(name, 80)} (<@${id}>)\n\`${id}\``;
        if (mentionable) return `<@${id}>\n\`${id}\``;
        if (id && name) return `${this._sanitize(name, 80)}\n\`${this._sanitize(id, 80)}\``;
        if (id) return `\`${this._sanitize(id, 120)}\``;
        return this._sanitize(userOrId, 256);
    }

    _channel(channelOrId) {
        if (!channelOrId) return 'Unknown';
        const id = channelOrId.id || (typeof channelOrId === 'string' ? channelOrId : null);
        return id ? `<#${id}>\n\`${id}\`` : this._sanitize(channelOrId, 256);
    }

    _field(name, value, inline = false) {
        return { name: this._sanitize(name, 256), value: this._safeValue(value, 1024), inline };
    }

    _buildEmbed(category, data, settings) {
        const meta = CATEGORIES[category];
        const timestamp = Number(data.timestamp) || Date.now();
        const style = settings.logging_style || 'standard';
        const embed = new EmbedBuilder()
            .setColor(data.color || meta.color)
            .setTitle(this._sanitize(data.title || 'Activity Logged', 256))
            .setFooter({ text: data.footer || meta.footer })
            .setTimestamp(timestamp);

        if (data.description && style !== 'compact') {
            embed.setDescription(this._sanitize(data.description, 2048));
        }

        const fields = (data.fields || [])
            .filter(field => field && field.value !== undefined && field.value !== null && field.value !== '')
            .map(field => this._field(field.name, field.value, !!field.inline));

        if (style !== 'compact' && !fields.some(field => field.name === 'Time')) {
            fields.push(this._field('Time', `<t:${Math.floor(timestamp / 1000)}:F>`, true));
        }
        if (fields.length) embed.addFields(fields.slice(0, 25));

        if (data.user?.displayAvatarURL && style === 'detailed') {
            embed.setThumbnail(data.user.displayAvatarURL({ dynamic: true }));
        }
        return embed;
    }

    _titleFromAction(action, fallback = 'Activity Logged') {
        const normalized = String(action || '').trim().replace(/[_-]+/g, ' ');
        if (!normalized) return fallback;
        return normalized.replace(/\b\w/g, char => char.toUpperCase());
    }

    async _executor(guild, type, targetId) {
        if (!type || !guild.members.me?.permissions?.has(PermissionFlagsBits.ViewAuditLog)) return null;
        try {
            const logs = await guild.fetchAuditLogs({ type, limit: 6 });
            const entry = logs.entries.find(candidate => {
                const recent = Date.now() - candidate.createdTimestamp < 15000;
                return recent && (!targetId || String(candidate.target?.id) === String(targetId));
            });
            return entry ? {
                user: entry.executor,
                reason: entry.reason,
                action: entry.action,
                createdTimestamp: entry.createdTimestamp
            } : null;
        } catch {
            return null;
        }
    }

    async logModeration(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const action = String(data.action || 'moderation_action').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            { name: 'Action', value: this._titleFromAction(action), inline: true },
            { name: 'Target', value: this._user(data.target || data.targetId), inline: true },
            { name: 'Moderator', value: data.moderator ? this._user(data.moderator) : (data.moderatorId ? this._user(data.moderatorId) : 'Automatic'), inline: true },
            { name: 'Reason', value: data.reason || 'No reason provided' },
            data.duration ? { name: 'Duration', value: data.duration, inline: true } : null,
            data.caseId ? { name: 'Case ID', value: `#${String(data.caseId).replace(/^#/, '')}`, inline: true } : null,
            data.channel ? { name: 'Channel', value: this._channel(data.channel), inline: true } : null,
            data.details ? { name: 'Details', value: data.details } : null
        ];
        const embed = this._buildEmbed('moderation', {
            title: data.title || this._titleFromAction(action, 'Moderation Action'),
            fields,
            user: data.target,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'moderation', embed, {
            settings,
            eventKey: action,
            dedupeKey: `${guild.id}:moderation:${action}:${data.target?.id || data.targetId || 'none'}:${data.caseId || ''}`
        });
    }

    async logSecurity(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || data.type || 'security_alert').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            { name: 'Severity', value: data.severity || 'Medium', inline: true },
            { name: data.actorLabel || 'User', value: this._user(data.user || data.actor || data.userId), inline: true },
            { name: 'Action Taken', value: data.action || data.actionTaken || 'Logged for staff review' },
            data.reason || data.evidence ? { name: 'Reason / Evidence', value: data.reason || data.evidence } : null,
            data.channel ? { name: 'Channel', value: this._channel(data.channel), inline: true } : null,
            data.affected ? { name: 'Affected', value: data.affected, inline: true } : null,
            data.module ? { name: 'Module', value: data.module, inline: true } : null,
            data.incidentId ? { name: 'Incident ID', value: `#${String(data.incidentId).replace(/^#/, '')}`, inline: true } : null,
            data.details ? { name: 'Summary', value: data.details } : null
        ];
        const embed = this._buildEmbed('security', {
            title: data.title || this._titleFromAction(event, 'Security Alert'),
            fields,
            user: data.user || data.actor,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'security', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:security:${event}:${data.user?.id || data.userId || 'none'}:${data.incidentId || ''}`
        });
    }

    async logAudit(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || 'server_update').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            { name: 'Object', value: data.object || data.target || 'Unknown', inline: true },
            data.executor ? { name: 'Executor', value: this._user(data.executor), inline: true } : null,
            data.before !== undefined ? { name: 'Before', value: data.before } : null,
            data.after !== undefined ? { name: 'After', value: data.after } : null,
            data.changes ? { name: 'Changes', value: data.changes } : null,
            data.reason ? { name: 'Reason', value: data.reason } : null
        ];
        const embed = this._buildEmbed('audit', {
            title: data.title || this._titleFromAction(event, 'Server Updated'),
            fields,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'audit', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:audit:${event}:${data.targetId || data.objectId || ''}`
        });
    }

    async logMember(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || 'member_update').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            { name: 'User', value: this._user(data.user || data.userId), inline: true },
            data.accountAge ? { name: 'Account Age', value: data.accountAge, inline: true } : null,
            data.memberType ? { name: 'Account Type', value: data.memberType, inline: true } : null,
            data.invite ? { name: 'Invite Used', value: data.invite, inline: true } : null,
            data.verification ? { name: 'Verification', value: data.verification, inline: true } : null,
            data.risk ? { name: 'Risk Summary', value: data.risk } : null,
            data.changes ? { name: 'Changes', value: data.changes } : null,
            data.executor ? { name: 'Executor', value: this._user(data.executor), inline: true } : null,
            data.memberCount !== undefined ? { name: 'Member Count', value: String(data.memberCount), inline: true } : null
        ];
        const embed = this._buildEmbed('member', {
            title: data.title || this._titleFromAction(event, 'Member Updated'),
            fields,
            user: data.user,
            timestamp: data.timestamp,
            color: data.color
        }, settings);
        return this._send(guild, 'member', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:member:${event}:${data.user?.id || data.userId || ''}:${data.changeKey || ''}`
        });
    }

    async logMessage(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || 'message_event').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            data.author || data.authorId ? { name: 'Author', value: this._user(data.author || data.authorId), inline: true } : null,
            data.channel || data.channelId ? { name: 'Channel', value: this._channel(data.channel || data.channelId), inline: true } : null,
            data.messageId ? { name: 'Message ID', value: `\`${data.messageId}\``, inline: true } : null,
            data.metadata ? { name: 'Metadata', value: data.metadata } : null,
            settings.log_message_content_enabled && data.before ? { name: 'Before', value: data.before } : null,
            settings.log_message_content_enabled && data.after ? { name: 'After', value: data.after } : null,
            settings.log_message_content_enabled && data.preview ? { name: 'Message Preview', value: data.preview } : null,
            !settings.log_message_content_enabled && data.hasContent ? { name: 'Content', value: 'Hidden by the message content setting' } : null,
            data.jumpUrl ? { name: 'Context', value: `[View message](${data.jumpUrl})`, inline: true } : null
        ];
        const embed = this._buildEmbed('message', {
            title: data.title || this._titleFromAction(event, 'Message Activity'),
            fields,
            user: data.author,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'message', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:message:${event}:${data.messageId || data.batchId || ''}`
        });
    }

    async logTicket(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || 'ticket_update').toLowerCase().replace(/[\s-]+/g, '_');
        const fields = [
            { name: 'Ticket ID', value: data.ticketId ? `#${String(data.ticketId).replace(/^#/, '')}` : 'Unknown', inline: true },
            data.user || data.userId ? { name: 'User', value: this._user(data.user || data.userId), inline: true } : null,
            data.staff || data.staffId ? { name: 'Staff Member', value: this._user(data.staff || data.staffId), inline: true } : null,
            data.channel || data.channelId ? { name: 'Channel', value: this._channel(data.channel || data.channelId), inline: true } : null,
            data.status ? { name: 'Status', value: data.status, inline: true } : null,
            data.reason ? { name: 'Reason', value: data.reason } : null,
            data.details ? { name: 'Details', value: data.details } : null
        ];
        const embed = this._buildEmbed('ticket', {
            title: data.title || this._titleFromAction(event, 'Ticket Updated'),
            fields,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'ticket', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:ticket:${event}:${data.ticketId || ''}`
        });
    }

    async logDashboard(guild, data = {}) {
        const settings = await this.getSettings(guild.id);
        const event = String(data.event || 'configuration_changed').toLowerCase().replace(/[\s-]+/g, '_');
        const setting = String(data.setting || data.settingKey || 'Configuration');
        const sensitive = this._isSensitiveKey(setting);
        const changes = this._dashboardChanges(data.before, data.after);
        const visibleChanges = changes.slice(0, 12).map(change => {
            const label = this._titleFromAction(change.key);
            return `**${label}:** ${this._safeValue(change.before, 120)} -> ${this._safeValue(change.after, 120)}`;
        });
        if (changes.length > visibleChanges.length) {
            visibleChanges.push(`...and ${changes.length - visibleChanges.length} more change(s)`);
        }
        const fields = [
            { name: 'Admin', value: this._user(data.admin || data.adminId), inline: true },
            { name: 'Setting', value: this._titleFromAction(setting), inline: true },
            { name: 'Source', value: data.source || 'Dashboard', inline: true },
            visibleChanges.length ? { name: 'Changes', value: visibleChanges.join('\n') } : null,
            !visibleChanges.length ? { name: 'Old Value', value: sensitive ? '[redacted]' : data.before } : null,
            !visibleChanges.length ? { name: 'New Value', value: sensitive ? '[redacted]' : data.after } : null
        ];
        const embed = this._buildEmbed('dashboard', {
            title: data.title || this._titleFromAction(event, 'Configuration Changed'),
            fields,
            timestamp: data.timestamp
        }, settings);
        return this._send(guild, 'dashboard', embed, {
            settings,
            eventKey: event,
            dedupeKey: `${guild.id}:dashboard:${event}:${setting}:${this._safeValue(data.after, 80)}`
        });
    }

    queueDashboardChange(guild, data = {}) {
        if (!guild) return false;
        const adminId = data.admin?.id || data.adminId || 'unknown';
        const source = data.source || 'Dashboard';
        const key = `${guild.id}:${adminId}:${source}`;
        const suppressedUntil = this._dashboardSuppressions.get(key) || 0;
        if (suppressedUntil > Date.now()) return false;
        if (suppressedUntil) this._dashboardSuppressions.delete(key);
        let batch = this._dashboardBatches.get(key);
        if (!batch) {
            batch = {
                guild,
                admin: data.admin || data.adminId,
                source,
                before: {},
                after: {},
                timer: null
            };
            this._dashboardBatches.set(key, batch);
        }
        const setting = String(data.setting || data.settingKey || 'configuration');
        if (!Object.prototype.hasOwnProperty.call(batch.before, setting)) batch.before[setting] = data.before;
        batch.after[setting] = data.after;
        clearTimeout(batch.timer);
        batch.timer = setTimeout(() => {
            this._dashboardBatches.delete(key);
            this.logDashboard(guild, {
                event: 'settings_updated',
                title: 'Settings Updated',
                admin: batch.admin,
                setting: `${Object.keys(batch.after).length} setting(s)`,
                before: batch.before,
                after: batch.after,
                source: batch.source
            }).catch(() => {});
        }, 750);
        batch.timer.unref?.();
        return true;
    }

    cancelQueuedDashboardChanges(guildId, adminId = 'unknown', source = 'Dashboard') {
        const key = `${guildId}:${adminId || 'unknown'}:${source}`;
        this._dashboardSuppressions.set(key, Date.now() + 1500);
        const batch = this._dashboardBatches.get(key);
        if (!batch) return false;
        clearTimeout(batch.timer);
        this._dashboardBatches.delete(key);
        return true;
    }

    markMessageRemoval(message, context = {}) {
        if (!message?.id) return;
        this._messageRemovalContexts.set(String(message.id), {
            event: this._sanitize(context.event || 'automod_message_deleted', 80).toLowerCase().replace(/[\s-]+/g, '_'),
            title: this._sanitize(context.title || 'Filtered Message Removed', 120),
            module: this._sanitize(context.module || 'Security filter', 120),
            expires: Date.now() + 30000
        });
    }

    async _isPrivateTicketChannel(guild, channel) {
        if (!guild || !channel) return false;
        const channelId = String(channel.id || channel.channelId || '');
        if (!channelId) return false;
        const bundle = await this._getGuildSettings(guild.id).catch(() => ({ config: {} }));
        const categoryIds = [bundle.config?.ticket_category_id, bundle.config?.ticket_category]
            .filter(Boolean)
            .map(String);
        const parentId = String(channel.parentId || channel.parent?.id || '');
        if (parentId && categoryIds.includes(parentId)) return true;
        if (!this.db?.get) return false;
        const active = await this.db.get(
            'SELECT channel_id FROM active_tickets WHERE guild_id = ? AND channel_id = ? LIMIT 1',
            [String(guild.id), channelId]
        ).catch(() => null);
        return !!active;
    }

    async sendTestLog(guild, category) {
        if (!CATEGORIES[category]) throw new Error('Unknown logging category');
        const settings = await this.getSettings(guild.id, true);
        const embed = this._buildEmbed(category, {
            title: `${this._titleFromAction(category)} Log Test`,
            description: 'This is a test from the DarkLock notification settings page.',
            fields: [
                { name: 'Server', value: guild.name, inline: true },
                { name: 'Result', value: 'Channel routing and embed permissions are working.', inline: false }
            ]
        }, settings);
        return this._send(guild, category, embed, { settings, force: true });
    }

    async logMessageDelete(message) {
        if (!message?.guild || message.author?.bot) return false;
        if (await this._isPrivateTicketChannel(message.guild, message.channel)) return false;
        const context = this._messageRemovalContexts.get(String(message.id));
        if (context) this._messageRemovalContexts.delete(String(message.id));
        for (const [messageId, entry] of this._messageRemovalContexts) {
            if (entry.expires < Date.now()) this._messageRemovalContexts.delete(messageId);
        }
        const attachments = [...(message.attachments?.values?.() || [])]
            .map(file => `${file.name || 'attachment'} (${file.contentType || 'unknown type'}, ${file.size || 0} bytes)`)
            .join('\n');
        return this.logMessage(message.guild, {
            event: context?.event || 'message_deleted',
            title: context?.title || 'Message Deleted',
            author: message.author,
            channel: message.channel,
            channelId: message.channelId,
            messageId: message.id,
            preview: this._sanitize(message.content || '', 700),
            hasContent: !!message.content,
            metadata: [context?.module ? `Removed by ${context.module}` : null, attachments || (message.attachments?.size ? `${message.attachments.size} attachment(s)` : 'No attachments')].filter(Boolean).join('\n'),
            timestamp: message.createdTimestamp || Date.now()
        });
    }

    async logMessageDeleteBulk(messages, channel) {
        const guild = channel?.guild || messages?.first?.()?.guild;
        if (!guild) return false;
        if (await this._isPrivateTicketChannel(guild, channel)) return false;
        const authors = new Set();
        let attachments = 0;
        for (const message of messages?.values?.() || []) {
            if (message.author?.id) authors.add(message.author.id);
            attachments += message.attachments?.size || 0;
        }
        return this.logMessage(guild, {
            event: 'message_bulk_deleted',
            title: 'Messages Bulk Deleted',
            channel,
            channelId: channel?.id,
            batchId: `${channel?.id}:${Date.now()}`,
            metadata: `${messages?.size || 0} messages, ${authors.size} authors, ${attachments} attachments`
        });
    }

    async logMessageEdit(oldMessage, newMessage) {
        if (!newMessage?.guild || newMessage.author?.bot) return false;
        if (await this._isPrivateTicketChannel(newMessage.guild, newMessage.channel)) return false;
        if (oldMessage.pinned !== newMessage.pinned) {
            return this.logMessage(newMessage.guild, {
                event: newMessage.pinned ? 'message_pinned' : 'message_unpinned',
                title: newMessage.pinned ? 'Message Pinned' : 'Message Unpinned',
                author: newMessage.author,
                channel: newMessage.channel,
                messageId: newMessage.id,
                jumpUrl: newMessage.url,
                metadata: 'Message metadata changed'
            });
        }
        if (oldMessage.content === newMessage.content) return false;
        return this.logMessage(newMessage.guild, {
            event: 'message_edited',
            title: 'Message Edited',
            author: newMessage.author,
            channel: newMessage.channel,
            messageId: newMessage.id,
            before: this._sanitize(oldMessage.content || 'Content unavailable', 700),
            after: this._sanitize(newMessage.content || 'No text content', 700),
            hasContent: !!(oldMessage.content || newMessage.content),
            jumpUrl: newMessage.url
        });
    }

    async logMemberJoin(member) {
        const ageMs = Date.now() - member.user.createdTimestamp;
        const ageDays = Math.floor(ageMs / 86400000);
        let invite = null;
        let inviterId = null;
        try {
            inviterId = await this.bot.inviteTracker?.getInviter?.(member.guild.id, member.id);
            if (inviterId) invite = `Invited by <@${inviterId}>`;
        } catch (_) {}
        const memberResult = await this.logMember(member.guild, {
            event: member.user.bot ? 'bot_joined' : 'member_joined',
            title: member.user.bot ? 'Bot Joined' : 'Member Joined',
            user: member.user,
            accountAge: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`,
            memberType: member.user.bot ? 'Bot' : 'Human',
            invite,
            verification: 'Pending or managed by server policy',
            risk: ageDays < 7 ? `New account (${ageDays} day${ageDays === 1 ? '' : 's'} old)` : 'No automatic risk flag',
            memberCount: member.guild.memberCount,
            color: ageDays < 7 ? '#d0782d' : undefined
        });
        if (inviterId) await this.logInviteUsed(member.guild, member, inviterId).catch(() => {});
        return memberResult;
    }

    async logInviteUsed(guild, member, inviterId) {
        const settings = await this.getSettings(guild.id);
        const embed = this._buildEmbed('invite', {
            title: 'Invite Used',
            fields: [
                { name: 'Member', value: this._user(member.user), inline: true },
                { name: 'Inviter', value: this._user(inviterId), inline: true },
                { name: 'Member Count', value: String(guild.memberCount), inline: true }
            ]
        }, settings);
        return this._send(guild, 'invite', embed, {
            settings,
            eventKey: 'invite_used',
            dedupeKey: `${guild.id}:invite_used:${member.id}`
        });
    }

    async logMemberLeave(member) {
        const kick = await this._executor(member.guild, AuditLogEvent.MemberKick, member.id);
        if (kick) {
            return this.logModeration(member.guild, {
                action: 'kick',
                title: 'Member Kicked',
                target: member.user,
                moderator: kick.user,
                reason: kick.reason
            });
        }
        return this.logMember(member.guild, {
            event: 'member_left',
            title: 'Member Left',
            user: member.user,
            changes: member.joinedTimestamp
                ? `Joined <t:${Math.floor(member.joinedTimestamp / 1000)}:R>`
                : 'Join time unavailable',
            memberCount: member.guild.memberCount,
            color: '#6b7280'
        });
    }

    async logUserUpdate(oldUser, newUser) {
        const changes = [];
        if (oldUser.username !== newUser.username) changes.push(`Username: ${oldUser.username} -> ${newUser.username}`);
        if (oldUser.globalName !== newUser.globalName) changes.push(`Global name: ${oldUser.globalName || 'None'} -> ${newUser.globalName || 'None'}`);
        if (!changes.length) return false;
        const guilds = this.bot.client?.guilds?.cache?.filter?.(guild => guild.members.cache.has(newUser.id));
        if (!guilds?.size) return false;
        const results = await Promise.all(guilds.map(guild => this.logMember(guild, {
            event: 'member_name_changed',
            title: 'Member Name Changed',
            user: newUser,
            changes: changes.join('\n'),
            changeKey: changes.join('|')
        })));
        return results.some(Boolean);
    }

    async logMemberUpdate(oldMember, newMember) {
        const changes = [];
        let event = 'member_updated';
        if (oldMember.nickname !== newMember.nickname) {
            event = 'member_nickname_changed';
            changes.push(`Nickname: ${oldMember.nickname || oldMember.user.username} -> ${newMember.nickname || newMember.user.username}`);
        }

        const addedRoles = newMember.roles.cache.filter(role => !oldMember.roles.cache.has(role.id));
        const removedRoles = oldMember.roles.cache.filter(role => !newMember.roles.cache.has(role.id));
        if (addedRoles.size || removedRoles.size) {
            event = 'member_roles_changed';
            if (addedRoles.size) changes.push(`Added: ${addedRoles.map(role => role.toString()).join(', ')}`);
            if (removedRoles.size) changes.push(`Removed: ${removedRoles.map(role => `@${role.name}`).join(', ')}`);
        }

        const timeoutChanged = oldMember.communicationDisabledUntilTimestamp !== newMember.communicationDisabledUntilTimestamp;
        if (timeoutChanged) {
            const audit = await this._executor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
            return this.logModeration(newMember.guild, {
                action: newMember.communicationDisabledUntilTimestamp ? 'timeout' : 'timeout_removed',
                title: newMember.communicationDisabledUntilTimestamp ? 'Member Timed Out' : 'Timeout Removed',
                target: newMember.user,
                moderator: audit?.user,
                reason: audit?.reason,
                duration: newMember.communicationDisabledUntilTimestamp
                    ? `Until <t:${Math.floor(newMember.communicationDisabledUntilTimestamp / 1000)}:F>`
                    : null
            });
        }
        if (!changes.length) return false;

        const audit = await this._executor(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id);
        return this.logMember(newMember.guild, {
            event,
            title: this._titleFromAction(event),
            user: newMember.user,
            changes: changes.join('\n'),
            executor: audit?.user,
            changeKey: changes.join('|')
        });
    }

    async logModAction(guild, data = {}) {
        return this.logModeration(guild, data);
    }

    async logRoleEvent(role, type, oldRole = null) {
        const auditType = type === 'create' ? AuditLogEvent.RoleCreate : type === 'delete' ? AuditLogEvent.RoleDelete : AuditLogEvent.RoleUpdate;
        const audit = await this._executor(role.guild, auditType, role.id);
        const changes = [];
        if (oldRole?.name !== undefined && oldRole.name !== role.name) changes.push(`Name: ${oldRole.name} -> ${role.name}`);
        if (oldRole && oldRole.permissions.bitfield !== role.permissions.bitfield) {
            changes.push(`Permissions: ${oldRole.permissions.bitfield.toString()} -> ${role.permissions.bitfield.toString()}`);
        }
        if (oldRole && oldRole.color !== role.color) changes.push(`Color: ${oldRole.hexColor} -> ${role.hexColor}`);
        return this.logAudit(role.guild, {
            event: `role_${type}`,
            title: `Role ${this._titleFromAction(type)}`,
            object: `${role.name}\n\`${role.id}\``,
            objectId: role.id,
            executor: audit?.user,
            changes: changes.length ? changes.join('\n') : `Position: ${role.position}`,
            reason: audit?.reason
        });
    }

    async logChannelEvent(channel, type, oldChannel = null) {
        const auditType = type === 'create' ? AuditLogEvent.ChannelCreate : type === 'delete' ? AuditLogEvent.ChannelDelete : AuditLogEvent.ChannelUpdate;
        const audit = await this._executor(channel.guild, auditType, channel.id);
        const changes = [];
        if (oldChannel?.name !== undefined && oldChannel.name !== channel.name) changes.push(`Name: #${oldChannel.name} -> #${channel.name}`);
        if (oldChannel?.parentId !== undefined && oldChannel.parentId !== channel.parentId) changes.push('Category changed');
        if (oldChannel?.permissionOverwrites?.cache && channel.permissionOverwrites?.cache) {
            const before = JSON.stringify(oldChannel.permissionOverwrites.cache.map(item => [item.id, item.allow.bitfield.toString(), item.deny.bitfield.toString()]));
            const after = JSON.stringify(channel.permissionOverwrites.cache.map(item => [item.id, item.allow.bitfield.toString(), item.deny.bitfield.toString()]));
            if (before !== after) changes.push('Permission overwrites changed');
        }
        return this.logAudit(channel.guild, {
            event: `channel_${type}`,
            title: `Channel ${this._titleFromAction(type)}`,
            object: `#${channel.name}\n\`${channel.id}\``,
            objectId: channel.id,
            executor: audit?.user,
            changes: changes.length ? changes.join('\n') : `Type: ${channel.type}`,
            reason: audit?.reason
        });
    }

    async logBanEvent(ban, type) {
        const auditType = type === 'ban' ? AuditLogEvent.MemberBanAdd : AuditLogEvent.MemberBanRemove;
        const audit = await this._executor(ban.guild, auditType, ban.user.id);
        return this.logModeration(ban.guild, {
            action: type,
            title: type === 'ban' ? 'Member Banned' : 'Member Unbanned',
            target: ban.user,
            moderator: audit?.user,
            reason: audit?.reason || ban.reason
        });
    }

    async logInviteEvent(invite, type) {
        const settings = await this.getSettings(invite.guild.id);
        const event = `invite_${type}`;
        const auditType = type === 'create' ? AuditLogEvent.InviteCreate : AuditLogEvent.InviteDelete;
        const audit = await this._executor(invite.guild, auditType, null);
        const embed = this._buildEmbed('invite', {
            title: `Invite ${this._titleFromAction(type)}`,
            fields: [
                { name: 'Code', value: `\`${invite.code || 'Unknown'}\``, inline: true },
                { name: 'Channel', value: this._channel(invite.channel), inline: true },
                { name: 'Inviter', value: this._user(invite.inviter || audit?.user), inline: true },
                invite.maxUses ? { name: 'Maximum Uses', value: String(invite.maxUses), inline: true } : null,
                invite.expiresTimestamp ? { name: 'Expires', value: `<t:${Math.floor(invite.expiresTimestamp / 1000)}:R>`, inline: true } : null
            ]
        }, settings);
        return this._send(invite.guild, 'invite', embed, { settings, eventKey: event, dedupeKey: `${invite.guild.id}:${event}:${invite.code}` });
    }

    async logWebhookUpdate(channel) {
        const entries = await Promise.all([
            AuditLogEvent.WebhookCreate,
            AuditLogEvent.WebhookUpdate,
            AuditLogEvent.WebhookDelete
        ].map(type => this._executor(channel.guild, type, null)));
        const audit = entries.filter(Boolean).sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0] || null;
        const action = audit?.action === AuditLogEvent.WebhookCreate
            ? 'created'
            : audit?.action === AuditLogEvent.WebhookDelete ? 'deleted' : 'updated';
        const settings = await this.getSettings(channel.guild.id);
        const embed = this._buildEmbed('webhook', {
            title: `Webhook ${this._titleFromAction(action)}`,
            fields: [
                { name: 'Channel', value: this._channel(channel), inline: true },
                { name: 'Executor', value: this._user(audit?.user), inline: true },
                audit?.reason ? { name: 'Reason', value: audit.reason } : null
            ]
        }, settings);
        return this._send(channel.guild, 'webhook', embed, {
            settings,
            eventKey: `webhook_${action}`,
            dedupeKey: `${channel.guild.id}:webhook:${channel.id}:${action}`
        });
    }

    async logGuildUpdate(oldGuild, newGuild) {
        const changes = [];
        if (oldGuild.name !== newGuild.name) changes.push(`Name: ${oldGuild.name} -> ${newGuild.name}`);
        if (oldGuild.icon !== newGuild.icon) changes.push('Server icon changed');
        if (oldGuild.verificationLevel !== newGuild.verificationLevel) changes.push(`Verification level: ${oldGuild.verificationLevel} -> ${newGuild.verificationLevel}`);
        if (oldGuild.explicitContentFilter !== newGuild.explicitContentFilter) changes.push(`Content filter: ${oldGuild.explicitContentFilter} -> ${newGuild.explicitContentFilter}`);
        if (!changes.length) return false;
        const audit = await this._executor(newGuild, AuditLogEvent.GuildUpdate, newGuild.id);
        return this.logAudit(newGuild, {
            event: 'guild_updated',
            title: 'Server Updated',
            object: `${newGuild.name}\n\`${newGuild.id}\``,
            objectId: newGuild.id,
            executor: audit?.user,
            changes: changes.join('\n')
        });
    }

    async logThreadEvent(thread, type, oldThread = null) {
        const changes = [];
        if (oldThread?.name !== undefined && oldThread.name !== thread.name) changes.push(`Name: ${oldThread.name} -> ${thread.name}`);
        if (oldThread?.archived !== undefined && oldThread.archived !== thread.archived) changes.push(`Archived: ${oldThread.archived} -> ${thread.archived}`);
        return this.logAudit(thread.guild, {
            event: `thread_${type}`,
            title: `Thread ${this._titleFromAction(type)}`,
            object: `${thread.name}\n\`${thread.id}\``,
            objectId: thread.id,
            changes: changes.length ? changes.join('\n') : `Parent: ${thread.parent?.name || 'Unknown'}`
        });
    }

    async logEmojiEvent(item, type, kind = 'emoji', oldItem = null) {
        const changes = oldItem?.name !== undefined && oldItem.name !== item.name
            ? `Name: ${oldItem.name} -> ${item.name}`
            : null;
        const auditMap = kind === 'sticker'
            ? { create: AuditLogEvent.StickerCreate, update: AuditLogEvent.StickerUpdate, delete: AuditLogEvent.StickerDelete }
            : { create: AuditLogEvent.EmojiCreate, update: AuditLogEvent.EmojiUpdate, delete: AuditLogEvent.EmojiDelete };
        const audit = await this._executor(item.guild, auditMap[type], item.id);
        return this.logAudit(item.guild, {
            event: `${kind}_${type}`,
            title: `${this._titleFromAction(kind)} ${this._titleFromAction(type)}`,
            object: `${item.name || 'Unknown'}\n\`${item.id}\``,
            objectId: item.id,
            executor: audit?.user,
            changes
        });
    }

    async logAutoModerationRule(rule, type, oldRule = null) {
        const changes = oldRule?.name !== undefined && oldRule.name !== rule.name
            ? `Name: ${oldRule.name} -> ${rule.name}`
            : `Trigger type: ${rule.triggerType}`;
        return this.logAudit(rule.guild, {
            event: `automod_rule_${type}`,
            title: `AutoMod Rule ${this._titleFromAction(type)}`,
            object: `${rule.name}\n\`${rule.id}\``,
            objectId: rule.id,
            changes
        });
    }

    async logAutoModerationAction(execution) {
        const guild = execution.guild;
        if (!guild) return false;
        return this.logSecurity(guild, {
            event: 'automod_action',
            title: 'AutoMod Action Executed',
            userId: execution.userId,
            channel: execution.channel,
            action: this._titleFromAction(execution.action?.type || 'rule action'),
            reason: execution.matchedKeyword ? `Matched configured keyword: ${this._sanitize(execution.matchedKeyword, 120)}` : 'Matched an AutoMod rule',
            module: 'Discord AutoMod',
            details: { ruleId: execution.ruleId, alertSystemMessageId: execution.alertSystemMessageId }
        });
    }

    async logVoiceState(oldState, newState) {
        const guild = newState.guild || oldState.guild;
        const member = newState.member || oldState.member;
        if (!guild || !member) return false;
        const stateChanges = [];
        if (oldState.serverMute !== newState.serverMute) stateChanges.push(`Server mute: ${newState.serverMute ? 'On' : 'Off'}`);
        if (oldState.serverDeaf !== newState.serverDeaf) stateChanges.push(`Server deafen: ${newState.serverDeaf ? 'On' : 'Off'}`);
        if (oldState.selfMute !== newState.selfMute) stateChanges.push(`Self mute: ${newState.selfMute ? 'On' : 'Off'}`);
        if (oldState.selfDeaf !== newState.selfDeaf) stateChanges.push(`Self deafen: ${newState.selfDeaf ? 'On' : 'Off'}`);
        const channelChanged = oldState.channelId !== newState.channelId;
        if (!channelChanged && !stateChanges.length) return false;
        const action = channelChanged
            ? (!oldState.channelId ? 'joined' : !newState.channelId ? 'left' : 'moved')
            : 'state changed';
        const settings = await this.getSettings(guild.id);
        const embed = this._buildEmbed('voice', {
            title: `Voice Channel ${this._titleFromAction(action)}`,
            fields: [
                { name: 'Member', value: this._user(member.user), inline: true },
                { name: 'From', value: this._channel(oldState.channel), inline: true },
                { name: 'To', value: this._channel(newState.channel), inline: true },
                stateChanges.length ? { name: 'Changes', value: stateChanges.join('\n') } : null
            ],
            user: member.user
        }, settings);
        return this._send(guild, 'voice', embed, {
            settings,
            eventKey: `voice_${action.replace(/\s+/g, '_')}`,
            dedupeKey: `${guild.id}:voice:${member.id}:${oldState.channelId || ''}:${newState.channelId || ''}:${stateChanges.join('|')}`
        });
    }

    suppress() {
        // Kept for compatibility. Event sources should use granular category settings.
    }

    invalidateCache(guildId) {
        this._configCache.delete(String(guildId));
    }
}

DiscordLogger.CATEGORIES = CATEGORIES;
DiscordLogger.MODERATION_EVENTS = MODERATION_EVENTS;

module.exports = DiscordLogger;
