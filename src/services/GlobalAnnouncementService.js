'use strict';

const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const platformDatabase = require('../../darklock/utils/database');

const DELIVERY_MODES = new Set(['all', 'critical', 'off']);
const READY_DELIVERY_STATES = new Set(['queued', 'retry']);

function parseObject(value) {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function cleanText(value, maxLength = 500) {
    return String(value || '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim()
        .slice(0, maxLength);
}

function normalizeAnnouncement(value = {}) {
    const id = cleanText(value.id || value.announcementId, 128);
    const title = cleanText(value.title, 256);
    const content = cleanText(value.content, 12000);
    const category = cleanText(value.category, 32).toLowerCase() || 'update';
    const priority = value.priority === 'critical' || category === 'security' ? 'critical' : 'normal';
    const version = cleanText(value.version, 80) || null;
    const publishedBy = cleanText(value.publishedBy, 128) || null;
    const publishedAtMs = Date.parse(value.publishedAt || '');

    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new TypeError('Invalid announcement identifier');
    if (!title || !content) throw new TypeError('Announcement title and content are required');

    return {
        id,
        title,
        content,
        category,
        priority,
        version,
        publishedBy,
        publishedAt: Number.isFinite(publishedAtMs)
            ? new Date(publishedAtMs).toISOString()
            : new Date().toISOString()
    };
}

function deliveryPreference(notificationSettings) {
    const settings = parseObject(notificationSettings);
    const rawMode = cleanText(settings.global_announcement_mode, 16).toLowerCase();
    const mode = DELIVERY_MODES.has(rawMode) ? rawMode : 'all';
    const channelId = /^\d{17,20}$/.test(String(settings.global_announcement_channel_id || ''))
        ? String(settings.global_announcement_channel_id)
        : null;
    return { mode, channelId };
}

function retryDelay(attempt) {
    return Math.min(15 * 60 * 1000, 15 * 1000 * (2 ** Math.max(0, attempt - 1)));
}

class GlobalAnnouncementService {
    constructor(bot, options = {}) {
        this.bot = bot;
        this.database = options.database || bot?.database;
        this.outboxDatabase = options.outboxDatabase || platformDatabase;
        this.intervalMs = Math.max(1000, Number(options.intervalMs) || 15000);
        this.maxAttempts = Math.max(1, Number(options.maxAttempts) || 5);
        this.batchSize = Math.min(25, Math.max(1, Number(options.batchSize) || 10));
        this.timer = null;
        this.processing = false;
        this.stopped = true;
    }

    async initialize() {
        if (!this.database) throw new Error('Global announcement database is unavailable');
        this.stopped = false;
        await this.tick().catch(error => this._warn(`Initial announcement delivery pass failed: ${error.message}`));
        this.timer = setInterval(() => {
            this.tick().catch(error => this._warn(`Announcement delivery pass failed: ${error.message}`));
        }, this.intervalMs);
        this.timer.unref?.();
    }

    stop() {
        this.stopped = true;
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    wake() {
        if (this.stopped) return;
        setImmediate(() => {
            this.tick().catch(error => this._warn(`Announcement delivery wake failed: ${error.message}`));
        });
    }

    async tick() {
        if (this.processing || this.stopped) return { skipped: true };
        const isReady = this.bot?.client?.isReady;
        if (typeof isReady === 'function' && !isReady.call(this.bot.client)) {
            return { waitingForDiscord: true };
        }
        this.processing = true;
        try {
            const ingested = await this.ingestOutbox();
            const delivered = await this.processDeliveries();
            return { ingested, delivered };
        } finally {
            this.processing = false;
        }
    }

    async cancelPending(announcementId) {
        const id = cleanText(announcementId, 128);
        if (!/^[a-zA-Z0-9_-]{8,128}$/.test(id)) {
            throw new TypeError('Invalid announcement identifier');
        }
        const result = await this.database.run(`
            UPDATE global_announcement_deliveries
            SET status = 'canceled', lease_expires_at = NULL,
                last_error = 'publication_canceled', updated_at = CURRENT_TIMESTAMP
            WHERE announcement_id = ? AND status IN ('queued', 'retry')
        `, [id]);
        return { canceled: Number(result?.changes || 0) };
    }

    async ingestOutbox() {
        if (!this.outboxDatabase?.all || !this.outboxDatabase?.run) return 0;
        const now = Date.now();
        let rows;
        try {
            rows = await this.outboxDatabase.all(`
                SELECT announcement_id, payload_json, status, attempt_count
                FROM platform_announcement_outbox
                WHERE status IN ('pending', 'retry')
                  AND next_attempt_at <= ?
                  AND (lease_expires_at IS NULL OR lease_expires_at < ?)
                ORDER BY created_at ASC
                LIMIT ?
            `, [now, now, this.batchSize]);
        } catch (error) {
            // The platform schema can initialize after the bot during local or
            // split-process startup. Retrying on the next interval is safe.
            if (/no such table|not initialized|cannot read/i.test(String(error.message || error))) return 0;
            throw error;
        }

        let completed = 0;
        for (const row of rows || []) {
            const leaseUntil = Date.now() + 60000;
            const claim = await this.outboxDatabase.run(`
                UPDATE platform_announcement_outbox
                SET status = 'processing', lease_expires_at = ?, updated_at = datetime('now')
                WHERE announcement_id = ?
                  AND status IN ('pending', 'retry')
                  AND (lease_expires_at IS NULL OR lease_expires_at < ?)
            `, [leaseUntil, row.announcement_id, Date.now()]);
            if (!claim?.changes) continue;

            try {
                const payload = normalizeAnnouncement(JSON.parse(row.payload_json));
                await this.seedDeliveries(payload);
                await this.outboxDatabase.run(`
                    UPDATE platform_announcement_outbox
                    SET status = 'completed', lease_expires_at = NULL, last_error = NULL,
                        completed_at = datetime('now'), updated_at = datetime('now')
                    WHERE announcement_id = ?
                `, [row.announcement_id]);
                completed++;
            } catch (error) {
                const attempts = Number(row.attempt_count || 0) + 1;
                const terminal = attempts >= this.maxAttempts;
                await this.outboxDatabase.run(`
                    UPDATE platform_announcement_outbox
                    SET status = ?, attempt_count = ?, next_attempt_at = ?, lease_expires_at = NULL,
                        last_error = ?, updated_at = datetime('now')
                    WHERE announcement_id = ?
                `, [
                    terminal ? 'failed' : 'retry',
                    attempts,
                    Date.now() + retryDelay(attempts),
                    cleanText(error.message || error, 500),
                    row.announcement_id
                ]);
                this._warn(`Could not ingest announcement ${row.announcement_id}: ${error.message}`);
            }
        }
        return completed;
    }

    async seedDeliveries(input) {
        const announcement = normalizeAnnouncement(input);
        await this.database.run(`
            INSERT INTO global_announcements (
                id, title, content, category, priority, version, published_by, published_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING
        `, [
            announcement.id,
            announcement.title,
            announcement.content,
            announcement.category,
            announcement.priority,
            announcement.version,
            announcement.publishedBy,
            announcement.publishedAt
        ]);

        const guilds = Array.from(this.bot?.client?.guilds?.cache?.values?.() || []);
        let queued = 0;
        let skipped = 0;
        for (const guild of guilds) {
            const row = await this.database.get(
                'SELECT notification_settings FROM guild_configs WHERE guild_id = ?',
                [String(guild.id)]
            ).catch(() => null);
            const preference = deliveryPreference(row?.notification_settings);
            let status = 'queued';
            let reason = null;

            if (preference.mode === 'off') {
                status = 'skipped';
                reason = 'server_opted_out';
            } else if (preference.mode === 'critical' && announcement.priority !== 'critical') {
                status = 'skipped';
                reason = 'non_critical_muted';
            } else if (!preference.channelId) {
                status = 'skipped';
                reason = 'updates_channel_not_configured';
            }

            const result = await this.database.run(`
                INSERT INTO global_announcement_deliveries (
                    announcement_id, guild_id, channel_id, status, next_attempt_at, last_error
                ) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(announcement_id, guild_id) DO NOTHING
            `, [
                announcement.id,
                String(guild.id),
                preference.channelId,
                status,
                Date.now(),
                reason
            ]);
            if (result?.changes) {
                if (status === 'queued') queued++;
                else skipped++;
            }
        }

        this._info(`Announcement ${announcement.id} queued for ${queued} guild(s); ${skipped} skipped by configuration`);
        return { queued, skipped, total: guilds.length };
    }

    async processDeliveries() {
        const now = Date.now();
        const rows = await this.database.all(`
            SELECT d.announcement_id, d.guild_id, d.channel_id, d.status, d.attempt_count,
                   a.title, a.content, a.category, a.priority, a.version, a.published_at
            FROM global_announcement_deliveries d
            JOIN global_announcements a ON a.id = d.announcement_id
            WHERE d.status IN ('queued', 'retry')
              AND d.next_attempt_at <= ?
              AND (d.lease_expires_at IS NULL OR d.lease_expires_at < ?)
            ORDER BY d.created_at ASC
            LIMIT ?
        `, [now, now, this.batchSize]);

        let delivered = 0;
        for (const row of rows || []) {
            if (!READY_DELIVERY_STATES.has(String(row.status || 'queued')) && row.status) continue;
            const leaseUntil = Date.now() + 60000;
            const claim = await this.database.run(`
                UPDATE global_announcement_deliveries
                SET status = 'processing', lease_expires_at = ?, updated_at = CURRENT_TIMESTAMP
                WHERE announcement_id = ? AND guild_id = ?
                  AND status IN ('queued', 'retry')
                  AND (lease_expires_at IS NULL OR lease_expires_at < ?)
            `, [leaseUntil, row.announcement_id, row.guild_id, Date.now()]);
            if (!claim?.changes) continue;

            try {
                const message = await this.deliverToGuild(row);
                await this.database.run(`
                    UPDATE global_announcement_deliveries
                    SET status = 'delivered', message_id = ?, delivered_at = CURRENT_TIMESTAMP,
                        lease_expires_at = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP
                    WHERE announcement_id = ? AND guild_id = ?
                `, [String(message.id), row.announcement_id, row.guild_id]);
                delivered++;
            } catch (error) {
                const attempts = Number(row.attempt_count || 0) + 1;
                const terminal = attempts >= this.maxAttempts;
                await this.database.run(`
                    UPDATE global_announcement_deliveries
                    SET status = ?, attempt_count = ?, next_attempt_at = ?, lease_expires_at = NULL,
                        last_error = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE announcement_id = ? AND guild_id = ?
                `, [
                    terminal ? 'failed' : 'retry',
                    attempts,
                    Date.now() + retryDelay(attempts),
                    cleanText(error.message || error, 500),
                    row.announcement_id,
                    row.guild_id
                ]);
                this._warn(`Announcement ${row.announcement_id} delivery failed for guild ${row.guild_id}: ${error.message}`);
            }
        }
        return delivered;
    }

    async deliverToGuild(row) {
        const guild = this.bot?.client?.guilds?.cache?.get?.(String(row.guild_id));
        if (!guild) throw new Error('Guild is not available to DarkLock');

        let channel = guild.channels?.cache?.get?.(String(row.channel_id)) || null;
        if (!channel && guild.channels?.fetch) {
            channel = await guild.channels.fetch(String(row.channel_id)).catch(() => null);
        }
        if (!channel?.isTextBased?.() || (channel.isSendable && !channel.isSendable())) {
            throw new Error('Configured updates channel is unavailable or not sendable');
        }

        const permissions = channel.permissionsFor?.(guild.members?.me);
        if (permissions && (
            !permissions.has(PermissionFlagsBits.ViewChannel) ||
            !permissions.has(PermissionFlagsBits.SendMessages) ||
            !permissions.has(PermissionFlagsBits.EmbedLinks)
        )) {
            throw new Error('DarkLock lacks View Channel, Send Messages, or Embed Links in the updates channel');
        }

        const content = cleanText(row.content, 12000);
        const description = content.length <= 3900
            ? content
            : `${content.slice(0, 3820).trimEnd()}\n\nRead the complete announcement at darklock.net/platform/updates.`;
        const embed = new EmbedBuilder()
            .setColor(row.priority === 'critical' ? 0xd04752 : 0x22b7c9)
            .setTitle(cleanText(row.title, 256))
            .setDescription(description)
            .addFields(
                { name: 'Type', value: row.priority === 'critical' ? 'Critical security notice' : 'DarkLock update', inline: true },
                ...(row.version ? [{ name: 'Version', value: cleanText(row.version, 80), inline: true }] : [])
            )
            .setFooter({ text: 'DarkLock platform announcement' })
            .setTimestamp(new Date(row.published_at));

        return channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    }

    _info(message) {
        this.bot?.logger?.info?.(`[GlobalAnnouncements] ${message}`);
    }

    _warn(message) {
        this.bot?.logger?.warn?.(`[GlobalAnnouncements] ${message}`);
    }
}

module.exports = {
    DELIVERY_MODES,
    GlobalAnnouncementService,
    deliveryPreference,
    normalizeAnnouncement,
    retryDelay
};
