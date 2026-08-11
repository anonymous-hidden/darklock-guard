/**
 * Shared logging-channel resolver.
 *
 * The guild config stores logging channels across several columns depending on
 * which page/command wrote them (dashboard, /setup, security commands). This
 * helper gives every security module ONE consistent resolution order so that a
 * channel configured anywhere in the dashboard is actually used at runtime.
 *
 * Resolution order (first match wins):
 *   1. A caller-preferred key (e.g. `phishing_log_channel`)
 *   2. General log channel      (`log_channel_id`)
 *   3. Moderation log channel   (`mod_log_channel`)
 *   4. Security alert channel   (`alert_channel`)
 *   5. Alternate log channel    (`logs_channel_id`)
 *   6. Best-effort name match    (channel named like "log"/"security"/"mod")
 */

const DEFAULT_KEYS = [
    'log_channel_id',
    'mod_log_channel',
    'alert_channel',
    'logs_channel_id'
];

/**
 * @param {import('discord.js').Guild} guild
 * @param {object} config guild_configs row
 * @param {string|string[]} [preferKeys] column name(s) to try first
 * @returns {import('discord.js').GuildTextBasedChannel|null}
 */
function resolveSecurityLogChannel(guild, config = {}, preferKeys = []) {
    if (!guild || !config) return null;

    let notificationSettings = {};
    try {
        notificationSettings = typeof config.notification_settings === 'string'
            ? JSON.parse(config.notification_settings)
            : (config.notification_settings || {});
    } catch (_) {}

    if (notificationSettings.logging_enabled === false || notificationSettings.log_security_enabled === false) {
        return null;
    }

    const prefer = Array.isArray(preferKeys) ? preferKeys : [preferKeys].filter(Boolean);
    const explicitIds = [
        notificationSettings.log_channel_security,
        notificationSettings.log_channel_default
    ].filter(Boolean);
    const keys = [...prefer, ...DEFAULT_KEYS];

    for (const id of explicitIds) {
        const channel = guild.channels.cache.get(String(id));
        if (channel && typeof channel.isTextBased === 'function' && channel.isTextBased()) {
            return channel;
        }
    }

    for (const key of keys) {
        const id = config[key];
        if (!id) continue;
        const channel = guild.channels.cache.get(String(id));
        if (channel && typeof channel.isTextBased === 'function' && channel.isTextBased()) {
            return channel;
        }
    }

    // Fallback: find a plausible logging channel by name.
    const byName = guild.channels.cache.find((c) => {
        if (!c || typeof c.isTextBased !== 'function' || !c.isTextBased()) return false;
        const name = (c.name || '').toLowerCase();
        return name.includes('log') || name.includes('security') || name.includes('mod-');
    });
    return byName || null;
}

module.exports = { resolveSecurityLogChannel, DEFAULT_LOG_KEYS: DEFAULT_KEYS };
