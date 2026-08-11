'use strict';

/**
 * Authoritative entitlement resolver for Discord users and guilds.
 *
 * `state: current` means all authoritative reads completed, including a valid
 * free/missing/expired result. `state: unavailable` means at least one required
 * billing read failed. Callers must fail closed for paid behavior; runtime
 * safety configuration may use the documented protection-only fallback.
 */

const { TIER_RANK: RANK, normalizeTier, tierAtLeast } = require('./plan-catalog');

const SOURCE_PRIORITY = Object.freeze({
    manual: 5,
    stripe: 4,
    legacy: 3,
    enterprise_coverage: 2,
    free: 1,
    expired: 1,
    missing: 0,
    unavailable: 0
});

function currentResult(overrides = {}) {
    return {
        allowed: false,
        tier: 'free',
        state: 'current',
        source: 'free',
        reason: 'No active paid plan',
        expiresAt: null,
        coveredBy: null,
        ...overrides
    };
}

function unavailableResult(reason = 'Entitlement service unavailable') {
    return currentResult({
        state: 'unavailable',
        source: 'unavailable',
        reason
    });
}

function candidateResult(tier, source, reason, expiresAt = null, coveredBy = null) {
    const normalized = normalizeTier(tier);
    return currentResult({
        allowed: normalized !== 'free',
        tier: normalized,
        source,
        reason,
        expiresAt: expiresAt || null,
        coveredBy: coveredBy || null
    });
}

function strongerCandidate(current, candidate) {
    if (!candidate) return current;
    const tierDifference = RANK[candidate.tier] - RANK[current.tier];
    if (tierDifference > 0) return candidate;
    if (tierDifference < 0) return current;
    return (SOURCE_PRIORITY[candidate.source] || 0) > (SOURCE_PRIORITY[current.source] || 0)
        ? candidate
        : current;
}

class EntitlementService {
    constructor(bot) {
        this.bot = bot;
        this._guildCache = new Map();
        this._userCache = new Map();
        this.cacheTtlMs = 30 * 1000;
        this.unavailableCacheTtlMs = 3 * 1000;
    }

    get database() {
        if (!this.bot?.database) throw new Error('Entitlement database is not configured');
        return this.bot.database;
    }

    getGraceDays() {
        const days = Number(process.env.PLAN_PAST_DUE_GRACE_DAYS || 0);
        return Number.isFinite(days) && days > 0 ? Math.min(days, 30) : 0;
    }

    nowSeconds() {
        return Math.floor(Date.now() / 1000);
    }

    clearCache(id = null) {
        if (id !== null && id !== undefined) {
            const key = String(id);
            this._guildCache.delete(key);
            this._userCache.delete(key);
            return;
        }
        this._guildCache.clear();
        this._userCache.clear();
    }

    cacheResult(cache, id, result) {
        const ttl = result.state === 'unavailable' ? this.unavailableCacheTtlMs : this.cacheTtlMs;
        cache.set(id, { result, expires: Date.now() + ttl });
        return result;
    }

    readCache(cache, id) {
        const cached = cache.get(id);
        return cached && Date.now() < cached.expires ? cached.result : null;
    }

    normalizePeriodEnd(value) {
        if (value === null || value === undefined || value === '') return null;
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) return null;
        return numeric > 100000000000 ? Math.floor(numeric / 1000) : Math.floor(numeric);
    }

    isRecordActive(record) {
        if (!record) return false;
        const status = String(record.status || '').toLowerCase();
        const periodEnd = this.normalizePeriodEnd(record.current_period_end ?? record.currentPeriodEnd);
        const now = this.nowSeconds();

        if (status === 'active' || status === 'trialing') {
            return periodEnd === null || periodEnd > now;
        }

        if (status === 'past_due' && periodEnd !== null && this.getGraceDays() > 0) {
            return periodEnd + (this.getGraceDays() * 86400) > now;
        }

        return false;
    }

    isInactivePaidRecord(record) {
        if (!record) return false;
        const tier = normalizeTier(record.plan_type ?? record.plan);
        if (tier === 'free') return false;
        return !this.isRecordActive(record);
    }

    async getUserEntitlement(userId) {
        const id = String(userId || '').trim();
        if (!id) return currentResult({ source: 'missing', reason: 'No user identity' });

        const cached = this.readCache(this._userCache, id);
        if (cached) return cached;

        let result;
        try {
            result = await this._resolveUserEntitlement(id);
        } catch (error) {
            this.bot?.logger?.warn?.('[Entitlements] User lookup unavailable:', error.message || error);
            result = unavailableResult();
        }
        return this.cacheResult(this._userCache, id, result);
    }

    async _resolveUserEntitlement(userId) {
        let best = currentResult({ reason: 'No active subscription' });
        let expiredSeen = null;

        const grant = await this.database.getActiveManualGrant('user', userId);
        if (grant) {
            best = strongerCandidate(best, candidateResult(
                grant.plan,
                'manual',
                grant.reason ? `Admin grant: ${grant.reason}` : 'Admin grant',
                grant.expires_at
            ));
        }

        const subscriptions = await this.database.all(
            `SELECT ss.plan_type, ss.status, ss.current_period_end
             FROM stripe_subscriptions ss
             LEFT JOIN users u ON (u.id = ss.user_id OR u.email = ss.customer_email)
             WHERE (
                    ss.user_id = ?
                    OR u.id = ?
                    OR u.discord_id = ?
                    OR ss.customer_email = (
                        SELECT email FROM users WHERE id = ? OR discord_id = ? LIMIT 1
                    )
             )
             ORDER BY COALESCE(ss.updated_at, ss.created_at) DESC`,
            [userId, userId, userId, userId, userId]
        );

        for (const row of subscriptions || []) {
            if (this.isRecordActive(row)) {
                best = strongerCandidate(best, candidateResult(
                    row.plan_type,
                    'stripe',
                    String(row.status).toLowerCase() === 'past_due'
                        ? 'Payment issue - in configured grace period'
                        : 'Active Stripe subscription',
                    this.normalizePeriodEnd(row.current_period_end)
                ));
            } else if (this.isInactivePaidRecord(row)) {
                expiredSeen = row;
            }
        }

        const legacyUser = await this.database.get(
            'SELECT is_pro FROM users WHERE discord_id = ? OR id = ?',
            [userId, userId]
        );
        if (legacyUser?.is_pro) {
            best = strongerCandidate(best, candidateResult('pro', 'legacy', 'Legacy Pro grant'));
        }

        if (best.allowed) return best;
        if (expiredSeen) {
            return currentResult({
                source: 'expired',
                reason: 'Subscription expired, canceled, or unpaid',
                expiresAt: this.normalizePeriodEnd(expiredSeen.current_period_end)
            });
        }
        return best;
    }

    memberManagesGuild(guild, member) {
        if (!guild || !member) return false;
        if (String(guild.ownerId) === String(member.id)) return true;
        try {
            return Boolean(
                member.permissions?.has('Administrator') ||
                member.permissions?.has('ManageGuild')
            );
        } catch {
            return false;
        }
    }

    async userManagesGuild(guildId, userId) {
        const guild = this.bot?.client?.guilds?.cache?.get(String(guildId));
        if (!guild) return false;
        if (String(guild.ownerId) === String(userId)) return true;
        const member = guild.members?.cache?.get(String(userId))
            || await guild.members?.fetch?.(String(userId)).catch(() => null);
        return member ? this.memberManagesGuild(guild, member) : false;
    }

    async getEnterpriseUserIds() {
        const now = this.nowSeconds();
        const ids = new Set();
        const stripeRows = await this.database.all(
            `SELECT user_id, status, current_period_end FROM stripe_subscriptions
             WHERE plan_type = 'enterprise'
               AND user_id IS NOT NULL`,
            []
        );
        for (const row of stripeRows || []) {
            if (row.user_id && this.isRecordActive(row)) ids.add(String(row.user_id));
        }

        const manualRows = await this.database.all(
            `SELECT target_id FROM manual_plan_grants
             WHERE scope = 'user' AND plan = 'enterprise'
               AND (expires_at IS NULL OR expires_at > ?)`,
            [now]
        );
        for (const row of manualRows || []) if (row.target_id) ids.add(String(row.target_id));
        return [...ids];
    }

    async getGuildEntitlement(guildId) {
        const id = String(guildId || '').trim();
        if (!id) return currentResult({ source: 'missing', reason: 'No guild identity' });

        const cached = this.readCache(this._guildCache, id);
        if (cached) return cached;

        let result;
        try {
            result = await this._resolveGuildEntitlement(id);
        } catch (error) {
            this.bot?.logger?.warn?.('[Entitlements] Guild lookup unavailable:', error.message || error);
            result = unavailableResult();
        }
        return this.cacheResult(this._guildCache, id, result);
    }

    async _resolveGuildEntitlement(guildId) {
        const now = this.nowSeconds();
        let best = currentResult({ reason: 'No paid plan for this server' });
        let expiredSeen = null;

        const grant = await this.database.getActiveManualGrant('guild', guildId);
        if (grant) {
            best = strongerCandidate(best, candidateResult(
                grant.plan,
                'manual',
                grant.reason ? `Admin grant: ${grant.reason}` : 'Admin grant',
                grant.expires_at
            ));
        }

        const guildSubscription = await this.database.getGuildSubscription(guildId);
        const projectedPlan = normalizeTier(guildSubscription?.plan);
        if (projectedPlan === 'pro' && this.isRecordActive(guildSubscription)) {
            best = strongerCandidate(best, candidateResult(
                guildSubscription.plan,
                'stripe',
                String(guildSubscription.status).toLowerCase() === 'past_due'
                    ? 'Payment issue - in configured grace period'
                    : 'Active subscription',
                this.normalizePeriodEnd(guildSubscription.current_period_end)
            ));
        } else if (projectedPlan === 'pro' && this.isInactivePaidRecord(guildSubscription)) {
            expiredSeen = guildSubscription;
        }

        const stripeSubscription = await this.database.get(
            `SELECT plan_type AS plan, status, current_period_end
             FROM stripe_subscriptions
             WHERE guild_id = ? AND plan_type = 'pro'
             ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1`,
            [guildId]
        );
        if (this.isRecordActive(stripeSubscription)) {
            best = strongerCandidate(best, candidateResult(
                stripeSubscription.plan,
                'stripe',
                'Active subscription',
                this.normalizePeriodEnd(stripeSubscription.current_period_end)
            ));
        } else if (this.isInactivePaidRecord(stripeSubscription)) {
            expiredSeen = stripeSubscription;
        }

        const guild = this.bot?.client?.guilds?.cache?.get(guildId);
        if (guild) {
            const enterpriseUsers = await this.getEnterpriseUserIds();
            const ownerId = String(guild.ownerId || '');
            if (ownerId && enterpriseUsers.includes(ownerId)) {
                best = strongerCandidate(best, candidateResult(
                    'enterprise',
                    'enterprise_coverage',
                    'Covered by the guild owner\'s Enterprise plan',
                    null,
                    ownerId
                ));
            } else {
                // Enterprise coverage must not depend on where a manager falls in
                // the result set. Stop at the first managing member, but do not
                // impose an arbitrary account-count cutoff.
                for (const userId of enterpriseUsers) {
                    const member = guild.members?.cache?.get(userId)
                        || await guild.members?.fetch?.(userId).catch(() => null);
                    if (!member || !this.memberManagesGuild(guild, member)) continue;
                    best = strongerCandidate(best, candidateResult(
                        'enterprise',
                        'enterprise_coverage',
                        'Covered by a managing member\'s Enterprise plan',
                        null,
                        userId
                    ));
                    break;
                }
            }
        }

        if (best.allowed) return best;
        if (expiredSeen) {
            return currentResult({
                source: 'expired',
                reason: `Subscription ${expiredSeen.status || 'expired'} - renew billing to restore access`,
                expiresAt: this.normalizePeriodEnd(expiredSeen.current_period_end)
            });
        }
        return best;
    }

    async guildHasTier(guildId, requiredTier) {
        const required = normalizeTier(requiredTier);
        const entitlement = await this.getGuildEntitlement(guildId);
        return {
            ...entitlement,
            allowed: entitlement.state === 'current' && tierAtLeast(entitlement.tier, required),
            required
        };
    }

    async userHasTier(userId, requiredTier) {
        const required = normalizeTier(requiredTier);
        const entitlement = await this.getUserEntitlement(userId);
        return {
            ...entitlement,
            allowed: entitlement.state === 'current' && tierAtLeast(entitlement.tier, required),
            required
        };
    }

    async getEligibleGuildsForUser(userId) {
        const result = [];
        const guilds = this.bot?.client?.guilds?.cache;
        if (!guilds) return result;

        for (const [, guild] of guilds) {
            if (String(guild.ownerId) === String(userId)) {
                result.push({ id: guild.id, name: guild.name, relationship: 'owner' });
                continue;
            }
            const member = guild.members?.cache?.get(String(userId))
                || await guild.members?.fetch?.(String(userId)).catch(() => null);
            if (member && this.memberManagesGuild(guild, member)) {
                result.push({ id: guild.id, name: guild.name, relationship: 'manager' });
            }
        }
        return result;
    }

    isFeatureAvailableForTier(flag, tier, atSeconds = null) {
        if (!flag) return { available: false, reason: 'Unknown feature' };
        if (!flag.enabled) return { available: false, reason: 'Feature disabled' };

        const normalized = normalizeTier(tier);
        const required = normalizeTier(flag.required_tier);
        if (!tierAtLeast(normalized, required)) {
            return {
                available: false,
                reason: `Requires the ${required.charAt(0).toUpperCase() + required.slice(1)} plan`
            };
        }

        const now = atSeconds ?? this.nowSeconds();
        const availableAt = normalized === 'enterprise'
            ? (flag.enterprise_available_at ?? flag.created_at ?? now)
            : normalized === 'pro'
                ? (flag.pro_available_at ?? null)
                : (flag.free_available_at ?? null);

        if (availableAt === null || availableAt === undefined) {
            return { available: false, reason: 'Not scheduled for your plan' };
        }
        if (Number(availableAt) > now) {
            return { available: false, reason: 'Not yet rolled out to your plan', availableAt: Number(availableAt) };
        }
        return { available: true, availableAt: Number(availableAt) };
    }

    async checkGuildFeature(guildId, featureKey) {
        let flag;
        try {
            flag = await this.database.getFeatureRollout(featureKey);
        } catch (error) {
            return { available: false, state: 'unavailable', reason: 'Feature rollout service unavailable' };
        }
        if (!flag) return { available: true, state: 'current', reason: 'No rollout restriction' };

        const entitlement = await this.getGuildEntitlement(guildId);
        if (entitlement.state === 'unavailable') {
            return { available: false, state: 'unavailable', reason: entitlement.reason };
        }
        return {
            ...this.isFeatureAvailableForTier(flag, entitlement.tier),
            state: 'current',
            tier: entitlement.tier,
            source: entitlement.source
        };
    }

    async checkUserFeature(userId, featureKey) {
        let flag;
        try {
            flag = await this.database.getFeatureRollout(featureKey);
        } catch (error) {
            return { available: false, state: 'unavailable', reason: 'Feature rollout service unavailable' };
        }
        if (!flag) return { available: true, state: 'current', reason: 'No rollout restriction' };

        const entitlement = await this.getUserEntitlement(userId);
        if (entitlement.state === 'unavailable') {
            return { available: false, state: 'unavailable', reason: entitlement.reason };
        }
        return {
            ...this.isFeatureAvailableForTier(flag, entitlement.tier),
            state: 'current',
            tier: entitlement.tier,
            source: entitlement.source
        };
    }
}

const INSTANCES = new WeakMap();

function getEntitlementService(bot) {
    if (!bot || (typeof bot !== 'object' && typeof bot !== 'function')) {
        throw new Error('Bot instance is required for entitlement resolution');
    }
    if (!INSTANCES.has(bot)) INSTANCES.set(bot, new EntitlementService(bot));
    return INSTANCES.get(bot);
}

module.exports = {
    EntitlementService,
    RANK,
    currentResult,
    getEntitlementService,
    normalizeTier,
    unavailableResult
};
