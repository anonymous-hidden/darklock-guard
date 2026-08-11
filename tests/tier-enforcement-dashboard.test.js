/**
 * Focused regressions for dashboard/runtime tier enforcement.
 *
 * Run: npx jest tests/tier-enforcement-dashboard.test.js --runInBand
 */

'use strict';

const {
    enforceTierLimits,
    applyTierMask,
    PRO_FEATURES,
    ENTERPRISE_FEATURES,
} = require('../src/services/tier-enforcement');

function botForTier(tier) {
    return {
        database: {
            getActiveManualGrant: async scope => (
                scope === 'guild' && tier !== 'free'
                    ? { plan: tier, expires_at: Math.floor(Date.now() / 1000) + 3600 }
                    : null
            ),
            getGuildSubscription: async guildId => ({
                guild_id: guildId,
                plan: 'free',
                status: 'inactive'
            }),
            get: async () => null,
            all: async () => []
        },
        client: { guilds: { cache: new Map() } },
        logger: { warn: () => {} },
    };
}

describe('paid setting aliases and downgrade-safe disables', () => {
    const paidAliases = [
        'behavior_analysis_enabled',
        'reaction_roles_enabled',
        'reactionroles_enabled'
    ];
    const freeBaselineFlags = [
        'anti_nuke_enabled',
        'antinuke_enabled',
        'anti_phishing_enabled',
        'antiphishing_enabled',
        'autorole_enabled',
        'xp_enabled'
    ];

    test('all evidenced aliases have the same Pro ownership', () => {
        for (const key of paidAliases) {
            expect(PRO_FEATURES.has(key)).toBe(true);
        }
    });

    test('free guilds cannot enable any alias', async () => {
        const updates = Object.fromEntries(paidAliases.map(key => [key, true]));
        const result = await enforceTierLimits(botForTier('free'), 'guild', updates);

        expect(result.allowed).toEqual({});
        expect(result.blocked).toEqual(paidAliases);
        expect(result.requiredTier).toBe('pro');
    });

    test('basic protections, XP, and standard autoroles stay available on Free', async () => {
        for (const key of freeBaselineFlags) expect(PRO_FEATURES.has(key)).toBe(false);
        const updates = Object.fromEntries(freeBaselineFlags.map(key => [key, true]));
        const result = await enforceTierLimits(botForTier('free'), 'guild', updates);

        expect(result.blocked).toEqual([]);
        expect(result.allowed).toEqual(updates);
    });

    test('truthy and malformed values fail closed while the stored value is only runtime-masked', async () => {
        const result = await enforceTierLimits(botForTier('free'), 'guild', {
            reaction_roles_enabled: 'true',
            reactionroles_enabled: 'false',
            behavior_analysis_enabled: {},
        });
        expect(result.blocked).toEqual(['reaction_roles_enabled', 'reactionroles_enabled', 'behavior_analysis_enabled']);

        const stored = { reaction_roles_enabled: true, behavior_analysis_enabled: 1 };
        const effective = applyTierMask(stored, 'free');
        expect(effective.reaction_roles_enabled).toBe(false);
        expect(effective.behavior_analysis_enabled).toBe(false);
        expect(stored).toEqual({ reaction_roles_enabled: true, behavior_analysis_enabled: 1 });
    });

    test('Free keeps basic anti-phishing enabled but cannot change advanced domain policy', async () => {
        const result = await enforceTierLimits(botForTier('free'), 'guild', {
            anti_phishing_enabled: true,
            phishing_blacklist_domains: JSON.stringify(['blocked.example'])
        });

        expect(result.allowed).toEqual({ anti_phishing_enabled: true });
        expect(result.blocked).toEqual(['phishing_blacklist_domains']);
        expect(result.requiredTier).toBe('pro');
    });

    test('active Pro retains the stored anti-phishing domain lists at runtime', async () => {
        const updates = {
            anti_phishing_enabled: true,
            phishing_blacklist_domains: JSON.stringify(['blocked.example']),
            phishing_whitelist_domains: JSON.stringify(['safe.example'])
        };
        const result = await enforceTierLimits(botForTier('pro'), 'guild', updates);
        const effective = applyTierMask(result.allowed, 'pro');

        expect(result.blocked).toEqual([]);
        expect(JSON.parse(effective.phishing_blacklist_domains)).toEqual(['blocked.example']);
        expect(JSON.parse(effective.phishing_whitelist_domains)).toEqual(['safe.example']);
    });
});

describe('Enterprise multi-server configuration', () => {
    const enterpriseUpdates = {
        sync_bans: true,
        sync_unbans: true,
        sync_kicks: true,
        sync_timeouts: true,
        sync_warns: true,
        accept_watchlist: true,
        enforcement_mode: 'auto',
        announce_mode: 'auto',
        announce_min_urgency: 'urgent',
        announce_channel_id: '123456789012345678',
        default_action_mode: 'auto',
        paused_in: false,
        paused_out: false,
    };

    test('uses only the exact settings exposed by the multi-server dashboard/runtime', () => {
        expect([...ENTERPRISE_FEATURES]).toEqual(Object.keys(enterpriseUpdates));
        expect(ENTERPRISE_FEATURES.has('enabled')).toBe(false);
        expect(ENTERPRISE_FEATURES.has('status')).toBe(false);
        expect(ENTERPRISE_FEATURES.has('name')).toBe(false);
    });

    test('Pro guilds cannot configure Enterprise multi-server behavior', async () => {
        const result = await enforceTierLimits(botForTier('pro'), 'guild', enterpriseUpdates);

        expect(result.allowed).toEqual({});
        expect(result.blocked).toEqual(Object.keys(enterpriseUpdates));
        expect(result.requiredTier).toBe('enterprise');
    });

    test('lower tiers can turn capability booleans off, but cannot unpause propagation', async () => {
        const result = await enforceTierLimits(botForTier('pro'), 'guild', {
            sync_bans: false,
            accept_watchlist: 0,
            paused_in: false,
            paused_out: false,
        });

        expect(result.allowed).toEqual({ sync_bans: false, accept_watchlist: 0 });
        expect(result.blocked).toEqual(['paused_in', 'paused_out']);
        expect(result.requiredTier).toBe('enterprise');
    });

    test('Enterprise guilds can update all multi-server settings', async () => {
        const result = await enforceTierLimits(botForTier('enterprise'), 'guild', enterpriseUpdates);

        expect(result.blocked).toEqual([]);
        expect(result.allowed).toEqual(enterpriseUpdates);
    });

    test('effective masks disable propagation without mutating stored settings', () => {
        const stored = { ...enterpriseUpdates, enabled: true, name: 'Operations' };
        const effective = applyTierMask(stored, 'pro');

        expect(effective).toMatchObject({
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
            paused_out: true,
            enabled: true,
            name: 'Operations',
        });
        expect(stored).toEqual({ ...enterpriseUpdates, enabled: true, name: 'Operations' });
    });
});

describe('declared array/list limits', () => {
    test('masks arrays and JSON lists on an effective copy only', () => {
        const stored = {
            protected_roles: ['1', '2', '3', '4'],
            custom_filters: JSON.stringify(['a', 'b', 'c', 'd', 'e', 'f']),
            backup_slots: [{ id: 1 }, { id: 2 }],
        };

        const effective = applyTierMask(stored, 'free');

        expect(effective.protected_roles).toEqual(['1', '2', '3']);
        expect(JSON.parse(effective.custom_filters)).toEqual(['a', 'b', 'c', 'd', 'e']);
        expect(effective.backup_slots).toEqual([{ id: 1 }]);
        expect(stored.protected_roles).toEqual(['1', '2', '3', '4']);
        expect(JSON.parse(stored.custom_filters)).toHaveLength(6);
        expect(stored.backup_slots).toHaveLength(2);
        expect(effective.protected_roles).not.toBe(stored.protected_roles);
    });

    test('blocks over-limit writes and reports the first tier that can hold the list', async () => {
        const proSized = await enforceTierLimits(botForTier('free'), 'guild', {
            protected_roles: ['1', '2', '3', '4'],
            custom_filters: JSON.stringify(['a', 'b', 'c', 'd', 'e']),
            backup_slots: [{ id: 1 }, { id: 2 }],
            unrelated_list: Array(100).fill('x'),
        });

        expect(proSized.blocked).toEqual(['protected_roles', 'backup_slots']);
        expect(proSized.allowed).toEqual({
            custom_filters: JSON.stringify(['a', 'b', 'c', 'd', 'e']),
            unrelated_list: Array(100).fill('x'),
        });
        expect(proSized.requiredTier).toBe('pro');

        const enterpriseSized = await enforceTierLimits(botForTier('free'), 'guild', {
            protected_roles: Array(26).fill('role'),
        });
        expect(enterpriseSized.blocked).toEqual(['protected_roles']);
        expect(enterpriseSized.requiredTier).toBe('enterprise');
    });

    test('Enterprise retains complete lists', () => {
        const stored = {
            protected_roles: Array(30).fill('role'),
            custom_filters: Array(60).fill('filter'),
            backup_slots: Array(12).fill('backup'),
        };

        const effective = applyTierMask(stored, 'enterprise');
        expect(effective.protected_roles).toHaveLength(30);
        expect(effective.custom_filters).toHaveLength(60);
        expect(effective.backup_slots).toHaveLength(12);
    });
});
