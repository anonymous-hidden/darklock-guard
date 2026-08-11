'use strict';

const {
    EntitlementService,
    RANK,
    normalizeTier
} = require('../src/services/entitlements');
const { requireTier } = require('../src/services/tier-enforcement');

const NOW = Math.floor(Date.now() / 1000);
const USER_ID = '111111111111111111';
const GUILD_ID = '222222222222222222';

function member(id, permissions = []) {
    return {
        id,
        permissions: { has: permission => permissions.includes(permission) }
    };
}

function makeBot({ rows = {}, guilds = [], failures = {} } = {}) {
    const guildCache = new Map();
    for (const guild of guilds) {
        guildCache.set(guild.id, {
            id: guild.id,
            name: guild.name || 'Guild',
            ownerId: guild.ownerId || '0',
            members: {
                cache: new Map(Object.entries(guild.members || {})),
                fetch: async userId => {
                    const found = (guild.members || {})[userId];
                    if (!found) throw new Error('Unknown member');
                    return found;
                }
            }
        });
    }

    const database = {
        getActiveManualGrant: jest.fn(async (scope, id) => {
            if (failures.manual) throw new Error('manual grant store unavailable');
            return rows[`grant:${scope}:${id}`] || null;
        }),
        getGuildSubscription: jest.fn(async guildId => {
            if (failures.guildSubscription) throw new Error('subscription store unavailable');
            return rows[`gsub:${guildId}`] || { guild_id: guildId, plan: 'free', status: 'inactive' };
        }),
        get: jest.fn(async (sql, params) => {
            if (failures.get) throw new Error('database unavailable');
            if (/FROM stripe_subscriptions\s+WHERE guild_id/i.test(sql)) {
                return rows[`ssub:guild:${params[0]}`] || null;
            }
            if (/SELECT is_pro FROM users/i.test(sql)) {
                return rows[`user:${params[0]}`] || null;
            }
            return null;
        }),
        all: jest.fn(async (sql, params) => {
            if (failures.all) throw new Error('database unavailable');
            if (/FROM stripe_subscriptions ss/i.test(sql)) {
                return rows[`ssubs:user:${params[0]}`] || [];
            }
            if (/SELECT user_id, status, current_period_end FROM stripe_subscriptions/i.test(sql)) {
                return rows['enterprise:stripe'] || [];
            }
            if (/SELECT target_id FROM manual_plan_grants/i.test(sql)) {
                return rows['enterprise:manual'] || [];
            }
            return [];
        }),
        getFeatureRollout: jest.fn(async key => {
            if (failures.rollout) throw new Error('rollout store unavailable');
            return rows[`flag:${key}`] || null;
        })
    };

    return {
        logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
        client: { guilds: { cache: guildCache } },
        database
    };
}

describe('tier normalization', () => {
    test('uses the canonical free, Pro, Enterprise rank', () => {
        expect(normalizeTier('PRO')).toBe('pro');
        expect(normalizeTier('unknown')).toBe('free');
        expect(RANK.enterprise).toBeGreaterThan(RANK.pro);
        expect(RANK.pro).toBeGreaterThan(RANK.free);
    });
});

describe('user entitlement resolution', () => {
    test('missing records and local admin labels do not create paid access', async () => {
        const service = new EntitlementService(makeBot());
        await expect(service.getUserEntitlement('admin')).resolves.toMatchObject({
            tier: 'free',
            allowed: false,
            state: 'current'
        });
    });

    test('preserves an approved legacy Pro grant', async () => {
        const service = new EntitlementService(makeBot({
            rows: { [`user:${USER_ID}`]: { is_pro: 1 } }
        }));
        await expect(service.getUserEntitlement(USER_ID)).resolves.toMatchObject({
            tier: 'pro',
            source: 'legacy',
            allowed: true
        });
    });

    test('manual grant wins and surfaces expiration', async () => {
        const expiresAt = NOW + 3600;
        const service = new EntitlementService(makeBot({
            rows: {
                [`grant:user:${USER_ID}`]: { plan: 'pro', reason: 'Partner', expires_at: expiresAt }
            }
        }));
        await expect(service.getUserEntitlement(USER_ID)).resolves.toMatchObject({
            tier: 'pro',
            source: 'manual',
            expiresAt
        });
    });

    test('active Stripe Enterprise is current and canceled Pro is expired', async () => {
        const active = new EntitlementService(makeBot({
            rows: {
                [`ssubs:user:${USER_ID}`]: [
                    { plan_type: 'enterprise', status: 'active', current_period_end: NOW + 86400 }
                ]
            }
        }));
        await expect(active.getUserEntitlement(USER_ID)).resolves.toMatchObject({
            tier: 'enterprise', source: 'stripe', allowed: true
        });

        const canceled = new EntitlementService(makeBot({
            rows: {
                [`ssubs:user:${USER_ID}`]: [
                    { plan_type: 'pro', status: 'canceled', current_period_end: NOW + 86400 }
                ]
            }
        }));
        await expect(canceled.getUserEntitlement(USER_ID)).resolves.toMatchObject({
            tier: 'free', source: 'expired', allowed: false
        });
    });

    test('authoritative store failure is unavailable, not free', async () => {
        const service = new EntitlementService(makeBot({ failures: { manual: true } }));
        await expect(service.getUserEntitlement(USER_ID)).resolves.toMatchObject({
            tier: 'free', state: 'unavailable', allowed: false
        });
    });
});

describe('past-due policy', () => {
    afterEach(() => { delete process.env.PLAN_PAST_DUE_GRACE_DAYS; });

    test('past_due is inactive without configured grace', () => {
        const service = new EntitlementService(makeBot());
        expect(service.isRecordActive({ status: 'past_due', current_period_end: NOW + 100 })).toBe(false);
    });

    test('configured grace is bounded and measured from period end', () => {
        process.env.PLAN_PAST_DUE_GRACE_DAYS = '3';
        const service = new EntitlementService(makeBot());
        expect(service.isRecordActive({ status: 'past_due', current_period_end: NOW - 86400 })).toBe(true);
        expect(service.isRecordActive({ status: 'past_due', current_period_end: NOW - (4 * 86400) })).toBe(false);
    });
});

describe('guild entitlement resolution', () => {
    test('active and expired guild subscriptions resolve distinctly', async () => {
        const active = new EntitlementService(makeBot({
            rows: {
                [`gsub:${GUILD_ID}`]: {
                    guild_id: GUILD_ID,
                    plan: 'pro',
                    status: 'active',
                    current_period_end: NOW + 86400
                }
            }
        }));
        await expect(active.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'pro', source: 'stripe', allowed: true
        });

        const expired = new EntitlementService(makeBot({
            rows: {
                [`gsub:${GUILD_ID}`]: {
                    guild_id: GUILD_ID,
                    plan: 'pro',
                    status: 'active',
                    current_period_end: NOW - 1
                }
            }
        }));
        await expect(expired.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'free', source: 'expired', allowed: false
        });
    });

    test('manual Enterprise grant is authoritative', async () => {
        const service = new EntitlementService(makeBot({
            rows: {
                [`grant:guild:${GUILD_ID}`]: { plan: 'enterprise', reason: 'Approved test', expires_at: null }
            }
        }));
        await expect(service.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'enterprise', source: 'manual', allowed: true
        });
    });

    test('Enterprise covers owners and managing members, not ordinary members', async () => {
        const ownerService = new EntitlementService(makeBot({
            rows: {
                'enterprise:stripe': [
                    { user_id: '777777777777777777', status: 'active', current_period_end: NOW + 1000 }
                ]
            },
            guilds: [{ id: GUILD_ID, ownerId: '777777777777777777' }]
        }));
        await expect(ownerService.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'enterprise', coveredBy: '777777777777777777'
        });

        const ordinary = new EntitlementService(makeBot({
            rows: {
                'enterprise:stripe': [
                    { user_id: '777777777777777777', status: 'active', current_period_end: NOW + 1000 }
                ]
            },
            guilds: [{
                id: GUILD_ID,
                ownerId: '999999999999999999',
                members: { '777777777777777777': member('777777777777777777') }
            }]
        }));
        await expect(ordinary.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'free', allowed: false
        });

        const manager = new EntitlementService(makeBot({
            rows: { 'enterprise:manual': [{ target_id: '888888888888888888' }] },
            guilds: [{
                id: GUILD_ID,
                ownerId: '999999999999999999',
                members: {
                    '888888888888888888': member('888888888888888888', ['ManageGuild'])
                }
            }]
        }));
        await expect(manager.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'enterprise', coveredBy: '888888888888888888'
        });
    });

    test('Enterprise coverage finds a managing member beyond the first 25 accounts', async () => {
        const enterpriseAccounts = Array.from({ length: 26 }, (_, index) => ({
            user_id: String(700000000000000000n + BigInt(index)),
            status: 'active',
            current_period_end: NOW + 1000
        }));
        const managingUserId = enterpriseAccounts[25].user_id;
        const service = new EntitlementService(makeBot({
            rows: { 'enterprise:stripe': enterpriseAccounts },
            guilds: [{
                id: GUILD_ID,
                ownerId: '999999999999999999',
                members: {
                    [managingUserId]: member(managingUserId, ['ManageGuild'])
                }
            }]
        }));

        await expect(service.getGuildEntitlement(GUILD_ID)).resolves.toMatchObject({
            tier: 'enterprise',
            coveredBy: managingUserId
        });
    });

    test('cache is stable until explicitly invalidated', async () => {
        const rows = {};
        const bot = makeBot({ rows });
        const service = new EntitlementService(bot);

        expect((await service.getGuildEntitlement(GUILD_ID)).tier).toBe('free');
        rows[`grant:guild:${GUILD_ID}`] = { plan: 'pro', expires_at: NOW + 500 };
        expect((await service.getGuildEntitlement(GUILD_ID)).tier).toBe('free');

        service.clearCache(GUILD_ID);
        expect((await service.getGuildEntitlement(GUILD_ID)).tier).toBe('pro');
    });

    test('provider-store failure is unavailable and fails tier checks closed', async () => {
        const service = new EntitlementService(makeBot({ failures: { guildSubscription: true } }));
        await expect(service.guildHasTier(GUILD_ID, 'pro')).resolves.toMatchObject({
            state: 'unavailable', allowed: false, required: 'pro'
        });
    });
});

describe('feature rollout windows', () => {
    const base = {
        feature_key: 'ai_reports',
        name: 'AI Reports',
        enabled: 1,
        required_tier: 'pro',
        created_at: NOW - 1000
    };

    test('tier, enabled state, and release date are all enforced', () => {
        const service = new EntitlementService(makeBot());
        expect(service.isFeatureAvailableForTier(base, 'free').available).toBe(false);
        expect(service.isFeatureAvailableForTier({ ...base, enabled: 0 }, 'enterprise').available).toBe(false);
        expect(service.isFeatureAvailableForTier({ ...base, pro_available_at: NOW + 100 }, 'pro')).toMatchObject({
            available: false, availableAt: NOW + 100
        });
        expect(service.isFeatureAvailableForTier({ ...base, pro_available_at: NOW - 1 }, 'pro').available).toBe(true);
    });

    test('rollout store outage fails closed while missing flags remain unrestricted', async () => {
        const unavailable = new EntitlementService(makeBot({ failures: { rollout: true } }));
        await expect(unavailable.checkGuildFeature(GUILD_ID, 'flag')).resolves.toMatchObject({
            state: 'unavailable', available: false
        });

        const missing = new EntitlementService(makeBot());
        await expect(missing.checkGuildFeature(GUILD_ID, 'missing')).resolves.toMatchObject({
            state: 'current', available: true
        });
    });
});

describe('requireTier middleware', () => {
    function run(tier, required, { unavailable = false } = {}) {
        const bot = unavailable
            ? makeBot({ failures: { manual: true } })
            : makeBot({
                rows: tier === 'free' ? {} : {
                    [`grant:guild:${GUILD_ID}`]: { plan: tier, expires_at: NOW + 1000 }
                }
            });
        const req = { params: { guildId: GUILD_ID }, app: { locals: { bot } } };
        return new Promise(resolve => {
            const res = {
                statusCode: 200,
                status(code) { this.statusCode = code; return this; },
                json(body) { resolve({ statusCode: this.statusCode, body, nexted: false }); }
            };
            requireTier(required)(req, res, () => resolve({ statusCode: 200, nexted: true, tier: req.guildTier }));
        });
    }

    test('blocks Free from Pro and Pro from Enterprise', async () => {
        await expect(run('free', 'pro')).resolves.toMatchObject({ statusCode: 403, nexted: false });
        await expect(run('pro', 'enterprise')).resolves.toMatchObject({ statusCode: 403, nexted: false });
    });

    test('allows Enterprise through Pro and Enterprise routes', async () => {
        await expect(run('enterprise', 'pro')).resolves.toMatchObject({ statusCode: 200, nexted: true });
        await expect(run('enterprise', 'enterprise')).resolves.toMatchObject({ statusCode: 200, nexted: true });
    });

    test('returns 503 when entitlement resolution is unavailable', async () => {
        await expect(run('free', 'pro', { unavailable: true })).resolves.toMatchObject({
            statusCode: 503,
            body: { code: 'ENTITLEMENT_UNAVAILABLE' }
        });
    });
});
