'use strict';

/**
 * Canonical server-plan catalog.
 *
 * This module intentionally contains no prices or Stripe product identifiers.
 * Billing presentation remains owned by the existing checkout configuration;
 * this catalog only describes access that the bot and dashboard enforce.
 */

const TIERS = Object.freeze(['free', 'pro', 'enterprise']);
const TIER_RANK = Object.freeze({ free: 0, pro: 1, enterprise: 2 });

function normalizeTier(value) {
    const tier = String(value || 'free').trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(TIER_RANK, tier) ? tier : 'free';
}

function tierAtLeast(actual, required) {
    return TIER_RANK[normalizeTier(actual)] >= TIER_RANK[normalizeTier(required)];
}

const COMMAND_PLAN_REQUIREMENTS = Object.freeze({
    backup: 'pro',
    ticket_ai_summarize: 'pro',
    setup: 'pro',
    settings: 'pro',
    admin: 'pro',
    serversetup: 'pro',
    serverbackup: 'pro',
    permissions: 'pro',
    language: 'pro',
    wizard: 'pro',
    onboarding: 'pro',
    reactionroles: 'pro',
    selfrole: 'pro',
    channelaccess: 'enterprise',
    xp: 'pro',
    voicemonitor: 'enterprise',
    trustscore: 'enterprise',
    schedule: 'enterprise',
    announce: 'enterprise',
    announcements: 'enterprise'
});

const SUBCOMMAND_PLAN_REQUIREMENTS = Object.freeze({
    antinuke: Object.freeze({
        whitelist: 'pro',
        unwhitelist: 'pro',
        quarantine: 'pro',
        restore: 'pro',
        settings: 'pro',
        config: 'pro'
    }),
    'anti-raid': Object.freeze({ settings: 'pro' }),
    emojispam: Object.freeze({
        setup: 'pro',
        config: 'pro',
        whitelist: 'pro'
    }),
    analytics: Object.freeze({ export: 'pro', report: 'pro' })
});

const PRO_CONFIG_FEATURES = Object.freeze([
    'ai_enabled',
    'advanced_analytics',
    'advanced_anti_raid_enabled',
    'advanced_anti_spam_enabled',
    'api_access',
    'backup_enabled',
    'custom_commands_enabled',
    'custom_filters_enabled',
    'behavior_analysis_enabled',
    'advanced_filters_enabled',
    'modmail_enabled',
    'scheduled_backups_enabled',
    'push_notifications_enabled',
    'reaction_roles_enabled',
    'reactionroles_enabled',
    'webhook_protection_enabled'
]);

const ENTERPRISE_CONFIG_MASKS = Object.freeze({
    sync_bans: false,
    sync_unbans: false,
    sync_kicks: false,
    sync_timeouts: false,
    sync_warns: false,
    accept_watchlist: false,
    enforcement_mode: 'manual',
    announce_mode: 'off',
    announce_min_urgency: 'normal',
    announce_channel_id: null,
    default_action_mode: 'review',
    paused_in: true,
    paused_out: true
});

const FREE_LOCKED_SETTINGS = Object.freeze([
    'security_mode',
    'phishing_action',
    'phishing_sensitivity',
    'phishing_block_shorteners',
    'phishing_block_ip_links',
    'phishing_blacklist_domains',
    'phishing_whitelist_domains',
    'antinuke_role_limit',
    'antinuke_channel_limit',
    'antinuke_ban_limit',
    'antinuke_limit',
    'antinuke_window',
    'antinuke_punishment',
    'antinuke_protections',
    'antinuke_whitelist'
]);

const PRO_LOCKED_SETTINGS = Object.freeze([]);

const TIER_LIMITS = Object.freeze({
    free: Object.freeze({ protected_roles_max: 3, custom_filters_max: 5, backup_slots_max: 1 }),
    pro: Object.freeze({ protected_roles_max: 25, custom_filters_max: 50, backup_slots_max: 10 }),
    enterprise: Object.freeze({ protected_roles_max: Infinity, custom_filters_max: Infinity, backup_slots_max: Infinity })
});

// During an authoritative billing-store outage, stored protection settings stay
// active. This does not grant paid commands, APIs, exports, backups, or jobs.
const SAFETY_CONFIG_KEYS = Object.freeze([
    'anti_nuke_enabled',
    'antinuke_enabled',
    'anti_phishing_enabled',
    'antiphishing_enabled',
    'advanced_anti_raid_enabled',
    'advanced_anti_spam_enabled',
    'behavior_analysis_enabled',
    'advanced_filters_enabled',
    'webhook_protection_enabled',
    'security_mode',
    'phishing_action',
    'phishing_sensitivity',
    'phishing_block_shorteners',
    'phishing_block_ip_links',
    'phishing_blacklist_domains',
    'phishing_whitelist_domains',
    'antinuke_role_limit',
    'antinuke_channel_limit',
    'antinuke_ban_limit',
    'antinuke_limit',
    'antinuke_window',
    'antinuke_punishment',
    'antinuke_protections',
    'antinuke_whitelist'
]);

const DASHBOARD_FEATURES = Object.freeze({
    free: Object.freeze([
        'anti-nuke-basic',
        'anti-raid-basic',
        'anti-spam-basic',
        'anti-phishing-basic',
        'tickets-basic',
        'analytics-basic',
        'xp-basic',
        'moderation-core',
        'welcome-core',
        'dashboard-basic'
    ]),
    pro: Object.freeze([
        'anti-raid-advanced',
        'anti-spam-advanced',
        'anti-nuke-advanced',
        'anti-phishing',
        'automod-advanced',
        'webhook-protection',
        'tickets-advanced',
        'modmail',
        'analytics-advanced',
        'analytics-exports',
        'setup-commands',
        'admin-commands',
        'config-commands',
        'backup',
        'role-management',
        'autorole',
        'console',
        'access-generator',
        'access-share'
    ]),
    enterprise: Object.freeze([
        'analytics-dashboard-advanced',
        'voice-monitoring',
        'channel-access-control',
        'trust-score',
        'scheduled-announcements',
        'xp-advanced',
        'beta-access',
        'priority-support',
        'multi-server'
    ])
});

const DASHBOARD_NAV_REQUIREMENTS = Object.freeze({
    pro: Object.freeze([
        '/dashboard/console',
        '/access-generator',
        '/access-share',
        '/setup/anti-phishing',
        '/setup/autorole'
    ]),
    enterprise: Object.freeze(['/setup/multi-server'])
});

function featuresForTier(tier) {
    const normalized = normalizeTier(tier);
    const features = [...DASHBOARD_FEATURES.free];
    if (tierAtLeast(normalized, 'pro')) features.push(...DASHBOARD_FEATURES.pro);
    if (tierAtLeast(normalized, 'enterprise')) features.push(...DASHBOARD_FEATURES.enterprise);
    return [...new Set(features)];
}

function requiredTierForFeature(feature) {
    if (DASHBOARD_FEATURES.enterprise.includes(feature)) return 'enterprise';
    if (DASHBOARD_FEATURES.pro.includes(feature)) return 'pro';
    return 'free';
}

module.exports = {
    COMMAND_PLAN_REQUIREMENTS,
    DASHBOARD_FEATURES,
    DASHBOARD_NAV_REQUIREMENTS,
    ENTERPRISE_CONFIG_MASKS,
    FREE_LOCKED_SETTINGS,
    PRO_CONFIG_FEATURES,
    PRO_LOCKED_SETTINGS,
    SAFETY_CONFIG_KEYS,
    SUBCOMMAND_PLAN_REQUIREMENTS,
    TIERS,
    TIER_LIMITS,
    TIER_RANK,
    featuresForTier,
    normalizeTier,
    requiredTierForFeature,
    tierAtLeast
};
