'use strict';

const BOOLEAN_KEYS = Object.freeze([
    'logging_enabled',
    'log_moderation_enabled',
    'log_security_enabled',
    'log_audit_enabled',
    'log_member_enabled',
    'log_message_enabled',
    'log_ticket_enabled',
    'log_dashboard_enabled',
    'log_invite_enabled',
    'log_webhook_enabled',
    'log_voice_enabled',
    'log_message_content_enabled'
]);

const CHANNEL_KEYS = Object.freeze([
    'log_channel_default',
    'log_channel_moderation',
    'log_channel_security',
    'log_channel_audit',
    'log_channel_member',
    'log_channel_message',
    'log_channel_ticket',
    'log_channel_dashboard',
    'log_channel_invite',
    'log_channel_webhook',
    'log_channel_voice'
]);

const ANNOUNCEMENT_CHANNEL_KEY = 'global_announcement_channel_id';
const ANNOUNCEMENT_MODES = Object.freeze(['all', 'critical', 'off']);

function publicNotificationSettings(settings = {}) {
    const result = {
        logging_style: ['compact', 'standard', 'detailed'].includes(settings.logging_style)
            ? settings.logging_style
            : 'standard'
    };
    for (const key of BOOLEAN_KEYS) result[key] = settings[key] === true;
    for (const key of CHANNEL_KEYS) result[key] = settings[key] ? String(settings[key]) : '';
    result[ANNOUNCEMENT_CHANNEL_KEY] = settings[ANNOUNCEMENT_CHANNEL_KEY]
        ? String(settings[ANNOUNCEMENT_CHANNEL_KEY])
        : '';
    result.global_announcement_mode = ANNOUNCEMENT_MODES.includes(settings.global_announcement_mode)
        ? settings.global_announcement_mode
        : 'all';
    return result;
}

async function normalizeNotificationInput(body, guild) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new TypeError('Invalid settings payload');
    }
    if (!guild?.channels?.cache) throw new TypeError('Server channels are unavailable');

    const loggingStyle = String(body.logging_style || 'standard').toLowerCase();
    if (!['compact', 'standard', 'detailed'].includes(loggingStyle)) {
        throw new TypeError('Invalid logging style');
    }

    const normalized = { logging_style: loggingStyle };
    for (const key of BOOLEAN_KEYS) normalized[key] = body[key] === true;

    for (const key of CHANNEL_KEYS) {
        const value = String(body[key] || '').trim();
        if (!value) {
            normalized[key] = '';
            continue;
        }
        if (!/^\d{17,20}$/.test(value)) {
            throw new TypeError(`${key} must be a Discord channel ID`);
        }
        let channel = guild.channels.cache.get(value) || null;
        if (!channel && guild.channels.fetch) channel = await guild.channels.fetch(value).catch(() => null);
        if (!channel?.isTextBased?.()) {
            throw new TypeError(`The selected channel for ${key} is unavailable or not text-based`);
        }
        normalized[key] = value;
    }

    const announcementMode = String(body.global_announcement_mode || 'all').trim().toLowerCase();
    if (!ANNOUNCEMENT_MODES.includes(announcementMode)) {
        throw new TypeError('Invalid DarkLock updates delivery mode');
    }
    normalized.global_announcement_mode = announcementMode;

    const announcementChannelId = String(body[ANNOUNCEMENT_CHANNEL_KEY] || '').trim();
    if (!announcementChannelId) {
        normalized[ANNOUNCEMENT_CHANNEL_KEY] = '';
    } else {
        if (!/^\d{17,20}$/.test(announcementChannelId)) {
            throw new TypeError(`${ANNOUNCEMENT_CHANNEL_KEY} must be a Discord channel ID`);
        }
        let channel = guild.channels.cache.get(announcementChannelId) || null;
        if (!channel && guild.channels.fetch) channel = await guild.channels.fetch(announcementChannelId).catch(() => null);
        if (!channel?.isTextBased?.()) {
            throw new TypeError('The selected DarkLock updates channel is unavailable or not text-based');
        }
        normalized[ANNOUNCEMENT_CHANNEL_KEY] = announcementChannelId;
    }

    return normalized;
}

module.exports = {
    ANNOUNCEMENT_CHANNEL_KEY,
    ANNOUNCEMENT_MODES,
    BOOLEAN_KEYS,
    CHANNEL_KEYS,
    publicNotificationSettings,
    normalizeNotificationInput
};
