/**
 * Admin Billing Routes — manual plan grants, entitlement lookup, audit log,
 * and feature rollout management.
 *
 * Every route requires an authenticated privileged dashboard user
 * (local admin login or owner/admin/super_admin role). Every mutation is
 * written to entitlement_audit_log. Grants support expiration and are the
 * ONLY sanctioned way to comp access — no hardcoded IDs anywhere.
 */

const express = require('express');
const path = require('path');
const { getEntitlementService } = require('../../services/entitlements');
const { resolveCapabilityDecision } = require('../../core/capabilities');

function createBillingAdminRoutes(dashboard) {
    const router = express.Router();
    const authenticateToken = dashboard.authenticateToken.bind(dashboard);
    const validateCSRF = dashboard.validateCSRF.bind(dashboard);
    const bot = dashboard.bot;

    function requirePrivilegedAdmin(req, res, next) {
        const decision = resolveCapabilityDecision(req.user?.role, 'accounts.server_premium');
        if (!decision.allowed) {
            return res.status(403).json({ error: 'Owner billing capability required' });
        }
        req.billingCapability = decision;
        next();
    }

    const readGuard = [authenticateToken, requirePrivilegedAdmin];
    const mutationGuard = [authenticateToken, requirePrivilegedAdmin, validateCSRF];
    const actorOf = (req) => `${req.user?.userId || 'authenticated-admin'}${req.user?.role ? ` (${req.user.role})` : ''}`;

    // Minimal admin page for billing management
    router.get('/admin/billing', ...readGuard, (req, res) => {
        res.sendFile(path.join(__dirname, '../views/admin-billing.html'));
    });

    /**
     * GET /api/admin/billing/lookup?type=user|guild&id=<discord id>
     * Full entitlement picture for a user or guild.
     */
    router.get('/api/admin/billing/lookup', ...readGuard, async (req, res) => {
        try {
            const type = String(req.query.type || '').toLowerCase();
            const id = String(req.query.id || '').trim();
            if (!['user', 'guild'].includes(type)) return res.status(400).json({ error: 'type must be user or guild' });
            if (!/^\d{5,25}$/.test(id)) return res.status(400).json({ error: 'Invalid Discord ID' });

            const svc = getEntitlementService(bot);
            svc.clearCache(id);

            const result = { type, id };

            if (type === 'user') {
                result.entitlement = await svc.getUserEntitlement(id);
                result.stripeSubscriptions = await bot.database.all(
                    `SELECT subscription_id, customer_id, guild_id, status, plan_type,
                            current_period_end, created_at, updated_at
                     FROM stripe_subscriptions WHERE user_id = ?
                     ORDER BY updated_at DESC LIMIT 20`, [id]
                );
                result.manualGrant = await bot.database.getActiveManualGrant('user', id);
                result.managedGuilds = await svc.getEligibleGuildsForUser(id);
            } else {
                result.entitlement = await svc.getGuildEntitlement(id);
                result.guildSubscription = await bot.database.get(
                    `SELECT * FROM guild_subscriptions WHERE guild_id = ?`, [id]
                );
                result.stripeSubscriptions = await bot.database.all(
                    `SELECT subscription_id, customer_id, user_id, status, plan_type,
                            current_period_end, created_at, updated_at
                     FROM stripe_subscriptions WHERE guild_id = ?
                     ORDER BY updated_at DESC LIMIT 20`, [id]
                );
                result.manualGrant = await bot.database.getActiveManualGrant('guild', id);
                const guild = bot.client?.guilds?.cache?.get(id);
                result.guildInfo = guild ? { name: guild.name, memberCount: guild.memberCount, ownerId: guild.ownerId } : null;
            }

            return res.json(result);
        } catch (error) {
            bot.logger?.error('[BillingAdmin] Lookup failed:', error);
            return res.status(500).json({ error: 'Lookup failed' });
        }
    });

    /**
     * POST /api/admin/billing/grant
     * { scope: 'user'|'guild', targetId, plan: 'pro'|'enterprise', reason, expiresAt?: unixSec|null, days?: number }
     * expiresAt null / omitted + no days => lifetime grant.
     */
    router.post('/api/admin/billing/grant', ...mutationGuard, async (req, res) => {
        try {
            const { scope, targetId, plan, reason } = req.body || {};
            if (!reason || !String(reason).trim()) {
                return res.status(400).json({ error: 'A reason is required for manual grants' });
            }

            let expiresAt = null;
            if (req.body?.expiresAt) {
                expiresAt = Math.floor(Number(req.body.expiresAt));
                if (!Number.isFinite(expiresAt)) return res.status(400).json({ error: 'expiresAt must be a unix timestamp (seconds)' });
            } else if (req.body?.days) {
                const days = Number(req.body.days);
                if (!Number.isFinite(days) || days <= 0 || days > 3650) {
                    return res.status(400).json({ error: 'days must be between 1 and 3650' });
                }
                expiresAt = Math.floor(Date.now() / 1000) + Math.floor(days * 86400);
            }

            const grant = await bot.database.setManualPlanGrant(
                scope, targetId, plan, actorOf(req),
                { reason: String(reason).trim(), expiresAt }
            );

            const svc = getEntitlementService(bot);
            svc.clearCache(String(targetId));
            dashboard.clearUserPlanCache(String(targetId));

            return res.json({ success: true, grant });
        } catch (error) {
            const clientErrors = ['Invalid grant scope', 'Invalid plan', 'Invalid Discord ID', 'Expiration must be a future unix timestamp'];
            if (clientErrors.includes(error.message)) {
                return res.status(400).json({ error: error.message });
            }
            bot.logger?.error('[BillingAdmin] Grant failed:', error);
            return res.status(500).json({ error: 'Grant failed' });
        }
    });

    /**
     * POST /api/admin/billing/revoke { scope, targetId, reason }
     */
    router.post('/api/admin/billing/revoke', ...mutationGuard, async (req, res) => {
        try {
            const { scope, targetId, reason } = req.body || {};
            await bot.database.removeManualPlanGrant(scope, targetId, actorOf(req), reason ? String(reason).trim() : 'Revoked by admin');

            const svc = getEntitlementService(bot);
            svc.clearCache(String(targetId));
            dashboard.clearUserPlanCache(String(targetId));

            return res.json({ success: true });
        } catch (error) {
            const clientErrors = ['Invalid grant scope', 'Invalid plan', 'Invalid Discord ID'];
            if (clientErrors.includes(error.message)) {
                return res.status(400).json({ error: error.message });
            }
            bot.logger?.error('[BillingAdmin] Revoke failed:', error);
            return res.status(500).json({ error: 'Revoke failed' });
        }
    });

    /** GET /api/admin/billing/grants — all manual grants */
    router.get('/api/admin/billing/grants', ...readGuard, async (req, res) => {
        try {
            const grants = await bot.database.listManualPlanGrants();
            return res.json({ grants });
        } catch (error) {
            bot.logger?.error('[BillingAdmin] Grant list failed:', error);
            return res.status(500).json({ error: 'Failed to list grants' });
        }
    });

    /** GET /api/admin/billing/audit?limit=100 — entitlement audit log */
    router.get('/api/admin/billing/audit', ...readGuard, async (req, res) => {
        try {
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
            const entries = await bot.database.all(
                `SELECT * FROM entitlement_audit_log ORDER BY created_at DESC, id DESC LIMIT ?`, [limit]
            );
            return res.json({ entries });
        } catch (error) {
            bot.logger?.error('[BillingAdmin] Audit fetch failed:', error);
            return res.status(500).json({ error: 'Failed to load audit log' });
        }
    });

    /** GET /api/admin/billing/features — all feature rollout flags */
    router.get('/api/admin/billing/features', ...readGuard, async (req, res) => {
        try {
            const features = await bot.database.listFeatureRollouts();
            return res.json({ features });
        } catch (error) {
            bot.logger?.error('[BillingAdmin] Feature list failed:', error);
            return res.status(500).json({ error: 'Failed to list features' });
        }
    });

    /**
     * POST /api/admin/billing/features — create/update a rollout flag
     * { feature_key, name, description?, required_tier, rollout_status, area,
     *   enabled, enterprise_available_at?, pro_available_at?, free_available_at? }
     * Date fields accept unix seconds or null ("not scheduled for this tier").
     */
    router.post('/api/admin/billing/features', ...mutationGuard, async (req, res) => {
        try {
            const flag = await bot.database.upsertFeatureRollout(req.body || {}, actorOf(req));
            return res.json({ success: true, feature: flag });
        } catch (error) {
            if (error.message === 'Invalid feature key') {
                return res.status(400).json({ error: error.message });
            }
            bot.logger?.error('[BillingAdmin] Feature upsert failed:', error);
            return res.status(500).json({ error: 'Failed to save feature' });
        }
    });

    /** DELETE /api/admin/billing/features/:key */
    router.delete('/api/admin/billing/features/:key', ...mutationGuard, async (req, res) => {
        try {
            await bot.database.deleteFeatureRollout(req.params.key, actorOf(req));
            return res.json({ success: true });
        } catch (error) {
            bot.logger?.error('[BillingAdmin] Feature delete failed:', error);
            return res.status(500).json({ error: 'Failed to delete feature' });
        }
    });

    return router;
}

module.exports = createBillingAdminRoutes;
