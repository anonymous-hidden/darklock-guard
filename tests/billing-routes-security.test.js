'use strict';

const mockGetGuildEntitlement = jest.fn();
const mockGetUserEntitlement = jest.fn();
const mockGetEligibleGuildsForUser = jest.fn();
const mockClearCache = jest.fn();

jest.mock('../src/services/entitlements', () => ({
    getEntitlementService: jest.fn(() => ({
        clearCache: mockClearCache,
        getGuildEntitlement: mockGetGuildEntitlement,
        getUserEntitlement: mockGetUserEntitlement,
        getEligibleGuildsForUser: mockGetEligibleGuildsForUser,
        isFeatureAvailableForTier: jest.fn(() => ({ available: true }))
    }))
}));

const createBillingRoutes = require('../src/dashboard/routes/billing');

const USER_ID = '111111111111111111';
const GUILD_ID = '222222222222222222';
const TARGET_GUILD_ID = '333333333333333333';

function response() {
    return {
        statusCode: 200,
        body: undefined,
        status: jest.fn(function status(code) { this.statusCode = code; return this; }),
        json: jest.fn(function json(body) { this.body = body; return this; })
    };
}

function dashboard({ access = { authorized: true } } = {}) {
    return {
        authenticateToken: jest.fn((_req, _res, next) => next()),
        validateCSRF: jest.fn((_req, _res, next) => next()),
        checkGuildAccess: jest.fn().mockResolvedValue(access),
        handleBillingPortal: jest.fn((_req, res) => res.json({ success: true })),
        clearUserPlanCache: jest.fn(),
        billingConfig: {
            proPriceId: 'price_pro_monthly',
            enterprisePriceId: 'price_enterprise_monthly',
            domain: 'https://admin.darklock.net'
        },
        stripe: {
            checkout: {
                sessions: {
                    create: jest.fn().mockResolvedValue({ id: 'cs_test_1', url: 'https://checkout.test/session' }),
                    retrieve: jest.fn()
                }
            },
            subscriptions: { update: jest.fn().mockResolvedValue({}) }
        },
        bot: {
            logger: { error: jest.fn() },
            database: {
                get: jest.fn().mockResolvedValue(null),
                all: jest.fn().mockResolvedValue([]),
                logEntitlementAudit: jest.fn().mockResolvedValue(undefined),
                moveProSubscriptionBinding: jest.fn().mockResolvedValue({}),
                listFeatureRollouts: jest.fn().mockResolvedValue([])
            }
        }
    };
}

function routeStack(router, method, path) {
    const layer = router.stack.find(candidate => candidate.route?.path === path && candidate.route.methods[method]);
    if (!layer) throw new Error(`Missing ${method.toUpperCase()} ${path}`);
    return layer.route.stack;
}

async function dispatch(stack, req, res, index = 0) {
    if (index >= stack.length) return;
    let downstream = null;
    const next = error => {
        if (error) throw error;
        downstream = dispatch(stack, req, res, index + 1);
        return downstream;
    };
    await stack[index].handle(req, res, next);
    if (downstream) await downstream;
}

async function invoke(dashboardInstance, method, path, request = {}) {
    const router = createBillingRoutes(dashboardInstance);
    const req = {
        body: {},
        query: {},
        params: {},
        user: { userId: USER_ID },
        ...request
    };
    const res = response();
    await dispatch(routeStack(router, method, path), req, res);
    return { req, res };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockGetGuildEntitlement.mockResolvedValue({
        tier: 'free', state: 'current', source: 'missing', allowed: false
    });
    mockGetUserEntitlement.mockResolvedValue({
        tier: 'free', state: 'current', source: 'missing', allowed: false
    });
    mockGetEligibleGuildsForUser.mockResolvedValue([]);
});

describe('billing route authorization and ownership', () => {
    test('plan catalog reports the existing Free, Pro, and Enterprise tiers', async () => {
        const instance = dashboard();
        const { res } = await invoke(instance, 'get', '/billing/plans');

        expect(res.statusCode).toBe(200);
        expect(res.body.plans.map(plan => plan.id)).toEqual(['free', 'pro', 'enterprise']);
        expect(res.body.plans[0].features).toEqual(expect.arrayContaining([
            expect.stringContaining('anti-phishing'),
            expect.stringContaining('XP leaderboard')
        ]));
        expect(res.body.plans[2]).toMatchObject({
            id: 'enterprise',
            price: null,
            priceLabel: 'Shown in Stripe Checkout',
            stripePriceConfigured: true
        });
    });

    test('checkout rejects a foreign guild before creating a Stripe session', async () => {
        const instance = dashboard({ access: { authorized: false } });
        const { res } = await invoke(instance, 'post', '/billing/checkout', {
            body: { guildId: GUILD_ID, planId: 'pro' }
        });

        expect(res.statusCode).toBe(403);
        expect(instance.stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(mockGetGuildEntitlement).not.toHaveBeenCalled();
    });

    test('checkout binds authenticated user and authorized guild in provider metadata', async () => {
        const instance = dashboard();
        const { res } = await invoke(instance, 'post', '/billing/checkout', {
            body: { guildId: GUILD_ID, planId: 'pro' }
        });

        expect(res.statusCode).toBe(200);
        expect(instance.validateCSRF).toHaveBeenCalledTimes(1);
        expect(instance.stripe.checkout.sessions.create).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: { user_id: USER_ID, guild_id: GUILD_ID, plan: 'pro' },
                subscription_data: {
                    metadata: { user_id: USER_ID, guild_id: GUILD_ID, plan: 'pro' }
                }
            }),
            expect.objectContaining({ idempotencyKey: expect.any(String) })
        );
    });

    test('checkout fails closed for entitlement outage and existing paid coverage', async () => {
        const unavailable = dashboard();
        mockGetGuildEntitlement.mockResolvedValueOnce({
            tier: 'free', state: 'unavailable', source: 'unavailable', allowed: false
        });
        expect((await invoke(unavailable, 'post', '/billing/checkout', {
            body: { guildId: GUILD_ID, planId: 'pro' }
        })).res.statusCode).toBe(503);
        expect(unavailable.stripe.checkout.sessions.create).not.toHaveBeenCalled();

        const paid = dashboard();
        mockGetGuildEntitlement.mockResolvedValueOnce({
            tier: 'enterprise', state: 'current', source: 'manual', allowed: true
        });
        expect((await invoke(paid, 'post', '/billing/checkout', {
            body: { guildId: GUILD_ID, planId: 'pro' }
        })).res.statusCode).toBe(409);
        expect(paid.stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    test('cancel can mutate only a subscription owned by the authenticated user', async () => {
        const missing = dashboard();
        const first = await invoke(missing, 'post', '/billing/cancel', { body: { guildId: GUILD_ID } });
        expect(first.res.statusCode).toBe(404);
        expect(missing.bot.database.get).toHaveBeenCalledWith(
            expect.stringContaining('guild_id = ? AND user_id = ?'),
            [GUILD_ID, USER_ID]
        );
        expect(missing.stripe.subscriptions.update).not.toHaveBeenCalled();

        const owned = dashboard();
        owned.bot.database.get.mockResolvedValueOnce({ subscription_id: 'sub_owned_1' });
        const second = await invoke(owned, 'post', '/billing/cancel', { body: { guildId: GUILD_ID } });
        expect(second.res.statusCode).toBe(200);
        expect(owned.stripe.subscriptions.update).toHaveBeenCalledWith(
            'sub_owned_1',
            { cancel_at_period_end: true }
        );
        expect(owned.bot.database.logEntitlementAudit).toHaveBeenCalledWith(
            'subscription_cancel_requested',
            expect.objectContaining({ targetId: GUILD_ID, actor: USER_ID })
        );
    });

    test('checkout-session status rejects a session belonging to another account', async () => {
        const instance = dashboard();
        instance.stripe.checkout.sessions.retrieve.mockResolvedValue({
            id: 'cs_foreign',
            metadata: { user_id: '999999999999999999', guild_id: GUILD_ID, plan: 'pro' },
            payment_status: 'paid',
            subscription: 'sub_foreign'
        });

        const { res } = await invoke(instance, 'get', '/api/billing/entitlement', {
            query: { session_id: 'cs_foreign' }
        });

        expect(res.statusCode).toBe(403);
        expect(res.body.error).toContain('does not belong');
    });

    test('Pro server rebinding verifies management before provider mutation', async () => {
        const instance = dashboard({ access: { authorized: false } });
        instance.bot.database.get.mockImplementation(async sql => {
            if (/FROM stripe_subscriptions/.test(sql)) {
                return {
                    subscription_id: 'sub_owned_1',
                    guild_id: GUILD_ID,
                    customer_id: 'cus_1',
                    status: 'active',
                    current_period_end: Math.floor(Date.now() / 1000) + 86400,
                    created_at: new Date().toISOString()
                };
            }
            return null;
        });

        const { res } = await invoke(instance, 'post', '/api/billing/change-pro-server', {
            body: { newGuildId: TARGET_GUILD_ID }
        });

        expect(res.statusCode).toBe(403);
        expect(instance.checkGuildAccess).toHaveBeenCalledWith(USER_ID, TARGET_GUILD_ID, true);
        expect(instance.stripe.subscriptions.update).not.toHaveBeenCalled();
        expect(instance.bot.database.moveProSubscriptionBinding).not.toHaveBeenCalled();
    });
});
