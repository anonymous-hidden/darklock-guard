'use strict';

/**
 * Server-side plan enforcement for configuration writes, effective runtime
 * configuration, and paid dashboard routes.
 */

const { getEntitlementService } = require('./entitlements');
const {
    ENTERPRISE_CONFIG_MASKS,
    FREE_LOCKED_SETTINGS: FREE_LOCKED_SETTING_KEYS,
    PRO_CONFIG_FEATURES,
    PRO_LOCKED_SETTINGS: PRO_LOCKED_SETTING_KEYS,
    SAFETY_CONFIG_KEYS,
    TIERS,
    TIER_LIMITS,
    TIER_RANK,
    normalizeTier
} = require('./plan-catalog');

const PRO_FEATURES = new Set(PRO_CONFIG_FEATURES);
const ENTERPRISE_FEATURE_MASKS = new Map(Object.entries(ENTERPRISE_CONFIG_MASKS));
const ENTERPRISE_FEATURES = new Set(ENTERPRISE_FEATURE_MASKS.keys());
const FREE_LOCKED_SETTINGS = new Set(FREE_LOCKED_SETTING_KEYS);
const PRO_LOCKED_SETTINGS = new Set(PRO_LOCKED_SETTING_KEYS);
const SAFETY_FEATURES = new Set(SAFETY_CONFIG_KEYS);

const LIMITED_LIST_SETTINGS = new Map(
    Object.keys(TIER_LIMITS.free)
        .filter(key => key.endsWith('_max'))
        .map(limitKey => [limitKey.slice(0, -4), limitKey])
);

function isExplicitBooleanOff(value) {
    return value === false || value === 0 || value === null;
}

function readList(value) {
    if (Array.isArray(value)) return { items: value, serialized: false };
    if (typeof value !== 'string') return null;

    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? { items: parsed, serialized: true } : null;
    } catch {
        return null;
    }
}

function higherRequiredTier(current, candidate) {
    if (!candidate) return current;
    if (!current || TIER_RANK[candidate] > TIER_RANK[current]) return candidate;
    return current;
}

function requiredTierForListLength(currentTier, limitKey, length) {
    for (const candidate of TIERS) {
        if (TIER_RANK[candidate] <= TIER_RANK[currentTier]) continue;
        if (length <= TIER_LIMITS[candidate][limitKey]) return candidate;
    }
    return 'enterprise';
}

function unavailableEntitlement(reason = 'Entitlement service unavailable') {
    return {
        allowed: false,
        tier: 'free',
        state: 'unavailable',
        source: 'unavailable',
        reason,
        expiresAt: null,
        coveredBy: null
    };
}

async function resolveGuildEntitlement(bot, guildId) {
    if (!bot || !guildId) return unavailableEntitlement('Missing bot or guild identity');

    try {
        return await getEntitlementService(bot).getGuildEntitlement(guildId);
    } catch (error) {
        bot.logger?.warn?.('[Entitlements] Failed to resolve guild entitlement:', error.message || error);
        return unavailableEntitlement();
    }
}

/** Compatibility helper for callers that only consume the tier string. */
async function resolveGuildTier(bot, guildId) {
    const entitlement = await resolveGuildEntitlement(bot, guildId);
    return normalizeTier(entitlement.tier);
}

/**
 * Check which settings in an update payload are blocked by the guild's tier.
 * Authoritative lookup failures fail closed for paid writes.
 */
async function enforceTierLimits(bot, guildId, updates) {
    const entitlement = await resolveGuildEntitlement(bot, guildId);
    const tier = normalizeTier(entitlement.tier);
    const blocked = [];
    const allowed = {};
    let requiredTier = null;

    for (const [key, value] of Object.entries(updates || {})) {
        if (ENTERPRISE_FEATURES.has(key) && tier !== 'enterprise') {
            const safeMask = ENTERPRISE_FEATURE_MASKS.get(key);
            if (safeMask !== false || !isExplicitBooleanOff(value)) {
                blocked.push(key);
                requiredTier = higherRequiredTier(requiredTier, 'enterprise');
                continue;
            }
        }

        if (PRO_FEATURES.has(key) && tier === 'free' && !isExplicitBooleanOff(value)) {
            blocked.push(key);
            requiredTier = higherRequiredTier(requiredTier, 'pro');
            continue;
        }

        if (tier === 'free' && FREE_LOCKED_SETTINGS.has(key)) {
            blocked.push(key);
            requiredTier = higherRequiredTier(requiredTier, 'pro');
            continue;
        }

        if (tier === 'pro' && PRO_LOCKED_SETTINGS.has(key)) {
            blocked.push(key);
            requiredTier = higherRequiredTier(requiredTier, 'enterprise');
            continue;
        }

        const limitKey = LIMITED_LIST_SETTINGS.get(key);
        const list = limitKey ? readList(value) : null;
        const limit = limitKey ? TIER_LIMITS[tier][limitKey] : Infinity;
        if (list && list.items.length > limit) {
            blocked.push(key);
            requiredTier = higherRequiredTier(
                requiredTier,
                requiredTierForListLength(tier, limitKey, list.items.length)
            );
            continue;
        }

        allowed[key] = value;
    }

    return {
        allowed,
        blocked,
        tier,
        requiredTier,
        entitlementState: entitlement.state || 'current'
    };
}

function requireTier(minTier) {
    const requiredTier = TIERS.includes(String(minTier || '').toLowerCase())
        ? String(minTier).toLowerCase()
        : 'pro';

    return async (req, res, next) => {
        const guildId = req.params.guildId;
        if (!guildId) return res.status(400).json({ error: 'Guild ID required' });

        const bot = req.app?.locals?.bot || req.dashboard?.bot;
        if (!bot) return res.status(500).json({ error: 'Server misconfigured' });

        const entitlement = await resolveGuildEntitlement(bot, guildId);
        if (entitlement.state === 'unavailable') {
            return res.status(503).json({
                error: 'Plan verification is temporarily unavailable',
                code: 'ENTITLEMENT_UNAVAILABLE',
                requiredTier
            });
        }

        const tier = normalizeTier(entitlement.tier);
        if (TIER_RANK[tier] < TIER_RANK[requiredTier]) {
            return res.status(403).json({
                error: `This feature requires the ${requiredTier.charAt(0).toUpperCase() + requiredTier.slice(1)} plan`,
                currentTier: tier,
                requiredTier,
                code: 'TIER_LIMIT_EXCEEDED'
            });
        }

        req.guildTier = tier;
        req.guildEntitlement = entitlement;
        return next();
    };
}

function applyTierMask(config, tier) {
    const effective = { ...(config || {}) };
    const normalizedTier = normalizeTier(tier);

    if (normalizedTier === 'free') {
        for (const key of PRO_FEATURES) effective[key] = false;
        for (const [key, mask] of ENTERPRISE_FEATURE_MASKS) effective[key] = mask;
    } else if (normalizedTier === 'pro') {
        for (const [key, mask] of ENTERPRISE_FEATURE_MASKS) effective[key] = mask;
    }

    const limits = TIER_LIMITS[normalizedTier];
    for (const [key, limitKey] of LIMITED_LIST_SETTINGS) {
        if (!Object.prototype.hasOwnProperty.call(effective, key)) continue;

        const list = readList(effective[key]);
        if (!list) continue;

        const limitedItems = list.items.slice(0, limits[limitKey]);
        if (!list.serialized) effective[key] = limitedItems;
        else if (limitedItems.length !== list.items.length) effective[key] = JSON.stringify(limitedItems);
    }

    return effective;
}

/**
 * Apply a resolved entitlement to runtime configuration. When the billing store
 * is unavailable, only already-configured safety protections remain unmasked;
 * all other paid behavior remains fail-closed.
 */
function applyEntitlementMask(config, entitlement) {
    if (entitlement?.state !== 'unavailable') {
        return applyTierMask(config, entitlement?.tier || 'free');
    }

    const effective = applyTierMask(config, 'free');
    for (const key of SAFETY_FEATURES) {
        if (Object.prototype.hasOwnProperty.call(config || {}, key)) effective[key] = config[key];
    }
    return effective;
}

module.exports = {
    ENTERPRISE_FEATURES,
    PRO_FEATURES,
    SAFETY_FEATURES,
    TIER_LIMITS,
    applyEntitlementMask,
    applyTierMask,
    enforceTierLimits,
    requireTier,
    resolveGuildEntitlement,
    resolveGuildTier
};
