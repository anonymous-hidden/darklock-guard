'use strict';

const crypto = require('crypto');
const express = require('express');
const { getEntitlementService } = require('../../services/entitlements');

const CHANGE_GRACE_DAYS = 7;
const CHANGE_COOLDOWN_DAYS = 30;

function createBillingRoutes(dashboard) {
    const router = express.Router();
    const authenticateToken = dashboard.authenticateToken.bind(dashboard);
    const validateCSRF = dashboard.validateCSRF.bind(dashboard);
    const bot = dashboard.bot;

    const entitlements = () => getEntitlementService(bot);
    const hasGuildAccess = async (userId, guildId, requireManager = false) => {
        const access = await dashboard.checkGuildAccess(userId, guildId, requireManager);
        return access === true || access?.authorized === true;
    };

    router.get('/guilds/:guildId/subscription', authenticateToken, async (req, res) => {
        try {
            const guildId = String(req.params.guildId || '');
            if (!await hasGuildAccess(req.user.userId, guildId)) {
                return res.status(403).json({ error: 'No access to this guild' });
            }
            const entitlement = await entitlements().getGuildEntitlement(guildId);
            if (entitlement.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            return res.json({
                status: entitlement.allowed ? 'active' : entitlement.source === 'expired' ? 'expired' : 'none',
                tier: entitlement.tier,
                source: entitlement.source,
                expiresAt: entitlement.expiresAt
            });
        } catch (error) {
            bot.logger?.error('[Billing] Failed to get subscription:', error);
            return res.status(500).json({ error: 'Failed to retrieve subscription status' });
        }
    });

    router.get('/billing/plans', authenticateToken, (req, res) => {
        res.json({
            plans: [
                {
                    id: 'free',
                    name: 'Free',
                    price: 0,
                    priceLabel: '$0',
                    interval: null,
                    features: [
                        'Basic moderation and logs',
                        'Standard anti-raid, anti-spam, and anti-phishing',
                        'Verification gate',
                        'Welcome messages and standard auto-roles',
                        'Basic web dashboard, analytics, and XP leaderboard'
                    ]
                },
                {
                    id: 'pro',
                    name: 'Pro',
                    price: null,
                    priceLabel: 'Shown in Stripe Checkout',
                    interval: null,
                    stripePriceConfigured: Boolean(dashboard.billingConfig?.proPriceId),
                    features: [
                        'Everything in Free',
                        'Advanced anti-nuke, anti-raid, anti-spam, anti-phishing, and webhook protection',
                        'Setup wizard, onboarding, reaction roles, and advanced role tools',
                        'Server backups, advanced tickets, modmail, analytics reports, and exports',
                        'Advanced XP controls and AI ticket summaries'
                    ]
                },
                {
                    id: 'enterprise',
                    name: 'Enterprise',
                    price: null,
                    priceLabel: 'Shown in Stripe Checkout',
                    interval: null,
                    stripePriceConfigured: Boolean(dashboard.billingConfig?.enterprisePriceId),
                    features: [
                        'Everything in Pro on all eligible managed servers',
                        'Voice monitoring and channel access control',
                        'Trust scores and scheduled announcements',
                        'Unlimited protected roles, custom filters, and backups',
                        'Early feature access and priority support'
                    ]
                }
            ]
        });
    });

    // Kept for route compatibility. The handler verifies that the authenticated
    // user owns the Stripe customer; guild management alone is not sufficient.
    router.post('/billing/portal', authenticateToken, validateCSRF, (req, res) => (
        dashboard.handleBillingPortal(req, res)
    ));

    router.post('/billing/checkout', authenticateToken, validateCSRF, async (req, res) => {
        try {
            const guildId = String(req.body?.guildId || '').trim();
            const planId = String(req.body?.planId || '').toLowerCase();
            if (!guildId || !planId) return res.status(400).json({ error: 'Guild ID and plan ID required' });
            if (planId !== 'pro') return res.status(400).json({ error: 'Only the Pro plan is available for checkout' });
            if (!dashboard.stripe || !dashboard.billingConfig?.proPriceId) {
                return res.status(503).json({ error: 'Billing is not configured' });
            }
            if (!await hasGuildAccess(req.user.userId, guildId, true)) {
                return res.status(403).json({ error: 'No access to this guild' });
            }

            const current = await entitlements().getGuildEntitlement(guildId);
            if (current.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            if (current.allowed) return res.status(409).json({ error: 'This server already has paid coverage' });

            const baseUrl = process.env.DASHBOARD_ORIGIN || dashboard.billingConfig.domain || 'http://localhost:3001';
            let successUrl = process.env.STRIPE_SUCCESS_URL || `${baseUrl}/payment-success.html`;
            if (!successUrl.includes('{CHECKOUT_SESSION_ID}')) {
                successUrl += `${successUrl.includes('?') ? '&' : '?'}session_id={CHECKOUT_SESSION_ID}`;
            }
            const cancelUrl = process.env.STRIPE_CANCEL_URL || `${baseUrl}/payment-failed.html?error=cancelled`;
            const idempotencyKey = crypto.createHash('sha256')
                .update(`${req.user.userId}:pro:${guildId}:monthly:${Math.floor(Date.now() / 300000)}`)
                .digest('hex');
            const session = await dashboard.stripe.checkout.sessions.create({
                payment_method_types: ['card'],
                line_items: [{ price: dashboard.billingConfig.proPriceId, quantity: 1 }],
                mode: 'subscription',
                success_url: successUrl,
                cancel_url: cancelUrl,
                metadata: { user_id: req.user.userId, guild_id: guildId, plan: 'pro' },
                subscription_data: { metadata: { user_id: req.user.userId, guild_id: guildId, plan: 'pro' } }
            }, { idempotencyKey });
            return res.json({ sessionId: session.id, url: session.url });
        } catch (error) {
            bot.logger?.error('[Billing] Checkout failed:', error);
            return res.status(500).json({ error: 'Failed to create checkout session' });
        }
    });

    router.post('/billing/cancel', authenticateToken, validateCSRF, async (req, res) => {
        try {
            const guildId = String(req.body?.guildId || '').trim();
            if (!guildId) return res.status(400).json({ error: 'Guild ID required' });
            if (!dashboard.stripe) return res.status(503).json({ error: 'Billing is not configured' });

            const subscription = await bot.database.get(
                `SELECT subscription_id FROM stripe_subscriptions
                 WHERE guild_id = ? AND user_id = ? AND plan_type = 'pro'
                   AND status IN ('active', 'trialing', 'past_due')
                 ORDER BY updated_at DESC LIMIT 1`,
                [guildId, req.user.userId]
            );
            if (!subscription) return res.status(404).json({ error: 'No owned subscription found for this server' });

            await dashboard.stripe.subscriptions.update(subscription.subscription_id, { cancel_at_period_end: true });
            await bot.database.logEntitlementAudit('subscription_cancel_requested', {
                scope: 'guild',
                targetId: guildId,
                plan: 'pro',
                actor: req.user.userId,
                details: { subscriptionId: subscription.subscription_id }
            });
            return res.json({ success: true, message: 'Subscription will cancel at the end of the billing period' });
        } catch (error) {
            bot.logger?.error('[Billing] Cancel failed:', error);
            return res.status(500).json({ error: 'Failed to cancel subscription' });
        }
    });

    router.get('/billing/history', authenticateToken, async (req, res) => {
        try {
            const guildId = req.query.guildId ? String(req.query.guildId) : null;
            if (guildId && !await hasGuildAccess(req.user.userId, guildId)) {
                return res.status(403).json({ error: 'No access to this guild' });
            }
            const rows = await bot.database.all(
                `SELECT subscription_id, guild_id, plan_type, status,
                        current_period_start, current_period_end, cancel_at_period_end,
                        created_at, updated_at
                 FROM stripe_subscriptions
                 WHERE user_id = ? AND (? IS NULL OR guild_id = ?)
                 ORDER BY updated_at DESC LIMIT 100`,
                [req.user.userId, guildId, guildId]
            );
            return res.json({ history: rows || [] });
        } catch (error) {
            bot.logger?.error('[Billing] History fetch failed:', error);
            return res.status(500).json({ error: 'Failed to retrieve billing history' });
        }
    });

    router.get('/api/billing/entitlement', authenticateToken, async (req, res) => {
        try {
            const userId = req.user?.userId;
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });

            const service = entitlements();
            service.clearCache(userId);
            const user = await service.getUserEntitlement(userId);
            if (user.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            const response = {
                user: {
                    tier: user.tier,
                    state: user.state,
                    source: user.source,
                    reason: user.reason,
                    expiresAt: user.expiresAt
                }
            };

            const guildId = String(req.query.guildId || '').trim();
            if (guildId) {
                if (!/^\d{5,25}$/.test(guildId)) return res.status(400).json({ error: 'Invalid guild id' });
                if (!await hasGuildAccess(userId, guildId)) {
                    return res.status(403).json({ error: 'No access to this guild' });
                }
                service.clearCache(guildId);
                const guild = await service.getGuildEntitlement(guildId);
                if (guild.state === 'unavailable') {
                    return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
                }
                response.guild = {
                    id: guildId,
                    tier: guild.tier,
                    state: guild.state,
                    source: guild.source,
                    reason: guild.reason,
                    expiresAt: guild.expiresAt
                };
            }

            const sessionId = String(req.query.session_id || '').trim();
            if (sessionId && /^cs_[A-Za-z0-9_-]+$/.test(sessionId) && dashboard.stripe) {
                const session = await dashboard.stripe.checkout.sessions.retrieve(sessionId);
                if (String(session?.metadata?.user_id || '') !== String(userId)) {
                    return res.status(403).json({ error: 'Checkout session does not belong to this account' });
                }
                const subscriptionId = session.subscription?.id || session.subscription;
                const record = subscriptionId ? await bot.database.get(
                    `SELECT subscription_id, status, plan_type, guild_id
                     FROM stripe_subscriptions WHERE subscription_id = ? AND user_id = ?`,
                    [subscriptionId, userId]
                ) : null;
                response.checkout = {
                    paid: session.payment_status === 'paid',
                    plan: String(session.metadata?.plan || 'pro').toLowerCase(),
                    guildId: session.metadata?.guild_id || null,
                    webhookConfirmed: Boolean(record),
                    status: record?.status || (session.payment_status === 'paid' ? 'processing' : 'unpaid')
                };
            }

            return res.json(response);
        } catch (error) {
            bot.logger?.error('[Billing] Entitlement lookup failed:', error);
            return res.status(500).json({ error: 'Failed to load entitlement' });
        }
    });

    router.get('/api/billing/enterprise-coverage', authenticateToken, async (req, res) => {
        try {
            const userId = req.user?.userId;
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const service = entitlements();
            const user = await service.getUserEntitlement(userId);
            if (user.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            const managed = await service.getEligibleGuildsForUser(userId);
            const coverage = [];
            for (const guild of managed) {
                const entitlement = await service.getGuildEntitlement(guild.id);
                if (entitlement.state === 'unavailable') {
                    return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
                }
                coverage.push({
                    id: guild.id,
                    name: guild.name,
                    relationship: guild.relationship,
                    tier: entitlement.tier,
                    source: entitlement.source
                });
            }
            return res.json({ userTier: user.tier, isEnterprise: user.tier === 'enterprise', guilds: coverage });
        } catch (error) {
            bot.logger?.error('[Billing] Enterprise coverage failed:', error);
            return res.status(500).json({ error: 'Failed to load coverage' });
        }
    });

    router.post('/api/billing/change-pro-server', authenticateToken, validateCSRF, async (req, res) => {
        try {
            const userId = req.user?.userId;
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            if (!dashboard.stripe) return res.status(503).json({ error: 'Billing is not configured' });

            const newGuildId = String(req.body?.newGuildId || '').trim();
            if (!/^\d{5,25}$/.test(newGuildId)) return res.status(400).json({ error: 'Invalid server selected' });

            const now = Math.floor(Date.now() / 1000);
            const subscription = await bot.database.get(
                `SELECT subscription_id, guild_id, customer_id, status, current_period_end, created_at
                 FROM stripe_subscriptions
                 WHERE user_id = ? AND plan_type = 'pro' AND status IN ('active', 'trialing')
                   AND (current_period_end IS NULL OR current_period_end > ?)
                 ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
                [userId, now]
            );
            if (!subscription) return res.status(404).json({ error: 'No active Pro subscription found for your account' });
            if (subscription.guild_id === newGuildId) return res.status(400).json({ error: 'Pro is already active on that server' });
            if (!await hasGuildAccess(userId, newGuildId, true)) {
                return res.status(403).json({ error: 'You do not manage that server' });
            }

            const service = entitlements();
            service.clearCache(newGuildId);
            const target = await service.getGuildEntitlement(newGuildId);
            if (target.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            if (target.allowed) return res.status(409).json({ error: 'That server already has paid coverage' });

            const lastChange = await bot.database.get(
                'SELECT changed_at FROM pro_server_changes WHERE subscription_id = ?',
                [subscription.subscription_id]
            );
            const createdAtSeconds = subscription.created_at
                ? Math.floor(new Date(subscription.created_at).getTime() / 1000) || null
                : null;
            const inGraceWindow = createdAtSeconds
                ? now - createdAtSeconds <= CHANGE_GRACE_DAYS * 86400
                : false;
            if (!inGraceWindow && lastChange?.changed_at) {
                const nextAllowed = Number(lastChange.changed_at) + CHANGE_COOLDOWN_DAYS * 86400;
                if (now < nextAllowed) {
                    return res.status(429).json({
                        error: 'Server changes are limited to once every 30 days',
                        nextAllowedAt: nextAllowed
                    });
                }
            }

            const previousGuildId = subscription.guild_id || null;
            await dashboard.stripe.subscriptions.update(subscription.subscription_id, {
                metadata: { user_id: userId, guild_id: newGuildId, plan: 'pro' }
            });
            try {
                await bot.database.moveProSubscriptionBinding({
                    subscriptionId: subscription.subscription_id,
                    userId,
                    previousGuildId,
                    newGuildId,
                    status: subscription.status,
                    currentPeriodEnd: subscription.current_period_end,
                    customerId: subscription.customer_id,
                    changedAt: now,
                    actor: userId
                });
            } catch (localError) {
                try {
                    await dashboard.stripe.subscriptions.update(subscription.subscription_id, {
                        metadata: { user_id: userId, guild_id: previousGuildId || '', plan: 'pro' }
                    });
                } catch (compensationError) {
                    bot.logger?.error('[Billing] CRITICAL: Pro rebind compensation failed:', compensationError);
                }
                throw localError;
            }

            service.clearCache();
            dashboard.clearUserPlanCache(userId);
            return res.json({
                success: true,
                previousGuildId,
                newGuildId,
                usedGraceWindow: inGraceWindow
            });
        } catch (error) {
            bot.logger?.error('[Billing] Pro server change failed:', error);
            return res.status(500).json({ error: 'Failed to change Pro server' });
        }
    });

    router.get('/api/billing/features', authenticateToken, async (req, res) => {
        try {
            const userId = req.user?.userId;
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });
            const service = entitlements();
            const user = await service.getUserEntitlement(userId);
            if (user.state === 'unavailable') {
                return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
            }
            const flags = await bot.database.listFeatureRollouts();
            const features = (flags || []).map(flag => {
                const availability = service.isFeatureAvailableForTier(flag, user.tier);
                return {
                    key: flag.feature_key,
                    name: flag.name,
                    description: flag.description,
                    area: flag.area,
                    requiredTier: flag.required_tier,
                    rolloutStatus: flag.rollout_status,
                    available: availability.available,
                    availableAt: availability.availableAt || null,
                    reason: availability.available ? null : availability.reason
                };
            });
            return res.json({ tier: user.tier, features });
        } catch (error) {
            bot.logger?.error('[Billing] Feature list failed:', error);
            return res.status(500).json({ error: 'Failed to load features' });
        }
    });

    return router;
}

module.exports = createBillingRoutes;
