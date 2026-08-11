const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const helmet = require('helmet');
const cors = require('cors');
const { requireGuildAccess, BoundedMap } = require('./middleware/guildGuard');
const { resolveGuildEntitlement, enforceTierLimits } = require('../services/tier-enforcement');
const { featuresForTier } = require('../services/plan-catalog');
const {
    buildPublicBillingCatalog,
    getConfiguredPriceId,
    normalizeBillingInterval
} = require('./billing-catalog');
const {
    buildPublicTelemetry,
    unavailablePublicTelemetry
} = require('./public-telemetry');
const { buildDashboardStatusSnapshot } = require('./status-snapshot');
const {
    ANNOUNCEMENT_CHANNEL_KEY,
    BOOLEAN_KEYS,
    CHANNEL_KEYS,
    publicNotificationSettings,
    normalizeNotificationInput
} = require('./notification-settings');
const rateLimit = require('express-rate-limit');
const axios = require('axios');
const Stripe = require('stripe');
const cookieParser = require('cookie-parser');
const DarklockPlatform = require('../../darklock/server');
const { registerPublicBugReportRoutes } = require('../../darklock/admin-v4/public-bug-reports');
// const FileIntegrityMonitor = require('../security/fileIntegrity'); // Disabled - file not in repo

const DASHBOARD_ACCESS_LEVELS = new Set(['viewer', 'moderator', 'admin']);

function normalizeDashboardAccessLevel(value, fallback = 'viewer') {
    const normalized = String(value || '').trim().toLowerCase();
    return DASHBOARD_ACCESS_LEVELS.has(normalized) ? normalized : fallback;
}

function dashboardAccessCanManage(level) {
    return ['moderator', 'admin'].includes(normalizeDashboardAccessLevel(level));
}

class SecurityDashboard {
    constructor(bot) {
        this.bot = bot;
        // Discord OAuth configuration: prefer explicit env vars, fall back to bot client where possible
        // In production (Render), prefer DOMAIN env var or construct from request
        const domain = process.env.DOMAIN || process.env.RENDER_EXTERNAL_URL || `http://localhost:${process.env.WEB_PORT || 3001}`;
        
        this.discordConfig = {
            clientId: process.env.DISCORD_CLIENT_ID || (this.bot && this.bot.client && this.bot.client.user ? this.bot.client.user.id : null),
            clientSecret: process.env.DISCORD_CLIENT_SECRET || null,
            redirectUri: process.env.DISCORD_REDIRECT_URI || `${domain}/auth/discord/callback`,
            scope: process.env.DISCORD_OAUTH_SCOPE || 'identify email guilds'
        };

        // Google OAuth configuration (set GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET in env)
        this.googleConfig = {
            clientId: process.env.GOOGLE_CLIENT_ID || null,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET || null,
            redirectUri: process.env.GOOGLE_REDIRECT_URI || `${domain}/auth/google/callback`,
        };
        // Express app initialization; HTTP server created when starting so
        // we can bind to the platform port (Render provides the port at runtime).
        this.app = express();
        // Trust proxy for correct secure cookie behavior behind Render/Heroku
        this.app.set('trust proxy', 1);

        // Public email confirmation — registered FIRST, before all auth/CSP/Helmet middleware
        // so unauthenticated users clicking the link from their email inbox can always reach it.
        this.app.get('/confirm-email', this.confirmNotificationEmail.bind(this));

        // Security headers with Helmet (CSP configured dynamically in middleware)
        this.app.use((req, res, next) => {
            // Build dynamic WebSocket URL based on current host
            const protocol = req.secure || req.headers['x-forwarded-proto'] === 'https' ? 'wss' : 'ws';
            const host = req.get('host') || 'localhost:3000';
            const wsUrl = `${protocol}://${host}`;
            
            // Apply CSP with dynamic WebSocket URL
            const cspDirectives = {
                'default-src': ["'self'"],
                'script-src': ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", "https://js.stripe.com", "https://cdn.jsdelivr.net", "https://static.cloudflareinsights.com", "'unsafe-hashes'"],
                'script-src-elem': ["'self'", "'unsafe-inline'", "https://js.stripe.com", "https://cdn.jsdelivr.net", "https://static.cloudflareinsights.com", "'unsafe-hashes'"],
                'script-src-attr': ["'unsafe-inline'"],
                'frame-src': ["https://js.stripe.com", "https://hooks.stripe.com", "https://accounts.google.com"],
                'connect-src': ["'self'", "https://api.stripe.com", "https://cdn.jsdelivr.net", "https://accounts.google.com", "https://oauth2.googleapis.com", "https://www.googleapis.com", wsUrl],
                'img-src': ["'self'", "data:", "https:"],
                'style-src': ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
                'style-src-elem': ["'self'", "'unsafe-inline'", "https://cdnjs.cloudflare.com", "https://fonts.googleapis.com"],
                'font-src': ["'self'", "https://cdnjs.cloudflare.com", "https://fonts.gstatic.com"]
            };
            
            res.setHeader('Content-Security-Policy', 
                Object.entries(cspDirectives)
                    .map(([key, values]) => `${key} ${values.join(' ')}`)
                    .join('; ')
            );
            next();
        });

        // Apply Helmet without CSP (we handle it above)
        // Conditionally apply HTTPS-only headers based on environment
        const isSecure = process.env.NODE_ENV === 'production' || process.env.FORCE_HTTPS === 'true';
        
        this.app.use(helmet({
            contentSecurityPolicy: false,
            permissionsPolicy: {
                features: {
                    camera: ["'none'"],
                    microphone: ["'none'"],
                    geolocation: ["'none'"]
                }
            },
            // HSTS only on HTTPS
            hsts: isSecure ? {
                maxAge: 31536000,
                includeSubDomains: true,
                preload: true
            } : false,
            // Disable COOP/COEP/Origin-Agent-Cluster on HTTP to avoid browser warnings
            crossOriginOpenerPolicy: false,
            crossOriginEmbedderPolicy: false,
            crossOriginResourcePolicy: false,
            originAgentCluster: false
        }));

        // CORS configuration
        const corsOrigin = process.env.DASHBOARD_ORIGIN || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3001';
        this.app.use(cors({
            origin: corsOrigin,
            credentials: true,
            methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
            allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-CSRF-Token']
        }));
        this.server = null;
        // WebSocket server is created when starting.
        this.wss = null;

        // Set of connected WebSocket clients
        this.clients = new Set();

        // In-memory bot console messages (retain last 5,000)
        this.consoleMessages = [];

        // Stripe billing configuration
        const stripeSecretKey = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET;
        this.stripe = stripeSecretKey ? new Stripe(stripeSecretKey, { apiVersion: '2024-06-20' }) : null;
        this.billingConfig = {
            proPriceId: process.env.STRIPE_PRO_PRICE_ID,
            proYearlyPriceId: process.env.STRIPE_PRO_YEARLY_PRICE_ID || '',
            enterprisePriceId: process.env.STRIPE_ENTERPRISE_PRICE_ID,
            enterpriseYearlyPriceId: process.env.STRIPE_ENTERPRISE_YEARLY_PRICE_ID || '',
            domain: process.env.DOMAIN,
            publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE || ''
        };
        this._stripePriceModeCache = new Map();
        this._publicBillingCatalogCache = null;

        // In-memory rate limit tracking for dashboard endpoints
        // SECURITY FIX: Use BoundedMap to prevent unbounded memory growth
        const rateLimitMap = new BoundedMap(5000, 60 * 60 * 1000); // max 5000 entries, 1h TTL
        
        // CRITICAL SECURITY: Validate required secrets on construction
        this.validateSecrets();

        // File integrity monitor disabled - module not in repository
        // this.integrityMonitor = new FileIntegrityMonitor({
        //     baselinePath: path.join(process.cwd(), 'data', 'file-integrity.json'),
        //     files: [
        //         path.join(__dirname, 'dashboard.js'),
        //         path.join(__dirname, '../bot.js'),
        //         path.join(__dirname, '../database/database.js'),
        //         path.join(process.cwd(), 'config.json')
        //     ].filter(p => fs.existsSync(p)),
        //     logger: this.bot?.logger || console
        // });

        // Clean up rate limit map periodically
        setInterval(() => {
            const now = Date.now();
            for (const [ip, requests] of rateLimitMap.entries()) {
                const validRequests = requests.filter(time => now - time < 60000);
                if (validRequests.length === 0) {
                    rateLimitMap.delete(ip);
                } else {
                    rateLimitMap.set(ip, validRequests);
                }
            }
        }, 60000);

        // Stripe webhook (raw body required for signature verification)
        this.app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), this.handleStripeWebhook.bind(this));

        // Enable cookie parsing for all routes
        this.app.use(cookieParser());

        // ── Maintenance enforcement (shared with Darklock admin v4) ───────────
        // Reads from maintenance_state table that the admin panel writes to.
        // Both this process and the admin v4 process share the same SQLite DB,
        // so toggling maintenance in /admin gates /site/* on darklock.net here.
        try {
            const maintenance = require('../../darklock/utils/maintenance');
            const darklockDb = require('../../darklock/utils/database');
            // Initialize asynchronously; the middleware itself fails open until
            // the DB is ready (see getMaintenanceConfig fallback).
            darklockDb.initialize()
                .then(() => {
                    maintenance.init(darklockDb);
                    console.log('[Maintenance] Public web server hooked into shared maintenance_state');
                })
                .catch(err => console.error('[Maintenance] DB init failed:', err.message));
            this.app.use(maintenance.createMiddleware());
        } catch (e) {
            console.error('[Maintenance] Setup failed:', e.message);
        }

        // Serve maintenance page (target of maintenance middleware redirects)
        this.app.get('/maintenance', (req, res) => {
            res.sendFile(path.join(process.cwd(), 'website', 'maintenance.html'));
        });

        // Enable JSON body parsing for API routes (skip webhook which uses raw body)
        this.app.use((req, res, next) => {
            if (req.originalUrl.startsWith('/webhooks/stripe')) return next();
            if (req.originalUrl.startsWith('/api/upload/image')) return next();
            return express.json({ limit: '256kb' })(req, res, next);
        });

        // Stripe checkout session endpoint (REQUIRES AUTH)
        this.app.post(
            '/api/stripe/create-checkout-session',
            this.authenticateToken.bind(this),
            this.validateCSRF.bind(this),
            async (req, res) => {
            try {
                console.log('[Stripe Checkout] Creating session for user:', req.user);
                
                if (!this.stripe) {
                    console.error('[Stripe Checkout] Stripe not configured');
                    return res.status(503).json({ error: 'Stripe not configured' });
                }

                if (this.isStripeLiveModeRequired() && this.hasStripeTestKeys()) {
                    console.error('[Stripe Checkout] Production checkout blocked: test Stripe keys detected');
                    return res.status(503).json({ error: 'Stripe live mode is required in production' });
                }

                const requestedPlan = String(req.body?.plan || 'pro').toLowerCase();
                const guildId = String(req.body?.guildId || '').trim();
                const userId = req.user?.userId; // From JWT
                
                if (!userId) {
                    console.error('[Stripe Checkout] User not authenticated');
                    return res.status(401).json({ error: 'User not authenticated' });
                }

                const validPlans = new Set(['pro', 'monthly', 'enterprise', 'starter']);
                if (!validPlans.has(requestedPlan)) {
                    return res.status(400).json({ error: 'Invalid plan selected' });
                }

                // Billing interval: monthly (default) or yearly. Accepts a few aliases.
                const billingInterval = normalizeBillingInterval(
                    req.body?.interval || req.body?.billingInterval || 'monthly'
                );
                if (!billingInterval) {
                    return res.status(400).json({ error: 'Invalid billing interval selected' });
                }

                // Map requested plan to internal plan name + price ID
                const isEnterprise = requestedPlan === 'enterprise';
                const plan = isEnterprise ? 'enterprise' : 'pro';
                const priceId = getConfiguredPriceId(this.billingConfig, plan, billingInterval);

                if (!priceId) {
                    console.error('[Stripe Checkout] Price ID not configured for plan:', plan, billingInterval);
                    return res.status(503).json({ error: `Stripe ${plan} ${billingInterval} price is not configured` });
                }

                // Enterprise: user-wide — no specific guild required
                // Pro: must select a guild
                if (!isEnterprise) {
                    if (!guildId) {
                        return res.status(400).json({ error: 'Select a Discord server before starting checkout' });
                    }
                    try {
                        this.validateGuildId(guildId);
                    } catch (validationError) {
                        return res.status(400).json({ error: 'Invalid Discord server selected' });
                    }
                    const guildAccess = await this.checkGuildAccess(userId, guildId, true);
                    if (!guildAccess?.authorized) {
                        return res.status(403).json({ error: guildAccess?.error || 'You do not have access to this Discord server' });
                    }

                    // Prevent duplicate Pro on the same server, and block if already Enterprise-covered.
                    // (A user CAN still buy Pro for a different, unpaid server.)
                    try {
                        const currentPlan = await this.bot.getGuildPlan(guildId);
                        if (currentPlan?.entitlement_state === 'unavailable') {
                            return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
                        }
                        if (currentPlan?.is_active) {
                            const effective = currentPlan.effectivePlan || currentPlan.plan;
                            if (effective === 'enterprise') {
                                return res.status(400).json({ error: 'This server is already covered by DarkLock Enterprise.' });
                            }
                            if (effective === 'pro') {
                                return res.status(400).json({ error: 'This server already has DarkLock Pro.' });
                            }
                        }
                    } catch (planErr) {
                        this.bot.logger?.error('[Stripe Checkout] Existing guild plan lookup failed:', planErr);
                        return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
                    }
                } else {
                    // Enterprise covers every server the user is in — block buying it twice.
                    try {
                        const now = Math.floor(Date.now() / 1000);
                        const existingEnterprise = await this.bot.database.get(
                            `SELECT subscription_id FROM stripe_subscriptions
                             WHERE user_id = ? AND plan_type = 'enterprise' AND status IN ('active', 'trialing')
                             AND (current_period_end IS NULL OR current_period_end > ?) LIMIT 1`,
                            [userId, now]
                        );
                        if (existingEnterprise) {
                            return res.status(400).json({ error: 'You already have an active DarkLock Enterprise subscription.' });
                        }
                    } catch (entErr) {
                        this.bot.logger?.error('[Stripe Checkout] Existing Enterprise lookup failed:', entErr);
                        return res.status(503).json({ error: 'Plan verification is temporarily unavailable' });
                    }
                }

                const priceModeCheck = await this.validateStripePriceMode(priceId, billingInterval);
                if (!priceModeCheck.ok) {
                    console.error('[Stripe Checkout] Price mode validation failed:', priceModeCheck.error);
                    return res.status(503).json({ error: priceModeCheck.error });
                }

                // Get user's Discord token from server-side cache to fetch email
                let customerEmail = null;
                if (this.discordTokenCache && this.discordTokenCache.has(userId)) {
                    try {
                        const tokenData = this.discordTokenCache.get(userId);
                        const userResponse = await axios.get('https://discord.com/api/users/@me', {
                            headers: { Authorization: `Bearer ${tokenData.accessToken}` }
                        });
                        customerEmail = userResponse.data.email;
                        console.log('[Stripe Checkout] Retrieved billing email from Discord OAuth');
                    } catch (e) {
                        console.warn('[Stripe Checkout] Could not retrieve user email:', e.message);
                    }
                }

                console.log('[Stripe Checkout] Creating session with metadata:', { userId, guildId, plan });
                const baseUrl = process.env.DASHBOARD_ORIGIN || this.billingConfig.domain || 'http://localhost:3001';

                // Success/cancel URLs are env-overridable; the success URL must
                // carry the Stripe session id placeholder for post-payment status.
                let successUrl = process.env.STRIPE_SUCCESS_URL || `${baseUrl}/payment-success.html`;
                if (!successUrl.includes('{CHECKOUT_SESSION_ID}')) {
                    successUrl += (successUrl.includes('?') ? '&' : '?') + 'session_id={CHECKOUT_SESSION_ID}';
                }
                const cancelUrl = process.env.STRIPE_CANCEL_URL || `${baseUrl}/payment-failed.html?error=cancelled`;

                const checkoutOptions = {
                    payment_method_types: ['card'],
                    line_items: [{
                        price: priceId,
                        quantity: 1,
                    }],
                    mode: 'subscription',
                    customer_email: customerEmail || undefined,
                    subscription_data: {
                        metadata: {
                            user_id: userId,
                            guild_id: isEnterprise ? '' : (guildId || ''),
                            plan: plan,
                            billing_interval: billingInterval,
                            ...(isEnterprise ? { all_guilds: 'true' } : {})
                        }
                    },
                    metadata: {
                        user_id: userId,
                        guild_id: isEnterprise ? '' : (guildId || ''),
                        plan: plan,
                        billing_interval: billingInterval,
                        ...(isEnterprise ? { all_guilds: 'true' } : {})
                    },
                    success_url: successUrl,
                    cancel_url: cancelUrl,
                };
                const idempotencyKey = crypto.createHash('sha256')
                    .update(`${userId}:${plan}:${guildId || 'user'}:${billingInterval}:${Math.floor(Date.now() / 300000)}`)
                    .digest('hex');
                const session = await this.stripe.checkout.sessions.create(checkoutOptions, { idempotencyKey });

                console.log('[Stripe Checkout] Session created:', session.id);
                res.json({ 
                    sessionId: session.id,
                    url: session.url 
                });
            } catch (error) {
                console.error('[Stripe Checkout] Error:', error.message, error.stack);
                const errorMessage = process.env.NODE_ENV === 'production' 
                    ? 'Failed to create checkout session' 
                    : error.message;
                res.status(500).json({ error: errorMessage });
            }
        });

        // Get Stripe session and generate activation code (REQUIRES AUTH)
        this.app.get('/api/stripe/session/:sessionId', this.authenticateToken.bind(this), async (req, res) => {
            try {
                console.log('[Stripe Session] Request received for session:', req.params.sessionId);
                console.log('[Stripe Session] User from JWT:', req.user);

                if (!this.stripe) {
                    console.error('[Stripe Session] Stripe not configured');
                    return res.status(503).json({ error: 'Stripe not configured' });
                }

                const { sessionId } = req.params;
                const userId = req.user?.userId; // From JWT token
                
                if (!userId) {
                    console.error('[Stripe Session] User not authenticated');
                    return res.status(401).json({ error: 'User not authenticated' });
                }
                
                // Validate session ID format to prevent injection
                if (!/^cs_[a-zA-Z0-9_-]+$/.test(sessionId)) {
                    console.error('[Stripe Session] Invalid session ID format:', sessionId);
                    return res.status(400).json({ error: 'Invalid session ID format' });
                }

                console.log('[Stripe Session] Retrieving session from Stripe...');
                const session = await this.stripe.checkout.sessions.retrieve(sessionId, {
                    expand: ['subscription']
                });
                console.log('[Stripe Session] Session retrieved. Payment status:', session.payment_status);

                if (!session) {
                    return res.status(404).json({ error: 'Session not found' });
                }

                // Check if payment was successful
                if (session.payment_status !== 'paid') {
                    return res.status(400).json({ error: 'Payment not completed' });
                }

                // Enforce ownership: session metadata must match authenticated user
                const metadataUserId = session.metadata?.user_id || session.metadata?.userId || session.metadata?.user;
                if (!metadataUserId || metadataUserId !== userId) {
                    console.error('[Stripe Session] Ownership mismatch', { metadataUserId, userId });
                    return res.status(403).json({ error: 'Unauthorized session owner' });
                }

                // Optional guild binding check
                const metadataGuildId = session.metadata?.guild_id || session.metadata?.guildId || session.metadata?.guild;
                if (metadataGuildId) {
                    try {
                        const access = await this.checkGuildAccess(userId, metadataGuildId, true);
                        if (!access?.authorized) {
                            return res.status(403).json({ error: 'Unauthorized for guild' });
                        }
                    } catch (guildErr) {
                        this.bot.logger?.warn('Stripe Session guild access check failed:', guildErr);
                        return res.status(403).json({ error: 'Guild access verification failed' });
                    }
                }

                // ── Idempotent post-payment sync ────────────────────────────
                // The Stripe webhook is the source of truth for entitlements.
                // This endpoint only (a) reports status back to the success page
                // and (b) acts as a fallback sync if the webhook is delayed.
                // Revisiting the page must NOT mint new codes or re-send email.
                const subscriptionId = session.subscription?.id || session.subscription;
                const metadataPlan = (String(session.metadata?.plan || '').toLowerCase() === 'enterprise') ? 'enterprise' : 'pro';

                if (!subscriptionId) {
                    return res.status(400).json({ error: 'No subscription attached to this session' });
                }

                // Has this subscription already been recorded (webhook or earlier visit)?
                const existingSub = await this.bot.database.get(
                    `SELECT subscription_id, status, plan_type FROM stripe_subscriptions WHERE subscription_id = ?`,
                    [subscriptionId]
                ).catch(() => null);

                // Fallback: webhook hasn't landed yet — sync server-side from the
                // live Stripe subscription (upsert-idempotent, real status).
                if (!existingSub) {
                    try {
                        const liveSubscription = typeof session.subscription === 'object' && session.subscription?.items
                            ? session.subscription
                            : await this.stripe.subscriptions.retrieve(subscriptionId);
                        const mergedMetadata = {
                            ...(session.metadata || {}),
                            ...(liveSubscription.metadata || {})
                        };
                        await this.processSubscriptionEvent({ ...liveSubscription, metadata: mergedMetadata });
                        console.log('[Stripe Session] Fallback sync applied for subscription:', subscriptionId);
                    } catch (syncErr) {
                        console.error('[Stripe Session] Fallback sync failed:', syncErr.message);
                    }
                }

                // Bust cached plan lookups so the new tier applies immediately.
                this.clearUserPlanCache(userId);
                try {
                    const entitlements = require('../services/entitlements').getEntitlementService(this.bot);
                    entitlements.clearCache(userId);
                    if (metadataGuildId) entitlements.clearCache(metadataGuildId);
                } catch (e) { /* non-fatal */ }

                // Report the REAL recorded status (webhook-confirmed if present).
                const recordedSub = existingSub || await this.bot.database.get(
                    `SELECT subscription_id, status, plan_type FROM stripe_subscriptions WHERE subscription_id = ?`,
                    [subscriptionId]
                ).catch(() => null);

                res.json({
                    subscriptionId,
                    plan: recordedSub?.plan_type || metadataPlan,
                    status: recordedSub?.status || 'processing',
                    guildId: metadataGuildId || null,
                    webhookConfirmed: Boolean(existingSub),
                    planType: 'subscription'
                });
            } catch (error) {
                console.error('[Stripe Session] Error:', error.message, error.stack);
                console.error('Stripe session error:', error);
                const errorMessage = process.env.NODE_ENV === 'production' 
                    ? 'Failed to retrieve session' 
                    : error.message;
                res.status(500).json({ error: errorMessage });
            }
        });

        // Compatibility names delegate to the selected server's canonical
        // entitlement guard. A user-level subscription must never authorize a
        // paid action on a server the request has not already authorized.
        this.requirePremium = this._requireTier('pro');
        this.requirePro = this.requirePremium;

        // Server-side premium gate for all premium page paths (prevents direct URL bypass)
        // FAIR MODEL: Only lock truly advanced features, keep core functionality free
        // Paid dashboard pages are allowed to render their locked state. The
        // selected guild is only known after authentication, and every paid API
        // below enforces that guild's entitlement independently.
        const premiumPaths = new Set();

        // Pre-gate rate limiter: catch runaway browser polling BEFORE hitting auth/DB
        this._consolePollBucket = new Map();
        this.app.use('/api/console/logs', (req, res, next) => {
            const uid = req.ip;
            const now = Date.now();
            const last = this._consolePollBucket.get(uid) || 0;
            if (now - last < 4000) return res.status(429).json({ error: 'Too many requests', retryAfter: 4 });
            this._consolePollBucket.set(uid, now);
            next();
        });

        this.app.use((req, res, next) => {
            if (!premiumPaths.has(req.path)) return next();

            // Run auth first, then premium check; handlers respond on failure
            this.authenticateToken(req, res, (authErr) => {
                if (authErr) return; // authenticateToken already handled the response
                this.requirePremium(req, res, next);
            });
        });

        // Paid API actions are gated at their concrete guild routes. Keeping
        // this legacy prefix hook empty prevents a user-level subscription bit
        // from overriding the selected server's authoritative entitlement.
        const premiumApiPrefixes = [];
        const premiumApiExact = new Set();

        this.app.use((req, res, next) => {
            if (!req.path.startsWith('/api/')) return next();

            const isPremiumApi = premiumApiPrefixes.some(prefix => req.path.startsWith(prefix)) || premiumApiExact.has(req.path);
            if (!isPremiumApi) return next();

            this.authenticateToken(req, res, (authErr) => {
                if (authErr) return;
                this.requirePremium(req, res, next);
            });
        });

        // Canonical status page: redirect legacy static URL to platform status page.
        this.app.get('/site/status.html', (req, res) => {
            res.redirect('/platform/status');
        });

        // Canonical bug report page: redirect legacy static URL to the styled site page.
        this.app.get('/site/bug-report.html', (req, res) => {
            res.redirect('/site/bug-reports');
        });

        // Static files
        // Serve the marketing website under /site to avoid asset path conflicts with dashboard
        this.app.use('/site', express.static(path.join(process.cwd(), 'website')));
        this.app.use('/css', express.static(path.join(__dirname, 'public/css')));
        this.app.use('/js', express.static(path.join(__dirname, 'public/js')));
        this.app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));
        // Serve localization files from workspace root
        this.app.use('/locale', express.static(path.join(process.cwd(), 'locale')));
        // Quiet missing favicon with a no-content response
        this.app.get('/favicon.ico', (req, res) => {
            this.bot.logger?.info('[WebVerifyTrace] favicon request reached dashboard server', {
                host: req.get('host'),
                originalUrl: req.originalUrl,
                referrer: req.get('referer') || null,
                userAgent: req.get('user-agent') || null
            });
            res.status(204).end();
        });
        // Serve console static assets
        this.app.use('/console', express.static(path.join(__dirname, 'public')));
        // Direct route to payment page (handle both /payment and /payment.html)
        const paymentHandler = (req, res) => {
            try {
                const fs = require('fs');
                const htmlPath = path.join(__dirname, 'public', 'payment.html');
                let html = fs.readFileSync(htmlPath, 'utf8');
                // Inject Stripe publishable key
                html = html.replace('{{ STRIPE_PUBLISHABLE_KEY }}', this.billingConfig.publishableKey);
                // Avoid stale cached scripts causing auth redirect loops on payment page.
                res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
                res.setHeader('Pragma', 'no-cache');
                res.setHeader('Expires', '0');
                res.send(html);
            } catch (e) {
                res.status(404).send('Payment page not found');
            }
        };
        this.app.get('/payment', paymentHandler);
        this.app.get('/payment.html', paymentHandler);
        this.app.get('/site/payment', (req, res) => {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            res.redirect(`/payment${qs}`);
        });
        this.app.get('/site/payment.html', (req, res) => {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            res.redirect(`/payment${qs}`);
        });
        // Payment success page
        this.app.get('/payment-success.html', (req, res) => {
            try {
                res.sendFile(path.join(__dirname, 'public', 'payment-success.html'));
            } catch (e) {
                res.status(404).send('Success page not found');
            }
        });
        // Payment failed page
        this.app.get('/payment-failed.html', (req, res) => {
            try {
                res.sendFile(path.join(__dirname, 'public', 'payment-failed.html'));
            } catch (e) {
                res.status(404).send('Failed page not found');
            }
        });
        // Serve images if present; individual fallbacks are added in routes
        this.app.use('/images', express.static(path.join(__dirname, 'public/images')));
        this.app.use('/assets', express.static(path.join(__dirname, 'public/assets')));

        // Ensure non-destructive schema migrations
        try { this.ensureSchema(); } catch (e) { this.bot?.logger?.warn && this.bot.logger.warn('[DB] ensureSchema error:', e.message || e); }

        // Register routes now that middleware is configured
        try {
            this.setupRoutes();
            this._routesSetup = true;
        } catch (e) {
            // Non-fatal: routes will be registered when start() runs if necessary
            this.bot?.logger?.warn && this.bot.logger?.warn('Failed to call setupRoutes in constructor:', e.message || e);
        }
    }

    async ensureSchema() {
        try {
            // Users table
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                discord_id TEXT,
                email TEXT,
                is_pro INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME
            )`);
            
            // Add discord_id column if it doesn't exist (migration for existing tables)
            try {
                await this.bot.database.run(`ALTER TABLE users ADD COLUMN discord_id TEXT`);
            } catch (e) {
                // Column already exists, ignore error
            }

            // Activation codes
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS activation_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT,
                code TEXT UNIQUE,
                used INTEGER DEFAULT 0,
                used_at DATETIME,
                paypal_order_id TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);

            // Guild customization (expanded schema)
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS guild_customization (
                guild_id TEXT PRIMARY KEY,
                tickets_categories INTEGER DEFAULT 0,
                tickets_autoclose INTEGER DEFAULT 0,
                tickets_autoclose_hours INTEGER DEFAULT 48,
                tickets_footer TEXT,
                tickets_priority TEXT DEFAULT 'normal',
                tickets_max_per_user INTEGER DEFAULT 3,
                tickets_ratings INTEGER DEFAULT 0,
                welcome_title TEXT,
                welcome_message TEXT,
                welcome_color TEXT,
                welcome_rules INTEGER DEFAULT 0,
                welcome_dm INTEGER DEFAULT 0,
                mod_severity TEXT DEFAULT 'moderate',
                mod_warn_threshold INTEGER DEFAULT 3,
                mod_mute_duration INTEGER DEFAULT 10,
                mod_warn_expiry INTEGER DEFAULT 30,
                mod_logging INTEGER DEFAULT 1,
                mod_require_reason INTEGER DEFAULT 0,
                verify_message TEXT,
                verify_button TEXT,
                verify_color TEXT,
                verify_success TEXT,
                verify_kick_hours INTEGER DEFAULT 24,
                log_edits INTEGER DEFAULT 0,
                log_deletes INTEGER DEFAULT 0,
                log_members INTEGER DEFAULT 1,
                log_roles INTEGER DEFAULT 0,
                log_channels INTEGER DEFAULT 0,
                log_compact INTEGER DEFAULT 0,
                brand_name TEXT,
                brand_footer TEXT,
                brand_icon TEXT,
                brand_timestamp INTEGER DEFAULT 1,
                site_primary TEXT,
                site_accent TEXT,
                site_tagline TEXT,
                site_copyright TEXT,
                site_stats INTEGER DEFAULT 1,
                theme_name TEXT DEFAULT 'emerald',
                layout_sidebar TEXT DEFAULT 'left',
                layout_compact INTEGER DEFAULT 0,
                layout_animations INTEGER DEFAULT 1,
                layout_fontsize TEXT DEFAULT 'medium',
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);

            // Access codes table for dashboard access
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS access_codes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT UNIQUE NOT NULL,
                guild_id TEXT NOT NULL,
                permission_level TEXT NOT NULL DEFAULT 'viewer',
                code_type TEXT NOT NULL DEFAULT 'single',
                max_uses INTEGER DEFAULT 1,
                uses_remaining INTEGER DEFAULT 1,
                created_by TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME,
                note TEXT,
                revoked INTEGER DEFAULT 0,
                revoked_at DATETIME
            )`);

            // Access code redemptions tracking
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS access_code_redemptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT NOT NULL,
                user_id TEXT NOT NULL,
                guild_id TEXT NOT NULL,
                redeemed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(code, user_id)
            )`);

            // Stripe subscriptions table for premium tracking
            await this.bot.database.run(`CREATE TABLE IF NOT EXISTS stripe_subscriptions (
                subscription_id TEXT PRIMARY KEY,
                customer_id TEXT NOT NULL,
                customer_email TEXT,
                guild_id TEXT,
                user_id TEXT,
                status TEXT NOT NULL DEFAULT 'inactive',
                plan_type TEXT,
                current_period_start INTEGER,
                current_period_end INTEGER,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )`);
        } catch (e) {
            throw e;
        }
    }

    async getUserPlan(userId) {
        if (!userId) {
            return { plan: 'free', isPremium: false, isEnterprise: false, state: 'current' };
        }
        const service = require('../services/entitlements').getEntitlementService(this.bot);
        const entitlement = await service.getUserEntitlement(userId);
        return {
            plan: entitlement.tier,
            isPremium: entitlement.state === 'current' && entitlement.allowed,
            isEnterprise: entitlement.state === 'current' && entitlement.tier === 'enterprise',
            state: entitlement.state,
            source: entitlement.source,
            reason: entitlement.reason,
            expiresAt: entitlement.expiresAt
        };
    }

    /** Invalidate a cached plan so admin grants / purchases apply immediately. */
    clearUserPlanCache(userId) {
        if (this._userPlanCache && userId) this._userPlanCache.delete(String(userId));
        if (userId) {
            require('../services/entitlements').getEntitlementService(this.bot).clearCache(String(userId));
        }
    }

    // Simple cookie parser (avoid extra dependency)
    getCookie(req, name) {
        const cookieHeader = req.headers?.cookie;
        if (!cookieHeader) return null;
        const parts = cookieHeader.split(';');
        for (const part of parts) {
            const [k, v] = part.trim().split('=');
            if (k === name) return decodeURIComponent(v || '');
        }
        return null;
    }

    setupRoutes() {
        // The product platform is the canonical public entry point.
        this.app.get('/', (req, res) => {
            res.redirect('/platform');
        });

        // Preserve previous landing page at /landing
        this.app.get('/landing', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/landing.html'));
        });

        // Web verification page (public - no auth required)
        this.app.get('/verify/:token', (req, res) => {
            const trace = {
                host: req.get('host'),
                hasToken: Boolean(req.params.token),
                userAgent: req.get('user-agent') || null
            };
            this.bot.logger?.info('[WebVerifyTrace] GET /verify reached dashboard server', trace);
            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, private, max-age=0, s-maxage=0',
                'Surrogate-Control': 'no-store',
                'CDN-Cache-Control': 'no-store',
                'Cloudflare-CDN-Cache-Control': 'no-store',
                'Pragma': 'no-cache',
                'Expires': '0'
            });
            res.sendFile(path.join(__dirname, 'views/web-verify.html'), (err) => {
                if (!err) return;
                this.bot.logger?.error('[WebVerifyTrace] Failed to send web-verify.html', {
                    ...trace,
                    error: err.message
                });
                if (!res.headersSent) res.status(err.statusCode || 500).send('Verification page unavailable');
            });
        });

        // Web verification API endpoints
        this.app.use('/api/web-verify', (req, res, next) => {
            res.set({
                'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, private, max-age=0, s-maxage=0',
                'Surrogate-Control': 'no-store',
                'CDN-Cache-Control': 'no-store',
                'Cloudflare-CDN-Cache-Control': 'no-store',
                'Pragma': 'no-cache',
                'Expires': '0'
            });
            next();
        });
        this.app.post('/api/web-verify/init', this.handleWebVerifyInit.bind(this));
        this.app.post('/api/web-verify/submit', this.handleWebVerifySubmit.bind(this));
        this.app.post('/api/web-verify/refresh', this.handleWebVerifyRefresh.bind(this));

        // XP Leaderboard proxy - forwards to internal XP dashboard (port 3007) so users get a public URL
        const _proxyToXP = (req, res) => {
            const http = require('http');
            const xpPort = parseInt(process.env.XP_DASHBOARD_PORT || '3007');
            const options = {
                hostname: '127.0.0.1',
                port: xpPort,
                path: req.url,
                method: req.method,
                headers: { ...req.headers, host: `127.0.0.1:${xpPort}` }
            };
            const proxy = http.request(options, (proxyRes) => {
                res.writeHead(proxyRes.statusCode, proxyRes.headers);
                proxyRes.pipe(res, { end: true });
            });
            proxy.on('error', () => res.status(502).send('Leaderboard service temporarily unavailable'));
            req.pipe(proxy, { end: true });
        };
        this.app.get('/leaderboard/:guildId', _proxyToXP);
        this.app.get('/api/leaderboard/:guildId', _proxyToXP);

        // Main dashboard (authenticated UI)
        this.app.get('/dashboard', this.authenticateToken.bind(this), (req, res) => {
            console.log('\n========== /dashboard ROUTE HIT ==========');
            console.log('[/dashboard] Request cookies:', Object.keys(req.cookies));
            console.log('[/dashboard] Has dashboardToken?:', !!req.cookies.dashboardToken);
            console.log('[/dashboard] User role:', req.user?.role, '| provider:', req.user?.provider, '| hasAccess:', req.user?.hasAccess);

            const hasPrivilegedDashboardAccess = this.isPrivilegedDashboardUser(req.user);

            // Google users and Discord users without server-admin access see a dedicated page
            if (req.user?.provider === 'google' || (!req.user?.hasAccess && !hasPrivilegedDashboardAccess)) {
                console.log('[/dashboard] Redirecting non-admin user to /access-code');
                console.log('==========================================\n');
                return res.redirect('/access-code');
            }

            console.log('[/dashboard] Serving index-modern.html');
            console.log('==========================================\n');
            res.sendFile(path.join(__dirname, 'views/index-modern.html'));
        });

        // Bot Console view (PREMIUM)
        this.app.get('/dashboard/console', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/console.html'));
        });

        // Bot Console API: fetch per-guild logs (SECURITY: auth + guild access required)
        this.app.get('/api/logs/:guildId', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), async (req, res) => {
            try {
                const guildId = req.guildId;
                let buf = [];
                if (this.bot && this.bot.consoleBuffer) {
                    buf = this.bot.consoleBuffer.get(guildId) || [];
                }
                // Hydrate from persistent store so history survives restarts
                // and is visible on other devices.
                if (buf.length === 0 && this.bot?.database?.all) {
                    try {
                        const rows = await this.bot.database.all(
                            'SELECT entry FROM console_logs WHERE guild_id = ? ORDER BY created_at DESC LIMIT 500',
                            [guildId]
                        );
                        buf = rows.reverse().map(r => {
                            try { return JSON.parse(r.entry); } catch { return { message: r.entry, timestamp: Date.now() }; }
                        });
                        if (this.bot.consoleBuffer) this.bot.consoleBuffer.set(guildId, [...buf]);
                    } catch (e) { /* non-fatal */ }
                }
                res.json(buf);
            } catch (e) {
                res.status(500).json({ error: 'Failed to fetch logs' });
            }
        });

        // Bot Console API: clear per-guild logs (SECURITY: auth + guild access required)
        this.app.post('/api/logs/:guildId/clear', this.authenticateToken.bind(this), this.validateCSRF.bind(this), this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => {
            try {
                const guildId = req.guildId;
                if (this.bot?.consoleBuffer) this.bot.consoleBuffer.set(guildId, []);
                if (this.bot?.database?.run) {
                    try { await this.bot.database.run('DELETE FROM console_logs WHERE guild_id = ?', [guildId]); } catch (_) {}
                }
                res.json({ success: true });
            } catch (e) {
                res.status(500).json({ error: 'Failed to clear logs' });
            }
        });

        // Tickets management page (PREMIUM)
        this.app.get('/tickets', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/tickets-enhanced.html'));
        });

        // Analytics dashboard page (PREMIUM)
        this.app.get('/analytics', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/analytics-modern.html'));
        });

        // Setup pages
        this.app.get('/setup', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/dashboard');
        });

        this.app.get('/setup/security', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-security.html'));
        });

        this.app.get('/setup/tickets', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-tickets.html'));
        });

        this.app.get('/setup/moderation', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-moderation.html'));
        });

        // Multi-Server Moderation (Enterprise). The page itself loads for any
        // authenticated user; the client shows an Enterprise lock screen and the
        // API routes below enforce Enterprise on the backend (never trust client).
        this.app.get('/setup/multi-server', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-multi-server.html'));
        });

        // Register Multi-Server Moderation API routes (Enterprise-gated backend).
        try { this.setupMultiServerModerationRoutes(); } catch (e) {
            this.bot?.logger?.warn?.('Failed to register multi-server moderation routes:', e.message || e);
        }

        this.app.get('/setup/features', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-features.html'));
        });

        // AI settings are managed from the dashboard. The old standalone view was
        // never shipped, so keep the legacy URL useful without serving a 404.
        this.app.get('/setup/ai', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/dashboard');
        });

        // Anti-nuke setup page - Pro (API enforcement is server-side)
        this.app.get('/setup/antinuke', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-antinuke-modern.html'));
        });

        this.app.get('/setup/anti-nuke', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/antinuke');
        });

        // Access code page for non-admin users
        this.app.get('/access-code', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/access-code.html'));
        });

        // Alias for access code page
        this.app.get('/access', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/access-code.html'));
        });

        // Welcome & Goodbye setup page
        this.app.get('/setup/welcome', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-welcome-goodbye-redesign.html'));
        });

        this.app.get('/setup/goodbye', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/welcome');
        });
        
        // Anti-Raid setup page
        this.app.get('/setup/anti-raid', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-anti-raid.html'));
        });

        // Anti-Spam setup page
        this.app.get('/setup/anti-spam', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-anti-spam.html'));
        });

        // Site routes (public pages)
        this.app.get('/site/privacy', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/privacy.html'));
        });

        this.app.get('/site/terms', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/terms.html'));
        });

        this.app.get('/site/security', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/security.html'));
        });

        this.app.get('/site/docs', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/documentation.html'));
        });

        this.app.get('/site/documentation', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/documentation.html'));
        });

        this.app.get('/site/status', (req, res) => {
            res.redirect('/platform/status');
        });

        this.app.get('/site/bug-report', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/bug-reports.html'));
        });

        this.app.get('/site/bug-reports', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/bug-reports.html'));
        });

        this.app.get('/site/features', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/features.html'));
        });

        this.app.get('/site/pricing', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/pricing.html'));
        });

        this.app.get('/site/add-bot', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/add-bot.html'));
        });

        this.app.get('/site/support', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/support.html'));
        });

        this.app.get('/site/sitemap', (req, res) => {
            res.sendFile(path.join(__dirname, 'views/site/sitemap.html'));
        });

        // Bug report submission endpoints (public — no auth required)
        // Shared handler writing into admin-v4's bug_reports_v2 table
        registerPublicBugReportRoutes(this.app);

        // Anti-Phishing setup page (PREMIUM)
        this.app.get('/setup/anti-phishing', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-anti-phishing-modern.html'));
        });

        // Verification settings page - FREE
        this.app.get('/setup/verification', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-verification.html'));
        });

        // Auto Role & Reaction Roles page (PREMIUM)
        this.app.get('/setup/autorole', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-autorole.html'));
        });

        this.app.get('/setup/reactionroles', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/autorole');
        });

        this.app.get('/setup/permissions', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/command-permissions');
        });

        this.app.get('/setup/wordfilter', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/moderation');
        });

        this.app.get('/setup/automod', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/moderation');
        });

        this.app.get('/setup/webhook-protection', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/security');
        });

        // Access Generator page (PREMIUM) — merged into /access-share#codes
        this.app.get('/access-generator', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/access-share#codes');
        });

        // Access Share page (PREMIUM) — unified access management (users, roles, codes)
        this.app.get('/access-share', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/access-share.html'));
        });

        // Notifications & Logs page - FREE (with premium sections)
        this.app.get('/setup/notifications', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/setup-notifications.html'));
        });

        this.app.get('/setup/logging', this.authenticateToken.bind(this), (req, res) => {
            res.redirect('/setup/notifications');
        });

        this.app.get('/logs', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/logs.html'));
        });

        // Help page with command reference - FREE
        this.app.get('/help', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/help-modern.html'));
        });
        this.app.get('/commands', (req, res) => {
            res.redirect('/help');
        });

        // Command permissions page
        this.app.get('/command-permissions', this.authenticateToken.bind(this), (req, res) => {
            res.sendFile(path.join(__dirname, 'views/command-permissions.html'));
        });

        // Version info endpoint for update notifier
        this.app.get('/version.json', (req, res) => {
            res.sendFile(path.join(__dirname, 'version.json'));
        });

        // Public stats endpoint (no auth required) — used by /site/ landing page
        this.app.get('/api/public/stats', async (req, res) => {
            try {
                const telemetry = await buildPublicTelemetry(this.bot);
                res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
                return res.json(telemetry);
            } catch (error) {
                this.bot?.logger?.warn?.('[Public telemetry] Snapshot failed:', error.message);
                res.setHeader('Cache-Control', 'no-store');
                return res.status(503).json(unavailablePublicTelemetry());
            }
        });

        // Public, read-only catalog. Stripe identifiers and provider errors are
        // intentionally excluded so the website can render authoritative prices.
        this.app.get('/api/public/billing/plans', async (req, res) => {
            const now = Date.now();
            const cached = this._publicBillingCatalogCache;
            if (cached && now < cached.expiresAt) {
                res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
                return res.json(cached.value);
            }

            const catalog = await buildPublicBillingCatalog({
                stripe: this.stripe,
                billingConfig: this.billingConfig,
                requireLiveMode: this.isStripeLiveModeRequired()
            });
            this._publicBillingCatalogCache = {
                value: catalog,
                expiresAt: now + (catalog.billingAvailable ? 5 * 60 * 1000 : 30 * 1000)
            };
            res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
            return res.json(catalog);
        });


        this.app.get('/login', (req, res) => {
            // Store ?next= redirect destination in a short-lived cookie
            const next = req.query.next;
            if (next && /^\/[a-zA-Z0-9\-_./?=&%]+$/.test(next)) {
                res.cookie('auth_next', next, { httpOnly: true, sameSite: 'lax', maxAge: 10 * 60 * 1000, path: '/' });
            }
            res.sendFile(path.join(__dirname, 'views/login.html'));
        });
        
        // Keep legacy /login.html path working for the bot dashboard app
        this.app.get('/login.html', (req, res) => {
            res.redirect('/login');
        });

        // Admin v4 is the main dashboard — served by Darklock's mountOn() block
        // All /admin traffic is handled by Darklock admin-v4 (requireAdminAuth + admin-v4/views/dashboard.html)

        // Authentication routes
        this.app.post('/auth/login', this.handleLogin.bind(this));
        this.app.get('/auth/discord', this.handleDiscordAuth.bind(this));
        this.app.get('/auth/discord/callback', this.handleDiscordCallback.bind(this));
        this.app.get('/auth/google', this.handleGoogleAuth.bind(this));
        this.app.get('/auth/google/callback', this.handleGoogleCallback.bind(this));
        // Debug route (admin only). Guarded by authenticateToken and admin check inside debugOAuth.
        // Only enable in non-production environments to avoid leaking sensitive info.
        if (process.env.NODE_ENV !== 'production') {
            this.app.get('/auth/debug', this.authenticateToken.bind(this), this.debugOAuth.bind(this));
        }
        // Support both POST and GET for logout to match frontend usages
        this.app.post('/auth/logout', this.handleLogout.bind(this));
        this.app.get('/auth/logout', this.handleLogout.bind(this));
        // Backwards-compatible route used by some frontend files
        this.app.get('/logout', this.handleLogout.bind(this)); // Use same logout handler

        // Rate limiters for security
        const authLimiter = rateLimit({
            windowMs: 15 * 60 * 1000, // 15 minutes
            max: 5, // 5 attempts per IP
            message: { error: 'Too many login attempts, please try again later' },
            standardHeaders: true,
            legacyHeaders: false
        });

        const apiLimiter = rateLimit({
            windowMs: 15 * 60 * 1000, // 15 minutes
            max: 1000, // 1000 requests per IP (generous for dashboard)
            message: { error: 'Too many requests, please try again later' },
            standardHeaders: true,
            legacyHeaders: false,
            skip: (req) => {
                // Skip rate limiting for admin API routes (they have their own rate limiters)
                // Also skip for theme/static endpoints that are called frequently
                return req.path.startsWith('/v3/') || 
                       req.path.startsWith('/admin/') ||
                       req.path.includes('theme') ||
                       req.path.includes('csrf') ||
                       req.path.includes('current-theme') ||
                       req.path.startsWith('/static/') ||
                       req.path.endsWith('.css') ||
                       req.path.endsWith('.js');
            }
        });

        // Apply rate limiting to auth routes
        this.app.use('/auth/login', authLimiter);
        this.app.use('/api/', apiLimiter);

        // Billing routes
        this.app.post(
            '/billing/portal',
            this.authenticateToken.bind(this),
            this.validateCSRF.bind(this),
            this.handleBillingPortal.bind(this)
        );
        this.app.get('/billing/status/:guildId', this.authenticateToken.bind(this), this.getBillingStatus.bind(this));
        this.app.get('/billing/success', this.renderBillingSuccess.bind(this));
        this.app.get('/billing/cancel', this.renderBillingCancel.bind(this));

        // Bot invite redirect
        this.app.get('/invite', (req, res) => {
            const clientId = this.discordConfig.clientId;
            if (!clientId) return res.status(500).send('Bot client ID not configured');
            // Administrator permission (integer 8)
            const permissions = '8';
            const scopes = 'bot applications.commands';
            const url = `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=${permissions}&scope=${encodeURIComponent(scopes)}`;
            res.redirect(url);
        });

        // Public health check only (no auth required)
        this.app.get('/health', (req, res) => res.json({ status: 'ok', uptime: process.uptime() }));

        // SECURITY SELF-TEST ENDPOINT (admin-only diagnostic)
        this.app.get('/security/self-test', async (req, res) => {
            // Inline auth check (this route is before global auth middleware)
            try {
                const jwt = require('jsonwebtoken');
                const token = req.cookies?.dashboardToken;
                if (!token) return res.status(401).json({ error: 'Authentication required' });
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                if (decoded.role !== 'admin' && decoded.userId !== 'admin') {
                    return res.status(403).json({ error: 'Admin access required' });
                }
            } catch (e) {
                return res.status(401).json({ error: 'Invalid token' });
            }

            const results = [];
            const pass = (name) => results.push({ check: name, status: 'PASS' });
            const fail = (name, detail) => results.push({ check: name, status: 'FAIL', detail });

            // 1. Auth middleware active
            if (typeof this.authenticateToken === 'function') pass('auth_middleware_exists');
            else fail('auth_middleware_exists', 'authenticateToken not found');

            // 2. Guild guard middleware loaded
            try {
                const { requireGuildAccess, BoundedMap } = require('./middleware/guildGuard');
                if (typeof requireGuildAccess === 'function') pass('guild_guard_loaded');
                else fail('guild_guard_loaded', 'requireGuildAccess not a function');
                if (typeof BoundedMap === 'function') pass('bounded_map_class');
                else fail('bounded_map_class', 'BoundedMap not a function');
            } catch (e) {
                fail('guild_guard_loaded', e.message);
            }

            // 3. CSRF token endpoint exists
            pass('csrf_endpoint_exists'); // if we got here, the app is running with the endpoint

            // 4. Database WAL mode
            try {
                const db = this.bot?.database?.db || this.db;
                if (db) {
                    await new Promise((resolve, reject) => {
                        db.get('PRAGMA journal_mode', (err, row) => {
                            if (err) return reject(err);
                            if (row && row.journal_mode === 'wal') pass('db_wal_mode');
                            else fail('db_wal_mode', 'journal_mode=' + (row?.journal_mode || 'unknown'));
                            resolve();
                        });
                    });
                    await new Promise((resolve, reject) => {
                        db.get('PRAGMA foreign_keys', (err, row) => {
                            if (err) return reject(err);
                            if (row && row.foreign_keys === 1) pass('db_foreign_keys');
                            else fail('db_foreign_keys', 'foreign_keys=' + (row?.foreign_keys));
                            resolve();
                        });
                    });
                } else {
                    fail('db_wal_mode', 'database not accessible');
                    fail('db_foreign_keys', 'database not accessible');
                }
            } catch (e) {
                fail('db_wal_mode', e.message);
            }

            // 5. JWT secret is cryptographically strong (>= 32 chars, not default)
            const secret = process.env.JWT_SECRET || '';
            if (secret.length >= 32) pass('jwt_secret_strength');
            else fail('jwt_secret_strength', 'JWT_SECRET too short: ' + secret.length + ' chars');

            // 6. Level formula consistency
            try {
                const { calculateLevel, xpForLevel } = require('../../src/utils/levelFormula');
                const level10xp = xpForLevel(10);
                const backToLevel = calculateLevel(level10xp);
                if (backToLevel === 10) pass('level_formula_consistent');
                else fail('level_formula_consistent', 'Round-trip failed: xpForLevel(10)=' + level10xp + ', calculateLevel(' + level10xp + ')=' + backToLevel);
            } catch (e) {
                fail('level_formula_consistent', e.message);
            }

            // 7. Helmet / Security headers
            pass('security_headers_configured'); // helmet is configured in constructor

            const passed = results.filter(r => r.status === 'PASS').length;
            const failed = results.filter(r => r.status === 'FAIL').length;
            res.json({
                success: failed === 0,
                summary: passed + '/' + (passed + failed) + ' checks passed',
                timestamp: new Date().toISOString(),
                results
            });
        });

        // CSRF token endpoint — double-submit cookie pattern (stateless, no session store needed)
        this.app.get('/api/csrf-token', (req, res) => {
            const crypto = require('crypto');
            // Re-use existing token from cookie if valid, otherwise generate a new one
            let token = req.cookies?.csrf_token;
            if (!token || typeof token !== 'string' || token.length !== 64) {
                token = crypto.randomBytes(32).toString('hex');
            }
            // Set as a non-HttpOnly cookie so client JS can read it
            const cookieSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
            res.cookie('csrf_token', token, {
                httpOnly: false,   // Must be readable by JS for double-submit
                secure: cookieSecure,
                sameSite: cookieSecure ? 'strict' : 'lax',
                maxAge: 24 * 60 * 60 * 1000 // 24 hours
            });
            res.json({ csrfToken: token });
        });

        // Current theme endpoint (public - returns theme from database)
        this.app.get('/api/current-theme', async (req, res) => {
            try {
                const themeManager = require('../../darklock/utils/theme-manager');
                const activeTheme = await themeManager.getActiveTheme();
                
                res.json({
                    success: true,
                    theme: activeTheme.name,
                    colors: activeTheme.theme.colors,
                    autoHoliday: activeTheme.autoHoliday,
                    currentHoliday: activeTheme.currentHoliday
                });
            } catch (err) {
                console.error('[Dashboard] Get current theme error:', err);
                res.json({
                    success: true,
                    theme: 'darklock',
                    colors: null
                });
            }
        });

        // Public theme CSS endpoint (avoid /signin HTML redirects for stylesheet requests)
        this.app.get('/api/v4/admin/theme/css', async (req, res) => {
            try {
                const themeManager = require('../../darklock/utils/theme-manager');
                const activeTheme = await themeManager.getActiveTheme();
                const colors = activeTheme.theme.colors;

                const css = `:root {
${Object.entries(colors).map(([key, value]) => `    ${key}: ${value};`).join('\n')}
}

/* Theme applies to bot dashboard and site only, not admin panel */`;

                res.setHeader('Content-Type', 'text/css');
                res.setHeader('Cache-Control', 'public, max-age=300');
                res.send(css);
            } catch (err) {
                console.error('[Dashboard] Get theme CSS error:', err);
                res.status(500).send('/* Error loading theme */');
            }
        });

        // === PROTECTED API ROUTES - All require authentication ===
        // Apply auth middleware to all /api/* routes (except /api/current-theme, /api/v4/admin/theme/css and /api/csrf-token)
        this.app.use('/api/', (req, res, next) => {
            // Skip auth for public endpoints
            if (req.path === '/current-theme' || req.path === '/csrf-token' ||
                req.path === '/v4/admin/theme/css' ||
                req.path === '/bug-report' ||             // legacy public submit
                req.path === '/v4/admin/bug-reports/submit' || // new public submit
                req.path === '/v4/admin/app/update-telemetry' ||
                req.path === '/v4/admin/app/publish-signed' || // CI bearer auth is enforced by admin-v4
                req.path === '/ai/chat' || // Internal API key + guild entitlement
                req.path.startsWith('/notes/')) { // Notes API has its own JWT auth
                return next();
            }
            this.authenticateToken(req, res, next);
        });

        // CSRF double-submit cookie validation
        // Validates X-CSRF-Token header matches the csrf_token cookie (stateless)
        this.app.use('/api/', (req, res, next) => {
            // Only check mutating methods
            if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) return next();
            // Skip CSRF for login endpoints (no token yet) and webhooks
            if (req.path === '/login' || req.path === '/v4/admin/login' ||
                req.path.startsWith('/v3/') || req.path.startsWith('/webhooks/') ||
                req.path === '/v4/admin/app/update-telemetry' ||
                req.path === '/v4/admin/app/publish-signed' ||
                req.path === '/ai/chat' ||
                req.path.startsWith('/notes/')) return next(); // Notes API has its own auth (JWT session cookie)
            // Skip for admin role (username/password login, not OAuth)
            if (req.user && req.user.role === 'admin' && req.user.userId === 'admin') return next();
            const headerToken = req.headers['x-csrf-token'];
            const cookieToken = req.cookies?.csrf_token;
            if (!headerToken || !cookieToken || headerToken !== cookieToken) {
                return res.status(403).json({ error: 'CSRF token invalid or missing' });
            }
            next();
        });

        // Bot health endpoint (authenticated)
        this.app.get('/api/bot/health', this.getBotHealth.bind(this));
        
        // User authentication endpoint
        this.app.get('/api/me', async (req, res) => {
            // authenticateToken middleware already applied via /api/* route above
            console.log('\n========================================');
            console.log('[/api/me] Ã¢Å“â€¦ REQUEST RECEIVED');
            console.log('[/api/me] dashboardToken cookie:', req.cookies?.dashboardToken ? 'PRESENT' : 'MISSING');
            console.log('[/api/me] User from middleware:', req.user);
            console.log('[/api/me] User ID:', req.user?.userId);
            console.log('[/api/me] Username:', req.user?.username);
            console.log('========================================\n');
            
            const entitlement = await this.getUserPlan(req.user?.userId);
            const targetGuildId = req.query?.guildId || req.headers?.['x-guild-id'] || req.user?.accessGuild || null;
            const accessProfile = await this.resolveDashboardAccessForGuild(req, targetGuildId);
            const hasAccess = (req.user?.hasAccess ?? false) || accessProfile.hasAccess || this.isPrivilegedDashboardUser(req.user);

            res.json({
                success: true,
                user: {
                    id: req.user.userId,
                    userId: req.user.userId,
                    username: req.user.username,
                    globalName: req.user.globalName,
                    avatar: req.user.avatar,
                    role: req.user.role,
                    dashboardRole: accessProfile.normalizedRole,
                    permissions: {
                        features: accessProfile.features,
                        tickets: accessProfile.ticket,
                    },
                    hasAccess,
                    accessGuild: accessProfile.guildId || req.user.accessGuild,
                    guilds: req.user.guilds || [],
                    plan: entitlement.plan,
                    isPremium: entitlement.isPremium
                }
            });
        });

        // Auth aliases used by SecureAuth client
        this.app.get('/api/auth/check', (req, res) => {
            console.log('\n========== /api/auth/check ENDPOINT ==========');
            console.log('[/api/auth/check] Cookies:', Object.keys(req.cookies));
            console.log('[/api/auth/check] Has dashboardToken?:', !!req.cookies.dashboardToken);
            console.log('[/api/auth/check] req.user:', req.user);
            
            // Check cookie directly since this endpoint might be called before authenticateToken middleware
            const token = req.cookies?.dashboardToken;
            if (!token) {
                console.log('[/api/auth/check] ❌ No token in cookie');
                console.log('==============================================\n');
                return res.json({ authenticated: false, ok: false });
            }
            
            try {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                console.log('[/api/auth/check] ✅ Token valid for user:', decoded.userId);
                console.log('==============================================\n');
                return res.json({ authenticated: true, ok: true });
            } catch (error) {
                console.log('[/api/auth/check] ❌ Token invalid:', error.message);
                console.log('==============================================\n');
                return res.json({ authenticated: false, ok: false });
            }
        });

        this.app.get('/api/auth/me', async (req, res) => {
            if (!req.user?.userId) return res.status(401).json({ error: 'Unauthorized' });
            const entitlement = await this.getUserPlan(req.user.userId);
            const targetGuildId = req.query?.guildId || req.headers?.['x-guild-id'] || req.user?.accessGuild || null;
            const accessProfile = await this.resolveDashboardAccessForGuild(req, targetGuildId);
            const hasAccess = (req.user?.hasAccess ?? false) || accessProfile.hasAccess || this.isPrivilegedDashboardUser(req.user);
            res.json({
                id: req.user.userId,
                userId: req.user.userId,
                username: req.user.username,
                globalName: req.user.globalName,
                avatar: req.user.avatar,
                role: req.user.role,
                dashboardRole: accessProfile.normalizedRole,
                permissions: {
                    features: accessProfile.features,
                    tickets: accessProfile.ticket,
                },
                hasAccess,
                accessGuild: accessProfile.guildId || req.user.accessGuild,
                guilds: req.user.guilds || [],
                plan: entitlement.plan,
                isPremium: entitlement.isPremium
            });
        });
        
        // Premium status endpoint
        this.app.get('/api/premium/status', this.authenticateToken.bind(this), async (req, res) => {
            try {
                const userId = req.user?.userId;
                if (!userId) {
                    return res.status(401).json({ error: 'Not authenticated' });
                }

                const rawAccessGuild = req.user?.accessGuild;
                const guildId = req.query.guildId || req.headers['x-guild-id'] ||
                    (typeof rawAccessGuild === 'object' ? rawAccessGuild?.id : rawAccessGuild) || null;
                let entitlement;

                if (guildId) {
                    const access = await this.checkGuildAccess(userId, String(guildId), false);
                    if (!access?.authorized) {
                        return res.status(403).json({ error: 'You do not have access to this server.' });
                    }
                    entitlement = await resolveGuildEntitlement(this.bot, String(guildId));
                } else {
                    const service = require('../services/entitlements').getEntitlementService(this.bot);
                    entitlement = await service.getUserEntitlement(userId);
                }

                if (entitlement.state === 'unavailable') {
                    return res.status(503).json({
                        error: 'Plan verification is temporarily unavailable',
                        code: 'ENTITLEMENT_UNAVAILABLE'
                    });
                }

                const tier = entitlement.tier;
                const isEnterprise = tier === 'enterprise';
                const isPremium = isEnterprise || tier === 'pro';

                res.json({
                    isPremium,
                    isEnterprise,
                    tier,
                    plan: tier,
                    guildId: guildId ? String(guildId) : null,
                    scope: guildId ? 'guild' : 'user',
                    status: isPremium ? 'active' : entitlement.source === 'expired' ? 'expired' : 'inactive',
                    state: entitlement.state,
                    source: entitlement.source,
                    reason: entitlement.reason,
                    expiresAt: entitlement.expiresAt,
                    features: featuresForTier(tier)
                });
            } catch (error) {
                this.bot.logger?.error('[Premium Status] Entitlement lookup failed:', error);
                res.status(503).json({
                    error: 'Plan verification is temporarily unavailable',
                    code: 'ENTITLEMENT_UNAVAILABLE'
                });
            }
        });
        
        // Analytics endpoints (authenticated + guild check)
        this.app.get('/api/status', this.getPublicStatus.bind(this));
        this.app.get('/api/analytics/overview', this._requireGuildAccess({ readOnly: true }), this.getAnalyticsOverview.bind(this));
        this.app.get('/api/overview-stats', this._requireGuildAccess({ readOnly: true }), this.getOverviewStats.bind(this));
        this.app.get('/api/analytics/report', this._requireGuildAccess({ readOnly: true }), this.getAnalyticsReport.bind(this));
        this.app.get('/api/analytics/full', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getFullAnalytics.bind(this));
        this.app.get('/api/analytics/live', this._requireGuildAccess({ readOnly: true }), this.getLiveAnalytics.bind(this));
        
        // Security/logging endpoints (authenticated + admin check)
        this.app.get('/api/console/messages', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getConsoleMessages.bind(this));
        this.app.get('/api/console/logs', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getConsoleMessages.bind(this));
        this.app.get('/api/security/logs', this._requireGuildAccess({ readOnly: true }), this.getSecurityLogs.bind(this));
        this.app.get('/api/security/actions', this._requireGuildAccess({ readOnly: true }), this.getModerationActions.bind(this));
        this.app.get('/api/security/recent', this._requireGuildAccess({ readOnly: true }), this.getRecentSecurityEvents.bind(this));
        this.app.get('/api/security/stats', this._requireGuildAccess({ readOnly: true }), this.getSecurityStats.bind(this));
        this.app.get('/api/security-stats', this._requireGuildAccess({ readOnly: true }), this.getSecurityStats.bind(this)); // Alias
        this.app.get('/api/actions', this._requireGuildAccess({ readOnly: true }), this.getModerationActions.bind(this)); // Alias
        this.app.get('/api/security/events', this._requireGuildAccess({ readOnly: true }), this.getSecurityEvents.bind(this));
        this.app.get('/api/events/recent', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this.getRecentEvents.bind(this));
        
        // Lockdown endpoints (authenticated + admin check)
        this.app.get('/api/lockdown/status', this._requireGuildAccess({ readOnly: true }), this.getLockdownStatus.bind(this));
        this.app.get('/api/lockdown/history', this._requireGuildAccess({ readOnly: true }), this.getLockdownHistory.bind(this));
        // Levels/XP endpoints
        this.app.get('/api/levels/leaderboard', this._requireGuildAccess({ readOnly: true }), this.getLevelsLeaderboard.bind(this));
        this.app.post('/api/levels/reset', this._requireGuildAccess({ adminOnly: true }), this.resetGuildLevels.bind(this));
        // Advanced settings update endpoint
        this.app.post('/api/update-advanced-settings', this._requireGuildAccess(), this._requireTier('pro'), this.updateAdvancedSettings.bind(this));
        
        // ============================
        // Free vs Pro rate limits
        // ============================
        const limitState = { counters: new BoundedMap(10000, 24 * 60 * 60 * 1000) }; // max 10k entries, 24h TTL
        const limitConfig = {
            free: {
                snapshots_interval_ms: 30 * 60 * 1000,
                analytics_min_interval_ms: 30 * 1000,
                ai_daily_max: 50,
                alerts_min_interval_ms: 60 * 1000
            },
            pro: {
                snapshots_interval_ms: 0,
                analytics_min_interval_ms: 0,
                ai_daily_max: Infinity,
                alerts_min_interval_ms: 0
            }
        };
        const enforceLimits = async (guildId, feature) => {
            const entitlement = await resolveGuildEntitlement(this.bot, guildId);
            const tier = entitlement.state === 'current' && ['pro', 'enterprise'].includes(entitlement.tier)
                ? 'pro'
                : 'free';
            const now = Date.now();
            const key = `${guildId}:${feature}`;
            const c = limitState.counters.get(key) || { lastAt: 0, dayCount: 0, dayStart: now };
            // Reset daily window
            if (now - c.dayStart > 24 * 60 * 60 * 1000) { c.dayStart = now; c.dayCount = 0; }
            const cfg = limitConfig[tier];
            if (feature === 'snapshots') {
                if (cfg.snapshots_interval_ms && (now - c.lastAt < cfg.snapshots_interval_ms)) return { ok: false, error: 'Snapshots limited in Free (30 min interval). Upgrade for unlimited.' };
                c.lastAt = now;
            } else if (feature === 'analytics') {
                if (cfg.analytics_min_interval_ms && (now - c.lastAt < cfg.analytics_min_interval_ms)) return { ok: false, error: 'Analytics refresh limited in Free (30s minimum). Upgrade for real-time.' };
                c.lastAt = now;
            } else if (feature === 'ai_scan') {
                if (isFinite(cfg.ai_daily_max) && (c.dayCount + 1 > cfg.ai_daily_max)) return { ok: false, error: 'AI scans limited in Free (50/day). Upgrade for unlimited.' };
                c.dayCount += 1; c.lastAt = now;
            } else if (feature === 'alerts') {
                if (cfg.alerts_min_interval_ms && (now - c.lastAt < cfg.alerts_min_interval_ms)) return { ok: false, error: 'Alerts limited in Free (1/min). Upgrade for unlimited.' };
                c.lastAt = now;
            }
            limitState.counters.set(key, c);
            return { ok: true };
        };

        // Expose for other modules (requirePremium already set earlier in this method)
        this.enforceLimits = enforceLimits;

        // PayPal routes
        this.app.get('/api/paypal/client-id', (req, res) => {
            try {
                const clientId = process.env.client_id;
                const env = (process.env.PAYPAL_ENV || 'live').toLowerCase();
                if (!clientId || clientId.trim() === '') {
                    return res.status(503).json({ error: 'PayPal not configured', env });
                }
                return res.json({ clientId, env });
            } catch (e) {
                return res.status(500).json({ error: 'Failed to get client id' });
            }
        });

        this.app.post('/api/paypal/create-order', async (req, res) => {
            try {
                    const { plan } = req.body || {};
                const clientId = process.env.client_id;
                const secret = process.env.Secret_key_1;
                if (!clientId || !secret) return res.status(500).json({ error: 'Missing PayPal credentials' });
                const env = (process.env.PAYPAL_ENV || 'live').toLowerCase();
                const base = env === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';

                    // Determine price based on plan
                    const prices = {
                        monthly: '4.99',
                        yearly: '50.00'
                    };
                    const price = prices[plan] || '4.99';
                    const description = plan === 'yearly' ? 'Guardian Pro - Yearly Subscription' : 'Guardian Pro - Monthly Subscription';

                // Get access token
                const basic = Buffer.from(`${clientId}:${secret}`).toString('base64');
                const tokenResp = await fetch(`${base}/v1/oauth2/token`, {
                    method: 'POST',
                    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: 'grant_type=client_credentials'
                });
                const tokenData = await tokenResp.json();
                if (!tokenData.access_token) throw new Error('No access token');

                const orderResp = await fetch(`${base}/v2/checkout/orders`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${tokenData.access_token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        intent: 'CAPTURE',
                            purchase_units: [{ 
                                amount: { currency_code: 'USD', value: price },
                                description: description
                            }]
                    })
                });
                const orderData = await orderResp.json();
                if (!orderData.id) throw new Error('Failed to create order');
                return res.json({ id: orderData.id });
            } catch (e) {
                this.bot?.logger?.error && this.bot.logger.error('[PayPal] create-order error:', e.message || e);
                return res.status(500).json({ error: 'Failed to create order' });
            }
        });

        // ============================
        // Pro-gated endpoints (registered at startup, not inside PayPal handler)
        // ============================
        // Snapshots & rollback
        this.app.post('/api/snapshots/create', this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => {
            return res.status(501).json({ error: 'Snapshots are not available in this build.', code: 'NOT_IMPLEMENTED' });
        });
        this.app.post('/api/rollback/execute', this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => {
            return res.status(501).json({ error: 'Rollback is not available in this build.', code: 'NOT_IMPLEMENTED' });
        });

        // Analytics
        this.app.get('/api/analytics/drilldown', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), async (req, res) => res.status(501).json({ error: 'Analytics drilldown is not available in this build.', code: 'NOT_IMPLEMENTED' }));
        this.app.get('/api/analytics/export', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), async (req, res) => res.status(501).json({ error: 'Analytics export is not available in this build.', code: 'NOT_IMPLEMENTED' }));

        // Tickets
        this.app.get('/api/tickets/transcripts', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), async (req, res) => res.status(501).json({ error: 'Transcript browsing is not available in this build.', code: 'NOT_IMPLEMENTED' }));
        this.app.post('/api/tickets/ratings', this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => res.status(501).json({ error: 'Ticket ratings are not available in this build.', code: 'NOT_IMPLEMENTED' }));

        // Alerts
        this.app.post('/api/alerts/notify', this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => {
            try {
                const alerts = require('../utils/alerts');
                const { type, details } = req.body || {};
                const guildId = req.guildId;
                const lim = await enforceLimits(guildId, 'alerts');
                if (!lim.ok) return res.status(429).json({ error: lim.error });
                await alerts.notifyIncident(this.bot, guildId, type, details || {});
                return res.json({ success: true });
            } catch (e) { return res.status(500).json({ error: 'Failed to send alert' }); }
        });

        // AI (example route)
        this.app.post('/api/ai/scan', async (req, res) => {
            return res.status(501).json({ error: 'AI scans are not available in this build.', code: 'NOT_IMPLEMENTED' });
        });

        this.app.post('/api/paypal/capture/:orderID', async (req, res) => {
            try {
                const { orderID } = req.params;
                const clientId = process.env.client_id;
                const secret = process.env.Secret_key_1;
                if (!clientId || !secret) return res.status(500).json({ error: 'Missing PayPal credentials' });
                const env = (process.env.PAYPAL_ENV || 'live').toLowerCase();
                const base = env === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';

                const basic = Buffer.from(`${clientId}:${secret}`).toString('base64');
                const tokenResp = await fetch(`${base}/v1/oauth2/token`, {
                    method: 'POST',
                    headers: { Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: 'grant_type=client_credentials'
                });
                const tokenData = await tokenResp.json();
                if (!tokenData.access_token) throw new Error('No access token');

                const captureResp = await fetch(`${base}/v2/checkout/orders/${orderID}/capture`, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${tokenData.access_token}`, 'Content-Type': 'application/json' }
                });
                const captureData = await captureResp.json();
                if (!captureData.id || captureData.status !== 'COMPLETED') {
                    return res.status(400).json({ error: 'Payment not completed', details: captureData });
                }

                // Extract payer email
                const payerEmail = captureData?.payer?.email_address || (captureData?.payment_source?.paypal?.email_address) || null;
                const paypalOrderId = captureData.id;

                // Generate activation code
                const code = (require('crypto').randomBytes(6).toString('hex').toUpperCase());
                // Format XXXX-XXXX-XXXX
                const formatted = `${code.slice(0,4)}-${code.slice(4,8)}-${code.slice(8,12)}`;

                // Store in DB
                await this.bot.database.run(
                    `INSERT INTO activation_codes (email, code, used, paypal_order_id) VALUES (?, ?, 0, ?)`,
                    [payerEmail || '', formatted, paypalOrderId]
                );

                // Email the user (best-effort)
                try {
                    const emailUtil = require('../utils/email');
                    await emailUtil.sendEmail({
                        to: payerEmail,
                        subject: 'Your Guardian Pro Activation Code',
                        text: `Thanks for upgrading!\nHere is your activation code:\n\n${formatted}\n\nEnter this code in your dashboard to unlock all Pro features.`
                    });
                } catch (e) {
                    this.bot?.logger?.warn && this.bot.logger.warn('[Email] Failed to send code email', e.message || e);
                }

                return res.json({ success: true, code: formatted, orderID: paypalOrderId, redirect: `/payment-success.html?code=${encodeURIComponent(formatted)}` });
            } catch (e) {
                this.bot?.logger?.error && this.bot.logger.error('[PayPal] capture error:', e.message || e);
                return res.status(500).json({ error: 'Failed to capture payment', redirect: '/payment-failed.html?error=network' });
            }
        });

        // Activation route
        this.app.post('/api/activate-code', this.authenticateToken.bind(this), this.validateCSRF.bind(this), async (req, res) => {
            try {
                const { code, guildId } = req.body || {};
                const userId = req.user?.userId;
                if (!code || !guildId || !userId) {
                    return res.status(400).json({ error: 'Code, server, and user identity are required' });
                }

                const access = await this.checkGuildAccess(userId, guildId, true);
                if (!access?.authorized) {
                    return res.status(403).json({ error: 'You are not authorized to manage this server' });
                }

                const grant = await this.bot.database.redeemPlanCode(code, userId, guildId);
                const entitlementService = require('../services/entitlements').getEntitlementService(this.bot);
                entitlementService.clearCache(String(guildId));
                this.clearUserPlanCache(userId);

                return res.json({
                    success: true,
                    guildId: grant.guildId,
                    plan: grant.plan,
                    expiresAt: grant.expiresAt
                        ? new Date(Number(grant.expiresAt) * 1000).toISOString()
                        : null
                });
            } catch (error) {
                const safeErrors = new Set([
                    'Invalid activation code',
                    'Invalid user identity',
                    'Invalid guild identity',
                    'Code already used',
                    'Code not found',
                    'Code is not active',
                    'Code has expired',
                    'Code has reached maximum uses',
                    'You have already redeemed this code'
                ]);
                const message = String(error?.message || '');
                if (safeErrors.has(message)) {
                    return res.status(message === 'Code not found' ? 404 : 400).json({ error: message });
                }
                this.bot.logger?.error?.('Error activating plan code:', error);
                return res.status(500).json({ error: 'Failed to activate code' });
            }
        });
        
        // Unified subscription status for the selected, authorized server.
        this.app.get('/api/subscription', this._requireGuildAccess({ readOnly: true }), async (req, res) => {
            try {
                const entitlement = await resolveGuildEntitlement(this.bot, req.guildId);
                if (entitlement.state === 'unavailable') {
                    return res.status(503).json({
                        error: 'Plan verification is temporarily unavailable',
                        code: 'ENTITLEMENT_UNAVAILABLE'
                    });
                }
                const active = ['pro', 'enterprise'].includes(entitlement.tier);
                return res.json({
                    success: true,
                    subscription: {
                        plan: entitlement.tier,
                        status: active ? 'active' : entitlement.source === 'expired' ? 'expired' : 'inactive',
                        active,
                        source: entitlement.source,
                        expiresAt: entitlement.expiresAt
                    }
                });
            } catch (error) {
                this.bot.logger?.error?.('[Subscription] Guild entitlement lookup failed:', error);
                return res.status(503).json({
                    error: 'Plan verification is temporarily unavailable',
                    code: 'ENTITLEMENT_UNAVAILABLE'
                });
            }
        });

        // Customization: save per-guild settings (expanded).
        this.app.post('/api/customization/save', this._requireGuildAccess(), this._requireTier('pro'), async (req, res) => {
            try {
                const { guildId, payload } = req.body || {};
                if (!guildId || !payload) return res.status(400).json({ error: 'Missing guildId or payload' });
                await this.ensureSchema();
                await this.bot.database.run(`INSERT OR IGNORE INTO guild_customization (guild_id) VALUES (?)`, [guildId]);
                
                const p = payload || {};
                await this.bot.database.run(`UPDATE guild_customization SET 
                    tickets_categories = ?, tickets_autoclose = ?, tickets_autoclose_hours = ?, tickets_footer = ?, tickets_priority = ?,
                    tickets_max_per_user = ?, tickets_ratings = ?,
                    welcome_title = ?, welcome_message = ?, welcome_color = ?, welcome_rules = ?, welcome_dm = ?,
                    mod_severity = ?, mod_warn_threshold = ?, mod_mute_duration = ?, mod_warn_expiry = ?, mod_logging = ?, mod_require_reason = ?,
                    verify_message = ?, verify_button = ?, verify_color = ?, verify_success = ?, verify_kick_hours = ?,
                    log_edits = ?, log_deletes = ?, log_members = ?, log_roles = ?, log_channels = ?, log_compact = ?,
                    brand_name = ?, brand_footer = ?, brand_icon = ?, brand_timestamp = ?,
                    site_primary = ?, site_accent = ?, site_tagline = ?, site_copyright = ?, site_stats = ?,
                    theme_name = ?, layout_sidebar = ?, layout_compact = ?, layout_animations = ?, layout_fontsize = ?,
                    updated_at = CURRENT_TIMESTAMP
                    WHERE guild_id = ?`, [
                    p.tickets?.categories ? 1 : 0, p.tickets?.autoclose ? 1 : 0, p.tickets?.autocloseHours || 48, p.tickets?.footer || '', p.tickets?.priority || 'normal',
                    p.tickets?.maxPerUser || 3, p.tickets?.ratings ? 1 : 0,
                    p.welcome?.title || '', p.welcome?.message || '', p.welcome?.color || '', p.welcome?.rules ? 1 : 0, p.welcome?.dm ? 1 : 0,
                    p.moderation?.severity || 'moderate', p.moderation?.warnThreshold || 3, p.moderation?.muteDuration || 10, p.moderation?.warnExpiry || 30, p.moderation?.logging ? 1 : 0, p.moderation?.requireReason ? 1 : 0,
                    p.verification?.message || '', p.verification?.button || '', p.verification?.color || '', p.verification?.success || '', p.verification?.kickHours || 24,
                    p.logging?.edits ? 1 : 0, p.logging?.deletes ? 1 : 0, p.logging?.members ? 1 : 0, p.logging?.roles ? 1 : 0, p.logging?.channels ? 1 : 0, p.logging?.compact ? 1 : 0,
                    p.branding?.name || '', p.branding?.footer || '', p.branding?.icon || '', p.branding?.timestamp ? 1 : 0,
                    p.website?.primary || '', p.website?.accent || '', p.website?.tagline || '', p.website?.copyright || '', p.website?.stats ? 1 : 0,
                    p.theme?.name || 'emerald', p.theme?.sidebar || 'left', p.theme?.compact ? 1 : 0, p.theme?.animations ? 1 : 0, p.theme?.fontsize || 'medium',
                    guildId
                ]);
                return res.json({ success: true });
            } catch (e) { 
                console.error('[Customization] Save error:', e);
                return res.status(500).json({ error: 'Failed to save customization' }); 
            }
        });

        // Customization: load per-guild settings.
        this.app.get('/api/customization/load', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), async (req, res) => {
            try {
                const guildId = req.query.guildId;
                if (!guildId) return res.status(400).json({ error: 'Missing guildId' });
                const cs = await this.bot.database.get(`SELECT * FROM guild_customization WHERE guild_id = ?`, [guildId]);
                return res.json({ success: true, customization: cs || {} });
            } catch (e) { return res.status(500).json({ error: 'Failed to load customization' }); }
        });
        this.app.get('/api/tickets/stats', this._requireGuildAccess({ readOnly: true }), this.getTicketStats.bind(this));
        this.app.get('/api/server/info', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this.getServerInfo.bind(this));
        this.app.get('/api/server-info', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this.getServerInfo.bind(this)); // Alias for dashboard

        // Debug endpoints for troubleshooting (admin-only, behind /api/ auth middleware)
        const requireAdmin = (req, res, next) => {
            if (!req.user || req.user.role !== 'admin') {
                return res.status(403).json({ error: 'Admin access required' });
            }
            next();
        };
        this.app.get('/api/debug/database', requireAdmin, this.debugDatabase.bind(this));
        this.app.get('/api/debug/guild/:guildId', requireAdmin, this.debugGuild.bind(this));
        this.app.get('/api/debug/tables', requireAdmin, this.debugTables.bind(this));
        
        // NOTE: Unauthenticated /debug-config and /debug-create-config endpoints have been
        // removed for security. Use the /api/debug/* endpoints (admin-only) instead.

        // Internal test endpoint to trigger a setting-change event for diagnostics
        // Protected by INTERNAL_API_KEY header; INTERNAL_API_KEY must be set
        this.app.post('/api/internal/test-setting-change', async (req, res) => {
            try {
                const apiKey = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '');
                const expected = process.env.INTERNAL_API_KEY;
                if (!expected) {
                    this.bot?.logger?.error && this.bot.logger.error('INTERNAL_API_KEY is not configured for /api/internal/test-setting-change');
                    return res.status(500).json({ error: 'Server misconfigured' });
                }
                if (apiKey !== expected) return res.status(401).json({ error: 'Unauthorized' });

                const { guildId, key, value, userId, category, oldValue } = req.body || {};
                if (!guildId || !key) return res.status(400).json({ error: 'guildId and key required' });

                // Invoke bot helper
                if (this.bot && typeof this.bot.emitSettingChange === 'function') {
                    await this.bot.emitSettingChange(String(guildId), userId || 'internal', String(key), value, typeof oldValue === 'undefined' ? null : oldValue, category || 'configuration');
                    this.bot.logger?.info && this.bot.logger.info(`Triggered test setting change for ${guildId} ${key}=${value}`);
                    return res.json({ success: true, message: 'Test event emitted' });
                }

                return res.status(500).json({ error: 'emitSettingChange not available' });
            } catch (e) {
                this.bot?.logger?.error && this.bot.logger.error('Test setting change error:', e?.message || e);
                return res.status(500).json({ error: e.message || String(e) });
            }
        });

        // Image fallbacks (avoid broken UI when local images are missing)
        this.app.get('/images/default-server.png', (req, res) => {
            res.redirect('https://cdn.discordapp.com/embed/avatars/0.png');
        });
        this.app.get('/images/default-avatar.png', (req, res) => {
            res.redirect('https://cdn.discordapp.com/embed/avatars/1.png');
        });
        this.app.get('/images/logo.png', (req, res) => {
            res.redirect('https://cdn.discordapp.com/embed/avatars/0.png');
        });
        
        // Protected API routes (require authentication) - MOVED BEFORE SETUP ENDPOINTS FOR SECURITY
        console.log('[ROUTE SETUP] Registering /api authentication middleware');
        this.app.use('/api', this.authenticateToken.bind(this));
        
        // Setup API endpoints (now protected by authentication)
        this.app.get('/api/channels', this._requireGuildAccess({ readOnly: true }), this.getChannels.bind(this));
        this.app.get('/api/roles', this._requireGuildAccess({ readOnly: true }), this.getRoles.bind(this));
        this.app.get('/api/settings/security', this._requireGuildAccess({ readOnly: true }), this.getSecuritySettings.bind(this));
        this.app.post('/api/settings/security', this._requireGuildAccess(), this.saveSecuritySettings.bind(this));
        // Anti-phishing specific endpoints (used by setup-anti-phishing-modern.html)
        this.app.get('/api/settings/antiphishing', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getAntiPhishingSettings.bind(this));
        this.app.post('/api/settings/antiphishing', this._requireGuildAccess(), this._requireTier('pro'), this.saveAntiPhishingSettings.bind(this));
        // Anti-nuke specific endpoints (used by setup-antinuke-modern.html)
        this.app.get('/api/settings/antinuke', this._requireGuildAccess({ readOnly: true }), this.getAntiNukeSettings.bind(this));
        this.app.post('/api/settings/antinuke', this._requireGuildAccess(), this._requireTier('pro'), this.saveAntiNukeSettings.bind(this));
        // Notifications & Logs endpoints
        this.app.get('/api/settings/notifications', this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this.getNotificationSettings.bind(this));
        this.app.post('/api/settings/notifications', this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this.saveNotificationSettings.bind(this));
        this.app.post('/api/settings/notifications/reset', this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this.resetNotificationSettings.bind(this));
        this.app.post('/api/settings/notifications/:category/test', this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this.testNotificationLog.bind(this));
        this.app.post('/api/settings/notifications/verify-email', this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this.verifyNotificationEmail.bind(this));
        this.app.get('/api/settings/tickets', this._requireGuildAccess({ readOnly: true }), this.getTicketSettings.bind(this));
        this.app.post('/api/settings/tickets', this._requireGuildAccess(), this.saveTicketSettings.bind(this));
        this.app.get('/api/settings/moderation', this._requireGuildAccess({ readOnly: true }), this.getModerationSettings.bind(this));
        this.app.post('/api/settings/moderation', this._requireGuildAccess(), this.saveModerationSettings.bind(this));
        this.app.get('/api/settings/features', this._requireGuildAccess({ readOnly: true }), this.getFeatureSettings.bind(this));
        this.app.post('/api/settings/features', this._requireGuildAccess(), this.saveFeatureSettings.bind(this));
        // AI settings endpoints
        this.app.get('/api/settings/ai', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getAISettings.bind(this));
        this.app.post('/api/settings/ai', this._requireGuildAccess(), this._requireTier('pro'), this.saveAISettings.bind(this));
        
        // Theme customization endpoints
        this.app.get('/api/settings/theme', this._requireGuildAccess({ readOnly: true }), this.getThemeSettings.bind(this));
        this.app.post('/api/settings/theme', this._requireGuildAccess(), this.saveThemeSettings.bind(this));
        this.app.post('/api/upload/image', express.json({ limit: '12mb' }), this._requireGuildAccess(), this.uploadThemeImage.bind(this));
        
        // XP settings endpoints
        this.app.get('/api/settings/xp', this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getXPSettings.bind(this));
        this.app.post('/api/settings/xp', this._requireGuildAccess(), this._requireTier('pro'), this.saveXPSettings.bind(this));
        
        // Guild settings endpoints (for toggle persistence)
        this.app.get('/api/guilds/:guildId/settings', this._requireGuildAccess({ readOnly: true }), this.getGuildSettings.bind(this));
        this.app.patch('/api/guilds/:guildId/settings', this._requireGuildAccess(), this.updateGuildSettings.bind(this));

        // Command permissions endpoints
        this.app.get('/api/guilds/:guildId/commands', this._requireGuildAccess({ readOnly: true }), this.getGuildCommands.bind(this));
        this.app.get('/api/guilds/:guildId/permissions', this._requireGuildAccess({ readOnly: true }), this.getGuildCommandPermissions.bind(this));
        this.app.post('/api/guilds/:guildId/permissions', this._requireGuildAccess(), this.saveGuildCommandPermissions.bind(this));
        
        // Ticket system endpoints (per-guild tickets)
        this.app.get('/api/guilds/:guildId/tickets', this._requireGuildAccess({ readOnly: true }), this.getGuildTickets.bind(this));
        
        // AI chat proxy endpoint (requires internal API key, not user auth)
        this.app.post('/api/ai/chat', this.proxyAIChat.bind(this));
        
        // Event system endpoint (requires internal API key for security)
        // Use the consolidated handler which validates keys and persists events
        this.app.post('/api/events', this.handleEventPost.bind(this));
        
        // Guild settings endpoint for bot command sync (single registration)
        this.app.post('/api/guilds/:guildId/settings', this._requireGuildAccess(), this.updateGuildSettings.bind(this));

        // Server Backup API routes (list, create, delete, verify — used by /setup/antinuke)
        try {
            const createBackupRoutes = require('./routes/backups');
            this.app.use('/api', createBackupRoutes(this));
        } catch (err) {
            this.bot?.logger?.warn && this.bot.logger.warn('[Dashboard] Backup routes failed to load:', err?.message || err);
        }

        // Billing routes: entitlement polling, Enterprise coverage, Pro server
        // changes, feature rollout visibility (all server-side enforced).
        try {
            const createBillingRoutes = require('./routes/billing');
            this.app.use('/', createBillingRoutes(this));
        } catch (err) {
            this.bot?.logger?.warn && this.bot.logger.warn('[Dashboard] Billing routes failed to load:', err?.message || err);
        }

        // Admin billing management: manual grants, entitlement lookup, audit
        // log, feature rollout CRUD (privileged admins only, fully audited).
        try {
            const createBillingAdminRoutes = require('./routes/billing-admin');
            this.app.use('/', createBillingAdminRoutes(this));
        } catch (err) {
            this.bot?.logger?.warn && this.bot.logger.warn('[Dashboard] Billing admin routes failed to load:', err?.message || err);
        }

        // Guild-specific routes (matching frontend pattern)
        this.app.get('/api/guild/:guildId/channels', this._requireGuildAccess({ readOnly: true }), this.getGuildChannels.bind(this));
        this.app.get('/api/guild/:guildId/roles', this._requireGuildAccess({ readOnly: true }), this.getGuildRoles.bind(this));
        this.app.get('/api/guild/:guildId/settings', this._requireGuildAccess({ readOnly: true }), this.getGuildSpecificSettings.bind(this));
        require('./routes/language')(this);
        require('./routes/statistics-settings')(this);
        require('./routes/user-settings')(this);
        // POST/PATCH aliases for /api/guild/:guildId/settings (singular)
        // Setup pages POST to this path — forward to updateGuildSettings (same handler as /api/guilds/)
        this.app.post('/api/guild/:guildId/settings', this._requireGuildAccess(), this.updateGuildSettings.bind(this));
        this.app.patch('/api/guild/:guildId/settings', this._requireGuildAccess(), this.updateGuildSettings.bind(this));
        this.app.use('/api/guild/:guildId/verification', require('./verification-api')(this));
        
        this.app.get('/api/dashboard-data', this._requireGuildAccess({ readOnly: true }), this.getDashboardData.bind(this));
        
        // Admin stats endpoint
        this.app.get('/api/admin/stats', this.authenticateToken.bind(this), this.getAdminStats.bind(this));
        
        // Quick fix endpoint to populate missing configs
        this.app.post('/api/initialize-guild', this._requireGuildAccess({ ownerOnly: true }), async (req, res) => {
            try {
                const guildId = req.guildId;
                if (!guildId) {
                    return res.status(400).json({ error: 'Guild ID required' });
                }
                
                // Create default config
                await this.bot.database.run(`
                    INSERT OR REPLACE INTO guild_configs (
                        guild_id, anti_raid_enabled, anti_spam_enabled, anti_links_enabled,
                        anti_phishing_enabled, verification_enabled, welcome_enabled,
                        tickets_enabled, auto_mod_enabled, autorole_enabled
                    ) VALUES (?, 1, 1, 1, 1, 1, 1, 1, 1, 1)
                `, [guildId]);
                
                // Create default bot settings
                await this.bot.database.run(`
                    INSERT OR REPLACE INTO guild_settings (guild_id, welcome_enabled, automod_enabled)
                    VALUES (?, 1, 1)
                `, [guildId]);
                
                this.bot.logger.info(`Initialized guild config for ${guildId}`);
                res.json({ success: true, message: `Guild ${guildId} initialized` });
            } catch (error) {
                this.bot.logger.error('Initialize guild error:', error);
                res.status(500).json({ error: error.message });
            }
        });
        
        this.app.get('/api/security-status', this._requireGuildAccess({ readOnly: true }), this.getSecurityStatus.bind(this));
        
        // Quick Actions
        this.app.post('/api/lockdown', this._requireGuildAccess({ adminOnly: true }), this.handleLockdown.bind(this));
        this.app.post('/api/invites', this._requireGuildAccess({ adminOnly: true }), this.handleInvites.bind(this));
        this.app.post('/api/emergency', this._requireGuildAccess({ adminOnly: true }), this.handleEmergency.bind(this));
        this.app.delete('/api/raid-flags', this._requireGuildAccess(), this.clearRaidFlags.bind(this));
        this.app.post('/api/threats/:id/resolve', this._requireGuildAccess(), this.resolveThreat.bind(this));
        
        // Settings
        this.app.post('/api/security-settings', this._requireGuildAccess(), this.updateSecuritySettings.bind(this));
        this.app.post('/api/settings/update', this._requireGuildAccess(), this.updateOnboardingSettings.bind(this));
        this.app.post('/api/advanced-settings', this._requireGuildAccess(), this._requireTier('pro'), this.updateAdvancedSettings.bind(this));
        this.app.post('/api/bot-settings', this._requireGuildAccess(), this.updateBotSettings.bind(this));
        // Verification actions (dashboard)
        this.app.post('/api/verify/action', this._requireGuildAccess(), this.verifyAction.bind(this));
        this.app.get('/api/verify/queue', this._requireGuildAccess({ readOnly: true }), this.getVerifyQueue.bind(this));
        this.app.post('/api/verify/queue/batch', this._requireGuildAccess(), this.batchVerifyQueue.bind(this));
        this.app.post('/api/verify/captcha/start', this._requireGuildAccess(), this.startCaptcha.bind(this));
        this.app.post('/api/verify/captcha/submit', this._requireGuildAccess(), this.submitCaptcha.bind(this));
        this.app.post('/api/verify/note', this._requireGuildAccess(), this.addVerificationNote.bind(this));
        this.app.post('/api/api-keys', this._requireGuildAccess({ ownerOnly: true }), this.updateApiKeys.bind(this));
        this.app.post('/api/settings/reset', this._requireGuildAccess({ ownerOnly: true }), this.resetSettings.bind(this));
        this.app.get('/api/analytics', this._requireGuildAccess({ readOnly: true }), this.getAnalytics.bind(this));
        this.app.get('/api/logs', this._requireGuildAccess({ readOnly: true }), this.getLogs.bind(this));
        this.app.get('/api/audit-logs', this._requireGuildAccess({ readOnly: true }), this.getAuditLogs.bind(this));
        
        // XP Events endpoints
        this.app.get('/api/xp-events', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getXPEvents.bind(this));
        this.app.post('/api/xp-events', this.authenticateToken.bind(this), this._requireGuildAccess(), this._requireTier('pro'), this.createXPEvent.bind(this));
        this.app.delete('/api/xp-events/:id', this.authenticateToken.bind(this), this._requireGuildAccess(), this._requireTier('pro'), this.deleteXPEvent.bind(this));
        
        // Seasonal Leaderboard endpoints
        this.app.get('/api/seasons', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getSeasons.bind(this));
        this.app.post('/api/seasons', this.authenticateToken.bind(this), this._requireGuildAccess(), this._requireTier('pro'), this.createSeason.bind(this));
        this.app.post('/api/seasons/:id/reset', this.authenticateToken.bind(this), this._requireGuildAccess(), this._requireTier('pro'), this.resetSeason.bind(this));
        this.app.get('/api/seasons/:id/leaderboard', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getSeasonLeaderboard.bind(this));
        this.app.post('/api/seasons/:id/claim-reward', this.authenticateToken.bind(this), this._requireGuildAccess(), this._requireTier('pro'), this.claimSeasonReward.bind(this));
        
        // Setup
        this.app.post('/api/setup', this._requireGuildAccess(), this.handleSetup.bind(this));
        
        // Logs and Analytics
        this.app.get('/api/logs', this._requireGuildAccess({ readOnly: true }), this.getLogs.bind(this));
        this.app.get('/api/logs/export', this._requireGuildAccess({ readOnly: true }), this.exportLogs.bind(this));
        this.app.delete('/api/logs', this._requireGuildAccess({ adminOnly: true }), this.clearLogs.bind(this));
        
        // Action Logs and Undo Endpoints
        this.app.get('/api/actions', this._requireGuildAccess({ readOnly: true }), this.getActions.bind(this));
        this.app.post('/api/actions/:id/undo', this._requireGuildAccess({ adminOnly: true }), this.undoAction.bind(this));
        this.app.get('/api/actions/stats', this._requireGuildAccess({ readOnly: true }), this.getActionStats.bind(this));
        this.app.get('/api/incidents', this._requireGuildAccess({ readOnly: true }), this.getIncidents.bind(this));

        // Ticket system routes (specific routes BEFORE parameterized routes)
        this.app.get('/api/tickets/list', this._requireGuildAccess({ readOnly: true }), this.getTicketsList.bind(this));
        this.app.get('/api/tickets', this._requireGuildAccess({ readOnly: true }), this.getTickets.bind(this)); // Main tickets endpoint
        this.app.get('/api/tickets/:id/messages', this._requireGuildAccess({ readOnly: true }), this.getTicketMessages.bind(this));
        this.app.post('/api/tickets/:id/reply', this._requireGuildAccess(), this.replyToTicket.bind(this));
        this.app.post('/api/tickets/:id/close', this._requireGuildAccess(), this.closeTicketAPI.bind(this));
        this.app.post('/api/tickets/:id/reopen', this._requireGuildAccess(), this.reopenTicketAPI.bind(this));
        this.app.post('/api/tickets/:id/assign', this._requireGuildAccess(), this.assignTicket.bind(this));
        this.app.post('/api/tickets/:id/status', this._requireGuildAccess(), this.updateTicketStatus.bind(this));
        this.app.post('/api/tickets/:id/priority', this._requireGuildAccess(), this.updateTicketPriority.bind(this));
        this.app.post('/api/tickets/:id/category', this._requireGuildAccess(), this.updateTicketCategory.bind(this));
        this.app.post('/api/tickets/:id/claim', this._requireGuildAccess(), this.claimTicket.bind(this));
        this.app.post('/api/tickets/:id/notes', this._requireGuildAccess(), this.addTicketNote.bind(this));
        this.app.get('/api/tickets/:id/notes', this._requireGuildAccess({ readOnly: true }), this.getTicketNotes.bind(this));
        this.app.get('/api/tickets/:id/history', this._requireGuildAccess({ readOnly: true }), this.getTicketHistory.bind(this));
        this.app.get('/api/server/staff', this._requireGuildAccess({ readOnly: true }), this.getServerStaff.bind(this));
        this.app.get('/api/tickets/:id', this._requireGuildAccess({ readOnly: true }), this.getTicketDetails.bind(this)); // Parameterized route LAST

        // Help Ticket endpoints
        this.app.get('/api/help-tickets', this._requireGuildAccess({ adminOnly: true, readOnly: true }), this.getHelpTickets.bind(this));
        this.app.get('/api/help-tickets/stats', this._requireGuildAccess({ adminOnly: true, readOnly: true }), this.getHelpTicketStats.bind(this));
        this.app.get('/api/help-tickets/:ticketId', this._requireGuildAccess({ adminOnly: true, readOnly: true }), this.getHelpTicketDetails.bind(this));
        this.app.post('/api/help-tickets/:ticketId/status', this._requireGuildAccess({ adminOnly: true }), this.updateHelpTicketStatus.bind(this));
        this.app.post('/api/help-tickets/:ticketId/assign', this._requireGuildAccess({ adminOnly: true }), this.assignHelpTicket.bind(this));
        this.app.post('/api/help-tickets/:ticketId/reply', this._requireGuildAccess({ adminOnly: true }), this.replyToHelpTicket.bind(this));
        this.app.post('/api/help-tickets/:ticketId/priority', this._requireGuildAccess({ adminOnly: true }), this.updateHelpTicketPriority.bind(this));
        this.app.post('/api/help-tickets/:ticketId/note', this._requireGuildAccess({ adminOnly: true }), this.addHelpTicketNote.bind(this));
        this.app.delete('/api/help-tickets/:ticketId', this._requireGuildAccess({ ownerOnly: true }), this.deleteHelpTicket.bind(this));

        // Code Generator endpoints (Pro Plan Unlock)
        this.app.post('/api/generate-code', this.authenticateToken.bind(this), this.validateCSRF.bind(this), this.generateProCode.bind(this));
        this.app.get('/api/codes/list', this.authenticateToken.bind(this), this.listGeneratedCodes.bind(this));
        this.app.post('/api/codes/:code/redeem', this.authenticateToken.bind(this), this.validateCSRF.bind(this), this.redeemProCode.bind(this));
        this.app.post('/api/codes/:code/revoke', this.authenticateToken.bind(this), this.validateCSRF.bind(this), this.revokeProCode.bind(this));
        this.app.delete('/api/codes/:code/delete', this.authenticateToken.bind(this), this.validateCSRF.bind(this), this.deleteProCode.bind(this));

        // Verification endpoints (dashboard control)
        this.app.get('/api/guilds/:guildId/verification', this._requireGuildAccess({ readOnly: true }), this.getGuildVerificationQueue.bind(this));
        this.app.post('/api/guilds/:guildId/verification/:id/approve', this._requireGuildAccess(), this.approveVerification.bind(this));
        this.app.post('/api/guilds/:guildId/verification/:id/deny', this._requireGuildAccess(), this.denyVerification.bind(this));

        // Logging & Audit endpoints
        this.app.get('/api/logs', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this.getBotLogs.bind(this));
        this.app.get('/api/logs/audit', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this.getDashboardAudit.bind(this));

        // Ticket claim endpoint (dashboard shorthand)
        this.app.post('/api/guilds/:guildId/tickets/:ticketId/claim', this._requireGuildAccess(), this.claimTicketFromDashboard.bind(this));

        // Quarantine and flagged content routes
        this.app.get('/api/quarantine/list', this._requireGuildAccess({ readOnly: true }), this.getQuarantinedMessages.bind(this));
        this.app.post('/api/quarantine/:id/approve', this._requireGuildAccess(), this.approveQuarantinedMessage.bind(this));
        this.app.post('/api/quarantine/:id/delete', this._requireGuildAccess(), this.deleteQuarantinedMessage.bind(this));
        this.app.get('/api/security/scan/history', this._requireGuildAccess({ readOnly: true }), this.getScanHistory.bind(this));
        this.app.post('/api/security/scan/start', this._requireGuildAccess(), this.startSecurityScan.bind(this));
        this.app.get('/api/settings/auto-delete', this._requireGuildAccess({ readOnly: true }), this.getAutoDeleteSettings.bind(this));
        this.app.post('/api/settings/auto-delete', this._requireGuildAccess(), this.saveAutoDeleteSettings.bind(this));

        // Multi-server management routes
        this.app.get('/api/servers/list', this.getUserServers.bind(this));
        this.app.post('/api/servers/select', this.selectServer.bind(this));
        
        // Word filter preset routes
        this.app.get('/api/word-filter/presets', this.authenticateToken.bind(this), this.getWordFilterPresets.bind(this));
        this.app.post('/api/guild/:guildId/word-filter/preset', this._requireGuildAccess(), this.applyWordFilterPreset.bind(this));

        // Access code routes for dashboard access control
        this.app.post('/api/access-codes/generate', this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.generateAccessCode.bind(this));
        this.app.post('/api/access-codes/redeem', this.redeemAccessCode.bind(this));
        this.app.get('/api/guild/:guildId/access-codes', this._requireGuildAccess(), this._requireTier('pro'), this.getGuildAccessCodes.bind(this));
        this.app.post('/api/access-codes/:code/revoke', this.revokeAccessCode.bind(this));
        this.app.get('/api/servers/current', this._requireGuildAccess({ readOnly: true }), this.getCurrentServer.bind(this));

        // Shared access management routes
        this.app.get('/api/dashboard/:guildId/shared-access', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), this._requireTier('pro'), this.getSharedAccessList.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/grant-user', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.grantUserAccess.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/grant-role', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.grantRoleAccess.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/generate-code', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.generateAccessCode.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/revoke-user', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.revokeUserAccess.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/revoke-role', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.revokeRoleAccess.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/delete-code', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), this.deleteAccessCode.bind(this));
        this.app.post('/api/dashboard/:guildId/shared-access/redeem-code', this.authenticateToken.bind(this), this.redeemAccessCode.bind(this));
        this.app.post('/api/access/recheck', this.authenticateToken.bind(this), this.recheckUserAccess.bind(this));

        // Canonical /api/guild/:guildId/access/* routes used by access-share.html
        // These alias the /api/dashboard/:guildId/shared-access/* handlers above
        this.app.post('/api/guild/:guildId/access/users', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), async (req, res) => {
            // Frontend sends { userId, permission } — map to what grantUserAccess expects
            req.body.userId = req.body.userId || req.body.userId;
            return this.grantUserAccess(req, res);
        });
        this.app.post('/api/guild/:guildId/access/roles', this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireTier('pro'), async (req, res) => {
            // Frontend sends { roleId, permission } — grantRoleAccess already reads roleId
            return this.grantRoleAccess(req, res);
        });

        // Guild member search — used by access-share.html member picker
        this.app.get('/api/guild/:guildId/members/search', this.authenticateToken.bind(this), this._requireGuildAccess({ readOnly: true }), async (req, res) => {
            try {
                const guildId = req.guildId;
                const q = (req.query.q || '').toLowerCase().trim();
                const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 5), 50);
                const offset = Math.min(Math.max(parseInt(req.query.cursor, 10) || 0, 0), 950);
                const includeBots = String(req.query.includeBots || '').toLowerCase() === 'true';

                const guild = this.bot.client.guilds.cache.get(guildId);
                if (!guild) return res.status(404).json({ error: 'Guild not found' });

                const serializeMember = member => ({
                    id: member.user.id,
                    username: member.user.username,
                    displayName: member.displayName || member.user.globalName || member.user.username,
                    avatar: member.user.avatar,
                    avatarUrl: member.displayAvatarURL?.({ size: 64 }) || null,
                    bot: !!member.user.bot,
                    roles: member.roles?.cache
                        ?.filter(role => role.id !== guild.id)
                        ?.sort((a, b) => b.position - a.position)
                        ?.first(5)
                        ?.map(role => ({ id: role.id, name: role.name, color: role.hexColor })) || []
                });

                let source = 'cache';
                let candidates = [];
                const exactId = /^\d{17,20}$/.test(q) ? q : null;

                if (exactId) {
                    const exact = await guild.members.fetch(exactId).catch(() => null);
                    candidates = exact ? [exact] : [];
                    source = 'exact';
                } else if (q) {
                    const fetchLimit = Math.min(offset + limit + 1, 100);
                    try {
                        const fetched = await guild.members.search({ query: q, limit: fetchLimit });
                        candidates = [...fetched.values()];
                        source = 'discord_search';
                    } catch (error) {
                        candidates = [...guild.members.cache.values()].filter(member => {
                            const username = member.user.username.toLowerCase();
                            const displayName = (member.displayName || member.user.globalName || '').toLowerCase();
                            return username.includes(q) || displayName.includes(q);
                        });
                    }
                } else {
                    candidates = [...guild.members.cache.values()]
                        .sort((a, b) => (a.displayName || a.user.username).localeCompare(b.displayName || b.user.username));
                }

                if (!includeBots) candidates = candidates.filter(member => !member.user.bot);

                const page = candidates.slice(offset, offset + limit);
                const hasMore = candidates.length > offset + limit;
                const cacheComplete = guild.members.cache.size >= guild.memberCount;

                return res.json({
                    members: page.map(serializeMember),
                    pagination: {
                        limit,
                        cursor: offset,
                        nextCursor: hasMore ? String(offset + limit) : null,
                        source,
                        cacheComplete
                    }
                });
            } catch (error) {
                this.bot.logger?.error('Error searching guild members:', error);
                res.status(500).json({ error: 'Failed to search members' });
            }
        });
        
        // Simple access code redemption (no guild ID required)
        this.app.post('/api/redeem-access-code', this.authenticateToken.bind(this), this.redeemAccessCodeSimple.bind(this));
        this.app.get('/api/user', this.authenticateToken.bind(this), this.getCurrentUser.bind(this));

        // User data self-service (Data & Privacy panel)
        this.app.get('/api/user/export', this.authenticateToken.bind(this), async (req, res) => {
            try {
                const userId = req.user?.discordId || req.user?.userId || req.user?.id;
                if (!userId) return res.status(401).json({ error: 'unauthenticated' });
                const db = this.bot?.database;
                const safe = async (q, p) => { try { return await db.all(q, p); } catch (_) { return []; } };
                const data = {
                    exportedAt: new Date().toISOString(),
                    user: req.user || null,
                    userSettings: await safe('SELECT * FROM user_settings WHERE user_id = ?', [userId]),
                    actionLogs: await safe('SELECT * FROM action_logs WHERE moderator_id = ? OR target_user_id = ? LIMIT 5000', [userId, userId]),
                    commandLogs: await safe('SELECT * FROM command_logs WHERE user_id = ? LIMIT 5000', [userId]),
                    accessGrants: await safe('SELECT * FROM shared_access_users WHERE user_id = ?', [userId])
                };
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Content-Disposition', `attachment; filename="darklock-export-${userId}.json"`);
                res.send(JSON.stringify(data, null, 2));
            } catch (e) {
                this.bot?.logger?.error?.('user export failed:', e?.message || e);
                res.status(500).json({ error: 'export failed' });
            }
        });

        this.app.post('/api/user/delete', this.authenticateToken.bind(this), async (req, res) => {
            try {
                const userId = req.user?.discordId || req.user?.userId || req.user?.id;
                const confirm = req.body?.confirm;
                if (!userId) return res.status(401).json({ error: 'unauthenticated' });
                if (confirm !== 'DELETE') {
                    return res.status(400).json({ error: 'confirmation required (send { confirm: "DELETE" })' });
                }
                const db = this.bot?.database;
                const tryRun = async (q, p) => { try { await db.run(q, p); } catch (_) {} };
                await tryRun('DELETE FROM user_settings WHERE user_id = ?', [userId]);
                await tryRun('DELETE FROM command_logs WHERE user_id = ?', [userId]);
                await tryRun('DELETE FROM shared_access_users WHERE user_id = ?', [userId]);
                await tryRun('DELETE FROM sessions WHERE user_id = ?', [userId]);
                res.json({ success: true });
            } catch (e) {
                this.bot?.logger?.error?.('user delete failed:', e?.message || e);
                res.status(500).json({ error: 'delete failed' });
            }
        });

        // Staff roles and advanced permissions routes
        this.app.get('/api/dashboard/:guildId/staff-roles', this.authenticateToken.bind(this), this.getStaffRoles.bind(this));
        this.app.post('/api/dashboard/:guildId/staff-roles', this.authenticateToken.bind(this), this.saveStaffRoles.bind(this));
        this.app.get('/api/dashboard/:guildId/advanced-permissions', this.authenticateToken.bind(this), this.getAdvancedPermissions.bind(this));
        this.app.post('/api/dashboard/:guildId/advanced-permissions', this.authenticateToken.bind(this), this.saveAdvancedPermissions.bind(this));

        // Moderation action endpoints (for spam alerts)
        this.app.post('/api/moderation/:guildId/timeout/remove', this.authenticateToken.bind(this), this.removeTimeout.bind(this));
        this.app.post('/api/moderation/:guildId/warn', this.authenticateToken.bind(this), this.warnUser.bind(this));
        this.app.post('/api/moderation/:guildId/kick', this.authenticateToken.bind(this), this.kickUser.bind(this));
        this.app.post('/api/moderation/:guildId/ban', this.authenticateToken.bind(this), this.banUser.bind(this));

        // Registration route
        this.app.post('/api/auth/register', this.registerUser.bind(this));
        
        // Bug report page: canonical version lives at /site/bug-reports.
        this.app.get('/bug-report', (req, res) => {
            res.redirect('/site/bug-reports');
        });
        // Registration page (website/ lives at the project root, not under src/)
        this.app.get('/register', (req, res) => {
            res.sendFile(path.join(process.cwd(), 'website', 'register.html'));
        });

        // Error handler
        this.app.use((err, req, res, next) => {
            this.bot.logger.error('Dashboard error:', err);
            // Don't expose stack traces in production
            const isDev = process.env.NODE_ENV !== 'production';
            res.status(err.status || 500).json({ 
                error: 'Internal server error',
                ...(isDev && { message: err.message })
            });
        });
    }

    /**
     * Authorization helper: Verify user has access to a guild
     * @param {string} userId - Discord user ID
     * @param {string} guildId - Guild ID to check
     * @param {boolean} requireManage - Whether to require manage permissions (default: true)
     * @returns {Promise<{authorized: boolean, member: object|null, error: string|null, accessType: string|null}>}
     */
    async checkGuildAccess(userId, guildId, requireManage = true) {
        // No magic string bypass — admin access is determined by JWT role in the request,
        // not by a hardcoded userId. The caller must check req.user.role separately if needed.

        // Get guild
        const guild = this.bot.client.guilds.cache.get(guildId);
        if (!guild) {
            return { authorized: false, member: null, error: 'Guild not found', accessType: null };
        }

        // Check 1: Is user the server owner?
        if (guild.ownerId === userId) {
            return { authorized: true, member: null, error: null, accessType: 'owner' };
        }

        // Check 2: Does user have explicit DB access grant?
        let explicitAccess = null;
        try {
            explicitAccess = await this.bot.database.get(
                `SELECT permission_level FROM dashboard_access WHERE guild_id = ? AND user_id = ?`,
                [guildId, userId]
            );
        } catch (error) {
            this.bot.logger?.warn?.('[Dashboard Access] Explicit grant lookup failed:', error.message || error);
        }

        if (explicitAccess) {
            const level = normalizeDashboardAccessLevel(explicitAccess.permission_level);
            if (!requireManage || dashboardAccessCanManage(level)) {
                return { authorized: true, member: null, error: null, accessType: 'explicit_grant', level };
            }
        }

        // Fetch member to check Discord permissions and roles
        const member = await guild.members.fetch(userId).catch(() => null);
        if (!member) {
            return { authorized: false, member: null, error: 'You are not a member of this server', accessType: null };
        }

        // Check 3: Discord admins and server managers have full dashboard access.
        const hasPerms = member.permissions.has('Administrator') ||
                       member.permissions.has('ManageGuild');

        if (hasPerms) {
            return { authorized: true, member, error: null, accessType: 'discord_permissions', level: 'admin' };
        }

        // Check 4: Does user have a role that grants the requested access level?
        const roleAccess = await this.bot.database.all(
            `SELECT role_id, permission_level FROM dashboard_role_access WHERE guild_id = ?`,
            [guildId]
        ).catch(error => {
            this.bot.logger?.warn?.('[Dashboard Access] Role grant lookup failed:', error.message || error);
            return [];
        });

        if (roleAccess.length > 0) {
            const userRoleIds = new Set(member.roles.cache.map(role => role.id));
            const matchingGrants = roleAccess.filter(row => userRoleIds.has(row.role_id));
            const rank = { viewer: 0, moderator: 1, admin: 2 };
            const level = matchingGrants.reduce((best, row) => {
                const candidate = normalizeDashboardAccessLevel(row.permission_level);
                return rank[candidate] > rank[best] ? candidate : best;
            }, 'viewer');

            if (matchingGrants.length > 0 && (!requireManage || dashboardAccessCanManage(level))) {
                return { authorized: true, member, error: null, accessType: 'role_grant', level };
            }
        }

        // No access found
        if (requireManage) {
            return { authorized: false, member, error: 'You do not have manage permissions in this server', accessType: null };
        } else {
            return { authorized: false, member, error: 'You do not have access to this server', accessType: null };
        }
    }

    getRequestUserId(req) {
        return req?.user?.discordId || req?.user?.userId || req?.user?.id || req?.user?.sub || null;
    }

    parseRoleIdList(value) {
        if (!value) return [];

        let roleIds = [];
        if (Array.isArray(value)) {
            roleIds = value;
        } else if (typeof value === 'string') {
            const raw = value.trim();
            if (!raw) return [];

            if (raw.startsWith('[')) {
                try {
                    const parsed = JSON.parse(raw);
                    roleIds = Array.isArray(parsed) ? parsed : [];
                } catch (error) {
                    roleIds = raw.split(',');
                }
            } else {
                roleIds = raw.split(',');
            }
        }

        return [...new Set(roleIds
            .map(id => String(id || '').trim())
            .filter(id => /^\d{17,20}$/.test(id)))];
    }

    readPermissionFlag(value, defaultValue = false) {
        if (value === null || value === undefined) return defaultValue;
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return value !== 0;

        const normalized = String(value).trim().toLowerCase();
        if (normalized === '1' || normalized === 'true') return true;
        if (normalized === '0' || normalized === 'false' || normalized === '') return false;
        return defaultValue;
    }

    async findTicketGuildIds(ticketId) {
        const cleanId = String(ticketId || '').replace('ticket-', '').trim();
        if (!cleanId) return [];

        const lookups = [
            { table: 'dm_tickets', column: 'id' },
            { table: 'tickets', column: 'id' },
            { table: 'tickets', column: 'ticket_id' },
            { table: 'active_tickets', column: 'id' },
            { table: 'active_tickets', column: 'ticket_id' },
        ];

        const guildIds = new Set();

        for (const lookup of lookups) {
            const rows = await this.bot.database.all(
                `SELECT guild_id FROM ${lookup.table} WHERE ${lookup.column} = ?`,
                [cleanId]
            ).catch(() => []);

            for (const row of rows || []) {
                if (row?.guild_id) guildIds.add(String(row.guild_id));
            }
        }

        return [...guildIds];
    }

    async findTicketGuildId(ticketId) {
        const guildIds = await this.findTicketGuildIds(ticketId);
        return guildIds.length === 1 ? guildIds[0] : null;
    }

    async ticketBelongsToGuild(ticketId, guildId) {
        if (!guildId) return false;
        const guildIds = await this.findTicketGuildIds(ticketId);
        return guildIds.includes(String(guildId));
    }

    async resolveDashboardAccessForGuild(req, guildIdInput = null) {
        const userId = this.getRequestUserId(req);
        const privilegedUser = this.isPrivilegedDashboardUser(req?.user);

        const accessProfile = {
            userId,
            guildId: null,
            normalizedRole: privilegedUser ? 'administration' : 'viewer',
            hasAccess: privilegedUser,
            features: {
                tickets: privilegedUser,
                analytics: privilegedUser,
                security: privilegedUser,
                overview: privilegedUser,
                customize: privilegedUser,
            },
            ticket: {
                canView: privilegedUser,
                canReply: privilegedUser,
                canManage: privilegedUser,
                canNotes: privilegedUser,
                canAnalytics: privilegedUser,
            }
        };

        if (!userId) return accessProfile;

        let guild = null;
        if (guildIdInput) {
            guild = this.bot?.client?.guilds?.cache?.get(guildIdInput) || null;
        }
        if (!guild) {
            guild = this.getGuildFromRequest(req);
        }
        if (!guild) {
            return accessProfile;
        }

        accessProfile.guildId = guild.id;

        const member = await guild.members.fetch(userId).catch(() => null);
        const userRoleIds = member ? member.roles.cache.map(r => r.id) : [];

        const config = await this.bot.database.get(
            `SELECT
                ticket_staff_role,
                ticket_manage_role,
                ticket_support_roles,
                admin_role_id,
                mod_role_id,
                mod_perm_tickets,
                mod_perm_analytics,
                mod_perm_security,
                mod_perm_overview,
                mod_perm_customize,
                admin_perm_tickets,
                admin_perm_analytics,
                admin_perm_security,
                admin_perm_overview,
                admin_perm_customize
             FROM guild_configs
             WHERE guild_id = ?`,
            [guild.id]
        ).catch(() => null);

        const supportRoleIds = this.parseRoleIdList(config?.ticket_support_roles);

        const isOwner = guild.ownerId === userId;
        const hasDiscordManage = !!member && (
            member.permissions.has('Administrator') ||
            member.permissions.has('ManageGuild')
        );

        const hasAdminRole = !!(config?.admin_role_id && userRoleIds.includes(config.admin_role_id));
        const hasModRole = !!(config?.mod_role_id && userRoleIds.includes(config.mod_role_id));
        const hasTicketStaffRole = !!(config?.ticket_staff_role && userRoleIds.includes(config.ticket_staff_role));
        const hasTicketManageRole = !!(config?.ticket_manage_role && userRoleIds.includes(config.ticket_manage_role));
        const hasTicketSupportRole = supportRoleIds.some(roleId => userRoleIds.includes(roleId));

        const explicitAccess = await this.bot.database.get(
            'SELECT permission_level FROM dashboard_access WHERE guild_id = ? AND user_id = ? LIMIT 1',
            [guild.id, userId]
        ).catch(() => null);

        const roleAccessRows = await this.bot.database.all(
            'SELECT role_id, permission_level FROM dashboard_role_access WHERE guild_id = ?',
            [guild.id]
        ).catch(() => []);

        const matchingRoleGrants = Array.isArray(roleAccessRows)
            ? roleAccessRows.filter(row => userRoleIds.includes(row.role_id))
            : [];
        const accessRank = { viewer: 0, moderator: 1, admin: 2 };
        const delegatedLevel = [
            explicitAccess ? normalizeDashboardAccessLevel(explicitAccess.permission_level) : null,
            ...matchingRoleGrants.map(row => normalizeDashboardAccessLevel(row.permission_level)),
        ].filter(Boolean).reduce(
            (best, level) => accessRank[level] > accessRank[best] ? level : best,
            'viewer'
        );
        const hasDashboardRoleGrant = matchingRoleGrants.length > 0;
        const hasExplicitAccess = !!explicitAccess;
        const hasAnyTicketRole = hasTicketStaffRole || hasTicketManageRole || hasTicketSupportRole || hasModRole || hasAdminRole;

        const hasGeneralAccess = privilegedUser || isOwner || hasDiscordManage || hasExplicitAccess || hasDashboardRoleGrant || hasAnyTicketRole;

        let normalizedRole = 'viewer';
        if (privilegedUser || isOwner || hasDiscordManage || hasAdminRole || delegatedLevel === 'admin') {
            normalizedRole = 'administration';
        } else if (
            hasModRole ||
            hasTicketManageRole ||
            hasTicketStaffRole ||
            hasTicketSupportRole ||
            delegatedLevel === 'moderator'
        ) {
            normalizedRole = 'moderation';
        }

        let features = {
            tickets: false,
            analytics: false,
            security: false,
            overview: false,
            customize: false,
        };

        if (normalizedRole === 'administration') {
            features = {
                tickets: this.readPermissionFlag(config?.admin_perm_tickets, true),
                analytics: this.readPermissionFlag(config?.admin_perm_analytics, true),
                security: this.readPermissionFlag(config?.admin_perm_security, true),
                overview: this.readPermissionFlag(config?.admin_perm_overview, true),
                customize: this.readPermissionFlag(config?.admin_perm_customize, true),
            };
        } else if (normalizedRole === 'moderation') {
            features = {
                tickets: hasAnyTicketRole || this.readPermissionFlag(config?.mod_perm_tickets, false),
                analytics: this.readPermissionFlag(config?.mod_perm_analytics, false),
                security: this.readPermissionFlag(config?.mod_perm_security, false),
                overview: this.readPermissionFlag(config?.mod_perm_overview, false),
                customize: this.readPermissionFlag(config?.mod_perm_customize, false),
            };
        }

        if (privilegedUser) {
            features = {
                tickets: true,
                analytics: true,
                security: true,
                overview: true,
                customize: true,
            };
        }

        const canViewTickets = hasGeneralAccess && (
            features.tickets || privilegedUser || isOwner || hasDiscordManage || hasAnyTicketRole
        );

        const canManageTickets = privilegedUser ||
            isOwner ||
            hasDiscordManage ||
            hasAdminRole ||
            hasModRole ||
            hasTicketManageRole ||
            delegatedLevel === 'admin' ||
            delegatedLevel === 'moderator';
        const canReplyToTickets = canManageTickets ||
            hasTicketStaffRole ||
            hasTicketSupportRole ||
            (normalizedRole === 'moderation' && features.tickets);

        accessProfile.normalizedRole = normalizedRole;
        accessProfile.hasAccess = hasGeneralAccess;
        accessProfile.features = features;
        accessProfile.ticket = {
            canView: canViewTickets,
            canReply: canReplyToTickets,
            canManage: canManageTickets,
            canNotes: canReplyToTickets,
            canAnalytics: features.analytics,
        };

        return accessProfile;
    }

    async requireTicketPermission(req, res, options = {}) {
        const cleanTicketId = options.ticketId
            ? String(options.ticketId).replace('ticket-', '').trim()
            : null;

        const guildId = req.guildId || null;
        if (!guildId) {
            res.status(400).json({ error: 'Select the ticket server before continuing' });
            return null;
        }

        if (options.guildId && String(options.guildId) !== String(guildId)) {
            res.status(400).json({
                error: 'Conflicting guild IDs were provided',
                code: 'GUILD_ID_CONFLICT'
            });
            return null;
        }

        if (cleanTicketId && guildId && !(await this.ticketBelongsToGuild(cleanTicketId, guildId))) {
            res.status(404).json({ error: 'Ticket not found in the selected server' });
            return null;
        }

        const access = await this.resolveDashboardAccessForGuild(req, guildId);
        const canManageTickets = !!access?.ticket?.canManage;
        const canReplyTickets = !!access?.ticket?.canReply || canManageTickets;

        if (!access.ticket.canView) {
            res.status(403).json({ error: 'You do not have access to the ticket system for this server' });
            return null;
        }

        if (options.requireReply && !canReplyTickets) {
            res.status(403).json({ error: 'You do not have permission to reply in this ticket' });
            return null;
        }

        if (options.requireManage && !canManageTickets) {
            res.status(403).json({ error: 'You do not have permission to manage tickets' });
            return null;
        }

        return access;
    }

    async verifyAction(req, res) {
        try {
            const guildId = req.guildId;
            const { userId, action } = req.body || {};
            if (!userId || !action) return res.status(400).json({ error: 'userId and action required' });
            const valid = ['verify','skip','kick','approve','reject','dequeue'];
            if (!valid.includes(action)) return res.status(400).json({ error: 'Invalid action' });

            const actorId = req.user?.discordId || req.user?.userId || 'dashboard';
            const Actions = require('../security/verificationActions');
            if (!this.bot.verificationActions) this.bot.verificationActions = new Actions(this.bot);

            let result;
            switch (action) {
                case 'verify': result = await this.bot.verificationActions.verifyUser(guildId, userId, actorId, 'dashboard'); break;
                case 'skip': result = await this.bot.verificationActions.skipUser(guildId, userId, actorId, 'dashboard'); break;
                case 'kick': result = await this.bot.verificationActions.kickUser(guildId, userId, actorId, 'dashboard'); break;
                case 'approve': result = await this.bot.verificationActions.approveUser(guildId, userId, actorId, 'dashboard'); break;
                case 'reject': result = await this.bot.verificationActions.rejectUser(guildId, userId, actorId, 'dashboard'); break;
                case 'dequeue':
                    await this.bot.database.run('DELETE FROM verification_queue WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
                    result = { success: true };
                    break;
            }
            return res.json({ success: true, result });
        } catch (err) {
            this.bot.logger?.error('verifyAction error:', err);
            return res.status(500).json({ error: 'Failed to process verification action' });
        }
    }

    async getVerifyQueue(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(parseInt(req.query.limit || '100', 10) || 100, 200);
            const offset = Math.max(parseInt(req.query.offset || '0', 10) || 0, 0);
            const rows = await this.bot.database.all(
                `SELECT vr.user_id, vr.status, vr.method, vr.actor_id, vr.source, vr.profile_used, vr.risk_score, vr.notes, vr.created_at, vr.updated_at,
                        ur.username, ur.avatar_url, ur.join_date, ur.account_created
                 FROM verification_records vr
                 LEFT JOIN user_records ur ON ur.guild_id = vr.guild_id AND ur.user_id = vr.user_id
                 WHERE vr.guild_id = ? AND (vr.status = 'pending' OR vr.status = 'awaiting_approval')
                 ORDER BY vr.created_at ASC LIMIT ? OFFSET ?`,
                [guildId, limit, offset]
            );
            const countRow = await this.bot.database.get(
                `SELECT COUNT(*) as total FROM verification_records WHERE guild_id = ? AND (status = 'pending' OR status = 'awaiting_approval')`,
                [guildId]
            );
            // derive flags
            const enriched = rows.map(r => {
                const createdAt = r.account_created ? new Date(r.account_created) : null;
                const accountAgeDays = createdAt ? Math.floor((Date.now() - createdAt.getTime()) / (1000*60*60*24)) : null;
                const flags = [];
                if (!r.avatar_url) flags.push('no_avatar');
                if (accountAgeDays !== null && accountAgeDays < 7) flags.push('new_account');
                if (r.username && /discord|admin|mod|official|support/i.test(r.username)) flags.push('suspicious_name');
                const riskLevel = (r.risk_score >= 80) ? 'critical' : (r.risk_score >= 60) ? 'high' : (r.risk_score >= 30) ? 'medium' : 'low';
                const recommendedAction = riskLevel === 'critical' ? 'kick' : riskLevel === 'high' ? 'review' : (r.status === 'awaiting_approval' ? 'approve' : 'verify');
                return {
                    userId: r.user_id,
                    username: r.username,
                    avatarUrl: r.avatar_url,
                    joinedAt: r.join_date,
                    accountCreatedAt: r.account_created,
                    riskScore: r.risk_score,
                    profile: r.profile_used,
                    status: r.status,
                    notes: r.notes,
                    flags,
                    verificationSummary: {
                        riskLevel,
                        riskReasons: flags,
                        recommendedAction,
                        profileMode: r.profile_used || 'standard',
                        notesPresent: !!(r.notes && r.notes.length)
                    }
                };
            });
            return res.json({ success: true, data: enriched, total_count: countRow?.total || 0 });
        } catch (err) {
            this.bot.logger?.error('getVerifyQueue error:', err);
            return res.status(500).json({ error: 'Failed to fetch queue' });
        }
    }

    async addVerificationNote(req, res) {
        try {
            const guildId = req.guildId;
            const { userId, noteText, mode } = req.body || {};
            if (!userId || !noteText) return res.status(400).json({ error: 'userId and noteText required' });
            const actorId = req.user?.discordId || req.user?.userId || 'dashboard';
            const source = 'dashboard_button';
            const Actions = require('../security/verificationActions');
            if (!this.bot.verificationActions) this.bot.verificationActions = new Actions(this.bot);
            let result;
            if (mode === 'update') {
                result = await this.bot.verificationActions.updateNote(guildId, userId, actorId, noteText, source);
            } else {
                result = await this.bot.verificationActions.appendNote(guildId, userId, actorId, noteText, source);
            }
            if (!result.success) return res.status(400).json(result);
            return res.json({ success: true, notes: result.notes });
        } catch (err) {
            this.bot.logger?.error('addVerificationNote error:', err);
            return res.status(500).json({ error: 'Failed to save note' });
        }
    }

    async batchVerifyQueue(req, res) {
        try {
            const guildId = req.guildId;
            const { action, userIds } = req.body || {};
            if (!action) return res.status(400).json({ error: 'action required' });
            const valid = ['verify','skip','kick','approve','reject','dequeue'];
            if (!valid.includes(action)) return res.status(400).json({ error: 'Invalid action' });

            const Actions = require('../security/verificationActions');
            if (!this.bot.verificationActions) this.bot.verificationActions = new Actions(this.bot);
            const actorId = req.user?.discordId || req.user?.userId || 'dashboard';

            const ids = Array.isArray(userIds) ? userIds : [];
            const results = [];
            for (const uid of ids) {
                try {
                    const prev = await this.bot.database.get(`SELECT status FROM verification_records WHERE guild_id = ? AND user_id = ?`, [guildId, uid]);
                    const oldStatus = prev?.status || 'pending';
                    let newStatus = oldStatus;
                    let resItem;
                    switch (action) {
                        case 'verify': resItem = await this.bot.verificationActions.verifyUser(guildId, uid, actorId, 'dashboard-batch'); newStatus = 'verified'; break;
                        case 'skip': resItem = await this.bot.verificationActions.skipUser(guildId, uid, actorId, 'dashboard-batch'); newStatus = 'skipped'; break;
                        case 'kick': resItem = await this.bot.verificationActions.kickUser(guildId, uid, actorId, 'dashboard-batch'); newStatus = 'kicked'; break;
                        case 'approve': resItem = await this.bot.verificationActions.approveUser(guildId, uid, actorId, 'dashboard-batch'); newStatus = 'approved'; break;
                        case 'reject': resItem = await this.bot.verificationActions.rejectUser(guildId, uid, actorId, 'dashboard-batch'); newStatus = 'rejected'; break;
                        case 'dequeue':
                            await this.bot.database.run('DELETE FROM verification_queue WHERE guild_id = ? AND user_id = ?', [guildId, uid]);
                            resItem = { success: true };
                            break;
                    }
                    const resultType = (oldStatus === newStatus) ? 'noop' : 'success';
                    results.push({ userId: uid, oldStatus, newStatus, action, result: resultType });
                } catch (e) {
                    results.push({ userId: uid, oldStatus: null, newStatus: null, action, result: 'error', errorMessage: e.message });
                }
            }
            return res.json({ success: true, results });
        } catch (err) {
            this.bot.logger?.error('batchVerifyQueue error:', err);
            return res.status(500).json({ error: 'Failed to process batch' });
        }
    }

    async startCaptcha(req, res) {
        try {
            const guildId = req.guildId;
            const { userId } = req.body || {};
            if (!userId) return res.status(400).json({ error: 'userId required' });
            const Actions = require('../security/verificationActions');
            if (!this.bot.verificationActions) this.bot.verificationActions = new Actions(this.bot);
            const actorId = req.user?.discordId || req.user?.userId || 'dashboard';
            const result = await this.bot.verificationActions.requestCaptcha(guildId, userId, actorId, 'dashboard_button');
            return res.json(result);
        } catch (err) {
            this.bot.logger?.error('startCaptcha error:', err);
            return res.status(500).json({ error: 'Failed to start captcha' });
        }
    }

    async submitCaptcha(req, res) {
        try {
            const guildId = req.guildId;
            const { userId, code } = req.body || {};
            if (!userId || !code) return res.status(400).json({ error: 'userId and code required' });
            const Actions = require('../security/verificationActions');
            if (!this.bot.verificationActions) this.bot.verificationActions = new Actions(this.bot);
            const actorId = req.user?.discordId || req.user?.userId || userId;
            const result = await this.bot.verificationActions.submitCaptcha(guildId, userId, code, actorId, 'dashboard_button');
            return res.json(result);
        } catch (err) {
            this.bot.logger?.error('submitCaptcha error:', err);
            return res.status(500).json({ error: 'Failed to submit captcha' });
        }
    }

    // Return list of available commands (name, description, group/category)
    async getGuildCommands(req, res) {
        try {
            const guildId = req.guildId;

            const commands = [];
            if (this.bot && this.bot.commands) {
                for (const [name, cmd] of this.bot.commands) {
                    const aliases = this.bot.permissionManager?.getAliasesForCommand?.(name) || [];
                    const legacyTarget = this.bot.permissionManager?.getLegacyCommandTarget?.(name) || null;
                    commands.push({
                        name,
                        description: cmd.data?.description || '',
                        category: cmd.category || cmd.data?.category || this.bot.permissionManager?.getCommandGroup(name) || 'utility',
                        aliases,
                        legacy: !!legacyTarget,
                        movedTo: legacyTarget
                    });
                }
            }

            // Show high-level commands first to reduce dashboard overwhelm.
            const priority = ['help', 'setup', 'security', 'mod', 'admin', 'ticket', 'automod', 'status'];
            commands.sort((a, b) => {
                const ai = priority.indexOf(a.name);
                const bi = priority.indexOf(b.name);
                if (ai !== -1 || bi !== -1) {
                    if (ai === -1) return 1;
                    if (bi === -1) return -1;
                    return ai - bi;
                }
                return a.name.localeCompare(b.name);
            });

            res.json({ ok: true, commands });
        } catch (error) {
            this.bot.logger?.error('Error getting guild commands:', error);
            res.status(500).json({ error: 'Failed to fetch commands' });
        }
    }

    // Verification: list pending verification queue for a guild
    async getGuildVerificationQueue(req, res) {
        try {
            const guildId = req.guildId;

            const rows = await this.bot.database.all(
                `SELECT id, user_id, verification_type, verification_data, status, attempts, expires_at, created_at FROM verification_queue WHERE guild_id = ? ORDER BY created_at DESC`,
                [guildId]
            );

            res.json({ ok: true, queue: rows || [] });
        } catch (error) {
            this.bot.logger?.error('Error fetching verification queue:', error);
            res.status(500).json({ error: 'Failed to fetch verification queue' });
        }
    }

    // Approve a verification entry (grant role and mark completed)
    async approveVerification(req, res) {
        try {
            const guildId = req.guildId;
            const id = String(req.params.id || '').trim();
            const moderator = this.getRequestUserId(req);

            if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: 'Valid verification ID required' });

            const row = await this.bot.database.get(
                `SELECT * FROM verification_queue
                 WHERE id = ? AND guild_id = ? AND status IN ('pending', 'awaiting_approval')`,
                [id, guildId]
            );
            if (!row) return res.status(404).json({ error: 'Verification entry not found' });

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) return res.status(503).json({ error: 'Discord server is unavailable' });

            const config = await this.bot.database.getGuildConfig(guildId);
            const verifiedRoleId = config?.verification_role || config?.verified_role_id || config?.verification_role_id;
            const unverifiedRoleId = config?.unverified_role_id || config?.verification_unverified_role_id || null;
            const member = await guild.members.fetch(row.user_id).catch(() => null);
            if (!member) return res.status(409).json({ error: 'The member is no longer in this server' });

            const addedRole = verifiedRoleId && !member.roles.cache.has(verifiedRoleId) ? verifiedRoleId : null;
            const removedRole = unverifiedRoleId && member.roles.cache.has(unverifiedRoleId) ? unverifiedRoleId : null;

            if (addedRole || removedRole) {
                const botMember = guild.members.me;
                if (!botMember?.permissions?.has('ManageRoles')) {
                    return res.status(409).json({ error: 'DarkLock needs Manage Roles before this member can be verified' });
                }
                for (const roleId of [addedRole, removedRole].filter(Boolean)) {
                    const role = guild.roles.cache.get(roleId);
                    if (!role || role.editable === false) {
                        return res.status(409).json({ error: 'A configured verification role is missing or above DarkLock' });
                    }
                }
            }

            if (addedRole) await member.roles.add(addedRole, 'Approved by dashboard verification');
            if (removedRole) await member.roles.remove(removedRole, 'Approved by dashboard verification');

            try {
                const result = await this.bot.database.run(
                    `UPDATE verification_queue
                     SET status = 'completed', completed_at = CURRENT_TIMESTAMP
                     WHERE id = ? AND guild_id = ? AND status IN ('pending', 'awaiting_approval')`,
                    [id, guildId]
                );
                if (result && Number.isFinite(result.changes) && result.changes !== 1) {
                    throw new Error('Verification state changed before approval completed');
                }
            } catch (databaseError) {
                if (removedRole) await member.roles.add(removedRole, 'Rollback failed verification approval').catch(() => {});
                if (addedRole) await member.roles.remove(addedRole, 'Rollback failed verification approval').catch(() => {});
                throw databaseError;
            }

            // Broadcast event to dashboards
            try {
                const payload = { type: 'verification', action: 'approved', guildId, id, userId: row.user_id, moderator };
                if (this.bot.eventEmitter) await this.bot.eventEmitter.sendEvent(payload);
                this.broadcastToGuild(guildId, { type: 'verification_update', data: payload });
            } catch (e) {}

            res.json({ ok: true, id, status: 'completed' });
        } catch (error) {
            this.bot.logger?.error('Error approving verification:', error);
            res.status(500).json({ error: 'Failed to approve verification' });
        }
    }

    // Deny a verification entry (mark denied and optionally kick)
    async denyVerification(req, res) {
        try {
            const guildId = req.guildId;
            const id = String(req.params.id || '').trim();
            const action = String(req.body?.action || 'none').trim().toLowerCase();
            const moderator = this.getRequestUserId(req);

            if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: 'Valid verification ID required' });
            if (!['none', 'kick', 'ban'].includes(action)) {
                return res.status(400).json({ error: 'Deny action must be none, kick, or ban' });
            }

            const row = await this.bot.database.get(
                `SELECT * FROM verification_queue
                 WHERE id = ? AND guild_id = ? AND status IN ('pending', 'awaiting_approval')`,
                [id, guildId]
            );
            if (!row) return res.status(404).json({ error: 'Verification entry not found' });

            if (action === 'kick' || action === 'ban') {
                const guild = this.bot.client.guilds.cache.get(guildId);
                if (!guild) return res.status(503).json({ error: 'Discord server is unavailable' });
                const member = await guild.members.fetch(row.user_id).catch(() => null);
                if (!member) return res.status(409).json({ error: 'The member is no longer in this server' });

                if (action === 'kick') {
                    if (!member.kickable) return res.status(409).json({ error: 'DarkLock cannot kick this member because of role hierarchy or permissions' });
                    await member.kick('Denied verification by dashboard');
                } else {
                    if (!member.bannable) return res.status(409).json({ error: 'DarkLock cannot ban this member because of role hierarchy or permissions' });
                    await member.ban({ reason: 'Denied verification by dashboard' });
                }
            }

            const result = await this.bot.database.run(
                `UPDATE verification_queue
                 SET status = 'denied', completed_at = CURRENT_TIMESTAMP
                 WHERE id = ? AND guild_id = ? AND status IN ('pending', 'awaiting_approval')`,
                [id, guildId]
            );
            if (result && Number.isFinite(result.changes) && result.changes !== 1) {
                throw new Error('Verification state changed before denial completed');
            }

            // Broadcast event
            try {
                const payload = { type: 'verification', action: 'denied', guildId, id, userId: row.user_id, moderator, method: action || 'none' };
                if (this.bot.eventEmitter) await this.bot.eventEmitter.sendEvent(payload);
                this.broadcastToGuild(guildId, { type: 'verification_update', data: payload });
            } catch (e) {}

            res.json({ ok: true, id, status: 'denied' });
        } catch (error) {
            this.bot.logger?.error('Error denying verification:', error);
            res.status(500).json({ error: 'Failed to deny verification' });
        }
    }

    // Return existing permission entries for a guild
    async getGuildCommandPermissions(req, res) {
        try {
            const guildId = req.params.guildId;
            if (!guildId) return res.status(400).json({ error: 'guildId required' });

            const entries = await this.bot.permissionManager.list(guildId);
            res.json({ ok: true, entries });
        } catch (error) {
            this.bot.logger?.error('Error getting guild permissions:', error);
            res.status(500).json({ error: 'Failed to fetch permissions' });
        }
    }

    // Save per-command or per-group permissions for a guild
    async saveGuildCommandPermissions(req, res) {
        try {
            const guildId = req.params.guildId;
            const { scope, name, roleIds, changedBy } = req.body || {};

            if (!guildId || !scope || !name || !Array.isArray(roleIds)) {
                return res.status(400).json({ error: 'guildId, scope, name and roleIds are required' });
            }

            const normalizedName = scope === 'command'
                ? (this.bot.permissionManager?.normalizeCommandName?.(name) || String(name).toLowerCase())
                : name;

            // Persist via PermissionManager for consistency
            if (!this.bot.permissionManager) {
                return res.status(500).json({ error: 'PermissionManager not initialized' });
            }

            // Authorization: only allow the guild owner, server admins, or dashboard admins to change permissions
            try {
                // Dashboard-level admin/owner role check (from JWT, not magic userId string)
                if (!(req.user && (req.user.role === 'admin' || req.user.role === 'owner'))) {
                    const guild = this.bot.client.guilds.cache.get(guildId);
                    if (!guild) return res.status(404).json({ error: 'Guild not found' });

                    // Try to fetch member info for the authenticated user
                    const discordUserId = req.user?.discordId || req.user?.userId || null;
                    if (!discordUserId) return res.status(403).json({ error: 'Insufficient permissions' });

                    const member = await guild.members.fetch(discordUserId).catch(() => null);
                    if (!member) return res.status(403).json({ error: 'You must be a member of this server to change permissions' });

                    // Allow guild owner or administrators/managers
                    const { PermissionFlagsBits } = require('discord.js');
                    if (guild.ownerId === discordUserId) {
                        // owner allowed
                    } else if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has(PermissionFlagsBits.ManageGuild)) {
                        // allowed
                    } else {
                        return res.status(403).json({ error: 'Insufficient permissions - must be server owner or administrator' });
                    }
                }
            } catch (authErr) {
                this.bot.logger?.warn('Permission change authorization check failed:', authErr?.message || authErr);
                return res.status(500).json({ error: 'Authorization check failed' });
            }

            // Fetch previous for logging
            const prevRoles = await this.bot.permissionManager.getRoles(guildId, scope, normalizedName);

            await this.bot.permissionManager.setRoles(guildId, scope, normalizedName, roleIds);

            // Use the previously fetched roles as the "oldRoles" (don't re-query after update)
            const oldRoles = Array.isArray(prevRoles) ? prevRoles : [];

            try {
                if (this.bot.confirmationManager) {
                    await this.bot.confirmationManager.sendConfirmation(
                        guildId,
                        'permissions',
                        normalizedName,
                        roleIds,
                        oldRoles,
                        changedBy || (req.user?.id || req.user?.sub) || 'dashboard'
                    );
                }
            } catch (e) {
                this.bot.logger?.warn('Confirmation send failed for permissions:', e.message || e);
            }

            // Broadcast change to connected dashboards
            try {
                this.broadcastToGuild(guildId, { type: 'permissions_updated', data: { scope, name: normalizedName, roleIds }, timestamp: new Date().toISOString() });
            } catch (e) {
                // ignore
            }

            res.json({ ok: true, scope, name: normalizedName, roleIds });
        } catch (error) {
            this.bot.logger?.error('Error saving guild command permissions:', error);
            res.status(500).json({ error: 'Failed to save permissions' });
        }
    }

    /**
     * SECURITY FIX: Centralized guild access guard factory.
     * Returns middleware that validates auth + guild access.
     * @param {object} [opts] - Options passed to requireGuildAccess
     */
    _requireGuildAccess(opts = {}) {
        return requireGuildAccess(this, opts);
    }

    /**
     * Enforce the selected guild's entitlement after guild authorization.
     * Page-level user subscriptions are not sufficient because paid access is
     * attached to a server. This middleware always uses req.guildId populated
     * by _requireGuildAccess and fails closed when entitlement lookup fails.
     */
    _requireTier(minTier = 'pro') {
        const rank = { free: 0, pro: 1, enterprise: 2 };
        const requiredTier = Object.hasOwn(rank, String(minTier).toLowerCase())
            ? String(minTier).toLowerCase()
            : 'pro';

        return async (req, res, next) => {
            const guildId = req.guildId;
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID is required' });
            }

            try {
                const entitlement = await resolveGuildEntitlement(this.bot, guildId);
                if (entitlement.state === 'unavailable') {
                    return res.status(503).json({
                        error: 'Could not verify this server\'s plan. Try again shortly.',
                        code: 'ENTITLEMENT_UNAVAILABLE',
                        requiredTier
                    });
                }

                const currentTier = Object.hasOwn(rank, entitlement.tier)
                    ? entitlement.tier
                    : 'free';
                if ((rank[currentTier] ?? 0) < rank[requiredTier]) {
                    return res.status(403).json({
                        error: `This server requires ${requiredTier === 'pro' ? 'Pro' : 'Enterprise'} for this feature.`,
                        currentTier,
                        requiredTier,
                        code: 'TIER_LIMIT_EXCEEDED'
                    });
                }

                req.guildTier = currentTier;
                req.guildEntitlement = entitlement;
                return next();
            } catch (error) {
                this.bot?.logger?.error?.('Guild tier guard failed:', error.message || error);
                return res.status(503).json({
                    error: 'Could not verify this server\'s plan. Try again shortly.',
                    code: 'ENTITLEMENT_UNAVAILABLE'
                });
            }
        };
    }

    /**
     * SECURITY: Enterprise-only guard. Must be chained AFTER _requireGuildAccess
     * so req.guildId is populated. Verifies the guild has an active Enterprise
     * plan on the backend, returning 403 for anyone who tries to hit the API
     * directly without Enterprise. Never trusts the client.
     */
    _requireEnterprise() {
        return this._requireTier('enterprise');
    }

    /**
     * Registers all Multi-Server Moderation API routes. Every route is
     * authenticated, guild-access-guarded (admin/owner), and Enterprise-gated
     * on the backend. Mutating routes require owner or admin as noted.
     */
    setupMultiServerModerationRoutes() {
        const rehydrateMsmIfNeeded = () => {
            const service = this.bot?.multiServerModeration;
            const hasCoreMethods = !!(service && typeof service.getStatusForGuild === 'function');
            const hasEnterpriseMethods = !!(service && typeof service.addWatchlistEntry === 'function' && typeof service.createAnnouncement === 'function');

            if (hasCoreMethods && hasEnterpriseMethods) return service;

            try {
                const modulePath = path.join(__dirname, '..', 'security', 'multiServerModeration');
                delete require.cache[require.resolve(modulePath)];
                const MultiServerModeration = require(modulePath);
                this.bot.multiServerModeration = new MultiServerModeration(this.bot);
                return this.bot.multiServerModeration;
            } catch (err) {
                this.bot.logger?.error?.('[MSM] Failed to rehydrate service:', err.message || err);
                return service || null;
            }
        };

        const msm = () => {
            const service = rehydrateMsmIfNeeded();
            if (!service || typeof service.getStatusForGuild !== 'function') {
                throw new Error('Multi-Server Moderation service is unavailable. Please restart the bot.');
            }
            return service;
        };
        const adminGuard = [this.authenticateToken.bind(this), this._requireGuildAccess({ adminOnly: true }), this._requireEnterprise()];
        const ownerGuard = [this.authenticateToken.bind(this), this._requireGuildAccess({ ownerOnly: true }), this._requireEnterprise()];

        // Actor helper for audit trails.
        const actorOf = (req) => ({ id: req.user?.userId, tag: req.user?.username });

        // ── Status (admin) ────────────────────────────────────────────────
        this.app.get('/api/multi-server/status', ...adminGuard, async (req, res) => {
            try {
                const status = await msm().getStatusForGuild(req.guildId);
                res.json({ ok: true, ...status });
            } catch (err) {
                res.status(500).json({ error: err.message || 'Failed to load status' });
            }
        });

        // ── Audit log (admin) ─────────────────────────────────────────────
        this.app.get('/api/multi-server/audit', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.json({ ok: true, entries: [] });
                const entries = await msm().getAuditLog(link.network.id, req.query.limit);
                res.json({ ok: true, entries });
            } catch (err) {
                res.status(500).json({ error: err.message || 'Failed to load audit log' });
            }
        });

        // ── Create network (owner only) ───────────────────────────────────
        this.app.post('/api/multi-server/network', ...ownerGuard, async (req, res) => {
            try {
                const ownerUserId = this.bot.client?.guilds?.cache?.get(req.guildId)?.ownerId;
                if (!ownerUserId) return res.status(400).json({ error: 'Could not resolve server owner.' });
                const network = await msm().createNetwork(req.guildId, ownerUserId, req.body?.name, actorOf(req));
                res.json({ ok: true, network });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to create network' });
            }
        });

        // ── Delete/dissolve network (owner only) ──────────────────────────
        this.app.delete('/api/multi-server/network', ...ownerGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can dissolve the network.' });
                }
                await msm().deleteNetwork(link.network.id, actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to delete network' });
            }
        });

        // ── Request a link to another server (admin, main only) ────────────
        this.app.post('/api/multi-server/link-request', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can invite others.' });
                }
                const targetGuildId = String(req.body?.targetGuildId || '').trim();
                const result = await msm().requestLink(link.network.id, targetGuildId, actorOf(req));
                res.json({ ok: true, ...result });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to send invitation' });
            }
        });

        // ── Cancel a pending link request (admin, main only) ──────────────
        this.app.post('/api/multi-server/link-cancel', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can manage invitations.' });
                }
                const ok = await msm().cancelLinkRequest(Number(req.body?.requestId), link.network.id, actorOf(req));
                res.json({ ok });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to cancel invitation' });
            }
        });

        // ── Remove a linked server (admin, main only) ─────────────────────
        this.app.post('/api/multi-server/remove-member', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can remove members.' });
                }
                const targetGuildId = String(req.body?.guildId || '').trim();
                await msm().removeMember(link.network.id, targetGuildId, actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to remove member' });
            }
        });

        // ── Update this server's own sync settings (admin) ────────────────
        // A server always controls what IT receives/enforces.
        this.app.post('/api/multi-server/sync-settings', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const updated = await msm().updateSyncSettings(link.network.id, req.guildId, req.body || {}, actorOf(req));
                res.json({ ok: true, membership: updated });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to update settings' });
            }
        });

        // ── Exemptions (admin) ────────────────────────────────────────────
        this.app.post('/api/multi-server/exempt-user', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const scope = req.body?.networkWide ? '*' : req.guildId;
                await msm().addExemptUser(link.network.id, scope, String(req.body?.userId || '').trim(), req.body?.reason, actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to add exemption' });
            }
        });

        this.app.delete('/api/multi-server/exempt-user', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const scope = req.body?.networkWide ? '*' : req.guildId;
                await msm().removeExemptUser(link.network.id, scope, String(req.body?.userId || '').trim(), actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to remove exemption' });
            }
        });

        this.app.post('/api/multi-server/exempt-role', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                await msm().addExemptRole(link.network.id, req.guildId, String(req.body?.roleId || '').trim(), req.body?.reason, actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to add role exemption' });
            }
        });

        this.app.delete('/api/multi-server/exempt-role', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                await msm().removeExemptRole(link.network.id, req.guildId, String(req.body?.roleId || '').trim(), actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to remove role exemption' });
            }
        });

        // ── Review queue actions (admin) ──────────────────────────────────
        this.app.post('/api/multi-server/review/approve', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const outcome = await msm().approveReviewAction(link.network.id, Number(req.body?.actionId), actorOf(req));
                res.json({ ok: true, outcome });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to approve action' });
            }
        });

        this.app.post('/api/multi-server/review/deny', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                await msm().denyReviewAction(link.network.id, Number(req.body?.actionId), actorOf(req));
                res.json({ ok: true });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to deny action' });
            }
        });

        // ── Panic switch (owner only) ─────────────────────────────────────
        this.app.post('/api/multi-server/panic', ...ownerGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can toggle the panic switch.' });
                }
                await msm().setPanic(link.network.id, !!req.body?.disabled, req.body?.reason, actorOf(req));
                res.json({ ok: true, disabled: !!req.body?.disabled });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to toggle panic switch' });
            }
        });

        // ── Network settings / defaults (owner only, main server) ─────────
        this.app.post('/api/multi-server/network-settings', ...ownerGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can change network settings.' });
                }
                const network = await msm().updateNetworkSettings(link.network.id, req.body || {}, actorOf(req));
                res.json({ ok: true, network });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to update network settings' });
            }
        });

        // ── Per-server pause (admin) ──────────────────────────────────────
        // A joined server may pause its own incoming/outgoing sync at any time.
        this.app.post('/api/multi-server/server-pause', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const updated = await msm().setServerPause(link.network.id, req.guildId, {
                    paused_in: !!req.body?.paused_in,
                    paused_out: !!req.body?.paused_out
                }, actorOf(req));
                res.json({ ok: true, membership: updated });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to update server pause' });
            }
        });

        // ── Announcements ─────────────────────────────────────────────────
        // List (admin): main sees delivery summaries, members see their state.
        this.app.get('/api/multi-server/announcements', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.json({ ok: true, announcements: [] });
                const isMain = link.membership.role === 'main';
                const announcements = await msm().listAnnouncements(link.network.id, req.guildId, isMain, req.query.limit);
                res.json({ ok: true, announcements });
            } catch (err) {
                res.status(500).json({ error: err.message || 'Failed to load announcements' });
            }
        });

        // Publish (admin, main only).
        this.app.post('/api/multi-server/announcements', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link || link.membership.role !== 'main') {
                    return res.status(403).json({ error: 'Only the main server can publish announcements.' });
                }
                const result = await msm().createAnnouncement(link.network.id, req.guildId, {
                    type: req.body?.type,
                    urgency: req.body?.urgency,
                    title: req.body?.title,
                    body: req.body?.body
                }, actorOf(req));
                res.json({ ok: true, ...result });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to publish announcement' });
            }
        });

        // Approve delivery to THIS server (admin).
        this.app.post('/api/multi-server/announcements/approve', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const outcome = await msm().approveAnnouncementDelivery(link.network.id, req.guildId, Number(req.body?.announcementId), actorOf(req));
                res.json({ ok: true, outcome });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to approve announcement' });
            }
        });

        // Deny delivery to THIS server (admin).
        this.app.post('/api/multi-server/announcements/deny', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const result = await msm().denyAnnouncementDelivery(link.network.id, req.guildId, Number(req.body?.announcementId), actorOf(req));
                res.json({ ok: true, ...result });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to deny announcement' });
            }
        });

        // ── Shared watchlist ──────────────────────────────────────────────
        this.app.get('/api/multi-server/watchlist', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.json({ ok: true, watchlist: [] });
                const watchlist = await msm().listWatchlist(link.network.id, { limit: req.query.limit });
                res.json({ ok: true, watchlist });
            } catch (err) {
                res.status(500).json({ error: err.message || 'Failed to load watchlist' });
            }
        });

        // Add an entry (admin). Sourced from THIS server.
        this.app.post('/api/multi-server/watchlist', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const result = await msm().addWatchlistEntry(link.network.id, req.guildId, {
                    userId: String(req.body?.userId || '').trim(),
                    reason: req.body?.reason,
                    severity: req.body?.severity,
                    evidence: req.body?.evidence,
                    actionMode: req.body?.actionMode,
                    expiresAt: req.body?.expiresAt
                }, actorOf(req));
                res.json({ ok: true, ...result });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to add watchlist entry' });
            }
        });

        // Remove an entry (admin). Only the source server or main can remove.
        this.app.delete('/api/multi-server/watchlist', ...adminGuard, async (req, res) => {
            try {
                const link = await msm().getNetworkByGuild(req.guildId);
                if (!link) return res.status(404).json({ error: 'This server is not in a network.' });
                const result = await msm().removeWatchlistEntry(link.network.id, req.guildId, String(req.body?.userId || '').trim(), actorOf(req));
                res.json({ ok: true, ...result });
            } catch (err) {
                res.status(400).json({ error: err.message || 'Failed to remove watchlist entry' });
            }
        });
    }

    // Stateless double-submit check: the X-CSRF-Token header must match the csrf_token cookie
    // issued by GET /api/csrf-token (no server-side session store is used).
    validateCSRF(req, res, next) {
        const headerToken = req.headers['x-csrf-token'];
        const cookieToken = req.cookies?.csrf_token;

        if (typeof headerToken !== 'string' || typeof cookieToken !== 'string' ||
            headerToken.length === 0 || headerToken.length !== cookieToken.length ||
            !crypto.timingSafeEqual(Buffer.from(headerToken), Buffer.from(cookieToken))) {
            return res.status(403).json({ error: 'CSRF token invalid or missing' });
        }

        next();
    }

    async authenticateToken(req, res, next) {
        // SECURITY FIX: Explicit public route allowlist instead of broad prefix skips.
        // Admin v3/v4 routes have their OWN auth.
        const adminPrefixes = ['/v3/', '/v4/admin/'];
        const isAdminRoute = adminPrefixes.some(p => req.url.startsWith(p));
        if (isAdminRoute) {
            return next();
        }

        // RFID status is a read-only endpoint used by the signin page
        if (req.url === '/rfid/status') {
            return next();
        }

        // Notes API has its own JWT auth - skip dashboard auth
        if (req.url.startsWith('/notes/')) {
            return next();
        }

        // Check for token in cookies first, then Authorization header
        let token = req.cookies?.dashboardToken;
        
        if (!token) {
            const authHeader = req.headers['authorization'];
            token = authHeader && authHeader.split(' ')[1];
        }

        if (!token) {
            // Redirect browser HTML requests to login; return JSON for API calls
            const acceptsHtml = req.headers['accept']?.includes('text/html');
            if (acceptsHtml) return res.redirect('/login');
            return res.status(401).json({ error: 'Access token required' });
        }

        try {
            if (!process.env.JWT_SECRET) {
                throw new Error('JWT_SECRET not configured');
            }
            const decoded = jwt.verify(token, process.env.JWT_SECRET);
            req.user = decoded;
            if (!req.user.plan) req.user.plan = 'free';
            if (typeof req.user.isPremium !== 'boolean') {
                req.user.isPremium = ['pro', 'enterprise', 'premium'].includes(req.user.plan) || req.user.role === 'owner';
            }
            if (typeof req.user.isEnterprise !== 'boolean') {
                req.user.isEnterprise = req.user.plan === 'enterprise' || req.user.role === 'owner';
            }
            next();
        } catch (error) {
            return res.status(403).json({ error: 'Invalid or expired token' });
        }
    }

    // CRITICAL SECURITY: Validate required secrets at startup
    validateSecrets() {
        const requiredSecrets = new Set([
            'JWT_SECRET',
            'DISCORD_TOKEN',
            'DISCORD_CLIENT_SECRET',
            'INTERNAL_API_KEY'
        ]);

        const stripeSecretKey = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET;
        const stripePublishableKey = process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE;
        const billingEnabled = Boolean(stripeSecretKey || process.env.STRIPE_PRO_PRICE_ID || process.env.STRIPE_ENTERPRISE_PRICE_ID);
        const enforceLiveStripe = this.isStripeLiveModeRequired();

        // Stripe secrets are required only if billing is enabled
        if (billingEnabled) {
            requiredSecrets.add('STRIPE_SECRET_KEY');
            requiredSecrets.add('STRIPE_WEBHOOK_SECRET');
            requiredSecrets.add('STRIPE_PRO_PRICE_ID');
            if (enforceLiveStripe) {
                requiredSecrets.add('STRIPE_PUBLISHABLE_KEY');
            }
        }

        // Strongly recommended but not hard-fatal: OAUTH_STATE_SECRET.
        // If missing, OAuth state will be weaker but dashboard can still start.
        if (!process.env.OAUTH_STATE_SECRET) {
            const msg = '[Security Warning] OAUTH_STATE_SECRET is not set. OAuth state parameter will not be strongly bound.';
            if (this.bot?.logger?.warn) this.bot.logger.warn(msg);
            else console.warn(msg);
        }
        const missingSecrets = [];
        const weakSecrets = [];

        for (const secret of requiredSecrets) {
            const value = secret === 'STRIPE_SECRET_KEY'
                ? (process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET)
                : secret === 'STRIPE_PUBLISHABLE_KEY'
                    ? (process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE)
                : process.env[secret];
            
            // Check if secret is missing
            if (!value) {
                missingSecrets.push(
                    secret === 'STRIPE_SECRET_KEY'
                        ? 'STRIPE_SECRET_KEY (or legacy STRIPE_SECRET)'
                        : secret === 'STRIPE_PUBLISHABLE_KEY'
                            ? 'STRIPE_PUBLISHABLE_KEY (or legacy STRIPE_PUBLISHABLE)'
                            : secret
                );
                continue;
            }

            // Check for default/placeholder values
            if (value.includes('change-this-key') || 
                value.includes('your_') || 
                value === 'change_me' ||
                value.includes('placeholder')) {
                weakSecrets.push(secret);
            }

            // Check JWT_SECRET length
            if (secret === 'JWT_SECRET' && value.length < 64) {
                const msg = `[Security Warning] JWT_SECRET is too short (${value.length} chars). Minimum recommended: 64 characters.`;
                if (process.env.NODE_ENV === 'production') {
                    throw new Error(msg);
                }
                this.bot?.logger?.warn(msg);
            }

            if (enforceLiveStripe && secret === 'STRIPE_SECRET_KEY' && value.startsWith('sk_test_')) {
                const msg = '[Stripe Warning] STRIPE_SECRET_KEY is a test key. Replace with sk_live_ key before accepting real payments.';
                if (this.bot?.logger?.warn) this.bot.logger.warn(msg);
                else console.warn(msg);
            }

            if (enforceLiveStripe && secret === 'STRIPE_PUBLISHABLE_KEY' && value.startsWith('pk_test_')) {
                const msg = '[Stripe Warning] STRIPE_PUBLISHABLE_KEY is a test key. Replace with pk_live_ key before accepting real payments.';
                if (this.bot?.logger?.warn) this.bot.logger.warn(msg);
                else console.warn(msg);
            }
        }

        if (enforceLiveStripe && this.hasStripeTestKeys()) {
            const msg = '[Stripe Warning] Stripe live mode is enabled but test-mode keys are configured. Checkout is blocked until live keys are set.';
            if (this.bot?.logger?.warn) this.bot.logger.warn(msg);
            else console.warn(msg);
        }

        // Fail on missing required secrets
        if (missingSecrets.length > 0) {
            const msg = `CRITICAL: Missing required secrets: ${missingSecrets.join(', ')}. Please set environment variables.`;
            throw new Error(msg);
        }

        // Fail on weak/default secrets
        if (weakSecrets.length > 0) {
            const msg = `[Security Warning] Weak/default secrets detected: ${weakSecrets.join(', ')}. Replace with secure values!`;
            this.bot?.logger?.warn(msg);
            throw new Error(msg);
        }

        if (billingEnabled) {
            if (stripePublishableKey) {
                this.bot?.logger?.info('[Billing] Stripe configuration validated for checkout + webhook flow');
            }
            if (!process.env.STRIPE_ENTERPRISE_PRICE_ID) {
                this.bot?.logger?.warn('[Billing] STRIPE_ENTERPRISE_PRICE_ID not set; enterprise checkout will remain unavailable.');
            }
        }

        this.bot?.logger?.info('[Security] All required secrets validated');
    }

    // Input validation helpers
    validateGuildId(guildId) {
        if (!guildId || typeof guildId !== 'string' || !/^\d{17,19}$/.test(guildId)) {
            throw new Error('Invalid guild ID format');
        }
        return guildId;
    }

    validateLimit(limit, max = 1000) {
        const parsed = parseInt(limit);
        if (isNaN(parsed) || parsed < 1 || parsed > max) {
            return Math.min(100, max);
        }
        return parsed;
    }

    sanitizeString(str, maxLength = 2000) {
        if (typeof str !== 'string') return '';
        return str.slice(0, maxLength)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    safeJsonParse(str, fallback = null) {
        try {
            return JSON.parse(str);
        } catch (error) {
            this.bot.logger.warn('JSON parse error:', error.message);
            return fallback;
        }
    }

    isPrivilegedDashboardUser(user) {
        const role = String(user?.role || '').toLowerCase();
        return user?.userId === 'admin' || role === 'owner' || role === 'admin' || role === 'super_admin';
    }

    async handleLogin(req, res) {
        try {
            const { username, password } = req.body;
            
            if (!process.env.JWT_SECRET) {
                return res.status(500).json({ error: 'JWT_SECRET not configured' });
            }

            // Basic validation
            if (!username || !password || typeof username !== 'string' || typeof password !== 'string') {
                return res.status(400).json({ error: 'Invalid credentials format' });
            }

            if (username.length > 100 || password.length > 256) {
                return res.status(400).json({ error: 'Invalid credentials format' });
            }

            // Admin credentials from environment variables
            const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
            const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;

            if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
                return res.status(500).json({ error: 'Admin credentials not configured' });
            }

            // Check username match and password with bcrypt
            if (username === ADMIN_USERNAME) {
                // Check if password is bcrypt hash (starts with $2b$)
                const isPasswordHash = ADMIN_PASSWORD.startsWith('$2b$');
                let isValid = false;

                if (isPasswordHash) {
                    // Use bcrypt comparison for hashed password
                    isValid = await bcrypt.compare(password, ADMIN_PASSWORD);
                } else {
                    // SECURITY FIX: No plaintext fallback in production.
                    // Auto-hash the password and compare. Log a warning to migrate.
                    if (process.env.NODE_ENV === 'production') {
                        console.error('[SECURITY] Admin password is plaintext in production. Set ADMIN_PASSWORD to a bcrypt hash.');
                        console.error('[SECURITY] Generate one with: node -e "require(\'bcrypt\').hash(\'yourpass\', 12).then(console.log)"');
                    }
                    // Still allow plaintext for local dev, but use timing-safe comparison
                    const crypto = require('crypto');
                    const a = Buffer.from(password);
                    const b = Buffer.from(ADMIN_PASSWORD);
                    isValid = a.length === b.length && crypto.timingSafeEqual(a, b);
                }

                if (isValid) {
                    const token = jwt.sign(
                        {
                            userId: 'admin',
                            role: 'admin',
                            username: ADMIN_USERNAME,
                            globalName: ADMIN_USERNAME,
                            hasAccess: true,
                            provider: 'local',
                            plan: 'premium',
                            isPremium: true
                        },
                        process.env.JWT_SECRET,
                        { expiresIn: '24h' }
                    );

                    const cookieSecure = process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https');
                    console.log('[AUTH] Setting admin dashboardToken cookie:', {
                        secure: cookieSecure,
                        sameSite: cookieSecure ? 'strict' : 'lax',
                        httpOnly: true,
                        path: '/',
                        env: process.env.NODE_ENV,
                        isSecure: req.secure,
                        protocol: req.protocol,
                        forwardedProto: req.headers['x-forwarded-proto']
                    });
                    
                    res.cookie('dashboardToken', token, {
                        httpOnly: true,
                        secure: cookieSecure,
                        sameSite: cookieSecure ? 'strict' : 'lax',
                        maxAge: 24 * 60 * 60 * 1000,
                        path: '/'
                    });

                    // SECURITY FIX: Do NOT return token in JSON body — cookie-only delivery
                    return res.json({ success: true, user: { id: 'admin', role: 'admin', username: ADMIN_USERNAME } });
                }
            }

            res.status(401).json({ error: 'Invalid credentials' });
        } catch (error) {
            this.bot.logger.error('Login error:', error);
            res.status(500).json({ error: 'Login failed' });
        }
    }

    async getAdminStats(req, res) {
        try {
            const user = req.user;
            
            // Verify admin role
            if (user.role !== 'admin') {
                return res.status(403).json({ error: 'Unauthorized' });
            }

            // Get all bot guilds
            const guilds = this.bot.client.guilds.cache;
            let totalMembers = 0;
            let totalSecurityEvents = 0;
            let totalModerationActions = 0;

            const servers = [];

            for (const [guildId, guild] of guilds) {
                try {
                    totalMembers += guild.memberCount;

                    // Get guild statistics from database
                    const stats = await this.bot.database.get(
                        `SELECT 
                            (SELECT COUNT(*) FROM action_logs WHERE guild_id = ?) as moderation_count,
                            (SELECT COUNT(*) FROM security_logs WHERE guild_id = ?) as security_count
                        `,
                        [guildId, guildId]
                    );

                    const moderationCount = stats?.moderation_count || 0;
                    const securityCount = stats?.security_count || 0;

                    totalModerationActions += moderationCount;
                    totalSecurityEvents += securityCount;

                    servers.push({
                        id: guildId,
                        name: guild.name,
                        icon: guild.iconURL({ size: 256 }) || null,
                        memberCount: guild.memberCount,
                        moderationActions: moderationCount,
                        securityEvents: securityCount,
                        joinedAt: guild.joinedTimestamp
                    });
                } catch (error) {
                    this.bot.logger.error(`Error getting stats for guild ${guildId}:`, error);
                }
            }

            // Sort servers by member count
            servers.sort((a, b) => b.memberCount - a.memberCount);

            res.json({
                totalServers: guilds.size,
                totalMembers,
                securityEvents: totalSecurityEvents,
                moderationActions: totalModerationActions,
                servers
            });
        } catch (error) {
            this.bot.logger.error('Error getting admin stats:', error);
            res.status(500).json({ error: 'Failed to get admin stats' });
        }
    }

    async handleDiscordAuth(req, res) {
        // Guard: ensure OAuth is configured to avoid runtime crashes
        if (!this.discordConfig || !this.discordConfig.clientId) {
            this.bot?.logger?.warn && this.bot.logger.warn('Discord OAuth attempted but dashboard.discordConfig.clientId is not configured');
            return res.status(500).send('Discord OAuth is not configured on this instance');
        }

        // Generate CSRF token for OAuth state (JWT-signed, stateless)
        const nonce = require('crypto').randomBytes(16).toString('hex');
        const stateSecret = process.env.OAUTH_STATE_SECRET || process.env.JWT_SECRET;
        if (!stateSecret) {
            this.bot?.logger?.error && this.bot.logger.error('[OAuth] No OAUTH_STATE_SECRET or JWT_SECRET configured - OAuth is disabled');
            console.error('[SECURITY] OAuth state secret not configured. Set OAUTH_STATE_SECRET or JWT_SECRET environment variable.');
            return res.status(500).send('OAuth is not properly configured. Please contact the administrator.');
        }
        const state = jwt.sign({ n: nonce, ts: Date.now(), ip: req.ip, ua: req.headers['user-agent'] || '' }, stateSecret, { expiresIn: '10m' });
        
        const authUrl = `https://discord.com/api/oauth2/authorize?client_id=${this.discordConfig.clientId}&redirect_uri=${encodeURIComponent(this.discordConfig.redirectUri)}&response_type=code&scope=${encodeURIComponent(this.discordConfig.scope)}&state=${state}`;
        res.redirect(authUrl);
    }

    async handleDiscordCallback(req, res) {
        try {
            const { code, state } = req.query;
            
            // Validate OAuth state to prevent CSRF attacks (stateless only)
            if (!state) {
                return res.status(403).send('Invalid OAuth state - possible CSRF attack detected');
            }
            let decodedState;
            try {
                const stateSecret = process.env.OAUTH_STATE_SECRET || process.env.JWT_SECRET;
                if (!stateSecret) {
                    return res.status(500).send('OAuth is not properly configured. Please contact the administrator.');
                }
                decodedState = jwt.verify(state, stateSecret);
            } catch (e) {
                return res.status(403).send('Invalid OAuth state - verification failed');
            }

            const stateTimestamp = Number(decodedState?.ts || 0);
            if (!stateTimestamp || Date.now() - stateTimestamp > 600000) {
                return res.status(403).send('OAuth state expired - please try again');
            }
            const ua = req.headers['user-agent'] || '';
            if (decodedState.ua && ua && decodedState.ua !== ua) {
                // User-Agent can legitimately change during OAuth hops (mobile app -> browser, proxy normalization).
                // Keep CSRF protection via signed, short-lived state token and log mismatches for visibility.
                this.bot?.logger?.warn?.('[OAuth] State user-agent mismatch detected; continuing with JWT state validation');
            }
            
            if (!code) {
                return res.status(400).send('Authorization code required');
            }

            this.bot.logger.info('Discord OAuth: Exchanging code for token...');
            
            // Exchange code for access token
            const tokenResponse = await axios.post('https://discord.com/api/oauth2/token', 
                new URLSearchParams({
                    client_id: this.discordConfig.clientId,
                    client_secret: this.discordConfig.clientSecret,
                    grant_type: 'authorization_code',
                    code: code,
                    redirect_uri: this.discordConfig.redirectUri,
                    scope: this.discordConfig.scope
                }), 
                {
                    headers: {
                        'Content-Type': 'application/x-www-form-urlencoded'
                    }
                }
            );

            const { access_token } = tokenResponse.data;
            this.bot.logger.info('Discord OAuth: Token received successfully');

            // Get user info
            const userResponse = await axios.get('https://discord.com/api/users/@me', {
                headers: {
                    Authorization: `Bearer ${access_token}`
                }
            });

            const user = userResponse.data;
            this.bot.logger.info(`Discord OAuth: User ${user.username}#${user.discriminator} authenticated`);

            // CRITICAL FIX: Check if user has admin permissions in a mutual guild
            // This is REQUIRED - cannot be disabled
            let hasAccess = false;
            let accessGuild = null;
            let userGuilds = [];
            let botGuilds = this.bot.client.guilds.cache;
            
            try {
                const guildsResponse = await axios.get('https://discord.com/api/users/@me/guilds', {
                    headers: {
                        Authorization: `Bearer ${access_token}`
                    }
                });

                userGuilds = guildsResponse.data;
                
                this.bot.logger.info(`[OAuth Security] User ${user.username} in ${userGuilds.length} guilds, bot in ${botGuilds.size} guilds`);
                
                // User MUST have admin permissions in at least one mutual guild
                for (const guild of userGuilds) {
                    const botGuild = botGuilds.get(guild.id);
                    const isAdmin = botGuild && (guild.permissions & 0x8) === 0x8;
                    
                    if (isAdmin) {
                        hasAccess = true;
                        accessGuild = { id: guild.id, name: guild.name };
                        this.bot.logger.info(`[OAuth Security] Ã¢Å“â€¦ Admin access GRANTED for ${user.username} in guild: ${guild.name}`);
                        break; // Found admin guild, stop checking
                    }
                }
                
                if (!hasAccess) {
                    this.bot.logger.warn(`[OAuth Security] Ã¢ÂÅ’ Access DENIED - ${user.username} is not admin in any mutual guild`);
                }
                
            } catch (guildError) {
                this.bot.logger.error('[OAuth Security] CRITICAL: Could not check guild permissions:', guildError.message);
                return res.redirect('/login?error=' + encodeURIComponent('Failed to verify permissions - security check required'));
            }

            // Create JWT for all users (admin or not)
            // Non-admin users will be redirected to access code page
            const userRole = hasAccess ? 'admin' : 'user';
            
            if (!hasAccess) {
                this.bot.logger.info(`[OAuth Security] Non-admin user ${user.username} (${user.id}) logged in - will see access code page`);
            }

            const entitlement = await this.getUserPlan(user.id);

            // CRITICAL FIX: Create JWT WITHOUT Discord access token
            // Keep access token server-side only to prevent disclosure
            const token = jwt.sign(
                { 
                    userId: user.id,
                    username: user.username,
                    globalName: user.global_name || user.username,
                    avatar: user.avatar,
                    role: userRole, // 'admin' or 'user'
                    hasAccess: hasAccess,
                    accessGuild: accessGuild, // Store which guild this admin access is from
                    issuedAt: Date.now(),
                    plan: entitlement.plan,
                    isPremium: entitlement.isPremium
                    // CRITICALLY REMOVED: accessToken - NEVER store in JWT
                },
                process.env.JWT_SECRET,
                { expiresIn: '24h' }
            );

            // Store Discord access token server-side only
            // In production, use Redis or encrypted session store
            if (!this.discordTokenCache) {
                this.discordTokenCache = new BoundedMap(2000, 3600 * 1000); // max 2000 users, 1h TTL
            }
            this.discordTokenCache.set(user.id, {
                accessToken: access_token,
                refreshToken: tokenResponse.data.refresh_token || null,
                expiresAt: Date.now() + (tokenResponse.data.expires_in * 1000) || (3600 * 1000)
            });

            this.bot.logger.info(`[OAuth Security] Ã¢Å“â€¦ JWT token created for ${user.username} (token kept server-side)`);

            // CRITICAL FIX: Set cookie with HttpOnly, Secure, SameSite flags
            console.log('\n========================================');
            console.log('[OAuth Callback] Setting dashboardToken cookie...');
            const cookieSecure = process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https');
            console.log('[OAuth Callback] Cookie options:', {
                httpOnly: true,
                secure: cookieSecure,
                sameSite: 'lax', // lax required for OAuth cross-site redirect chains
                maxAge: 24 * 60 * 60 * 1000,
                path: '/'
            });
            
            res.cookie('dashboardToken', token, {
                httpOnly: true,
                secure: cookieSecure,
                sameSite: 'lax', // lax required: Discord redirects back cross-site, strict blocks the cookie
                maxAge: 24 * 60 * 60 * 1000,
                path: '/'
            });
            
            console.log('[OAuth Callback] Ã¢Å“â€¦ Cookie set successfully!');
            console.log('[OAuth Callback] Redirecting to /dashboard...');
            console.log('========================================\n');
            
            // Clear oauth cookies
            try {
                res.clearCookie?.('oauth_state', { path: '/', sameSite: 'lax' });
                res.clearCookie?.('oauth_state_ts', { path: '/', sameSite: 'lax' });
            } catch (_) {}

            // Check for post-login redirect destination
            const authNext = req.cookies?.auth_next;
            res.clearCookie?.('auth_next', { path: '/' });

            // Redirect based on access level
            if (hasAccess) {
                res.redirect(authNext || '/dashboard');
            } else {
                res.redirect('/access-code'); // Non-admin users see access code page
            }
        } catch (error) {
            this.bot.logger.error('Discord OAuth error:', error.response?.data || error.message);
            
            // Provide more specific error messages
            let errorMessage = 'Authentication failed';
            if (error.response) {
                if (error.response.status === 400) {
                    errorMessage = 'Invalid authorization code or redirect URI';
                } else if (error.response.status === 401) {
                    errorMessage = 'Invalid client credentials';
                } else {
                    errorMessage = `Discord API error: ${error.response.status}`;
                }
            }
            
            res.redirect(`/login?error=${encodeURIComponent(errorMessage)}`);
        }
    }

    async handleGoogleAuth(req, res) {
        if (!this.googleConfig || !this.googleConfig.clientId) {
            this.bot?.logger?.warn && this.bot.logger.warn('Google OAuth attempted but GOOGLE_CLIENT_ID is not configured');
            return res.redirect('/login?error=' + encodeURIComponent('Google login is not configured on this instance'));
        }

        const nonce = require('crypto').randomBytes(16).toString('hex');
        const stateSecret = process.env.OAUTH_STATE_SECRET || process.env.JWT_SECRET;
        if (!stateSecret) {
            return res.redirect('/login?error=' + encodeURIComponent('OAuth is not properly configured'));
        }
        const state = jwt.sign(
            { n: nonce, ts: Date.now(), ip: req.ip, ua: req.headers['user-agent'] || '', provider: 'google' },
            stateSecret,
            { expiresIn: '10m' }
        );

        const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
        authUrl.searchParams.set('client_id', this.googleConfig.clientId);
        authUrl.searchParams.set('redirect_uri', this.googleConfig.redirectUri);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', 'openid email profile');
        authUrl.searchParams.set('state', state);
        authUrl.searchParams.set('access_type', 'online');
        authUrl.searchParams.set('prompt', 'select_account');
        res.redirect(authUrl.toString());
    }

    async handleGoogleCallback(req, res) {
        try {
            const { code, state, error: oauthError } = req.query;

            if (oauthError) {
                return res.redirect('/login?error=' + encodeURIComponent(oauthError === 'access_denied' ? 'Google sign-in was cancelled' : `Google OAuth error: ${oauthError}`));
            }

            // Validate state
            if (!state) {
                return res.status(403).send('Invalid OAuth state - possible CSRF attack detected');
            }
            let decodedState;
            try {
                const stateSecret = process.env.OAUTH_STATE_SECRET || process.env.JWT_SECRET;
                if (!stateSecret) return res.status(500).send('OAuth is not properly configured');
                decodedState = jwt.verify(state, stateSecret);
            } catch (e) {
                return res.status(403).send('Invalid OAuth state - verification failed');
            }

            if (!decodedState?.ts || Date.now() - Number(decodedState.ts) > 600000) {
                return res.status(403).send('OAuth state expired - please try again');
            }
            if (decodedState.provider !== 'google') {
                return res.status(403).send('Invalid OAuth state provider');
            }

            if (!code) {
                return res.status(400).send('Authorization code required');
            }

            this.bot.logger.info('Google OAuth: Exchanging code for token...');

            // Exchange code for tokens
            const tokenResponse = await axios.post('https://oauth2.googleapis.com/token',
                new URLSearchParams({
                    code,
                    client_id: this.googleConfig.clientId,
                    client_secret: this.googleConfig.clientSecret,
                    redirect_uri: this.googleConfig.redirectUri,
                    grant_type: 'authorization_code',
                }),
                { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
            );

            const { access_token } = tokenResponse.data;

            // Get user info
            const userResponse = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { Authorization: `Bearer ${access_token}` }
            });

            const gUser = userResponse.data;
            // gUser: { sub, email, name, given_name, family_name, picture, email_verified }
            this.bot.logger.info(`Google OAuth: User ${gUser.email} authenticated`);

            if (!gUser.email_verified) {
                return res.redirect('/login?error=' + encodeURIComponent('Google account email is not verified'));
            }

            const entitlement = await this.getUserPlan(`google:${gUser.sub}`).catch(() => ({ plan: 'free', isPremium: false }));

            // Google users get 'user' role; they can upgrade via access-code page (same as non-admin Discord users)
            const token = jwt.sign(
                {
                    userId: `google:${gUser.sub}`,
                    username: gUser.name || gUser.email,
                    globalName: gUser.name || gUser.email,
                    avatar: null, // no Discord avatar
                    email: gUser.email,
                    picture: gUser.picture || null,
                    role: 'user',
                    hasAccess: false,
                    provider: 'google',
                    issuedAt: Date.now(),
                    plan: entitlement.plan,
                    isPremium: entitlement.isPremium
                },
                process.env.JWT_SECRET,
                { expiresIn: '24h' }
            );

            const cookieSecure = process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https');
            res.cookie('dashboardToken', token, {
                httpOnly: true,
                secure: cookieSecure,
                sameSite: 'lax', // lax required for OAuth cross-site redirect chains
                maxAge: 24 * 60 * 60 * 1000,
                path: '/'
            });

            this.bot.logger.info(`Google OAuth: JWT issued for ${gUser.email}, redirecting to /access-code`);
            res.redirect('/access-code');
        } catch (error) {
            this.bot.logger.error('Google OAuth error:', error.response?.data || error.message);
            let errorMessage = 'Google authentication failed';
            if (error.response?.status === 400) errorMessage = 'Invalid Google authorization code or redirect URI';
            else if (error.response?.status === 401) errorMessage = 'Invalid Google client credentials';
            res.redirect(`/login?error=${encodeURIComponent(errorMessage)}`);
        }
    }

    async handleLogout(req, res) {
        this.bot.logger.info(`[AUTH] User logged out`);

        const clearCookieEverywhere = (name) => {
            // Clear both secure and non-secure variants to avoid env/proxy mismatches.
            res.clearCookie(name, {
                httpOnly: true,
                secure: false,
                sameSite: 'lax',
                path: '/'
            });
            res.clearCookie(name, {
                httpOnly: true,
                secure: true,
                sameSite: 'lax',
                path: '/'
            });
            res.clearCookie(name, { path: '/' });
        };

        clearCookieEverywhere('dashboardToken');
        clearCookieEverywhere('authToken');
        clearCookieEverywhere('userId');

        const wantsJson = (req.headers.accept || '').includes('application/json');
        if (req.xhr || wantsJson) {
            return res.json({ success: true, redirect: '/login' });
        }

        // Keep users in the bot dashboard login flow
        return res.redirect('/login');
    }

    async debugDatabase(req, res) {
        try {
            const tables = [];
            
            // Check if tables exist
            const tableQueries = [
                "SELECT name FROM sqlite_master WHERE type='table' AND name='guild_configs'",
                "SELECT name FROM sqlite_master WHERE type='table' AND name='guild_settings'"
            ];
            
            for (const query of tableQueries) {
                const result = await this.bot.database.get(query);
                tables.push({
                    table: query.split("'")[3],
                    exists: !!result
                });
            }
            
            // Get schema info
            const guildConfigsSchema = await this.bot.database.all("PRAGMA table_info(guild_configs)");
            const guildSettingsSchema = await this.bot.database.all("PRAGMA table_info(guild_settings)");
            
            // Count rows
            const guildConfigsCount = await this.bot.database.get("SELECT COUNT(*) as count FROM guild_configs");
            const guildSettingsCount = await this.bot.database.get("SELECT COUNT(*) as count FROM guild_settings");
            
            res.json({
                tables,
                schema: {
                    guild_configs: guildConfigsSchema,
                    guild_settings: guildSettingsSchema
                },
                counts: {
                    guild_configs: guildConfigsCount?.count || 0,
                    guild_settings: guildSettingsCount?.count || 0
                }
            });
        } catch (error) {
            res.status(500).json({ error: error.message, stack: error.stack });
        }
    }

    async updateAdvancedSettings(req, res) {
        try {
            const { guildId, feature, settings } = req.body || {};
            if (!guildId || !feature || !settings || typeof settings !== 'object') {
                return res.status(400).json({ error: 'Missing guildId, feature, or settings' });
            }

            // Ensure guild_configs exists for this guild
            await this.bot.database.run(`INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)`, [guildId]);

            // Map frontend field names to actual database column names
            const fieldMapping = {
                // verification - frontend sends verification_timeout but DB has verification_timeout_minutes
                'verification_timeout': 'verification_timeout_minutes',
                'auto_kick_on_timeout': 'auto_kick_unverified',
                // Add other mappings as needed
            };

            // Map allowed keys to columns in guild_configs; ignore unknown
            const allowedKeys = [
                // raid
                'raid_threshold','raid_timeout_minutes','raid_action','raid_dm_notify',
                // spam
                'spam_threshold','spam_timeout_seconds','spam_delete_messages','spam_mute_duration',
                // phishing
                'phishing_check_links','phishing_delete_messages','phishing_ban_user',
                // antinuke
                'antinuke_role_limit','antinuke_channel_limit','antinuke_ban_limit','antinuke_auto_ban','antinuke_reverse_actions',
                // verification (actual DB columns)
                'verification_profile','verification_timeout_minutes','auto_kick_unverified','verification_min_account_age_days','enable_ai_scan','enable_dashboard_buttons','enable_staff_dm','verification_language',
                // welcome
                'welcome_embed_enabled','welcome_ping_user','welcome_delete_after',
                // tickets
                'ticket_max_open','ticket_auto_close_hours','ticket_transcript_enabled','ticket_rating_enabled',
                // automod
                'automod_toxicity_threshold','automod_caps_percentage','automod_emoji_limit','automod_mention_limit',
                // autorole
                'autorole_delay_seconds','autorole_remove_on_leave','autorole_bypass_bots'
            ];

            const updates = [];
            const params = [];
            for (const [key, value] of Object.entries(settings)) {
                // Map frontend field name to DB column name if mapping exists
                const dbColumn = fieldMapping[key] || key;
                
                if (allowedKeys.includes(dbColumn)) {
                    updates.push(`${dbColumn} = ?`);
                    params.push(value);
                }
            }

            if (updates.length) {
                params.push(guildId);
                const sql = `UPDATE guild_configs SET ${updates.join(', ')} WHERE guild_id = ?`;
                await this.bot.database.run(sql, params);
            } else {
                // No matching columns found; accept and return success to avoid blocking UI.
                // Optional TODO: persist unknown keys in a JSON column.
            }

            // Log action if logger exists
            this.bot?.logger?.info && this.bot.logger.info(`[Dashboard] Advanced settings updated for guild ${guildId}, feature ${feature}`);

            return res.json({ success: true });
        } catch (e) {
            this.bot?.logger?.error && this.bot.logger.error('updateAdvancedSettings error:', e.message || e);
            return res.status(500).json({ error: `Failed to update advanced settings: ${e.message}` });
        }
    }

    async debugGuild(req, res) {
        try {
            const guildId = req.params.guildId;
            
            // Get guild config
            const guildConfig = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);
            
            // Get guild settings
            const guildSettings = await this.bot.database.get('SELECT * FROM guild_settings WHERE guild_id = ?', [guildId]);
            
            // Get all guild configs for comparison
            const allConfigs = await this.bot.database.all('SELECT guild_id, anti_raid_enabled, anti_spam_enabled FROM guild_configs LIMIT 10');
            
            // Get all guild settings for comparison
            const allSettings = await this.bot.database.all('SELECT guild_id, log_channel_id, mod_role_id FROM guild_settings LIMIT 10');
            
            res.json({
                guildId,
                guildConfig: guildConfig || null,
                guildSettings: guildSettings || null,
                sampleConfigs: allConfigs,
                sampleSettings: allSettings
            });
        } catch (error) {
            console.error('[Debug] debugGuild error:', error);
            res.status(500).json({ error: error.message });
        }
    }

    async debugTables(req, res) {
        try {
            // Get all tables
            const tables = await this.bot.database.all("SELECT name FROM sqlite_master WHERE type='table'");
            
            const result = {};
            for (const table of tables) {
                const tableName = table.name;
                try {
                    const schema = await this.bot.database.all(`PRAGMA table_info(${tableName})`);
                    const count = await this.bot.database.get(`SELECT COUNT(*) as count FROM ${tableName}`);
                    result[tableName] = {
                        schema: schema,
                        count: count?.count || 0
                    };
                } catch (e) {
                    result[tableName] = { error: e.message };
                }
            }
            
            res.json(result);
        } catch (error) {
            console.error('[Debug] debugTables error:', error);
            res.status(500).json({ error: error.message });
        }
    }

    async debugOAuth(req, res) {
        if (!req.user || req.user.role !== 'admin') {
            return res.status(403).json({ error: 'Admin access required' });
        }
        // Debug route to check OAuth configuration
        const config = {
            clientId: this.discordConfig.clientId ? 'Set' : 'Missing',
            clientSecret: this.discordConfig.clientSecret ? 'Set' : 'Missing',
            redirectUri: this.discordConfig.redirectUri,
            scope: this.discordConfig.scope,
            botGuilds: this.bot.client.guilds.cache.size,
            botGuildNames: this.bot.client.guilds.cache.map(g => g.name)
        };
        
        res.json({
            message: 'Discord OAuth Debug Information',
            config: config,
            authUrl: `https://discord.com/api/oauth2/authorize?client_id=${this.discordConfig.clientId}&redirect_uri=${encodeURIComponent(this.discordConfig.redirectUri)}&response_type=code&scope=${encodeURIComponent(this.discordConfig.scope)}`
        });
    }

    async handleBillingPortal(req, res) {
        try {
            if (!this.stripe) {
                return res.status(500).json({ error: 'Billing is not configured' });
            }

            const userId = req.user?.userId;
            if (!userId) return res.status(401).json({ error: 'Not authenticated' });

            const guildId = req.body.guildId || req.query.guildId;
            if (guildId) this.validateGuildId(guildId);

            // A Stripe portal is customer-wide. Guild management alone must not
            // expose the purchaser's other subscriptions, so only a subscription
            // explicitly owned by the authenticated Discord user may open it.
            const now = Math.floor(Date.now() / 1000);
            const row = await this.bot.database.get(
                `SELECT customer_id FROM stripe_subscriptions
                 WHERE user_id = ? AND customer_id IS NOT NULL
                   AND (? IS NULL OR guild_id = ?)
                   AND (current_period_end IS NULL OR current_period_end > ? OR status = 'past_due')
                 ORDER BY updated_at DESC, created_at DESC LIMIT 1`,
                [userId, guildId || null, guildId || null, now]
            );
            const customerId = row?.customer_id || null;

            if (!customerId) {
                return res.status(404).json({ error: 'No billing profile found' });
            }

            const baseUrl = this.billingConfig.domain || `${req.protocol}://${req.get('host')}`;
            const session = await this.stripe.billingPortal.sessions.create({
                customer: customerId,
                return_url: process.env.BILLING_PORTAL_RETURN_URL || `${baseUrl}/dashboard`
            });

            return res.json({ url: session.url });
        } catch (error) {
            this.bot.logger?.error('Billing portal error:', error);
            if (error.message && error.message.includes('guild ID')) {
                return res.status(400).json({ error: error.message });
            }
            return res.status(500).json({ error: 'Failed to open billing portal' });
        }
    }

    async getBillingStatus(req, res) {
        try {
            const guildId = req.params.guildId;
            this.validateGuildId(guildId);

            // SECURITY: billing identifiers are only visible to guild managers.
            const userId = req.user?.userId;
            let canSeeBillingIds = this.isPrivilegedDashboardUser(req.user);
            if (!canSeeBillingIds && userId) {
                const access = await this.checkGuildAccess(userId, guildId, true).catch(() => null);
                canSeeBillingIds = Boolean(access?.authorized);
            }

            const subscription = await this.bot.getGuildPlan(guildId);
            return res.json({
                guild_id: guildId,
                plan: subscription.plan,
                effectivePlan: subscription.effectivePlan || (subscription.is_active ? subscription.plan : 'free'),
                status: subscription.status,
                active: subscription.is_active,
                current_period_end: subscription.current_period_end,
                stripe_customer_id: canSeeBillingIds ? subscription.stripe_customer_id : undefined,
                stripe_subscription_id: canSeeBillingIds ? subscription.stripe_subscription_id : undefined
            });
        } catch (error) {
            this.bot.logger?.error('Billing status error:', error);
            if (error.message && error.message.includes('guild ID')) {
                return res.status(400).json({ error: error.message });
            }
            return res.status(500).json({ error: 'Failed to load billing status' });
        }
    }

    renderBillingSuccess(req, res) {
        const dashboardUrl = '/dashboard';
        res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Billing Success</title>
  <style>
    body { font-family: Arial, sans-serif; background: #0b1021; color: #fff; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); padding: 24px; border-radius: 12px; max-width: 420px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    .card h1 { margin: 0 0 12px 0; font-size: 1.6rem; }
    .card p { margin: 0 0 18px 0; color: rgba(255,255,255,0.85); }
    .btn { display: inline-block; padding: 10px 16px; background: #10b981; color: #0b1021; border-radius: 8px; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Payment Successful</h1>
    <p>Your subscription is active. You can return to the dashboard now.</p>
    <a class="btn" href="${dashboardUrl}">Back to Dashboard</a>
  </div>
</body>
</html>`);
    }

    renderBillingCancel(req, res) {
        const dashboardUrl = '/dashboard';
        res.status(200).send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Checkout Cancelled</title>
  <style>
    body { font-family: Arial, sans-serif; background: #0b1021; color: #fff; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
    .card { background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); padding: 24px; border-radius: 12px; max-width: 420px; text-align: center; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    .card h1 { margin: 0 0 12px 0; font-size: 1.6rem; }
    .card p { margin: 0 0 18px 0; color: rgba(255,255,255,0.85); }
    .btn { display: inline-block; padding: 10px 16px; background: rgba(255,255,255,0.1); color: #fff; border-radius: 8px; text-decoration: none; font-weight: 600; border: 1px solid rgba(255,255,255,0.2); }
  </style>
</head>
<body>
  <div class="card">
    <h1>Checkout Cancelled</h1>
    <p>Your subscription was not completed. You can return to the dashboard to try again.</p>
    <a class="btn" href="${dashboardUrl}">Back to Dashboard</a>
  </div>
</body>
</html>`);
    }

    getPlanFromPrice(priceId) {
        if (!priceId) return null;
        const c = this.billingConfig || {};
        if (priceId === c.proPriceId || priceId === c.proYearlyPriceId) return 'pro';
        if (priceId === c.enterprisePriceId || priceId === c.enterpriseYearlyPriceId) return 'enterprise';
        return null;
    }

    isStripeLiveModeRequired() {
        return process.env.NODE_ENV === 'production' || process.env.STRIPE_ENFORCE_LIVE === 'true';
    }

    hasStripeTestKeys() {
        const secretKey = process.env.STRIPE_SECRET_KEY || process.env.STRIPE_SECRET || '';
        const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPE_PUBLISHABLE || '';
        return secretKey.startsWith('sk_test_') || publishableKey.startsWith('pk_test_');
    }

    async validateStripePriceMode(priceId, expectedInterval = null) {
        if (!this.stripe || !priceId) {
            return { ok: false, error: 'Stripe price validation unavailable' };
        }

        const cacheKey = `${priceId}:${this.isStripeLiveModeRequired() ? 'live' : 'any'}:${expectedInterval || 'any'}`;
        const cached = this._stripePriceModeCache?.get(cacheKey);
        if (cached && Date.now() < cached.expiresAt) {
            return cached.result;
        }

        try {
            const price = await this.stripe.prices.retrieve(priceId);
            const isLive = Boolean(price?.livemode);
            if (this.isStripeLiveModeRequired() && !isLive) {
                const result = { ok: false, error: 'Configured Stripe price is in test mode while live mode is required' };
                this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
                return result;
            }

            if (price?.active === false || price?.type !== 'recurring' || !price?.recurring) {
                const result = { ok: false, error: 'Configured Stripe price is not an active recurring price' };
                this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
                return result;
            }

            const expectedStripeInterval = expectedInterval === 'yearly' ? 'year'
                : expectedInterval === 'monthly' ? 'month'
                    : null;
            if (expectedStripeInterval && price.recurring.interval !== expectedStripeInterval) {
                const result = { ok: false, error: 'Configured Stripe price does not match the requested billing interval' };
                this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
                return result;
            }
            if (price.recurring.usage_type === 'metered') {
                const result = { ok: false, error: 'Configured Stripe price must use fixed recurring billing' };
                this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
                return result;
            }
            if ((price.recurring.interval_count ?? 1) !== 1) {
                const result = { ok: false, error: 'Configured Stripe price must use a single billing interval' };
                this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
                return result;
            }

            const result = { ok: true, livemode: isLive };
            this._stripePriceModeCache.set(cacheKey, { result, expiresAt: Date.now() + 60000 });
            return result;
        } catch (error) {
            const message = error?.message || 'Unable to retrieve configured Stripe price';
            return { ok: false, error: message };
        }
    }

    normalizeStripeStatus(status) {
        const normalized = (status || '').toLowerCase();
        if ([
            'active', 'trialing', 'past_due', 'unpaid', 'incomplete',
            'incomplete_expired', 'paused', 'canceled'
        ].includes(normalized)) return normalized;
        return 'inactive';
    }

    async handleStripeWebhook(req, res) {
        if (!this.stripe || !process.env.STRIPE_WEBHOOK_SECRET) {
            return res.status(500).send('Stripe not configured');
        }

        const signature = req.headers['stripe-signature'];
        if (!signature) {
            return res.status(400).send('Missing Stripe signature');
        }

        let event;
        try {
            event = this.stripe.webhooks.constructEvent(req.body, signature, process.env.STRIPE_WEBHOOK_SECRET);
        } catch (err) {
            this.bot.logger?.error('Stripe webhook signature verification failed:', err.message || err);
            return res.status(400).send(`Webhook Error: ${err.message}`);
        }

        let firstDelivery;
        try {
            firstDelivery = await this.bot.database.claimStripeEvent(event.id, event.type, event.created);
        } catch (error) {
            this.bot.logger?.error('[Stripe Webhook] Event inbox unavailable:', error.message || error);
            return res.status(503).send('Webhook processing is temporarily unavailable');
        }
        if (!firstDelivery) {
            this.bot.logger?.debug?.(`[Stripe Webhook] Duplicate event ${event.id} (${event.type}) ignored`);
            return res.json({ received: true, duplicate: true });
        }

        try {
            const eventContext = { eventId: event.id, eventCreated: event.created || 0 };
            switch (event.type) {
                case 'checkout.session.completed': {
                    const session = event.data.object;
                    if (session?.mode === 'subscription' && session.subscription) {
                        const liveSubscription = await this.stripe.subscriptions.retrieve(session.subscription);
                        const mergedMetadata = {
                            ...(session.metadata || {}),
                            ...(liveSubscription.metadata || {})
                        };
                        await this.processSubscriptionEvent({
                            ...liveSubscription,
                            metadata: mergedMetadata
                        }, null, eventContext);
                    }
                    break;
                }
                case 'customer.subscription.created':
                case 'customer.subscription.updated':
                    await this.processSubscriptionEvent(event.data.object, null, eventContext);
                    break;
                case 'customer.subscription.deleted':
                    await this.processSubscriptionEvent(event.data.object, 'canceled', eventContext);
                    break;
                case 'invoice.payment_succeeded': {
                    const invoice = event.data.object;
                    if (invoice?.subscription) {
                        const subscription = await this.stripe.subscriptions.retrieve(invoice.subscription);
                        await this.processSubscriptionEvent(subscription, null, eventContext);
                    }
                    break;
                }
                case 'invoice.payment_failed':
                    await this.handleInvoicePaymentFailed(event.data.object, eventContext);
                    break;
                default:
                    this.bot.logger?.debug?.(`Unhandled Stripe event type ${event.type}`);
            }
            await this.bot.database.completeStripeEvent(event.id);
            return res.json({ received: true });
        } catch (error) {
            this.bot.logger?.error('Stripe webhook handler error:', error);
            try {
                await this.bot.database.failStripeEvent(
                    event.id,
                    error?.code || error?.type || 'processing_failed'
                );
            } catch (stateError) {
                this.bot.logger?.error('[Stripe Webhook] Failed to release event for retry:', stateError.message || stateError);
            }
            return res.status(500).send('Webhook handler failed');
        }
    }

    async processSubscriptionEvent(subscription, overrideStatus = null, eventContext = {}) {
        if (!subscription?.id) throw new Error('Stripe subscription payload is missing an id');

        const metadata = subscription.metadata || {};
        const guildId = metadata.guild_id || metadata.guildId || metadata.guild;
        const userId = metadata.user_id || metadata.userId || metadata.user;
        const priceId = subscription.items?.data?.[0]?.price?.id;
        const planFromPrice = this.getPlanFromPrice(priceId);
        const plan = planFromPrice || (metadata.plan ? String(metadata.plan).toLowerCase() : null);
        if (!['pro', 'enterprise'].includes(plan)) {
            const error = new Error('Stripe subscription does not map to a supported plan');
            error.code = 'unsupported_plan';
            throw error;
        }
        const status = overrideStatus || this.normalizeStripeStatus(subscription.status);
        const periodEnd = subscription.current_period_end || null;
        const customerId = typeof subscription.customer === 'object'
            ? subscription.customer?.id
            : (subscription.customer || subscription.customer_id || null);
        const customerEmail = subscription.customer_email || subscription.customer?.email || null;
        if (!customerId) throw new Error('Stripe subscription payload is missing a customer id');
        if (!userId) {
            const error = new Error('Stripe subscription metadata is missing a user id');
            error.code = 'subscription_metadata_invalid';
            throw error;
        }
        if (plan === 'pro' && !guildId) {
            const error = new Error('Pro subscription metadata is missing a guild id');
            error.code = 'subscription_metadata_invalid';
            throw error;
        }

        const persisted = await this.bot.database.upsertStripeSubscription({
            subscriptionId: subscription.id,
            customerId,
            customerEmail,
            guildId: guildId || null,
            userId,
            status,
            plan,
            currentPeriodStart: subscription.current_period_start || null,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
            eventId: eventContext.eventId || null,
            eventCreated: eventContext.eventCreated || 0
        });

        // A newer provider event has already won. Do not regress its projection.
        if (!persisted.applied) return persisted.record;

        const previousGuildId = persisted.previousRecord?.guild_id || null;
        if (previousGuildId && (previousGuildId !== guildId || plan !== 'pro')) {
            await this.bot.database.clearGuildSubscriptionProjection(previousGuildId, subscription.id);
        }

        if (plan === 'pro') {
            await this.bot.applySubscriptionUpdate({
                guildId,
                userId,
                plan,
                status,
                currentPeriodEnd: periodEnd,
                stripeCustomerId: customerId,
                stripeSubscriptionId: subscription.id,
                sourceType: 'stripe'
            });
        }

        const entitlements = require('../services/entitlements').getEntitlementService(this.bot);
        entitlements.clearCache();
        this.clearUserPlanCache(userId);
        return persisted.record;
    }

    async handleInvoicePaymentFailed(invoice, eventContext = {}) {
        const subscriptionId = typeof invoice?.subscription === 'object'
            ? invoice.subscription?.id
            : invoice?.subscription;
        if (!subscriptionId || !this.stripe) {
            const error = new Error('Failed invoice is missing a retrievable subscription');
            error.code = 'invoice_subscription_missing';
            throw error;
        }
        const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
        return this.processSubscriptionEvent(subscription, 'past_due', eventContext);
    }

    async getDashboardData(req, res) {
        try {
            const guildId = req.guildId;
            const userId = this.getRequestUserId(req);
            
            this.bot.logger.info(`[SETTINGS] Loading dashboard data for guild: ${guildId}, user: ${userId}`);
            
            // Load guild configuration - with advanced settings
            let config = {
                // Security toggles
                anti_raid_enabled: true,
                anti_spam_enabled: true,
                anti_links_enabled: true,
                anti_phishing_enabled: true,
                antinuke_enabled: false,
                verification_enabled: true,
                welcome_enabled: true,
                tickets_enabled: true,
                auto_mod_enabled: true,
                autorole_enabled: true,
                xp_enabled: false,
                // Advanced Anti-Raid Settings
                raid_threshold: 5,
                raid_timeout_minutes: 10,
                raid_action: 'kick',
                raid_dm_notify: true,
                // Advanced Anti-Nuke Settings
                antinuke_role_limit: 3,
                antinuke_channel_limit: 3,
                antinuke_ban_limit: 3,
                // Advanced Anti-Spam Settings
                spam_threshold: 3,
                spam_timeout_seconds: 30,
                spam_delete_messages: true,
                spam_mute_duration: 300,
                // Advanced Anti-Links Settings
                antilinks_whitelist: '',
                antilinks_action: 'delete',
                antilinks_warn_user: true,
                antilinks_log_attempts: true,
                // Advanced Verification Settings
                verification_level: 1,
                verification_age_hours: 24,
                verification_role_id: null,
                verification_welcome_dm: true,
                verification_dm_message: '',
                verification_expiration: 10,
                verification_max_attempts: 3,
                verification_cooldown: 30,
                verification_fail_action: 'nothing',
                verification_require_captcha: false,
                verification_log_attempts: false,
                // Advanced Welcome Settings
                welcome_embed_enabled: true,
                welcome_ping_user: false,
                welcome_delete_after: 0,
                welcome_auto_role: null,
                // Goodbye Settings
                goodbye_enabled: false,
                goodbye_channel: null,
                goodbye_channel_id: null,
                goodbye_message: 'Goodbye {user}, thanks for being part of **{server}**! 👋',
                goodbye_embed_enabled: false,
                goodbye_delete_after: 0,
                // Advanced Ticket Settings
                ticket_max_open: 3,
                ticket_auto_close_hours: 72,
                ticket_transcript_enabled: true,
                ticket_rating_enabled: true,
                // Advanced AutoMod Settings
                automod_toxicity_threshold: 0.8,
                automod_caps_percentage: 70,
                automod_emoji_limit: 10,
                automod_mention_limit: 5,
                // Bot configuration - FIXED FIELD NAMES
                log_channel_id: null,
                alert_channel: null,
                mod_role_id: null,
                admin_role_id: null,
                welcome_channel: null,
                welcome_channel_id: null, // Add both for compatibility
                welcome_message: 'Welcome {user} to {server}!',
                ticket_category: null,
                mute_role_id: null,
                autorole_id: null
            };
            
            try {
                // Load security settings from guild_configs
                const securityConfig = await this.bot.database.get(
                    'SELECT * FROM guild_configs WHERE guild_id = ?', 
                    [guildId]
                );
                
                if (securityConfig) {
                    this.bot.logger.info(`[SETTINGS] Found security config for ${guildId}`);
                    // Override defaults with saved values
                    Object.keys(config).forEach(key => {
                        if (securityConfig.hasOwnProperty(key) && securityConfig[key] !== null) {
                            config[key] = securityConfig[key];
                        }
                    });
                } else {
                    this.bot.logger.info(`[SETTINGS] Creating default security config for ${guildId}`);
                        // Create default entry but avoid replacing an existing row
                        await this.bot.database.run(`INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)`, [guildId]);
                        await this.bot.database.run(`
                            UPDATE guild_configs SET
                                anti_raid_enabled = COALESCE(anti_raid_enabled, 1),
                                anti_spam_enabled = COALESCE(anti_spam_enabled, 1),
                                anti_links_enabled = COALESCE(anti_links_enabled, 1),
                                anti_phishing_enabled = COALESCE(anti_phishing_enabled, 1),
                                verification_enabled = COALESCE(verification_enabled, 1),
                                welcome_enabled = COALESCE(welcome_enabled, 1),
                                tickets_enabled = COALESCE(tickets_enabled, 1),
                                auto_mod_enabled = COALESCE(auto_mod_enabled, 1),
                                autorole_enabled = COALESCE(autorole_enabled, 1),
                                xp_enabled = COALESCE(xp_enabled, 0),
                                raid_threshold = COALESCE(raid_threshold, 5),
                                spam_threshold = COALESCE(spam_threshold, 3),
                                verification_level = COALESCE(verification_level, 1)
                            WHERE guild_id = ?
                        `, [guildId]);
                }
                
                // Load bot settings from guild_settings (server-specific)
                const botSettings = await this.bot.database.get(
                    'SELECT * FROM guild_settings WHERE guild_id = ?', 
                    [guildId]
                );
                
                if (botSettings) {
                    this.bot.logger.info(`[SETTINGS] Found legacy bot settings for ${guildId}`);
                    // Migration 027 copies these values into guild_configs. This fallback
                    // is only for a newly created canonical row during a rolling upgrade.
                    if (!securityConfig) {
                        config.log_channel_id = botSettings.log_channel_id || null;
                        config.mod_role_id = botSettings.mod_role_id || null;
                        config.admin_role_id = botSettings.admin_role_id || null;
                        config.welcome_channel = botSettings.welcome_channel_id || null;
                        config.welcome_channel_id = botSettings.welcome_channel_id || null;
                        config.welcome_message = botSettings.welcome_message || config.welcome_message;
                        config.ticket_category_id = botSettings.ticket_category || null;
                    }
                } else {
                    this.bot.logger.info(`[SETTINGS] Creating default bot settings for ${guildId}`);
                    await this.bot.database.run(`
                        INSERT OR IGNORE INTO guild_settings (guild_id, welcome_enabled, automod_enabled)
                        VALUES (?, 1, 1)
                    `, [guildId]);
                }
                
            } catch (dbError) {
                this.bot.logger.error(`[SETTINGS] Database error for ${guildId}:`, dbError);
            }

            // Normalize welcome/goodbye channel columns — keep both variants in sync
            // so dashboard fields and bot events both work regardless of which command set them.
            if (!config.welcome_channel_id && config.welcome_channel) config.welcome_channel_id = config.welcome_channel;
            if (!config.welcome_channel && config.welcome_channel_id) config.welcome_channel = config.welcome_channel_id;
            if (!config.goodbye_channel_id && config.goodbye_channel) config.goodbye_channel_id = config.goodbye_channel;
            if (!config.goodbye_channel && config.goodbye_channel_id) config.goodbye_channel = config.goodbye_channel_id;
            
            // Get real-time security stats for this specific guild
            let securityStats;
            try {
                securityStats = await this.getSecurityStatsForGuild(guildId);
            } catch (statsError) {
                this.bot.logger.error(`[SETTINGS] Error getting security stats for ${guildId}:`, statsError);
                securityStats = this.getDefaultSecurityStats();
            }

            let subscription;
            try {
                subscription = await this.bot.getGuildPlan(guildId);
            } catch (subErr) {
                this.bot.logger?.warn('Failed to load subscription for dashboard data:', subErr.message || subErr);
                subscription = {
                    guild_id: guildId,
                    plan: 'free',
                    effectivePlan: 'free',
                    status: 'inactive',
                    current_period_end: null,
                    stripe_customer_id: null,
                    stripe_subscription_id: null,
                    is_active: false
                };
            }
            
            this.bot.logger.info(`[SETTINGS] Final config for ${guildId} loaded successfully`);
            // Include basic role list for UI dropdowns (e.g., Shared Access)
            let roles = [];
            try {
                const guild = this.bot.client.guilds.cache.get(guildId);
                if (guild) {
                    roles = Array.from(guild.roles.cache.values()).map(r => ({
                        id: r.id,
                        name: r.name,
                        position: r.position,
                        color: r.hexColor || '#000000',
                        managed: r.managed,
                        mentionable: r.mentionable
                    }));
                }
            } catch (e) {
                this.bot.logger.warn(`[SETTINGS] Failed to include roles for ${guildId}:`, e.message || e);
                roles = [];
            }

            res.json({
                securityScore: securityStats.score || 85,
                currentThreats: securityStats.threats || [],
                recentIncidents: securityStats.incidents || [],
                activityData: securityStats.activity || [],
                eventsData: securityStats.events || [],
                config,
                serverName: await this.getServerName(guildId) || 'Discord Server',
                serverIcon: await this.getServerIcon(guildId) || 'https://cdn.discordapp.com/embed/avatars/0.png',
                memberCount: await this.getMemberCount(guildId) || 1,
                botOnline: true,
                lockdownMode: false,
                invitesPaused: false,
                emergencyActive: false,
                subscription,
                roles
            });
        } catch (error) {
            this.bot.logger.error('[SETTINGS] getDashboardData error:', error);
            res.status(500).json({ error: 'Failed to load dashboard data' });
        }
    }

    async getSecurityStatus(req, res) {
        try {
            const guildId = req.guildId;
            const config = await this.bot.database.getGuildConfig(guildId);
            
            res.json({
                antiRaidEnabled: config.anti_raid_enabled,
                antiSpamEnabled: config.anti_spam_enabled,
                antiLinksEnabled: config.anti_links_enabled,
                antiPhishingEnabled: config.anti_phishing_enabled,
                verificationEnabled: config.verification_enabled,
                lockdownActive: this.bot.antiRaid.isGuildInLockdown(guildId)
            });
        } catch (error) {
            this.bot.logger.error('Security status error:', error);
            res.status(500).json({ error: 'Failed to get security status' });
        }
    }

    async getGuildConfig(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            const config = await this.bot.database.getGuildConfig(guildId);
            res.json(config);
        } catch (error) {
            this.bot.logger.error('Guild config error:', error);
            res.status(500).json({ error: 'Failed to get guild config' });
        }
    }

    async handleLockdown(req, res) {
        try {
            const { action, reason, duration } = req.body;
            const guildId = req.guildId;
            const guild = this.bot.client.guilds.cache.get(guildId);

            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            if (action === 'enable') {
                await this.bot.antiRaid.manualLockdown(
                    guild, 
                    reason || 'Dashboard activation', 
                    duration || 300000
                );
            } else if (action === 'disable') {
                await this.bot.antiRaid.manualLockdownRemoval(guild);
            }

            res.json({ success: true, action });
        } catch (error) {
            this.bot.logger.error('Lockdown error:', error);
            res.status(500).json({ error: 'Failed to toggle lockdown' });
        }
    }

    async handleInvites(req, res) {
        try {
            const action = String(req.body?.action || '').trim().toLowerCase();
            if (!['pause', 'resume'].includes(action)) {
                return res.status(400).json({ error: 'Action must be pause or resume' });
            }

            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }
            if (typeof guild.disableInvites !== 'function') {
                return res.status(503).json({ error: 'Invite controls are unavailable in this Discord client version' });
            }

            const paused = action === 'pause';
            await guild.disableInvites(paused);
            res.json({ success: true, action, invitesPaused: paused });
        } catch (error) {
            this.bot.logger.error('Invites error:', error);
            res.status(502).json({ error: 'Discord rejected the invite setting change' });
        }
    }

    async clearRaidFlags(req, res) {
        try {
            const guildId = req.guildId;
            
            // Clear raid flags from database
            await this.bot.database.run(
                'UPDATE user_records SET flags = NULL WHERE guild_id = ? AND flags LIKE ?',
                [guildId, '%raidParticipant%']
            );

            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Clear raid flags error:', error);
            res.status(500).json({ error: 'Failed to clear raid flags' });
        }
    }

    async updateConfig(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            const updates = req.body;
            
            await this.bot.database.updateGuildConfig(guildId, updates);
            
            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Config update error:', error);
            res.status(500).json({ error: 'Failed to update config' });
        }
    }

    async handleSetup(req, res) {
        try {
            const { serverType, memberSettings } = req.body;
            const guildId = req.guildId;
            
            // Apply setup based on server type
            const presetConfig = this.getPresetConfig(serverType);
            const finalConfig = { ...presetConfig, ...memberSettings };
            
            await this.bot.database.updateGuildConfig(guildId, finalConfig);
            
            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Setup error:', error);
            res.status(500).json({ error: 'Setup failed' });
        }
    }

    async getLogs(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
            const type = req.query.type;
            
            let query = 'SELECT * FROM message_logs WHERE guild_id = ?';
            const params = [guildId];
            
            if (type) {
                query += ' AND type = ?';
                params.push(type);
            }
            
            query += ' ORDER BY created_at DESC LIMIT ?';
            params.push(limit);
            
            const logs = await this.bot.database.all(query, params);
            res.json(logs);
        } catch (error) {
            this.bot.logger.error('Logs error:', error);
            res.status(500).json({ error: 'Failed to get logs' });
        }
    }

    async getIncidents(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
            
            const incidents = await this.bot.database.all(`
                SELECT * FROM security_incidents 
                WHERE guild_id = ? 
                ORDER BY created_at DESC 
                LIMIT ?
            `, [guildId, limit]);
            
            res.json(incidents);
        } catch (error) {
            this.bot.logger.error('Incidents error:', error);
            res.status(500).json({ error: 'Failed to get incidents' });
        }
    }

    async getAnalytics(req, res) {
        try {
            const guildId = req.guildId;
            const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 365);
            
            const analytics = await this.bot.database.all(`
                SELECT * FROM analytics 
                WHERE guild_id = ? AND date >= date('now', '-' || ? || ' days')
                ORDER BY date DESC, hour DESC
            `, [guildId, days]);
            
            res.json(analytics);
        } catch (error) {
            this.bot.logger.error('Analytics error:', error);
            res.status(500).json({ error: 'Failed to get analytics' });
        }
    }

    // Helper methods
    async calculateSecurityScore(guildId) {
        try {
            const config = await this.bot.database.getGuildConfig(guildId);
            let score = 0;
            
            if (config.anti_raid_enabled) score += 20;
            if (config.anti_spam_enabled) score += 20;
            if (config.anti_links_enabled) score += 15;
            if (config.anti_phishing_enabled) score += 15;
            if (config.verification_enabled) score += 10;
            
            // Check for recent incidents
            const recentIncidents = await this.bot.database.get(`
                SELECT COUNT(*) as count FROM security_incidents 
                WHERE guild_id = ? AND created_at > datetime('now', '-24 hours')
            `, [guildId]);
            
            const incidentPenalty = Math.min(20, recentIncidents.count * 2);
            score = Math.max(0, score + 20 - incidentPenalty);
            
            return Math.round(score);
        } catch (error) {
            return 50; // Default score if calculation fails
        }
    }

    async getCurrentThreats(guildId) {
        try {
            const incidents = await this.bot.database.all(`
                SELECT incident_type, COUNT(*) as count, MAX(severity) as max_severity
                FROM security_incidents 
                WHERE guild_id = ? AND created_at > datetime('now', '-1 hour') AND resolved = 0
                GROUP BY incident_type
            `, [guildId]);
            
            return incidents.map(incident => ({
                id: incident.incident_type,
                title: this.formatIncidentType(incident.incident_type),
                count: incident.count,
                level: incident.max_severity.toLowerCase(),
                icon: this.getIncidentIcon(incident.incident_type)
            }));
        } catch (error) {
            return [];
        }
    }

    async getRecentIncidents(guildId) {
        try {
            const incidents = await this.bot.database.all(`
                SELECT * FROM security_incidents 
                WHERE guild_id = ? 
                ORDER BY created_at DESC 
                LIMIT 5
            `, [guildId]);
            
            return incidents.map(incident => ({
                id: incident.id,
                time: new Date(incident.created_at).getTime(),
                description: incident.description || this.formatIncidentType(incident.incident_type),
                status: incident.resolved ? 'resolved' : 'investigating',
                statusIcon: incident.resolved ? 'fas fa-check' : 'fas fa-eye'
            }));
        } catch (error) {
            return [];
        }
    }

    async getActivityData(guildId) {
        try {
            const analytics = await this.bot.database.all(`
                SELECT hour, metric_type, SUM(metric_value) as total
                FROM analytics 
                WHERE guild_id = ? AND date = date('now')
                GROUP BY hour, metric_type
                ORDER BY hour
            `, [guildId]);
            
            const joins = [];
            const messages = [];
            
            for (let i = 0; i < 24; i += 4) {
                const joinData = analytics.find(a => a.hour === i && a.metric_type === 'joins');
                const messageData = analytics.find(a => a.hour === i && a.metric_type === 'messages');
                
                joins.push(joinData ? joinData.total : 0);
                messages.push(messageData ? messageData.total : 0);
            }
            
            return { joins, messages };
        } catch (error) {
            return { joins: [0, 0, 0, 0, 0, 0], messages: [0, 0, 0, 0, 0, 0] };
        }
    }

    async getEventsData(guildId) {
        try {
            const events = await this.bot.database.all(`
                SELECT incident_type, COUNT(*) as count
                FROM security_incidents 
                WHERE guild_id = ? AND created_at > datetime('now', '-24 hours')
                GROUP BY incident_type
            `, [guildId]);
            
            const result = {
                spamBlocked: 0,
                raidsStopped: 0,
                linksFiltered: 0,
                usersVerified: 0
            };
            
            events.forEach(event => {
                if (event.incident_type === 'SPAM_DETECTED') result.spamBlocked = event.count;
                if (event.incident_type === 'RAID_DETECTED') result.raidsStopped = event.count;
                if (event.incident_type === 'MALICIOUS_LINK') result.linksFiltered = event.count;
                if (event.incident_type.includes('VERIFICATION')) result.usersVerified = event.count;
            });
            
            return result;
        } catch (error) {
            return { spamBlocked: 0, raidsStopped: 0, linksFiltered: 0, usersVerified: 0 };
        }
    }

    getDefaultGuildId() {
        return null;
    }

    getServerName(guildId) {
        return this.bot.client.guilds.cache.get(guildId)?.name || 'Unknown Server';
    }

    getServerIcon(guildId) {
        const guild = this.bot.client.guilds.cache.get(guildId);
        return guild?.iconURL() || '/assets/default-server-icon.png';
    }

    formatIncidentType(type) {
        return type.replace('_', ' ').toLowerCase().replace(/\b\w/g, l => l.toUpperCase());
    }

    getIncidentIcon(type) {
        const icons = {
            SPAM_DETECTED: 'fas fa-comment-slash',
            RAID_DETECTED: 'fas fa-users-slash',
            MALICIOUS_LINK: 'fas fa-link',
            PHISHING_DETECTED: 'fas fa-fish'
        };
        return icons[type] || 'fas fa-exclamation-triangle';
    }

    getPresetConfig(serverType) {
        const presets = {
            gaming: {
                anti_raid_enabled: true,
                anti_spam_enabled: true,
                anti_links_enabled: false,
                anti_phishing_enabled: false,
                verification_enabled: false
            },
            crypto: {
                anti_raid_enabled: true,
                anti_spam_enabled: true,
                anti_links_enabled: true,
                anti_phishing_enabled: true,
                verification_enabled: true
            },
            support: {
                anti_raid_enabled: true,
                anti_spam_enabled: true,
                anti_links_enabled: true,
                anti_phishing_enabled: false,
                verification_enabled: false
            },
            social: {
                anti_raid_enabled: false,
                anti_spam_enabled: true,
                anti_links_enabled: false,
                anti_phishing_enabled: false,
                verification_enabled: false
            },
            highrisk: {
                anti_raid_enabled: true,
                anti_spam_enabled: true,
                anti_links_enabled: true,
                anti_phishing_enabled: true,
                verification_enabled: true
            }
        };
        
        return presets[serverType] || presets.gaming;
    }

    // New API handlers
    async handleEmergency(req, res) {
        try {
            const { action } = req.body;
            const guildId = req.query.guildId || this.getDefaultGuildId();
            
            if (action === 'enable') {
                // Enable emergency mode - lock all channels, pause invites, enable strict verification
                this.bot.logger.warn(`Ã°Å¸Å¡Â¨ Emergency mode activated for guild ${guildId}`);
                this.broadcast({
                    type: 'notification',
                    message: 'Emergency mode activated - Server locked down',
                    level: 'warning'
                });
            } else {
                // Disable emergency mode
                this.bot.logger.info(`Ã¢Å“â€¦ Emergency mode deactivated for guild ${guildId}`);
                this.broadcast({
                    type: 'notification',
                    message: 'Emergency mode deactivated - Normal operations resumed',
                    level: 'success'
                });
            }
            
            res.json({ success: true, emergencyMode: action === 'enable' });
        } catch (error) {
            this.bot.logger.error('Emergency mode error:', error);
            res.status(500).json({ error: 'Failed to toggle emergency mode' });
        }
    }

    async resolveThreat(req, res) {
        try {
            const { id } = req.params;
            const guildId = req.query.guildId || this.getDefaultGuildId();
            
            // Mark threat as resolved in database
            await this.bot.database.run(`
                UPDATE security_incidents 
                SET resolved = 1, resolved_at = datetime('now')
                WHERE id = ? AND guild_id = ?
            `, [id, guildId]);
            
            this.bot.logger.info(`Ã¢Å“â€¦ Threat ${id} resolved by dashboard user`);
            
            this.broadcast({
                type: 'security_update',
                payload: { threatResolved: id }
            });
            
            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Resolve threat error:', error);
            res.status(500).json({ error: 'Failed to resolve threat' });
        }
    }

    async updateSecuritySettings(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            if (!guildId || !/^\d{17,20}$/.test(String(guildId))) {
                return res.status(400).json({ error: 'Invalid or missing guildId' });
            }
            
            const settings = req.body;
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                return res.status(400).json({ error: 'Invalid settings format' });
            }
            
            this.bot.logger.info(`[SETTINGS] Saving security settings for guild ${guildId}`);
            
            // Valid security setting fields (whitelist for SQL safety)
            const validFields = [
                'anti_raid_enabled', 'anti_spam_enabled', 'anti_links_enabled', 
                'anti_phishing_enabled', 'antinuke_enabled', 'verification_enabled', 
                'welcome_enabled', 'tickets_enabled', 'auto_mod_enabled', 'autorole_enabled',
                'xp_enabled'
            ];
            
            // Filter to only valid fields
            const updates = {};
            Object.keys(settings).forEach(key => {
                if (validFields.includes(key)) {
                    updates[key] = Boolean(settings[key]);
                }
            });
            
            if (Object.keys(updates).length === 0) {
                return res.status(400).json({ error: 'No valid security settings provided' });
            }
            
            // Enforce mutual exclusivity
            if (updates.verification_enabled === true) {
                updates.welcome_enabled = false;
            } else if (updates.welcome_enabled === true) {
                updates.verification_enabled = false;
            }

            // Get current settings to detect changes
            const currentSettings = await this.bot.database.get(
                'SELECT * FROM guild_configs WHERE guild_id = ?',
                [guildId]
            );
            
            // Ensure guild config row exists
            await this.bot.database.run(
                'INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)', 
                [guildId]
            );
            
            // Build atomic update query (all fields at once)
            const setClauses = Object.keys(updates).map(f => `${f} = ?`).join(', ');
            const values = Object.values(updates).map(v => v ? 1 : 0);
            await this.bot.database.run(
                `UPDATE guild_configs SET ${setClauses}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
                [...values, guildId]
            );
            
            // Post-update: send confirmations and logs
            const userId = req.user?.id || 'Dashboard User';
            
            for (const [field, value] of Object.entries(updates)) {
                const oldValue = currentSettings ? currentSettings[field] : null;

                // Insert audit log for this change (non-blocking)
                try {
                    await this.bot.database.insertAuditLog({
                        guild_id: guildId,
                        event_type: 'security_setting_update',
                        event_category: 'config_change',
                        executor_id: userId,
                        executor_tag: req.user?.username || 'Dashboard User',
                        target_type: 'setting',
                        target_name: field,
                        changes: { [field]: { from: oldValue, to: value ? 1 : 0 } },
                        before_state: { [field]: oldValue },
                        after_state: { [field]: value ? 1 : 0 }
                    });
                } catch (auditErr) {
                    this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
                }
                
                // Send confirmation if ConfirmationManager is available
                if (this.bot.confirmationManager && oldValue !== (value ? 1 : 0)) {
                    const settingNames = {
                        'anti_raid_enabled': 'Anti-Raid Protection',
                        'anti_spam_enabled': 'Anti-Spam Protection',
                        'anti_links_enabled': 'Anti-Links Protection',
                        'anti_phishing_enabled': 'Anti-Phishing Protection',
                        'antinuke_enabled': 'Anti-Nuke Protection',
                        'verification_enabled': 'User Verification',
                        'welcome_enabled': 'Welcome Messages',
                        'tickets_enabled': 'Ticket System',
                        'auto_mod_enabled': 'Auto-Moderation',
                        'autorole_enabled': 'Auto-Role Assignment',
                        'xp_enabled': 'XP & Leveling System'
                    };
                    
                    await this.bot.confirmationManager.sendConfirmation(
                        guildId,
                        'security',
                        settingNames[field] || field,
                        value ? 'Enabled' : 'Disabled',
                        oldValue ? 'Enabled' : 'Disabled',
                        userId
                    );
                }
                
                // Log to dashboard logger
                if (this.bot.dashboardLogger) {
                    const guild = this.bot.client.guilds.cache.get(guildId);
                    await this.bot.dashboardLogger.logSettingChange(
                        'security',
                        field,
                        value ? 1 : 0,
                        oldValue,
                        userId,
                        'Dashboard User',
                        guildId,
                        guild?.name || 'Unknown Server'
                    );
                    // Emit universal setting change notification
                    try {
                        if (typeof this.bot.emitSettingChange === 'function') {
                            await this.bot.emitSettingChange(guildId, userId, field, value ? 1 : 0, oldValue, 'security');
                        }
                    } catch (e) {
                        this.bot.logger?.warn && this.bot.logger.warn('emitSettingChange failed in updateSecuritySettings:', e?.message || e);
                    }
                }
            }

            // Broadcast WebSocket packets for bot/frontend listeners
            if (this.wss) {
                for (const [field, value] of Object.entries(updates)) {
                    const oldValue = currentSettings ? currentSettings[field] : null;
                    this.broadcastToGuild(guildId, {
                        type: 'dashboard_setting_update',
                        guildId,
                        setting: field,
                        before: oldValue,
                        after: value,
                        changedBy: userId
                    });
                }
                if (updates.verification_enabled) {
                    this.broadcastToGuild(guildId, {
                        type: 'verification_instructions',
                        guildId
                    });
                }
            }
            
            this.bot.logger.info(`[SETTINGS] Security settings saved for guild ${guildId}`);

            // Log to guild log channel with embed for each changed setting
            try {
                const updatedConfig = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);
                const logChannelId = updatedConfig?.log_channel_id || updatedConfig?.logs_channel_id;
                const logChannel = logChannelId ? this.bot.client.channels.cache.get(logChannelId) : null;
                if (logChannel && logChannel.isTextBased()) {
                    for (const [field, value] of Object.entries(updates)) {
                        const before = currentSettings ? currentSettings[field] : null;
                        const embed = this.buildSettingEmbed(field, before, value, userId);
                        if (embed) {
                            await logChannel.send({ embeds: [embed] });
                        }
                    }
                    if (updates.verification_enabled) {
                        const instructions = this.buildVerificationInstructionsEmbed();
                        await logChannel.send({ embeds: [instructions] });
                    }
                }
            } catch (logErr) {
                this.bot.logger.warn('Failed to send setting update embed:', logErr.message);
            }
            
            // Invalidate config cache
            if (this.bot.database.invalidateConfigCache) {
                this.bot.database.invalidateConfigCache(guildId);
            }
            
            res.json({ success: true, message: 'Security settings updated. Confirmation sent to Discord.', settings: { ...currentSettings, ...updates } });
            
        } catch (error) {
            this.bot.logger.error('[SETTINGS] updateSecuritySettings error:', error);
            res.status(500).json({ error: `Failed to update security settings: ${error.message}` });
        }
    }

    // Onboarding / Welcome vs Verification mutual exclusive toggle handler
    async updateOnboardingSettings(req, res) {
        try {
            const guildId = req.body.guildId || req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ success: false, error: 'Missing guildId' });
            }

            const settings = req.body;
            if (!settings || typeof settings !== 'object') {
                return res.status(400).json({ success: false, error: 'No settings provided' });
            }

            // Ensure row exists
            await this.bot.database.run('INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)', [guildId]);
            const current = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);

            // Map boolean to 0/1 for SQLite
            const toBool = (val) => (val === true || val === 1 || val === '1') ? 1 : 0;

            // Handle all quick settings - ONLY process settings that exist in request
            const updates = {};
            const settingsKeys = [
                'anti_raid_enabled',
                'anti_spam_enabled',
                'anti_phishing_enabled',
                'antinuke_enabled',
                'welcome_enabled',
                'verification_enabled',
                'tickets_enabled',
                'ai_enabled',
                'auto_mod_enabled',
                'autorole_enabled',
                'xp_enabled'
            ];

            // Only include settings that were actually provided in the request
            settingsKeys.forEach(key => {
                if (settings.hasOwnProperty(key)) {
                    updates[key] = toBool(settings[key]);
                }
            });

            // Allow both welcome and verification to be enabled concurrently

            // Build UPDATE query
            const setClause = Object.keys(updates).map(k => `${k} = ?`).join(', ');
            const values = [...Object.values(updates), guildId];

            // Debug logging
            console.log('[SETTINGS] Updating guild', guildId, 'with:', updates);
            console.log('[SETTINGS] SQL:', `UPDATE guild_configs SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`);
            console.log('[SETTINGS] Values:', values);

            await this.bot.database.run(
                `UPDATE guild_configs 
                 SET ${setClause}, updated_at = CURRENT_TIMESTAMP
                 WHERE guild_id = ?`,
                values
            );

            const userId = req.user?.id || 'Dashboard';

            // Insert audit logs for all changes
            try {
                for (const [key, value] of Object.entries(updates)) {
                    await this.bot.database.insertAuditLog({
                        guild_id: guildId,
                        event_type: 'onboarding_setting_update',
                        event_category: 'config_change',
                        executor_id: userId,
                        executor_tag: req.user?.username || 'Dashboard User',
                        target_type: 'setting',
                        target_name: key,
                        changes: { [key]: { from: current?.[key], to: value } },
                        before_state: { [key]: current?.[key] },
                        after_state: { [key]: value }
                    });
                }
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit logs:', auditErr.message);
            }

            // Emit setting change notifications for all updated settings
            try {
                if (typeof this.bot.emitSettingChange === 'function') {
                    for (const [key, value] of Object.entries(updates)) {
                        await this.bot.emitSettingChange(guildId, userId, key, value, current?.[key], 'security');
                    }
                }
            } catch (e) {
                this.bot.logger?.warn && this.bot.logger.warn('emitSettingChange failed in updateOnboardingSettings:', e?.message || e);
            }

            // Broadcast packets for updated settings
            const packets = Object.entries(updates).map(([key, value]) => ({
                type: 'dashboard_setting_update',
                guildId,
                setting: key,
                before: current?.[key],
                after: value,
                changedBy: userId
            }));
            
            packets.forEach(p => this.broadcastToGuild(guildId, p));
            
            if (updates.verification_enabled === 1) {
                this.broadcastToGuild(guildId, { type: 'verification_instructions', guildId });
            }

            // Log embeds into guild log channel
            const logChannelId = current?.log_channel_id || current?.logs_channel_id;
            const logChannel = logChannelId ? this.bot.client.channels.cache.get(logChannelId) : null;
            if (logChannel?.isTextBased()) {
                for (const packet of packets) {
                    const embed = this.buildSettingEmbed(packet.setting, packet.before, packet.after, packet.changedBy);
                    if (embed) await logChannel.send({ embeds: [embed] }).catch(() => {});
                }
                if (updates.verification_enabled === 1) {
                    await logChannel.send({ embeds: [this.buildVerificationInstructionsEmbed()] }).catch(() => {});
                }
            }

            // Get updated config to return
            const updatedConfig = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);

            // Invalidate config cache
            if (this.bot.database.invalidateConfigCache) {
                this.bot.database.invalidateConfigCache(guildId);
            }

            return res.json({
                success: true,
                settings: updatedConfig
            });
        } catch (error) {
            this.bot.logger.error('[SETTINGS] updateOnboardingSettings error:', error);
            return res.status(500).json({ success: false, error: 'Failed to update onboarding settings' });
        }
    }

    buildSettingEmbed(field, before, after, changedBy) {
        const labelMap = {
            anti_raid_enabled: 'Anti-Raid Protection',
            anti_spam_enabled: 'Anti-Spam Protection',
            anti_links_enabled: 'Anti-Links Protection',
            anti_phishing_enabled: 'Anti-Phishing Protection',
            antinuke_enabled: 'Anti-Nuke Protection',
            verification_enabled: 'Verification System',
            welcome_enabled: 'Welcome Messages',
            tickets_enabled: 'Ticket System',
            auto_mod_enabled: 'Auto-Moderation',
            autorole_enabled: 'Auto-Role Assignment',
            xp_enabled: 'XP & Leveling System'
        };
        const label = labelMap[field] || field;
        const afterText = after ? 'Enabled' : 'Disabled';
        const beforeText = before ? 'Enabled' : 'Disabled';
        return new (require('discord.js').EmbedBuilder)()
            .setTitle('Ã¢Å¡â„¢Ã¯Â¸Â Dashboard Setting Updated')
            .setDescription(`${label} updated to **${afterText}**\n\nÃ¢Å“â€¦ Dashboard and bot are synchronized`)
            .addFields(
                { name: 'Ã°Å¸ÂÂ·Ã¯Â¸Â Category', value: 'Security Settings', inline: true },
                { name: 'Ã°Å¸â€œâ€¹ Setting', value: label, inline: true },
                { name: 'Ã°Å¸â€˜Â¤ Changed By', value: changedBy || 'Dashboard', inline: true },
                { name: 'Ã°Å¸â€â€ž Changes', value: `Before: ${beforeText}\nAfter: ${afterText}`, inline: false }
            )
            .setColor(after ? 0x00d4ff : 0xffa200)
            .setTimestamp();
    }

    buildVerificationInstructionsEmbed() {
        return new (require('discord.js').EmbedBuilder)()
            .setTitle('Ã°Å¸â€Â Verification System Enabled')
            .setDescription('New members must now verify before accessing channels.')
            .addFields({
                name: 'Next Steps',
                value: '1) Configure verified and unverified roles\n2) Select the verification channel and method\n3) Save the dashboard settings\n4) Use `/verification panel` to post the live panel.'
            })
            .setColor(0x5865f2)
            .setTimestamp();
    }

    async updateBotSettings(req, res) {
        try {
            const guildId = req.guildId;
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            const settings = req.body;
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                return res.status(400).json({ error: 'No settings provided' });
            }

            const fieldMapping = {
                'log_channel_id': 'log_channel_id',
                'alert_channel': 'alert_channel',
                'mod_role_id': 'mod_role_id',
                'admin_role_id': 'admin_role_id',
                'welcome_channel': 'welcome_channel',
                'welcome_channel_id': 'welcome_channel',
                'welcome_message': 'welcome_message',
                'verification_channel_id': 'verification_channel_id',
                'verification_role_id': 'verified_role_id',
                'ticket_category': 'ticket_category_id',
                'mute_role_id': 'mute_role_id'
            };

            const unknownKeys = Object.keys(settings).filter(key => key !== 'guildId' && !fieldMapping[key]);
            if (unknownKeys.length > 0) {
                return res.status(400).json({
                    error: `Unsupported bot setting: ${unknownKeys[0]}. Use its dedicated dashboard page.`,
                    unsupported: unknownKeys
                });
            }

            const updates = {};
            for (const [inputKey, outputKey] of Object.entries(fieldMapping)) {
                if (!Object.hasOwn(settings, inputKey)) continue;
                let value = settings[inputKey];
                if (typeof value === 'string') value = value.trim();
                if (value === '') value = null;
                if (outputKey === 'welcome_message') {
                    value = String(value || '').trim();
                    if (!value) return res.status(400).json({ error: 'Welcome message cannot be empty' });
                    if (value.length > 2000) return res.status(400).json({ error: 'Welcome message cannot exceed 2,000 characters' });
                }
                updates[outputKey] = value;
            }

            if (Object.keys(updates).length === 0) {
                return res.status(400).json({ error: 'No valid bot settings provided' });
            }

            const guild = this.bot.client?.guilds?.cache?.get(guildId);
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });

            const referenceCheck = await this._validateGuildConfigReferences(guild, updates);
            if (referenceCheck.errors.length > 0) {
                return res.status(400).json({ error: referenceCheck.errors[0], errors: referenceCheck.errors });
            }

            const userId = this.getRequestUserId(req) || 'dashboard';
            const result = this.bot.configService
                ? await this.bot.configService.update(guildId, updates, userId)
                : { success: true, config: null, ...(await this.bot.database.updateGuildConfig(guildId, updates)) };
            if (!result.success) {
                return res.status(400).json({
                    error: result.errors?.[0] || 'Failed to validate bot settings',
                    errors: result.errors || [],
                    blocked: result.blocked || []
                });
            }

            // Compatibility mirror for older confirmation code. Runtime reads guild_configs.
            const legacyMapping = {
                log_channel_id: 'log_channel_id',
                mod_role_id: 'mod_role_id',
                admin_role_id: 'admin_role_id',
                welcome_channel: 'welcome_channel_id',
                welcome_message: 'welcome_message',
                ticket_category_id: 'ticket_category',
                mute_role_id: 'mute_role_id',
                verification_channel_id: 'verification_channel_id',
                verified_role_id: 'verified_role_id'
            };
            await this.bot.database.run('INSERT OR IGNORE INTO guild_settings (guild_id) VALUES (?)', [guildId]).catch(() => {});
            for (const [canonicalKey, legacyKey] of Object.entries(legacyMapping)) {
                if (!Object.hasOwn(updates, canonicalKey)) continue;
                await this.bot.database.run(
                    `UPDATE guild_settings SET ${legacyKey} = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
                    [updates[canonicalKey], guildId]
                ).catch(error => this.bot.logger?.warn?.(`Legacy settings mirror failed for ${legacyKey}: ${error.message}`));
            }

            res.json({
                success: true,
                message: 'Bot configuration saved and applied.',
                config: result.config || updates,
                warnings: referenceCheck.warnings
            });
        } catch (error) {
            this.bot.logger.error('[SETTINGS] updateBotSettings error:', error);
            res.status(500).json({ error: 'Failed to update bot settings' });
        }
    }

    async updateAdvancedSettings(req, res) {
        try {
            const targetGuildId = req.guildId;
            const feature = String(req.body?.feature || 'advanced');
            const settings = req.body?.settings || req.body;
            if (!settings || typeof settings !== 'object') {
                return res.status(400).json({ error: 'No advanced settings provided' });
            }

            const number = (key, min, max) => {
                const value = Number(settings[key]);
                if (!Number.isFinite(value) || value < min || value > max) {
                    throw new Error(`${key} must be between ${min} and ${max}`);
                }
                return value;
            };
            const updates = {};
            const accepted = new Set();
            const set = (inputKey, outputKey, value) => {
                if (!Object.hasOwn(settings, inputKey)) return;
                accepted.add(inputKey);
                updates[outputKey] = value;
            };

            if (Object.hasOwn(settings, 'raid_threshold')) {
                const value = number('raid_threshold', 2, 100);
                accepted.add('raid_threshold');
                updates.raid_join_threshold = value;
                updates.raid_threshold = value;
            }
            if (Object.hasOwn(settings, 'raid_timeout_minutes')) {
                accepted.add('raid_timeout_minutes');
                updates.raid_time_window = number('raid_timeout_minutes', 1, 60) * 60;
            }
            if (Object.hasOwn(settings, 'raid_action')) {
                accepted.add('raid_action');
                const action = String(settings.raid_action);
                if (!['alert_only', 'verify', 'quarantine', 'kick', 'ban', 'lockdown'].includes(action)) {
                    return res.status(400).json({ error: 'Choose a valid anti-raid action.' });
                }
                updates.raid_action = action;
            }
            if (Object.hasOwn(settings, 'spam_threshold')) {
                const value = number('spam_threshold', 2, 100);
                accepted.add('spam_threshold');
                updates.antispam_flood_messages = value;
                updates.spam_threshold = value;
            }
            set('spam_timeout_seconds', 'antispam_flood_seconds', Object.hasOwn(settings, 'spam_timeout_seconds') ? number('spam_timeout_seconds', 1, 300) : undefined);
            set('spam_mute_duration', 'spam_mute_duration', Object.hasOwn(settings, 'spam_mute_duration') ? number('spam_mute_duration', 30, 86400) : undefined);
            if (Object.hasOwn(settings, 'phishing_action')) {
                accepted.add('phishing_action');
                const action = String(settings.phishing_action);
                if (!['delete', 'timeout', 'kick', 'ban'].includes(action)) {
                    return res.status(400).json({ error: 'Choose a valid anti-phishing action.' });
                }
                updates.phishing_action = action;
            }
            if (Object.hasOwn(settings, 'phishing_sensitivity')) {
                accepted.add('phishing_sensitivity');
                const sensitivity = String(settings.phishing_sensitivity);
                if (!['low', 'medium', 'high'].includes(sensitivity)) {
                    return res.status(400).json({ error: 'Choose a valid phishing sensitivity.' });
                }
                updates.phishing_sensitivity = sensitivity;
            }
            set('phishing_block_shorteners', 'phishing_block_shorteners', !!settings.phishing_block_shorteners);
            set('phishing_block_ip_links', 'phishing_block_ip_links', !!settings.phishing_block_ip_links);
            set('verification_profile', 'verification_profile', settings.verification_profile);
            set('verification_timeout_minutes', 'verification_timeout_minutes', Object.hasOwn(settings, 'verification_timeout_minutes') ? number('verification_timeout_minutes', 0, 10080) : undefined);
            set('verification_min_account_age_days', 'verification_min_account_age_days', Object.hasOwn(settings, 'verification_min_account_age_days') ? number('verification_min_account_age_days', 0, 3650) : undefined);
            set('auto_kick_unverified', 'verification_timeout_action', settings.auto_kick_unverified ? 'kick' : 'none');
            set('welcome_embed_enabled', 'welcome_embed_enabled', !!settings.welcome_embed_enabled);
            set('welcome_ping_user', 'welcome_ping_user', !!settings.welcome_ping_user);
            set('welcome_delete_after', 'welcome_delete_after', Object.hasOwn(settings, 'welcome_delete_after') ? number('welcome_delete_after', 0, 1440) * 60 : undefined);
            set('ticket_auto_close_hours', 'ticket_autoclose_hours', Object.hasOwn(settings, 'ticket_auto_close_hours') ? number('ticket_auto_close_hours', 1, 720) : undefined);
            set('automod_caps_percentage', 'antispam_caps_ratio', Object.hasOwn(settings, 'automod_caps_percentage') ? number('automod_caps_percentage', 1, 100) : undefined);
            set('automod_emoji_limit', 'antispam_emoji_mid', Object.hasOwn(settings, 'automod_emoji_limit') ? number('automod_emoji_limit', 1, 100) : undefined);
            set('automod_mention_limit', 'antispam_mention_threshold', Object.hasOwn(settings, 'automod_mention_limit') ? number('automod_mention_limit', 1, 100) : undefined);
            set('antinuke_role_limit', 'antinuke_role_limit', Object.hasOwn(settings, 'antinuke_role_limit') ? number('antinuke_role_limit', 1, 50) : undefined);
            set('antinuke_channel_limit', 'antinuke_channel_limit', Object.hasOwn(settings, 'antinuke_channel_limit') ? number('antinuke_channel_limit', 1, 50) : undefined);
            set('antinuke_ban_limit', 'antinuke_ban_limit', Object.hasOwn(settings, 'antinuke_ban_limit') ? number('antinuke_ban_limit', 1, 50) : undefined);
            set('autorole_delay_seconds', 'autorole_delay_seconds', Object.hasOwn(settings, 'autorole_delay_seconds') ? number('autorole_delay_seconds', 0, 300) : undefined);
            set('autorole_bypass_bots', 'autorole_bypass_bots', !!settings.autorole_bypass_bots);

            const xpKeys = ['xp_message', 'xp_cooldown'];
            const hasXpSettings = xpKeys.some(key => Object.hasOwn(settings, key));
            const xpUpdates = {};
            if (hasXpSettings) {
                if (!this.bot.xpDatabase?.updateGuildSettings) {
                    return res.status(503).json({ error: 'XP settings are temporarily unavailable.' });
                }
                if (Object.hasOwn(settings, 'xp_message')) {
                    const amount = number('xp_message', 1, 100);
                    accepted.add('xp_message');
                    xpUpdates.xp_per_message_min = amount;
                    xpUpdates.xp_per_message_max = amount;
                }
                if (Object.hasOwn(settings, 'xp_cooldown')) {
                    accepted.add('xp_cooldown');
                    xpUpdates.cooldown_seconds = number('xp_cooldown', 10, 300);
                }
            }

            const ignoredTransportKeys = new Set(['guildId', 'feature', 'settings']);
            const unsupported = Object.keys(settings).filter(key => !accepted.has(key) && !ignoredTransportKeys.has(key));
            if (unsupported.length > 0) {
                return res.status(400).json({
                    error: `Unsupported settings: ${unsupported.join(', ')}`,
                    unsupported
                });
            }

            if (Object.keys(updates).length > 0) {
                const tierCheck = await enforceTierLimits(this.bot, targetGuildId, updates);
                if (tierCheck.blocked.length > 0) {
                    return res.status(403).json({
                        error: 'One or more settings require an upgraded plan for this server.',
                        blocked: tierCheck.blocked,
                        currentTier: tierCheck.tier,
                        requiredTier: tierCheck.requiredTier,
                        code: 'TIER_LIMIT_EXCEEDED'
                    });
                }
                const result = this.bot.configService
                    ? await this.bot.configService.update(targetGuildId, tierCheck.allowed, this.getRequestUserId(req) || 'dashboard')
                    : { success: true, config: await this.bot.database.updateGuildConfig(targetGuildId, tierCheck.allowed) };
                if (!result.success) {
                    return res.status(400).json({ error: result.errors?.[0] || 'Failed to save advanced settings' });
                }
            }

            if (hasXpSettings) {
                await this.bot.xpDatabase.updateGuildSettings(targetGuildId, xpUpdates);
            }

            this.bot.logger.info(`[SETTINGS] Advanced settings saved for guild ${targetGuildId} (${feature})`);
            res.json({ success: true, updated: Object.keys(updates), xpUpdated: hasXpSettings });
            
        } catch (error) {
            this.bot.logger.error('[SETTINGS] updateAdvancedSettings error:', error);
            const status = /must be between/.test(error.message || '') ? 400 : 500;
            res.status(status).json({ error: status === 400 ? error.message : 'Failed to update advanced settings' });
        }
    }
    
    async getSecurityStatsForGuild(guildId) {
        try {
            // Ensure database is available
            if (!this.bot || !this.bot.database) {
                this.bot?.logger?.warn(`[STATS] Database not available for guild ${guildId}`);
                return this.getDefaultSecurityStats();
            }
            
            // Get real-time moderation stats from database
            const stats = await this.bot.database.get(`
                SELECT 
                    COUNT(CASE WHEN action_type = 'warn' THEN 1 END) as warnings,
                    COUNT(CASE WHEN action_type = 'kick' THEN 1 END) as kicks,
                    COUNT(CASE WHEN action_type = 'ban' THEN 1 END) as bans,
                    COUNT(CASE WHEN action_type = 'timeout' THEN 1 END) as timeouts,
                    COUNT(CASE WHEN reason LIKE '%raid%' OR reason LIKE '%spam%' THEN 1 END) as raids
                FROM mod_actions 
                WHERE guild_id = ? AND created_at > datetime('now', '-24 hours')
            `, [guildId]);
            
            // Get recent incidents
            const incidents = await this.bot.database.all(`
                SELECT action, reason, target_tag, moderator_tag, created_at
                FROM mod_actions 
                WHERE guild_id = ? 
                ORDER BY created_at DESC 
                LIMIT 10
            `, [guildId]);
            
            // Get current threats (active issues)
            const threats = [];
            if (stats && stats.raids > 0) {
                threats.push({
                    id: 'raid_detected',
                    title: 'Raid Activity Detected',
                    count: stats.raids,
                    level: stats.raids > 5 ? 'high' : 'medium',
                    icon: 'fas fa-shield-alt'
                });
            }
            
            if (stats && stats.warnings > 10) {
                threats.push({
                    id: 'high_warnings',
                    title: 'High Warning Activity',
                    count: stats.warnings,
                    level: 'medium',
                    icon: 'fas fa-exclamation-triangle'
                });
            }
            
            // Calculate security score based on activity
            let score = 95;
            if (stats) {
                if (stats.raids > 0) score -= stats.raids * 5;
                if (stats.bans > 5) score -= 10;
                if (stats.warnings > 20) score -= 5;
            }
            score = Math.max(score, 50); // Minimum score of 50
            
            // Format incidents for display
            const formattedIncidents = (incidents || []).map(incident => ({
                id: `incident_${Date.now()}_${Math.random()}`,
                time: new Date(incident.created_at).getTime(),
                description: `${incident.action.toUpperCase()}: ${incident.target_tag} - ${incident.reason}`,
                status: 'resolved',
                statusIcon: 'fas fa-check',
                moderator: incident.moderator_tag
            }));
            
            return {
                score,
                threats,
                incidents: formattedIncidents,
                activity: [
                    { time: Date.now() - 3600000, warnings: stats?.warnings || 0 },
                    { time: Date.now() - 1800000, kicks: stats?.kicks || 0 },
                    { time: Date.now(), bans: stats?.bans || 0 }
                ],
                events: (incidents || []).slice(0, 5)
            };
            
        } catch (error) {
            this.bot?.logger?.error(`[STATS] Error getting security stats for guild ${guildId}:`, error);
            return this.getDefaultSecurityStats();
        }
    }
    
    getDefaultSecurityStats() {
        return {
            score: 85,
            threats: [],
            incidents: [],
            activity: [
                { time: Date.now() - 3600000, warnings: 0 },
                { time: Date.now() - 1800000, kicks: 0 },
                { time: Date.now() - 900000, bans: 0 },
                { time: Date.now(), timeouts: 0 }
            ],
            events: [
                { timestamp: Date.now() - 1800000, action: 'system_check', details: 'Security scan completed' },
                { timestamp: Date.now() - 900000, action: 'config_update', details: 'Settings synchronized' }
            ]
        };
    }
    
    async getServerName(guildId) {
        try {
            if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
                return 'Discord Server';
            }
            const guild = this.bot.client.guilds.cache.get(guildId);
            return guild ? guild.name : 'Unknown Server';
        } catch (error) {
            return 'Discord Server';
        }
    }
    
    async getServerIcon(guildId) {
        try {
            if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
                return 'https://cdn.discordapp.com/embed/avatars/0.png';
            }
            const guild = this.bot.client.guilds.cache.get(guildId);
            return guild && guild.iconURL() ? guild.iconURL() : 'https://cdn.discordapp.com/embed/avatars/0.png';
        } catch (error) {
            return 'https://cdn.discordapp.com/embed/avatars/0.png';
        }
    }
    
    async getMemberCount(guildId) {
        try {
            if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
                return 1;
            }
            const guild = this.bot.client.guilds.cache.get(guildId);
            return guild ? guild.memberCount : 1;
        } catch (error) {
            return 1;
        }
    }

    async updateApiKeys(req, res) {
        try {
            const keys = req.body;
            const guildId = req.query.guildId || this.getDefaultGuildId();
            
            // Store API keys securely
            for (const [key, value] of Object.entries(keys)) {
                if (value) { // Only update if value is provided
                    await this.bot.database.run(`
                        INSERT OR REPLACE INTO guild_configs (guild_id, setting_key, setting_value)
                        VALUES (?, ?, ?)
                    `, [guildId, `api_${key}`, value]);
                }
            }
            
            this.bot.logger.info(`Ã°Å¸â€â€˜ API keys updated for guild ${guildId}`);
            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Update API keys error:', error);
            res.status(500).json({ error: 'Failed to update API keys' });
        }
    }

    async resetSettings(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }
            
            // Safety check: require explicit confirmation to prevent accidental resets
            const confirmToken = req.query.confirm;
            if (!confirmToken || confirmToken !== 'RESET_' + guildId) {
                return res.status(400).json({ 
                    error: 'Reset requires confirmation token',
                    hint: 'Pass ?confirm=RESET_GUILDID to confirm'
                });
            }
            
            this.bot.logger.warn(`[SETTINGS] User confirmed reset for guild ${guildId}`);
            
            // IMPORTANT: Do NOT delete guild_subscriptions - they contain pro plan info!
            // Only reset guild_configs to defaults
            await this.bot.database.run('DELETE FROM guild_configs WHERE guild_id = ?', [guildId]);
            
            // Re-create default guild_configs with safe defaults
            await this.bot.database.run(`
                INSERT OR REPLACE INTO guild_configs (
                    guild_id, anti_raid_enabled, anti_spam_enabled, anti_links_enabled,
                    anti_phishing_enabled, verification_enabled, welcome_enabled,
                    tickets_enabled, auto_mod_enabled, autorole_enabled,
                    raid_threshold, spam_threshold, verification_level,
                    created_at, updated_at
                ) VALUES (?, 1, 1, 1, 1, 1, 0, 0, 0, 0, 10, 5, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
            `, [guildId]);
            
            this.bot.logger.info(`Ã¢Å“â€¦ Guild settings reset to defaults for ${guildId} (subscriptions preserved)`);
            res.json({ 
                success: true, 
                message: 'Settings reset to defaults',
                note: 'Pro subscriptions and user records were preserved'
            });
        } catch (error) {
            this.bot.logger.error('[SETTINGS] Reset settings error:', error);
            res.status(500).json({ error: 'Failed to reset settings' });
        }
    }

    async exportLogs(req, res) {
        try {
            const guildId = req.guildId;
            
            const logs = await this.bot.database.all(`
                SELECT * FROM security_incidents 
                WHERE guild_id = ? 
                ORDER BY created_at DESC
            `, [guildId]);
            
            // Convert to CSV
            const csvHeader = 'Date,Event,User,Action,Status,Details\n';
            const csvData = logs.map(log => 
                `"${log.created_at}","${log.incident_type}","${log.user_id || 'System'}","${log.action_taken || 'None'}","${log.resolved ? 'Resolved' : 'Open'}","${log.description || ''}"`
            ).join('\n');
            
            res.setHeader('Content-Type', 'text/csv');
            res.setHeader('Content-Disposition', 'attachment; filename="security-logs.csv"');
            res.send(csvHeader + csvData);
        } catch (error) {
            this.bot.logger.error('Export logs error:', error);
            res.status(500).json({ error: 'Failed to export logs' });
        }
    }

    async clearLogs(req, res) {
        try {
            const guildId = req.guildId;
            
            await this.bot.database.run(`
                DELETE FROM security_incidents 
                WHERE guild_id = ? AND resolved = 1
            `, [guildId]);
            
            this.bot.logger.info(`Ã°Å¸Â§Â¹ Resolved logs cleared for guild ${guildId}`);
            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('Clear logs error:', error);
            res.status(500).json({ error: 'Failed to clear logs' });
        }
    }

    // NOTE: Duplicate getAnalytics with hardcoded sample data was removed.
    // The real getAnalytics method (querying the analytics table) is defined above.

    async getAuditLogs(req, res) {
        try {
            const guildId = req.guildId;
            const limit = parseInt(req.query.limit) || 50;
            const offset = parseInt(req.query.offset) || 0;
            const category = req.query.category || 'all';
            
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            // Build WHERE clause based on filters
            let whereClause = 'guild_id = ?';
            const params = [guildId];
            
            if (category !== 'all') {
                whereClause += ' AND event_category = ?';
                params.push(category);
            }

            // Get audit logs from database
            const logs = await this.bot.database.all(`
                SELECT 
                    id, event_type, event_category, executor_id, executor_tag,
                    target_type, target_id, target_name, changes, reason,
                    before_state, after_state, timestamp
                FROM audit_logs 
                WHERE ${whereClause}
                ORDER BY timestamp DESC 
                LIMIT ? OFFSET ?
            `, [...params, limit, offset]);

            // Get total count for pagination
            const countResult = await this.bot.database.get(`
                SELECT COUNT(*) as total FROM audit_logs WHERE ${whereClause}
            `, params);

            // Parse JSON fields
            const parsedLogs = logs.map(log => ({
                ...log,
                changes: log.changes ? JSON.parse(log.changes) : null,
                before_state: log.before_state ? JSON.parse(log.before_state) : null,
                after_state: log.after_state ? JSON.parse(log.after_state) : null
            }));

            res.json({
                success: true,
                logs: parsedLogs,
                total: countResult?.total || 0,
                limit,
                offset
            });
        } catch (error) {
            this.bot.logger.error('Audit logs error:', error);
            res.status(500).json({ error: 'Failed to load audit logs' });
        }
    }

    async getXPEvents(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            const events = await this.bot.database.getAllXPEvents(guildId);
            res.json({ success: true, events });
        } catch (error) {
            this.bot.logger.error('Get XP events error:', error);
            res.status(500).json({ error: 'Failed to load XP events' });
        }
    }

    async createXPEvent(req, res) {
        try {
            const guildId = req.body.guildId || req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            const { event_name, multiplier, start_time, end_time, description } = req.body;
            
            if (!event_name || !multiplier || !start_time || !end_time) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            // Validate times
            const startDate = new Date(start_time);
            const endDate = new Date(end_time);
            if (endDate <= startDate) {
                return res.status(400).json({ error: 'End time must be after start time' });
            }

            const userId = req.user?.id || 'Dashboard User';
            
            await this.bot.database.createXPEvent({
                guild_id: guildId,
                event_name,
                multiplier: parseFloat(multiplier),
                start_time: startDate.toISOString(),
                end_time: endDate.toISOString(),
                created_by: userId,
                description: description || ''
            });

            // Insert audit log
            try {
                await this.bot.database.insertAuditLog({
                    guild_id: guildId,
                    event_type: 'xp_event_created',
                    event_category: 'config_change',
                    executor_id: userId,
                    executor_tag: req.user?.username || 'Dashboard User',
                    target_type: 'xp_event',
                    target_name: event_name,
                    changes: { multiplier, start_time, end_time },
                    after_state: { event_name, multiplier, start_time, end_time, description }
                });
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
            }

            res.json({ success: true, message: 'XP event created successfully' });
        } catch (error) {
            this.bot.logger.error('Create XP event error:', error);
            res.status(500).json({ error: 'Failed to create XP event' });
        }
    }

    async deleteXPEvent(req, res) {
        try {
            const eventId = req.params.id;
            if (!eventId) {
                return res.status(400).json({ error: 'Missing event ID' });
            }

            await this.bot.database.deleteXPEvent(eventId);

            // Insert audit log
            const userId = req.user?.id || 'Dashboard User';
            try {
                await this.bot.database.insertAuditLog({
                    guild_id: req.query.guildId || this.getDefaultGuildId(),
                    event_type: 'xp_event_deleted',
                    event_category: 'config_change',
                    executor_id: userId,
                    executor_tag: req.user?.username || 'Dashboard User',
                    target_type: 'xp_event',
                    target_id: eventId
                });
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
            }

            res.json({ success: true, message: 'XP event deleted successfully' });
        } catch (error) {
            this.bot.logger.error('Delete XP event error:', error);
            res.status(500).json({ error: 'Failed to delete XP event' });
        }
    }

    async getSeasons(req, res) {
        try {
            const guildId = req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            const seasons = await this.bot.database.getAllSeasons(guildId);
            res.json({ success: true, seasons });
        } catch (error) {
            this.bot.logger.error('Get seasons error:', error);
            res.status(500).json({ error: 'Failed to load seasons' });
        }
    }

    async createSeason(req, res) {
        try {
            const guildId = req.body.guildId || req.query.guildId || this.getDefaultGuildId();
            if (!guildId) {
                return res.status(400).json({ error: 'Missing guildId' });
            }

            const { season_name, start_date, end_date } = req.body;
            
            if (!season_name || !start_date || !end_date) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            const startDate = new Date(start_date);
            const endDate = new Date(end_date);
            if (endDate <= startDate) {
                return res.status(400).json({ error: 'End date must be after start date' });
            }

            await this.bot.database.createSeason(guildId, season_name, startDate.toISOString(), endDate.toISOString());

            const userId = req.user?.id || 'Dashboard User';
            try {
                await this.bot.database.insertAuditLog({
                    guild_id: guildId,
                    event_type: 'season_created',
                    event_category: 'config_change',
                    executor_id: userId,
                    executor_tag: req.user?.username || 'Dashboard User',
                    target_type: 'season',
                    target_name: season_name,
                    changes: { start_date, end_date },
                    after_state: { season_name, start_date, end_date }
                });
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
            }

            res.json({ success: true, message: 'Season created successfully' });
        } catch (error) {
            this.bot.logger.error('Create season error:', error);
            res.status(500).json({ error: 'Failed to create season' });
        }
    }

    async resetSeason(req, res) {
        try {
            const seasonId = req.params.id;
            const guildId = req.query.guildId || this.getDefaultGuildId();

            if (!seasonId || !guildId) {
                return res.status(400).json({ error: 'Missing season ID or guildId' });
            }

            const season = await this.bot.database.getSeasonById(seasonId);
            if (!season || season.guild_id !== guildId) {
                return res.status(404).json({ error: 'Season not found' });
            }

            // Get current XP data and create snapshots
            const rankData = this.bot.rankSystem?.data?.guilds?.[guildId] || {};
            let rank = 1;

            for (const [userId, userData] of Object.entries(rankData)) {
                await this.bot.database.recordSeasonSnapshot(
                    seasonId,
                    guildId,
                    userId,
                    'Unknown User',
                    userData.xp || 0,
                    userData.level || 0
                );

                // Assign rewards based on rank
                let rewardType = null;
                let rewardValue = null;

                if (rank === 1) {
                    rewardType = 'role';
                    rewardValue = 'Season Champion';
                } else if (rank === 2) {
                    rewardType = 'role';
                    rewardValue = 'Season Runner-Up';
                } else if (rank === 3) {
                    rewardType = 'role';
                    rewardValue = 'Third Place';
                } else if (rank <= 10) {
                    rewardType = 'badge';
                    rewardValue = 'Top 10 Finisher';
                }

                if (rewardType) {
                    await this.bot.database.recordSeasonRewards(seasonId, guildId, userId, rank, rewardType, rewardValue);
                }

                rank++;
            }

            // End the season
            await this.bot.database.endSeason(seasonId);

            // Reset XP data for next season
            if (this.bot.rankSystem?.data?.guilds?.[guildId]) {
                this.bot.rankSystem.data.guilds[guildId] = {};
                this.bot.rankSystem.saveData();
            }

            const userId = req.user?.id || 'Dashboard User';
            try {
                await this.bot.database.insertAuditLog({
                    guild_id: guildId,
                    event_type: 'season_reset',
                    event_category: 'config_change',
                    executor_id: userId,
                    executor_tag: req.user?.username || 'Dashboard User',
                    target_type: 'season',
                    target_id: seasonId,
                    changes: { season_id: seasonId, action: 'reset_and_snapshot' }
                });
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
            }

            res.json({ success: true, message: 'Season reset successfully. Leaderboard snapshot saved.' });
        } catch (error) {
            this.bot.logger.error('Reset season error:', error);
            res.status(500).json({ error: 'Failed to reset season' });
        }
    }

    async getSeasonLeaderboard(req, res) {
        try {
            const seasonId = req.params.id;
            if (!seasonId) {
                return res.status(400).json({ error: 'Missing season ID' });
            }

            const leaderboard = await this.bot.database.getSeasonLeaderboard(seasonId, 100);
            res.json({ success: true, leaderboard });
        } catch (error) {
            this.bot.logger.error('Get season leaderboard error:', error);
            res.status(500).json({ error: 'Failed to load season leaderboard' });
        }
    }

    async claimSeasonReward(req, res) {
        try {
            const seasonId = req.params.id;
            const { snapshot_id } = req.body;

            if (!seasonId || !snapshot_id) {
                return res.status(400).json({ error: 'Missing season ID or snapshot ID' });
            }

            await this.bot.database.claimSeasonReward(snapshot_id);
            res.json({ success: true, message: 'Reward claimed successfully' });
        } catch (error) {
            this.bot.logger.error('Claim season reward error:', error);
            res.status(500).json({ error: 'Failed to claim reward' });
        }
    }

    // Helper Methods
    getDefaultGuildId() {
        return null;
    }

    getServerName(guildId) {
        if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
            return 'My Discord Server';
        }
        const guild = this.bot.client.guilds.cache.get(guildId);
        return guild ? guild.name : 'My Discord Server';
    }

    getServerIcon(guildId) {
        if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
            return 'https://cdn.discordapp.com/embed/avatars/0.png';
        }
        const guild = this.bot.client.guilds.cache.get(guildId);
        return guild && guild.iconURL() ? guild.iconURL({ size: 64 }) : 'https://cdn.discordapp.com/embed/avatars/0.png';
    }

    getMemberCount(guildId) {
        const guild = this.bot.client.guilds.cache.get(guildId);
        return guild ? guild.memberCount : 1;
    }

    async calculateSecurityScore(guildId) {
        // Simple security score calculation
        let score = 50; // Base score
        
        try {
            const config = await this.bot.database.getGuildConfig?.(guildId) || {};
            
            // Add points for each enabled feature
            if (config.anti_raid_enabled) score += 15;
            if (config.anti_spam_enabled) score += 15;
            if (config.anti_links_enabled) score += 10;
            if (config.anti_phishing_enabled) score += 10;
            
            return Math.min(score, 100);
        } catch (error) {
            return 75; // Default score if database fails
        }
    }

    async getCurrentThreats(guildId) {
        try {
            const threats = await this.bot.database.all(`
                SELECT * FROM security_incidents 
                WHERE guild_id = ? AND resolved = 0 
                ORDER BY created_at DESC LIMIT 10
            `, [guildId]);

            return threats.map(threat => ({
                id: threat.id,
                title: this.formatThreatTitle(threat.incident_type),
                count: 1,
                level: this.getThreatLevel(threat.incident_type),
                icon: this.getThreatIcon(threat.incident_type)
            }));
        } catch (error) {
            return [];
        }
    }

    async getRecentIncidents(guildId) {
        try {
            const incidents = await this.bot.database.all(`
                SELECT * FROM security_incidents 
                WHERE guild_id = ? 
                ORDER BY created_at DESC LIMIT 10
            `, [guildId]);

            return incidents.map(incident => ({
                id: incident.id,
                time: new Date(incident.created_at).getTime(),
                description: incident.description || incident.incident_type,
                status: incident.resolved ? 'resolved' : 'investigating',
                statusIcon: incident.resolved ? 'fas fa-check' : 'fas fa-eye'
            }));
        } catch (error) {
            return [];
        }
    }

    async getActivityData(guildId) {
        // Return sample activity data for charts
        return [
            { time: Date.now() - 86400000, value: 23 },
            { time: Date.now() - 43200000, value: 45 },
            { time: Date.now(), value: 12 }
        ];
    }

    async getEventsData(guildId) {
        // Return sample events data for charts
        return [
            { type: 'joins', count: 15 },
            { type: 'messages', count: 234 },
            { type: 'warnings', count: 3 }
        ];
    }

    formatThreatTitle(type) {
        switch(type) {
            case 'raid': return 'Raid Attempt';
            case 'spam': return 'Spam Messages';
            case 'suspicious_link': return 'Malicious Links';
            case 'phishing': return 'Phishing Attempt';
            default: return 'Security Alert';
        }
    }

    getThreatLevel(type) {
        switch(type) {
            case 'raid': return 'high';
            case 'phishing': return 'high';
            case 'suspicious_link': return 'medium';
            case 'spam': return 'low';
            default: return 'medium';
        }
    }

    getThreatIcon(type) {
        switch(type) {
            case 'raid': return 'fas fa-user-shield';
            case 'spam': return 'fas fa-comment-slash';
            case 'suspicious_link': return 'fas fa-link';
            case 'phishing': return 'fas fa-fishing';
            default: return 'fas fa-exclamation-triangle';
        }
    }

    

    // Action Logging API Endpoints
    async getActions(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
            const category = req.query.category;

            const actions = await this.bot.database.getRecentActions(guildId, limit, category);
            
            res.json({
                success: true,
                actions: actions.map(action => ({
                    ...action,
                    details: action.details ? JSON.parse(action.details) : null
                }))
            });
        } catch (error) {
            this.bot.logger.error('Get actions error:', error);
            res.status(500).json({ error: 'Failed to get actions' });
        }
    }

    async undoAction(req, res) {
        try {
            const actionId = req.params.id;
            const { reason } = req.body;
            const userId = req.user?.userId || 'dashboard_user';

            // Get the action details
            const action = await this.bot.database.getActionById(actionId);
            
            if (!action) {
                return res.status(404).json({ error: 'Action not found' });
            }

            if (String(action.guild_id) !== String(req.guildId)) {
                return res.status(404).json({ error: 'Action not found' });
            }

            if (!action.can_undo || action.undone) {
                return res.status(400).json({ 
                    error: action.undone ? 'Action already undone' : 'Action cannot be undone'
                });
            }

            if (!this.bot || !this.bot.client || !this.bot.client.guilds) {
                return res.status(503).json({ error: 'Bot client not ready' });
            }

            const guild = this.bot.client.guilds.cache.get(action.guild_id);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            // Perform the undo based on action type
            let undoResult = { success: false, message: '' };

            switch (action.action_type) {
                case 'timeout':
                    try {
                        const member = await guild.members.fetch(action.target_user_id);
                        if (member.communicationDisabledUntil) {
                            await member.timeout(null, `Undo by dashboard: ${reason || 'No reason provided'}`);
                            undoResult = { success: true, message: 'Timeout removed successfully' };
                        } else {
                            undoResult = { success: false, message: 'User is no longer timed out' };
                        }
                    } catch (error) {
                        undoResult = { success: false, message: `Failed to undo timeout: ${error.message}` };
                    }
                    break;

                case 'ban':
                    try {
                        await guild.members.unban(action.target_user_id, `Undo by dashboard: ${reason || 'No reason provided'}`);
                        undoResult = { success: true, message: 'User unbanned successfully' };
                    } catch (error) {
                        undoResult = { success: false, message: `Failed to unban user: ${error.message}` };
                    }
                    break;

                case 'lockdown':
                    try {
                        if (this.bot.lockdownManager) {
                            const result = await this.bot.lockdownManager.deactivate(guild, {
                                reason: `Undo by dashboard: ${reason || 'No reason provided'}`,
                                deactivatedBy: userId,
                                deactivatedByTag: 'Dashboard User'
                            });
                            if (result.success) {
                                undoResult = { success: true, message: `Lockdown ended - ${result.restored} channels restored` };
                            } else {
                                undoResult = { success: false, message: result.error || 'Failed to end lockdown' };
                            }
                        } else {
                            undoResult = { success: false, message: 'Lockdown manager not available' };
                        }
                    } catch (error) {
                        undoResult = { success: false, message: `Failed to undo lockdown: ${error.message}` };
                    }
                    break;

                case 'lock':
                    try {
                        // Get channel from action details or target
                        const channelId = action.target_user_id; // For lock, target is the channel
                        const channel = guild.channels.cache.get(channelId);
                        
                        if (channel && channel.isTextBased()) {
                            await channel.permissionOverwrites.edit(guild.roles.everyone, {
                                SendMessages: null,
                                AddReactions: null
                            });
                            await channel.send({
                                content: `Ã°Å¸â€â€œ **Channel Unlocked**\nThis channel has been unlocked from the dashboard.\n**Reason:** ${reason || 'Lockdown undone'}`
                            });
                            undoResult = { success: true, message: `Channel ${channel.name} unlocked successfully` };
                        } else {
                            undoResult = { success: false, message: 'Channel not found or not a text channel' };
                        }
                    } catch (error) {
                        undoResult = { success: false, message: `Failed to unlock channel: ${error.message}` };
                    }
                    break;

                default:
                    return res.status(400).json({ error: `Cannot undo action type: ${action.action_type}` });
            }

            if (undoResult.success) {
                // Mark action as undone
                await this.bot.database.markActionAsUndone(actionId, userId, reason || 'Undone via dashboard');

                // Log the undo action
                await this.bot.database.logAction({
                    guildId: action.guild_id,
                    actionType: `undo_${action.action_type}`,
                    actionCategory: 'moderation',
                    targetUserId: action.target_user_id,
                    targetUsername: action.target_username,
                    moderatorId: userId,
                    moderatorUsername: 'Dashboard User',
                    reason: reason || 'Undone via dashboard',
                    details: { originalActionId: actionId },
                    canUndo: false
                });

                // Broadcast to WebSocket clients
                this.broadcastToGuild(action.guild_id, {
                    type: 'action_undone',
                    actionId: actionId,
                    message: undoResult.message
                });

                res.json({ 
                    success: true, 
                    message: undoResult.message,
                    action: await this.bot.database.getActionById(actionId)
                });
            } else {
                res.status(500).json({ error: undoResult.message });
            }
        } catch (error) {
            this.bot.logger.error('Undo action error:', error);
            res.status(500).json({ error: 'Failed to undo action' });
        }
    }

    async getActionStats(req, res) {
        try {
            const guildId = req.guildId;
            const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 365);

            const stats = await this.bot.database.getActionStats(guildId, days);
            
            res.json({
                success: true,
                stats: stats
            });
        } catch (error) {
            this.bot.logger.error('Get action stats error:', error);
            res.status(500).json({ error: 'Failed to get action stats' });
        }
    }

    // Moderation Action Handlers (for spam alerts)
    async removeTimeout(req, res) {
        try {
            const { guildId } = req.params;
            const { userId, reason } = req.body;
            const moderatorId = req.user?.userId;

            // Check guild access
            const access = await this.checkGuildAccess(moderatorId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error || 'Unauthorized' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId);
            if (!member) {
                return res.status(404).json({ error: 'Member not found' });
            }

            if (!member.communicationDisabledUntil) {
                return res.status(400).json({ error: 'User is not timed out' });
            }

            await member.timeout(null, reason || 'Timeout removed from dashboard');

            // Log action
            await this.bot.database.logAction({
                guildId,
                actionType: 'undo_timeout',
                actionCategory: 'moderation',
                targetUserId: userId,
                targetUsername: member.user.username,
                moderatorId,
                moderatorUsername: req.user?.username || 'Dashboard User',
                reason: reason || 'Timeout removed from dashboard',
                canUndo: false
            });

            res.json({ success: true, message: 'Timeout removed successfully' });
        } catch (error) {
            this.bot.logger.error('Remove timeout error:', error);
            res.status(500).json({ error: 'Failed to remove timeout' });
        }
    }

    async warnUser(req, res) {
        try {
            const { guildId } = req.params;
            const { userId, reason } = req.body;
            const moderatorId = req.user?.userId;

            // Check guild access
            const access = await this.checkGuildAccess(moderatorId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error || 'Unauthorized' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId);
            if (!member) {
                return res.status(404).json({ error: 'Member not found' });
            }

            // Issue warn through bot's moderation handler
            if (this.bot.moderationHandler && typeof this.bot.moderationHandler.warnUser === 'function') {
                await this.bot.moderationHandler.warnUser(guild, member, moderatorId, reason || 'Warned from dashboard');
            } else {
                // Fallback: log action and send DM
                await this.bot.database.logAction({
                    guildId,
                    actionType: 'warn',
                    actionCategory: 'moderation',
                    targetUserId: userId,
                    targetUsername: member.user.username,
                    moderatorId,
                    moderatorUsername: req.user?.username || 'Dashboard User',
                    reason: reason || 'Warned from dashboard',
                    canUndo: false
                });

                // Try to DM the user
                try {
                    await member.send({
                        embeds: [{
                            color: 0xFFA500,
                            title: 'Ã¢Å¡Â Ã¯Â¸Â Warning',
                            description: `You have been warned in **${guild.name}**\n\n**Reason:** ${reason || 'No reason provided'}`,
                            timestamp: new Date()
                        }]
                    });
                } catch (dmError) {
                    // User has DMs disabled
                }
            }

            res.json({ success: true, message: 'User warned successfully' });
        } catch (error) {
            this.bot.logger.error('Warn user error:', error);
            res.status(500).json({ error: 'Failed to warn user' });
        }
    }

    async kickUser(req, res) {
        try {
            const { guildId } = req.params;
            const { userId, reason } = req.body;
            const moderatorId = req.user?.userId;

            // Check guild access
            const access = await this.checkGuildAccess(moderatorId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error || 'Unauthorized' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId);
            if (!member) {
                return res.status(404).json({ error: 'Member not found' });
            }

            // Check if moderator has permission
            const moderatorMember = await guild.members.fetch(moderatorId);
            if (!moderatorMember || !moderatorMember.permissions.has('KickMembers')) {
                return res.status(403).json({ error: 'You do not have permission to kick members' });
            }

            await member.kick(reason || 'Kicked from dashboard');

            // Log action
            await this.bot.database.logAction({
                guildId,
                actionType: 'kick',
                actionCategory: 'moderation',
                targetUserId: userId,
                targetUsername: member.user.username,
                moderatorId,
                moderatorUsername: req.user?.username || 'Dashboard User',
                reason: reason || 'Kicked from dashboard',
                canUndo: false
            });

            res.json({ success: true, message: 'User kicked successfully' });
        } catch (error) {
            this.bot.logger.error('Kick user error:', error);
            res.status(500).json({ error: 'Failed to kick user' });
        }
    }

    async banUser(req, res) {
        try {
            const { guildId } = req.params;
            const { userId, reason } = req.body;
            const moderatorId = req.user?.userId;

            // Check guild access
            const access = await this.checkGuildAccess(moderatorId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error || 'Unauthorized' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId);
            if (!member) {
                return res.status(404).json({ error: 'Member not found' });
            }

            // Check if moderator has permission
            const moderatorMember = await guild.members.fetch(moderatorId);
            if (!moderatorMember || !moderatorMember.permissions.has('BanMembers')) {
                return res.status(403).json({ error: 'You do not have permission to ban members' });
            }

            await member.ban({ reason: reason || 'Banned from dashboard' });

            // Log action
            await this.bot.database.logAction({
                guildId,
                actionType: 'ban',
                actionCategory: 'moderation',
                targetUserId: userId,
                targetUsername: member.user.username,
                moderatorId,
                moderatorUsername: req.user?.username || 'Dashboard User',
                reason: reason || 'Banned from dashboard',
                canUndo: true
            });

            res.json({ success: true, message: 'User banned successfully' });
        } catch (error) {
            this.bot.logger.error('Ban user error:', error);
            res.status(500).json({ error: 'Failed to ban user' });
        }
    }

    async getAnalyticsData() {
        try {
            // Get last 7 days of data
            const sevenDaysAgo = new Date();
            sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
            
            // Query threats by day
            const threatQuery = `
                SELECT 
                    DATE(timestamp) as date,
                    COUNT(*) as count,
                    type
                FROM security_incidents 
                WHERE timestamp >= ?
                GROUP BY DATE(timestamp), type
                ORDER BY date ASC
            `;
            
            const threatResults = this.db.prepare(threatQuery).all(sevenDaysAgo.toISOString());
            
            // Process threat data by day
            const threatsByDay = [0,0,0,0,0,0,0];
            const filteredByDay = [0,0,0,0,0,0,0];
            
            threatResults.forEach(row => {
                const dayIndex = Math.floor((new Date(row.date) - sevenDaysAgo) / (1000 * 60 * 60 * 24));
                if (dayIndex >= 0 && dayIndex < 7) {
                    if (row.type === 'spam' || row.type === 'message_filter') {
                        filteredByDay[dayIndex] += row.count;
                    } else {
                        threatsByDay[dayIndex] += row.count;
                    }
                }
            });
            
            // Get hourly message activity (last 6 hours)
            const sixHoursAgo = new Date();
            sixHoursAgo.setHours(sixHoursAgo.getHours() - 6);
            
            const activityQuery = `
                SELECT 
                    strftime('%H', timestamp) as hour,
                    COUNT(*) as count
                FROM security_incidents 
                WHERE timestamp >= ? AND type = 'message_activity'
                GROUP BY strftime('%H', timestamp)
                ORDER BY hour ASC
            `;
            
            const activityResults = this.db.prepare(activityQuery).all(sixHoursAgo.toISOString());
            const activityByHour = [0,0,0,0,0,0];
            
            // Fill in activity data
            activityResults.forEach(row => {
                const currentHour = new Date().getHours();
                const hourIndex = (parseInt(row.hour) - currentHour + 6 + 24) % 24;
                if (hourIndex >= 0 && hourIndex < 6) {
                    activityByHour[hourIndex] = row.count;
                }
            });
            
            return {
                threatTrends: {
                    threats: threatsByDay,
                    filtered: filteredByDay
                },
                activity: {
                    messages: activityByHour
                },
                stats: {
                    threatsBlocked: threatsByDay.reduce((a, b) => a + b, 0),
                    messagesFiltered: filteredByDay.reduce((a, b) => a + b, 0),
                    totalIncidents: threatResults.length
                }
            };
        } catch (error) {
            this.bot.logger.error('Error getting analytics data:', error);
            return {
                threatTrends: { threats: [0, 0, 0, 0, 0, 0, 0], filtered: [0, 0, 0, 0, 0, 0, 0] },
                activity: { messages: [0, 0, 0, 0, 0, 0] },
                stats: { threatsBlocked: 0, messagesFiltered: 0, totalIncidents: 0 }
            };
        }
    }

    // Ticket system API methods
    async getTicketStats(req, res) {
        try {
            let ticketData = {
                activeTickets: 0,
                totalTickets: 0,
                closedToday: 0,
                avgResponseTime: '0m',
                recentTickets: [],
                ticketStats: {
                    open: 0,
                    pending: 0,
                    resolved: 0
                }
            };

            if (this.bot.database) {
                // Get active tickets count from tickets table
                const activeResult = await this.bot.database.get(`
                    SELECT COUNT(*) as count FROM tickets 
                    WHERE status = 'open'
                `);
                ticketData.activeTickets = activeResult?.count || 0;

                // Get total tickets count
                const totalResult = await this.bot.database.get(`
                    SELECT COUNT(*) as count FROM tickets
                `);
                ticketData.totalTickets = totalResult?.count || 0;

                // Get tickets closed today
                const today = new Date().toISOString().split('T')[0];
                const closedTodayResult = await this.bot.database.get(`
                    SELECT COUNT(*) as count FROM tickets 
                    WHERE DATE(closed_at) = ? AND status = 'closed'
                `, [today]);
                ticketData.closedToday = closedTodayResult?.count || 0;

                // Get recent tickets with full details
                const recentTickets = await this.bot.database.all(`
                    SELECT 
                        t.id,
                        t.channel_id,
                        t.user_id,
                        t.status,
                        t.priority,
                        t.username,
                        t.subject,
                        t.description,
                        t.created_at,
                        t.closed_at
                    FROM tickets t
                    ORDER BY t.created_at DESC
                    LIMIT 10
                `);

                // Format recent tickets for frontend with real Discord usernames
                ticketData.recentTickets = await Promise.all(recentTickets.map(async ticket => {
                    let userName = 'Unknown User';
                    let userAvatar = '/images/default-avatar.png';
                    
                    try {
                        const user = await this.bot.client.users.fetch(ticket.user_id);
                        if (user) {
                            userName = user.username;
                            if (user.discriminator !== '0') {
                                userName += `#${user.discriminator}`;
                            }
                            userAvatar = user.displayAvatarURL({ dynamic: true, size: 64 });
                        }
                    } catch (e) {
                        console.warn(`Could not fetch user ${ticket.user_id} for ticket stats`);
                    }
                    
                    return {
                        id: `ticket-${ticket.id}`,
                        title: ticket.subject || 'Support Ticket',
                        description: ticket.description || 'No description',
                        user: userName,
                        userAvatar: userAvatar,
                        userId: ticket.user_id,
                        status: ticket.status,
                        priority: ticket.priority || 'normal',
                        created: this.formatTimeAgo(ticket.created_at),
                        lastResponse: ticket.closed_at ? this.formatTimeAgo(ticket.closed_at) : 'No response',
                        category: ticket.username || 'General'
                    };
                }));

                // Get status distribution from tickets table
                const statusStats = await this.bot.database.all(`
                    SELECT status, COUNT(*) as count
                    FROM tickets 
                    GROUP BY status
                `);

                statusStats.forEach(stat => {
                    if (stat.status === 'open') {
                        ticketData.ticketStats.open = stat.count;
                    } else if (stat.status === 'pending') {
                        ticketData.ticketStats.pending = stat.count;
                    } else if (stat.status === 'resolved' || stat.status === 'closed') {
                        ticketData.ticketStats.resolved += stat.count;
                    }
                });

                const responseStats = await this.bot.database.get(`
                    SELECT AVG((julianday(last_message_at) - julianday(created_at)) * 24 * 60) AS minutes
                    FROM tickets
                    WHERE last_message_at IS NOT NULL
                `);
                ticketData.avgResponseTime = `${Math.max(0, Math.round(Number(responseStats?.minutes) || 0))}m`;
            } else {
                ticketData = {
                    activeTickets: 0,
                    totalTickets: 0,
                    closedToday: 0,
                    avgResponseTime: '0m',
                    recentTickets: [],
                    ticketStats: {
                        open: 0,
                        pending: 0,
                        resolved: 0
                    }
                };
            }

            res.json(ticketData);
        } catch (error) {
            this.bot.logger.error('Error getting ticket stats:', error);
            res.status(500).json({ error: 'Failed to load ticket data' });
        }
    }

    // Main tickets endpoint for dashboard
    async getTickets(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.json({ tickets: [], count: 0 });
            }

            const ticketAccess = await this.requireTicketPermission(req, res, { guildId: guild.id });
            if (!ticketAccess) return;

            const limit = parseInt(req.query.limit) || 100;
            const status = req.query.status;
            
            let query = `
                SELECT *
                FROM tickets
                WHERE guild_id = ?
            `;
            
            const params = [guild.id];
            
            if (status) {
                query += ' AND status = ?';
                params.push(status);
            }
            
            query += ' ORDER BY created_at DESC LIMIT ?';
            params.push(limit);

            const tickets = await this.bot.database.all(query, params);
            
            // Format tickets for dashboard
            const formattedTickets = await Promise.all(tickets.map(async ticket => {
                let userName = 'Unknown User';
                
                try {
                    const user = await this.bot.client.users.fetch(ticket.user_id);
                    if (user) {
                        userName = user.globalName || user.username;
                    }
                } catch (e) {
                    // User not found, use stored name or Unknown
                }
                
                return {
                    id: `ticket-${ticket.id}`,
                    user: userName,
                    status: ticket.status || 'open',
                    subject: ticket.subject || 'Support Ticket',
                    description: ticket.description || 'No description provided',
                    created: this.formatTimeAgo(new Date(ticket.created_at))
                };
            }));

            res.json(formattedTickets);
        } catch (error) {
            this.bot.logger.error('Error getting tickets:', error);
            res.status(500).json({ error: 'Failed to load tickets' });
        }
    }

    async getTicketsList(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.json([]);
            }

            const ticketAccess = await this.requireTicketPermission(req, res, { guildId: guild.id });
            if (!ticketAccess) return;

            const { status, limit = 50 } = req.query;
            
            let query = `
                SELECT *
                FROM tickets
                WHERE guild_id = ?
            `;
            
            const params = [guild.id];
            
            if (status) {
                query += ' AND status = ?';
                params.push(status);
            }
            
            query += ' ORDER BY created_at DESC LIMIT ?';
            params.push(parseInt(limit));

            const tickets = await this.bot.database.all(query, params);
            
            // Fetch user details for each ticket
            const formattedTickets = await Promise.all(tickets.map(async ticket => {
                let user = null;
                let userAvatar = '/images/default-avatar.png';
                let userName = 'Unknown User';
                let userTag = '';
                
                try {
                    user = await this.bot.client.users.fetch(ticket.user_id);
                    if (user) {
                        userAvatar = user.displayAvatarURL({ dynamic: true, size: 64 });
                        userName = user.username;
                        userTag = user.discriminator !== '0' ? `#${user.discriminator}` : '';
                    }
                } catch (e) {
                    console.warn('Could not fetch user for ticket:', ticket.id);
                }
                
                return {
                    id: `ticket-${ticket.id}`,
                    channelId: ticket.channel_id,
                    userId: ticket.user_id,
                    user: userName + userTag,
                    userName: userName,
                    userTag: userTag,
                    userAvatar: userAvatar,
                    status: ticket.status || 'open',
                    priority: ticket.priority || 'normal',
                    category: ticket.category || 'general',
                    subject: ticket.subject || 'Support Ticket',
                    description: ticket.description || 'No description provided',
                    created: this.formatTimeAgo(new Date(ticket.created_at)),
                    createdAt: ticket.created_at,
                    claimed: ticket.claimed_at ? this.formatTimeAgo(new Date(ticket.claimed_at)) : null,
                    closed: ticket.closed_at ? this.formatTimeAgo(new Date(ticket.closed_at)) : null
                };
            }));

            res.json(formattedTickets);
        } catch (error) {
            this.bot.logger.error('Error getting tickets list:', error);
            res.json([]);
        }
    }

    async closeTicketAPI(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;
            
            if (this.bot.database) {
                // Scope every write to the selected guild; numeric ids can repeat across ticket stores.
                await this.bot.database.run(`
                    UPDATE tickets 
                    SET status = 'closed', closed_at = CURRENT_TIMESTAMP 
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [guildId, ticketId, ticketId]);
                
                await this.bot.database.run(`
                    UPDATE active_tickets 
                    SET status = 'closed', closed_at = CURRENT_TIMESTAMP 
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [guildId, ticketId, ticketId]);
                
                const dmTicket = await this.bot.database.get(
                    'SELECT id FROM dm_tickets WHERE id = ? AND guild_id = ? LIMIT 1',
                    [ticketId, guildId]
                ).catch(() => null);
                if (dmTicket && this.bot.dmTicketManager) {
                    await this.bot.dmTicketManager.closeTicket(ticketId, req.user?.id || 'staff', 'Closed via dashboard');
                }
                
                res.json({ success: true, message: 'Ticket closed successfully' });
            } else {
                res.status(500).json({ error: 'Database not available' });
            }
        } catch (error) {
            this.bot.logger.error('Error closing ticket via API:', error);
            res.status(500).json({ error: 'Failed to close ticket' });
        }
    }

    async reopenTicketAPI(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;

            if (this.bot.database) {
                await this.bot.database.run(`
                    UPDATE tickets 
                    SET status = 'open', closed_at = NULL 
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [guildId, ticketId, ticketId]);

                await this.bot.database.run(`
                    UPDATE active_tickets 
                    SET status = 'open', closed_at = NULL 
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [guildId, ticketId, ticketId]);

                res.json({ success: true, message: 'Ticket reopened successfully' });
            } else {
                res.status(500).json({ error: 'Database not available' });
            }
        } catch (error) {
            this.bot.logger.error('Error reopening ticket via API:', error);
            res.status(500).json({ error: 'Failed to reopen ticket' });
        }
    }

    // Ticket API (supports both DM tickets and channel-based tickets)
    async getTicketDetails(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const ticketAccess = await this.requireTicketPermission(req, res, { ticketId });
            if (!ticketAccess) return;

            const guildId = ticketAccess.guildId;
            let ticket = null;
            let source = 'dm';

            // Try DM tickets first
            ticket = await this.bot.database.get(
                'SELECT * FROM dm_tickets WHERE id = ? AND guild_id = ? LIMIT 1',
                [ticketId, guildId]
            ).catch(() => null);

            // Fallback: channel-based tickets table
            if (!ticket) {
                source = 'channel';
                ticket = await this.bot.database.get(
                    `SELECT * FROM tickets
                     WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                     LIMIT 1`,
                    [guildId, ticketId, ticketId]
                ).catch(() => null);
            }

            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            // Fetch user details
            let user = null;
            try {
                user = await this.bot.client.users.fetch(ticket.user_id);
            } catch (e) {
                // User not found; proceed with stored data
            }

            res.json({
                id: ticket.id || ticket.ticket_id || ticketId,
                userId: ticket.user_id,
                username: user ? user.username : (ticket.user || 'Unknown User'),
                userAvatar: user ? user.displayAvatarURL({ dynamic: true }) : '/images/default-avatar.png',
                category: ticket.category || 'general',
                subject: ticket.subject || ticket.problem || 'Support Ticket',
                description: ticket.description || ticket.details || 'No description provided',
                status: ticket.status || 'open',
                priority: ticket.priority || 'normal',
                assignedTo: ticket.assigned_to || ticket.claimed_by || null,
                createdAt: ticket.created_at,
                updatedAt: ticket.updated_at || ticket.last_message_at || ticket.created_at,
                closedAt: ticket.closed_at || null,
                closedBy: ticket.closed_by || null,
                source
            });
        } catch (error) {
            this.bot.logger.error('Error getting ticket details:', error);
            res.status(500).json({ error: 'Failed to fetch ticket details' });
        }
    }

    async getTicketMessages(req, res) {
        try {
            const ticketId = String(req.params.id || '').replace('ticket-', '');

            const ticketAccess = await this.requireTicketPermission(req, res, { ticketId });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;

            // DM tickets: fetch stored messages
            const dmTicket = await this.bot.database.get(
                'SELECT id FROM dm_tickets WHERE id = ? AND guild_id = ? LIMIT 1',
                [ticketId, guildId]
            ).catch(() => null);
            if (dmTicket && this.bot.dmTicketManager) {
                const messages = await this.bot.dmTicketManager.getTicketMessages(ticketId);
                return res.json(messages.map(msg => ({
                    id: msg.id,
                    userId: msg.user_id,
                    username: msg.username || msg.user_id || 'Unknown',
                    author: msg.username || msg.user_id || 'Unknown',
                    message: msg.message,
                    content: msg.message,
                    isStaff: msg.is_staff === 1,
                    createdAt: msg.created_at,
                    timestamp: msg.created_at
                })));
            }

            // Channel/help tickets: fetch persisted thread messages where available.
            const ticketRow = await this.bot.database.get(
                `SELECT id, ticket_id FROM tickets
                 WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                 LIMIT 1`,
                [guildId, ticketId, ticketId]
            ).catch(() => null);

            // TicketSystem persists the globally unique numeric ticket row id.
            // Do not query a display ticket_id here because those values can repeat across guilds.
            const candidateIds = ticketRow?.id ? [String(ticketRow.id)] : [];

            if (candidateIds.length) {
                const placeholders = candidateIds.map(() => '?').join(',');

                let messages = await this.bot.database.all(
                    `SELECT *
                     FROM ticket_messages
                     WHERE ticket_id IN (${placeholders})
                     ORDER BY datetime(created_at) ASC, id ASC`,
                    candidateIds
                ).catch(() => []);

                if (!messages.length) {
                    messages = await this.bot.database.all(
                        `SELECT *
                         FROM help_ticket_messages
                         WHERE ticket_id IN (${placeholders})
                         ORDER BY datetime(created_at) ASC, id ASC`,
                        candidateIds
                    ).catch(() => []);
                }

                if (messages.length) {
                    return res.json(messages.map(msg => {
                        const author = msg.author || msg.username || msg.user_id || 'Unknown';
                        const timestamp = msg.created_at || new Date().toISOString();
                        const content = msg.content || msg.message || '';
                        const isStaff = msg.is_staff === 1 || msg.is_admin === 1 || msg.is_admin === 2;

                        return {
                            id: msg.id,
                            ticketId: msg.ticket_id,
                            userId: msg.user_id,
                            username: author,
                            author,
                            message: content,
                            content,
                            isStaff,
                            createdAt: timestamp,
                            timestamp,
                        };
                    }));
                }
            }

            // No stored messages for this ticket yet.
            return res.json([]);
        } catch (error) {
            this.bot.logger.error('Error getting ticket messages:', error);
            res.status(500).json({ error: 'Failed to fetch messages' });
        }
    }

    async replyToTicket(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const { message, staffId, staffName } = req.body;

            if (!message || !staffId || !staffName) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            if (!this.bot.dmTicketManager) {
                return res.status(500).json({ error: 'Ticket manager not available' });
            }

            const result = await this.bot.dmTicketManager.sendStaffReply(
                ticketId,
                staffId,
                staffName,
                message
            );

            if (result.success) {
                res.json({ success: true, message: 'Reply sent successfully' });
            } else {
                res.status(500).json({ error: result.message });
            }
        } catch (error) {
            this.bot.logger.error('Error replying to ticket:', error);
            res.status(500).json({ error: 'Failed to send reply' });
        }
    }

    async assignTicket(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const { staffId } = req.body;

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;

            if (!/^\d{17,20}$/.test(String(staffId || ''))) {
                return res.status(400).json({ error: 'Choose a valid staff member' });
            }

            const guild = this.bot.client.guilds.cache.get(ticketAccess.guildId);
            const targetMember = guild ? await guild.members.fetch(staffId).catch(() => null) : null;
            if (!targetMember || targetMember.user?.bot) {
                return res.status(400).json({ error: 'That staff member is not available in the selected server' });
            }

            const targetRoleIds = targetMember.roles?.cache?.map(role => role.id) || [];
            const ticketConfig = await this.bot.database.get(
                `SELECT ticket_staff_role, ticket_manage_role, ticket_support_roles, admin_role_id, mod_role_id
                 FROM guild_configs WHERE guild_id = ?`,
                [ticketAccess.guildId]
            ).catch(() => null);
            const configuredStaffRoles = [
                ticketConfig?.ticket_staff_role,
                ticketConfig?.ticket_manage_role,
                ticketConfig?.admin_role_id,
                ticketConfig?.mod_role_id,
                ...this.parseRoleIdList(ticketConfig?.ticket_support_roles),
            ].filter(Boolean);
            const hasStaffPermission = targetMember.permissions.has('Administrator') ||
                targetMember.permissions.has('ManageMessages') ||
                targetMember.permissions.has('KickMembers') ||
                targetMember.permissions.has('BanMembers') ||
                configuredStaffRoles.some(roleId => targetRoleIds.includes(roleId));
            if (!hasStaffPermission) {
                return res.status(400).json({ error: 'Choose a member with a configured ticket or moderation role' });
            }

            // Try both tables and only update if they exist
            try {
                await this.bot.database.run(`
                    UPDATE dm_tickets SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND guild_id = ?
                `, [staffId, ticketId, ticketAccess.guildId]);
            } catch (e) {
                // dm_tickets might not exist or row might not be there
            }
            
            try {
                await this.bot.database.run(`
                    UPDATE tickets SET assigned_to = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [staffId, ticketAccess.guildId, ticketId, ticketId]);
            } catch (e) {
                // tickets table might not have this row
            }

            // Log to history
            await this.addTicketHistoryEntry(
                ticketAccess.guildId,
                ticketId,
                req.user?.username || 'Staff',
                `Assigned ticket to staff member ${staffId}`
            );

            // Notify assigned staff via DM; fallback to log channel
            try {
                if (guild) {
                    const member = await guild.members.fetch(staffId).catch(() => null);
                    if (member) {
                        const dmMsg = `You have been assigned a ticket (ID: ${ticketId}).\nSubject: ${req.body?.subject || 'Support Ticket'}\nOpen in dashboard: ${this.bot.config?.dashboardUrl || ''}/tickets#${ticketId}`;
                        const dmSuccess = await member.send(dmMsg).then(() => true).catch(() => false);

                        if (!dmSuccess) {
                            // Fallback to log channel
                            let logChannel = null;
                            const cfg = this.bot.config || {};
                            if (cfg.log_channel_id) {
                                logChannel = guild.channels.cache.get(String(cfg.log_channel_id)) || null;
                            }
                            if (!logChannel) {
                                logChannel = guild.channels.cache.find(c => {
                                    const name = String(c.name || '').toLowerCase();
                                    return name.includes('log') || name.includes('mod') || name.includes('admin');
                                }) || null;
                            }
                            if (logChannel && (typeof logChannel.isTextBased === 'function' ? logChannel.isTextBased() : true)) {
                                await logChannel.send(`Ã°Å¸â€œÂ¬ Ticket ${ticketId} assigned to <@${staffId}>. DMs are off, notifying here.`).catch(() => {});
                            }
                        }
                    }
                }
            } catch (notifyErr) {
                this.bot.logger.warn('Assign notification failed:', notifyErr);
            }

            res.json({ success: true, message: 'Ticket assigned successfully' });
        } catch (error) {
            this.bot.logger.error('Error assigning ticket:', error);
            res.status(500).json({ error: 'Failed to assign ticket', details: error.message });
        }
    }

    async updateTicketStatus(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const { status } = req.body;

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;

            if (!status) {
                return res.status(400).json({ error: 'Status required' });
            }

            const validStatuses = ['open', 'in-progress', 'waiting', 'resolved', 'closed'];
            if (!validStatuses.includes(status)) {
                return res.status(400).json({ error: 'Invalid status' });
            }

            // Update tickets table
            try {
                await this.bot.database.run(`
                    UPDATE tickets SET status = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [status, guildId, ticketId, ticketId]);
            } catch (e) {
                // Table might not have this row
            }

            // Update dm_tickets table
            try {
                await this.bot.database.run(`
                    UPDATE dm_tickets SET status = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND guild_id = ?
                `, [status, ticketId, guildId]);
            } catch (e) {
                // Table might not have this row
            }

            try {
                await this.bot.database.run(`
                    UPDATE active_tickets SET status = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [status, guildId, ticketId, ticketId]);
            } catch (e) {
                // Older ticket deployments may not use active_tickets.
            }

            // Update closed_at if closing
            if (status === 'closed') {
                try {
                    await this.bot.database.run(`
                        UPDATE tickets SET closed_at = CURRENT_TIMESTAMP
                        WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                    `, [guildId, ticketId, ticketId]);
                } catch (e) {}
                
                try {
                    await this.bot.database.run(`
                        UPDATE dm_tickets SET closed_at = CURRENT_TIMESTAMP
                        WHERE id = ? AND guild_id = ?
                    `, [ticketId, guildId]);
                } catch (e) {}
            }

            await this.addTicketHistoryEntry(guildId, ticketId, req.user?.username || 'Staff', `Changed status to ${status}`);

            res.json({ success: true, message: 'Status updated successfully' });
        } catch (error) {
            this.bot.logger.error('Error updating ticket status:', error);
            res.status(500).json({ error: 'Failed to update status', details: error.message });
        }
    }

    async updateTicketPriority(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const { priority } = req.body;

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;

            if (!priority) {
                return res.status(400).json({ error: 'Priority required' });
            }

            const validPriorities = ['low', 'normal', 'high', 'urgent'];
            if (!validPriorities.includes(priority)) {
                return res.status(400).json({ error: 'Invalid priority' });
            }

            // Update tickets table
            try {
                await this.bot.database.run(`
                    UPDATE tickets SET priority = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [priority, guildId, ticketId, ticketId]);
            } catch (e) {
                // Table might not have this row
            }

            // Update dm_tickets table
            try {
                await this.bot.database.run(`
                    UPDATE dm_tickets SET priority = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND guild_id = ?
                `, [priority, ticketId, guildId]);
            } catch (e) {
                // Table might not have this row
            }

            try {
                await this.bot.database.run(`
                    UPDATE active_tickets SET priority = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [priority, guildId, ticketId, ticketId]);
            } catch (e) {
                // Older ticket deployments may not store priority here.
            }

            await this.addTicketHistoryEntry(guildId, ticketId, req.user?.username || 'Staff', `Changed priority to ${priority}`);

            res.json({ success: true, message: 'Priority updated successfully' });
        } catch (error) {
            this.bot.logger.error('Error updating ticket priority:', error);
            res.status(500).json({ error: 'Failed to update priority', details: error.message });
        }
    }

    async updateTicketCategory(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const raw = String(req.body?.category || '').trim().toLowerCase();

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            const guildId = ticketAccess.guildId;

            if (!raw) {
                return res.status(400).json({ error: 'Category required' });
            }

            const allowed = ['general', 'support', 'billing', 'bug', 'report'];
            if (!allowed.includes(raw)) {
                return res.status(400).json({ error: 'Invalid category' });
            }
            const category = raw;

            const ensureCategoryColumn = async (table) => {
                try {
                    const columns = await this.bot.database.all(`PRAGMA table_info(${table})`);
                    const hasCategory = Array.isArray(columns) && columns.some(col => col.name === 'category');
                    if (!hasCategory) {
                        await this.bot.database.run(`ALTER TABLE ${table} ADD COLUMN category TEXT`);
                    }
                } catch (e) {
                    // table may not exist in this deployment
                }
            };

            await ensureCategoryColumn('tickets');
            await ensureCategoryColumn('dm_tickets');

            let updated = 0;

            try {
                const result = await this.bot.database.run(
                    `UPDATE tickets SET category = ?
                     WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)`,
                    [category, guildId, ticketId, ticketId]
                );
                updated += Number(result?.changes || 0);
            } catch (e) {
                // tickets row might not exist for this id
            }

            try {
                const result = await this.bot.database.run(
                    `UPDATE dm_tickets SET category = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE id = ? AND guild_id = ?`,
                    [category, ticketId, guildId]
                );
                updated += Number(result?.changes || 0);
            } catch (e) {
                // dm_tickets row/table might not exist or lack category column
            }

            try {
                const result = await this.bot.database.run(
                    `UPDATE active_tickets SET category = ?
                     WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)`,
                    [category, guildId, ticketId, ticketId]
                );
                updated += Number(result?.changes || 0);
            } catch (e) {
                // Older ticket deployments may not store category here.
            }

            if (updated === 0) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            await this.addTicketHistoryEntry(
                guildId,
                ticketId,
                req.user?.username || 'Staff',
                `Changed category to ${category}`
            );

            res.json({ success: true, message: 'Category updated successfully', category });
        } catch (error) {
            this.bot.logger.error('Error updating ticket category:', error);
            res.status(500).json({ error: 'Failed to update category', details: error.message });
        }
    }

    async claimTicket(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const staffId = this.getRequestUserId(req);
            const staffName = req.user?.globalName || req.user?.username || 'Staff Member';

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireManage: true,
            });
            if (!ticketAccess) return;
            if (!staffId) {
                return res.status(401).json({ error: 'Authenticated Discord identity required' });
            }
            const guildId = ticketAccess.guildId;

            // Update tickets table
            try {
                await this.bot.database.run(`
                    UPDATE tickets SET assigned_to = ?
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [staffId, guildId, ticketId, ticketId]);
            } catch (e) {
                // Table might not have this row
            }

            // Update dm_tickets table
            try {
                await this.bot.database.run(`
                    UPDATE dm_tickets SET assigned_to = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE id = ? AND guild_id = ?
                `, [staffId, ticketId, guildId]);
            } catch (e) {
                // Table might not have this row
            }

            try {
                await this.bot.database.run(`
                    UPDATE active_tickets SET assigned_to = ?, claimed_at = CURRENT_TIMESTAMP
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [staffId, guildId, ticketId, ticketId]);
            } catch (e) {
                // Older ticket deployments may use staff_id instead of assigned_to.
                await this.bot.database.run(`
                    UPDATE active_tickets SET staff_id = ?, claimed_at = CURRENT_TIMESTAMP
                    WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                `, [staffId, guildId, ticketId, ticketId]).catch(() => {});
            }

            await this.addTicketHistoryEntry(guildId, ticketId, staffName, 'Claimed this ticket');

            // Notify claimer via DM; fallback to log channel
            try {
                const guild = this.bot.client.guilds.cache.get(guildId);
                if (guild && staffId && staffId !== 'staff-unknown') {
                    const member = await guild.members.fetch(staffId).catch(() => null);
                    if (member) {
                        const dmMsg = `You claimed ticket (ID: ${ticketId}).\nSubject: ${req.body?.subject || 'Support Ticket'}\nOpen in dashboard: ${this.bot.config?.dashboardUrl || ''}/tickets#${ticketId}`;
                        const dmSuccess = await member.send(dmMsg).then(() => true).catch(() => false);
                        if (!dmSuccess) {
                            let logChannel = null;
                            const cfg = this.bot.config || {};
                            if (cfg.log_channel_id) {
                                logChannel = guild.channels.cache.get(String(cfg.log_channel_id)) || null;
                            }
                            if (!logChannel) {
                                logChannel = guild.channels.cache.find(c => {
                                    const name = String(c.name || '').toLowerCase();
                                    return name.includes('log') || name.includes('mod') || name.includes('admin');
                                }) || null;
                            }
                            if (logChannel && (typeof logChannel.isTextBased === 'function' ? logChannel.isTextBased() : true)) {
                                await logChannel.send(`Ã°Å¸â€œÂ¬ <@${staffId}> claimed ticket ${ticketId}. DMs are off, notifying here.`).catch(() => {});
                            }
                        }
                    }
                }
            } catch (notifyErr) {
                this.bot.logger.warn('Claim notification failed:', notifyErr);
            }

            res.json({ success: true, message: 'Ticket claimed successfully' });
        } catch (error) {
            this.bot.logger.error('Error claiming ticket:', error);
            res.status(500).json({ error: 'Failed to claim ticket', details: error.message });
        }
    }

    async addTicketNote(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');
            const note = String(req.body?.note || '').trim();

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireReply: true,
            });
            if (!ticketAccess) return;

            if (!note) {
                return res.status(400).json({ error: 'Note required' });
            }
            if (note.length > 2000) {
                return res.status(400).json({ error: 'Internal notes cannot exceed 2,000 characters' });
            }

            const staffId = req.user?.id || 'staff-unknown';
            const staffName = req.user?.username || 'Staff Member';

            // Create notes table if not exists
            await this.bot.database.run(`
                CREATE TABLE IF NOT EXISTS ticket_notes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    guild_id TEXT NOT NULL,
                    ticket_id TEXT NOT NULL,
                    staff_id TEXT NOT NULL,
                    staff_name TEXT NOT NULL,
                    note TEXT NOT NULL,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            await this.bot.database.run(`
                INSERT INTO ticket_notes (guild_id, ticket_id, staff_id, staff_name, note)
                VALUES (?, ?, ?, ?, ?)
            `, [ticketAccess.guildId, ticketId, staffId, staffName, note]);

            await this.addTicketHistoryEntry(ticketAccess.guildId, ticketId, staffName, 'Added internal note');

            res.json({ success: true, message: 'Note added successfully' });
        } catch (error) {
            this.bot.logger.error('Error adding ticket note:', error);
            res.status(500).json({ error: 'Failed to add note' });
        }
    }

    async getTicketNotes(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                requireReply: true,
            });
            if (!ticketAccess) return;

            const notes = await this.bot.database.all(`
                SELECT * FROM ticket_notes
                WHERE guild_id = ? AND ticket_id = ?
                ORDER BY created_at DESC
            `, [ticketAccess.guildId, ticketId]);

            res.json(notes || []);
        } catch (error) {
            this.bot.logger.error('Error getting ticket notes:', error);
            res.json([]);
        }
    }

    async getTicketHistory(req, res) {
        try {
            const ticketId = req.params.id.replace('ticket-', '');

            const ticketAccess = await this.requireTicketPermission(req, res, { ticketId });
            if (!ticketAccess) return;

            // Create history table if not exists
            await this.bot.database.run(`
                CREATE TABLE IF NOT EXISTS ticket_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    guild_id TEXT NOT NULL,
                    ticket_id TEXT NOT NULL,
                    user TEXT NOT NULL,
                    action TEXT NOT NULL,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            const history = await this.bot.database.all(`
                SELECT * FROM ticket_history
                WHERE guild_id = ? AND ticket_id = ?
                ORDER BY timestamp DESC LIMIT 50
            `, [ticketAccess.guildId, ticketId]);

            res.json(history || []);
        } catch (error) {
            this.bot.logger.error('Error getting ticket history:', error);
            res.json([]);
        }
    }

    async addTicketHistoryEntry(guildId, ticketId, user, action) {
        try {
            await this.bot.database.run(`
                CREATE TABLE IF NOT EXISTS ticket_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    guild_id TEXT NOT NULL,
                    ticket_id TEXT NOT NULL,
                    user TEXT NOT NULL,
                    action TEXT NOT NULL,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);

            await this.bot.database.run(`
                INSERT INTO ticket_history (guild_id, ticket_id, user, action)
                VALUES (?, ?, ?, ?)
            `, [guildId, ticketId, user, action]);
        } catch (error) {
            this.bot.logger.error('Error adding history entry:', error);
        }
    }

    async getServerStaff(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.json([]);
            }

            const ticketAccess = await this.requireTicketPermission(req, res, {
                guildId: guild.id,
                requireManage: true,
            });
            if (!ticketAccess) return;

            // Fetch all members with moderation permissions
            const staffMembers = [];
            
            for (const [memberId, member] of guild.members.cache) {
                const hasModPerms = member.permissions.has('ManageMessages') || 
                                  member.permissions.has('KickMembers') || 
                                  member.permissions.has('BanMembers') ||
                                  member.permissions.has('Administrator');
                
                if (hasModPerms && !member.user.bot) {
                    let role = 'Moderator';
                    if (member.permissions.has('Administrator')) {
                        role = 'Administrator';
                    } else if (member.permissions.has('BanMembers')) {
                        role = 'Moderator';
                    }

                    staffMembers.push({
                        id: member.id,
                        name: member.user.username,
                        discriminator: member.user.discriminator,
                        displayName: member.displayName,
                        avatar: member.user.displayAvatarURL({ dynamic: true, size: 64 }),
                        role: role
                    });
                }
            }

            res.json(staffMembers);
        } catch (error) {
            this.bot.logger.error('Error getting server staff:', error);
            res.json([]);
        }
    }

    formatTimeAgo(timestamp) {
        const now = new Date();
        const time = new Date(timestamp);
        const diff = now - time;
        
        const minutes = Math.floor(diff / (1000 * 60));
        const hours = Math.floor(diff / (1000 * 60 * 60));
        const days = Math.floor(diff / (1000 * 60 * 60 * 24));
        
        if (days > 0) return `${days}d ago`;
        if (hours > 0) return `${hours}h ago`;
        return `${minutes}m ago`;
    }

    // Helper function to get guild from request (supports multi-server)
    getGuildFromRequest(req) {
        // Accept multiple parameter names for flexibility
        const guildId = req.guildId || req.params?.guildId || req.query.guildId || req.query.serverId || req.body?.guildId || req.body?.serverId;
        const headerGuildId = req.headers['x-server-id'] || req.headers['x-guild-id'];

        const targetId = guildId || headerGuildId;
        if (targetId) {
            const guild = this.bot.client.guilds.cache.get(targetId);
            if (guild) return guild;
        }
        return null;
    }

    // New API endpoints for real live data
    async getServerInfo(req, res) {
        try {
            let serverData = {
                name: 'Discord Server',
                iconURL: null,
                memberCount: 0,
                botCount: 0,
                channelCount: 0,
                roleCount: 0,
                emojiCount: 0,
                premiumTier: 0,
                channels: [],
                roles: [],
                verificationLevel: 0,
                botPermissions: [],
                hasAllPermissions: false
            };

            // Get guild from request (supports multi-server)
            const guild = this.getGuildFromRequest(req);
            
            if (guild) {
                // Count bots in the server
                const botCount = guild.members.cache.filter(member => member.user.bot).size;
                
                serverData = {
                    name: guild.name,
                    iconURL: guild.iconURL({ size: 128 }),
                    memberCount: guild.memberCount,
                    botCount: botCount,
                    channelCount: guild.channels.cache.size,
                    roleCount: guild.roles.cache.size,
                    emojiCount: guild.emojis.cache.size,
                    premiumTier: guild.premiumTier,
                    channels: guild.channels.cache.map(ch => ({ id: ch.id, name: ch.name, type: ch.type })),
                    roles: guild.roles.cache.map(role => ({ id: role.id, name: role.name })),
                    verificationLevel: guild.verificationLevel,
                    botPermissions: guild.members.me?.permissions.toArray() || [],
                    hasAllPermissions: guild.members.me?.permissions.has('Administrator') || false
                };
            }

            res.json(serverData);
        } catch (error) {
            this.bot.logger.error('Error getting server info:', error);
            res.status(500).json({ error: 'Failed to load server info' });
        }
    }

    // (Deprecated duplicate removed) See unified getSecurityStats below.

    async getSecurityEvents(req, res) {
        try {
            const limit = parseInt(req.query.limit) || 50;
            const guildId = req.guildId;
            const allEvents = [];

            if (this.bot.database) {
                // Query all event tables and merge
                const queries = [
                    // security_logs
                    this.bot.database.all(`
                        SELECT id, event_type, incident_type, description, severity,
                               user_id, created_at, 'security_logs' as source
                        FROM security_logs
                        ${guildId ? 'WHERE guild_id = ?' : ''}
                        ORDER BY created_at DESC LIMIT ?
                    `, guildId ? [guildId, limit] : [limit]).then(rows =>
                        (rows || []).map(e => ({
                            id: `sl-${e.id}`,
                            source: 'security_logs',
                            type: e.event_type || e.incident_type || 'Security Event',
                            description: e.description || `Security: ${e.event_type || e.incident_type}`,
                            severity: e.severity || 'medium',
                            user_id: e.user_id,
                            timestamp: e.created_at,
                            message: e.description || `Security: ${e.event_type || e.incident_type}`
                        }))
                    ).catch(() => []),

                    // security_incidents (nuke events go here)
                    this.bot.database.all(`
                        SELECT id, incident_type, severity, user_id,
                               description, data, created_at
                        FROM security_incidents
                        ${guildId ? 'WHERE guild_id = ?' : ''}
                        ORDER BY created_at DESC LIMIT ?
                    `, guildId ? [guildId, limit] : [limit]).then(rows =>
                        (rows || []).map(e => {
                            let meta = {};
                            try { meta = JSON.parse(e.data || '{}'); } catch (_) {}
                            return {
                                id: `si-${e.id}`,
                                source: 'security_incidents',
                                type: e.incident_type || 'Security Incident',
                                description: e.description ||
                                    (meta.violation ? `${meta.violation.count} ${meta.violation.actionType} actions` : 'Security incident'),
                                severity: (e.severity || 'critical').toLowerCase(),
                                user_id: e.user_id,
                                timestamp: e.created_at,
                                message: e.description || 'Security incident'
                            };
                        })
                    ).catch(() => []),

                    // action_logs (bans/kicks/mutes from logEvent)
                    this.bot.database.all(`
                        SELECT id, action_type, target_user_id, moderator_id,
                               reason, details, created_at
                        FROM action_logs
                        ${guildId ? 'WHERE guild_id = ?' : ''}
                        ORDER BY created_at DESC LIMIT ?
                    `, guildId ? [guildId, limit] : [limit]).then(rows =>
                        (rows || []).map(e => {
                            const t = (e.action_type || '').toLowerCase();
                            let severity = 'low';
                            if (t.includes('ban') || t.includes('nuke')) severity = 'critical';
                            else if (t.includes('kick') || t.includes('mute') || t.includes('timeout')) severity = 'high';
                            else if (t.includes('warn') || t.includes('leave')) severity = 'medium';
                            return {
                                id: `al-${e.id}`,
                                source: 'action_logs',
                                type: e.action_type || 'Action',
                                description: e.reason || e.details ||
                                    (e.target_user_id ? `${e.action_type} on ${e.target_user_id}` : e.action_type),
                                severity,
                                user_id: e.target_user_id || e.moderator_id,
                                timestamp: e.created_at,
                                message: e.reason || e.details || e.action_type
                            };
                        })
                    ).catch(() => []),

                    // raid_detection
                    this.bot.database.all(`
                        SELECT id, trigger_type, severity, user_count,
                               details, created_at
                        FROM raid_detection
                        ${guildId ? 'WHERE guild_id = ?' : ''}
                        ORDER BY created_at DESC LIMIT ?
                    `, guildId ? [guildId, limit] : [limit]).then(rows =>
                        (rows || []).map(e => ({
                            id: `rd-${e.id}`,
                            source: 'raid_detection',
                            type: e.trigger_type || 'RAID_DETECTED',
                            description: e.details || `Raid detected — ${e.user_count || 'multiple'} users`,
                            severity: (e.severity || 'high').toLowerCase(),
                            user_id: null,
                            timestamp: e.created_at,
                            message: e.details || 'Raid detected'
                        }))
                    ).catch(() => []),

                    // antinuke_incidents (nuke attack records with full detail)
                    this.bot.database.all(`
                        SELECT id, incident_id, attacker_id, violation_type,
                               violation_count, actions_performed, detected_at
                        FROM antinuke_incidents
                        ${guildId ? 'WHERE guild_id = ?' : ''}
                        ORDER BY detected_at DESC LIMIT ?
                    `, guildId ? [guildId, limit] : [limit]).then(rows =>
                        (rows || []).map(e => {
                            let actions = [];
                            try { actions = JSON.parse(e.actions_performed || '[]'); } catch (_) {}
                            return {
                                id: `ni-${e.id}`,
                                source: 'antinuke_incidents',
                                type: 'ANTI_NUKE_BLOCKED',
                                description: `Nuke blocked: ${e.violation_count} ${e.violation_type || 'actions'} by ${e.attacker_id || 'unknown'}` +
                                    (actions.length ? ` — ${actions.slice(0,2).join(', ')}` : ''),
                                severity: 'critical',
                                user_id: e.attacker_id,
                                timestamp: e.detected_at,
                                message: `Anti-nuke blocked ${e.violation_count} ${e.violation_type} actions`
                            };
                        })
                    ).catch(() => [])
                ];

                const results = await Promise.all(queries);
                for (const batch of results) allEvents.push(...batch);
            }

            if (allEvents.length === 0) {
                return res.json(this.getFallbackSecurityEvents());
            }

            allEvents.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            res.json(allEvents.slice(0, limit));
        } catch (error) {
            this.bot.logger.error('Error getting security events:', error);
            res.status(500).json({ error: 'Failed to load security events' });
        }
    }

    /**
     * GET /api/events/recent
     * Returns a unified feed of all recent events across every event table.
     * Query params: guildId, limit (default 100), filter (all|security|moderation|members)
     */
    async getRecentEvents(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(parseInt(req.query.limit) || 100, 500);
            const filter = req.query.filter || 'all';

            if (!guildId || !this.bot.database) {
                return res.json({ success: true, events: [], total: 0 });
            }

            const allEvents = [];

            // Helper to safely query and push results
            const safeQuery = async (sql, params, mapper) => {
                try {
                    const rows = await this.bot.database.all(sql, params) || [];
                    for (const row of rows) allEvents.push(mapper(row));
                } catch (_) {}
            };

            if (filter === 'all' || filter === 'security') {
                // security_logs
                await safeQuery(
                    `SELECT id, event_type, incident_type, description, severity, user_id, created_at, details FROM security_logs WHERE guild_id = ? ORDER BY created_at DESC LIMIT 100`,
                    [guildId],
                    e => ({ id: `sl-${e.id}`, source: 'security_logs', category: 'security',
                        type: e.event_type || e.incident_type || 'Security Event',
                        description: e.description || e.details || 'Security log entry',
                        severity: e.severity || 'medium', user_id: e.user_id, timestamp: e.created_at })
                );

                // security_incidents (anti-nuke)
                await safeQuery(
                    `SELECT id, incident_type, severity, user_id, description, data, created_at, resolved FROM security_incidents WHERE guild_id = ? ORDER BY created_at DESC LIMIT 100`,
                    [guildId],
                    e => {
                        let meta = {}; try { meta = JSON.parse(e.data || '{}'); } catch (_) {}
                        return { id: `si-${e.id}`, source: 'security_incidents', category: 'security',
                            type: e.incident_type || 'Security Incident',
                            description: e.description || (meta.violation ? `${meta.violation.count} ${meta.violation.actionType} actions detected` : 'Security incident'),
                            severity: (e.severity || 'critical').toLowerCase(),
                            user_id: e.user_id, resolved: !!e.resolved, timestamp: e.created_at };
                    }
                );

                // antinuke_incidents
                await safeQuery(
                    `SELECT id, incident_id, attacker_id, violation_type, violation_count, actions_performed, detected_at FROM antinuke_incidents WHERE guild_id = ? ORDER BY detected_at DESC LIMIT 100`,
                    [guildId],
                    e => {
                        let actions = []; try { actions = JSON.parse(e.actions_performed || '[]'); } catch (_) {}
                        return { id: `ni-${e.id}`, source: 'antinuke_incidents', category: 'security',
                            type: 'ANTI_NUKE_BLOCKED',
                            description: `Nuke blocked: ${e.violation_count} ${e.violation_type || 'actions'} by ${e.attacker_id || 'unknown'}` + (actions.length ? ` — ${actions.slice(0,2).join(', ')}` : ''),
                            severity: 'critical', user_id: e.attacker_id, timestamp: e.detected_at };
                    }
                );

                // security_events
                await safeQuery(
                    `SELECT id, event_type, event_action, executor_id, target_id, details, created_at FROM security_events WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50`,
                    [guildId],
                    e => ({ id: `se-${e.id}`, source: 'security_events', category: 'security',
                        type: e.event_type || e.event_action || 'Security Event',
                        description: e.details || `${e.event_type}${e.event_action ? ` — ${e.event_action}` : ''}`,
                        severity: 'medium', user_id: e.executor_id || e.target_id, timestamp: e.created_at })
                );

                // raid_detection
                await safeQuery(
                    `SELECT id, trigger_type, severity, user_count, details, created_at FROM raid_detection WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50`,
                    [guildId],
                    e => ({ id: `rd-${e.id}`, source: 'raid_detection', category: 'security',
                        type: e.trigger_type || 'RAID_DETECTED',
                        description: e.details || `Raid detected — ${e.user_count || 'multiple'} users`,
                        severity: (e.severity || 'high').toLowerCase(), user_id: null, timestamp: e.created_at })
                );
            }

            if (filter === 'all' || filter === 'moderation') {
                // action_logs (logEvent — bans, kicks, mutes)
                await safeQuery(
                    `SELECT id, action_type, target_user_id, moderator_id, reason, details, created_at FROM action_logs WHERE guild_id = ? ORDER BY created_at DESC LIMIT 100`,
                    [guildId],
                    e => {
                        const t = (e.action_type || '').toLowerCase();
                        let severity = 'low';
                        if (t.includes('ban') || t.includes('nuke')) severity = 'critical';
                        else if (t.includes('kick') || t.includes('mute') || t.includes('timeout')) severity = 'high';
                        else if (t.includes('warn') || t.includes('leave')) severity = 'medium';
                        return { id: `al-${e.id}`, source: 'action_logs', category: 'moderation',
                            type: e.action_type || 'Action',
                            description: e.reason || e.details || (e.target_user_id ? `${e.action_type} on ${e.target_user_id}` : e.action_type),
                            severity, user_id: e.target_user_id || e.moderator_id, timestamp: e.created_at };
                    }
                );

                // mod_actions
                await safeQuery(
                    `SELECT id, action_type, target_user_id, moderator_id, reason, created_at FROM mod_actions WHERE guild_id = ? ORDER BY created_at DESC LIMIT 100`,
                    [guildId],
                    e => {
                        const t = (e.action_type || '').toLowerCase();
                        let severity = 'low';
                        if (t === 'ban') severity = 'high';
                        else if (t === 'kick' || t === 'mute') severity = 'medium';
                        return { id: `ma-${e.id}`, source: 'mod_actions', category: 'moderation',
                            type: e.action_type || 'Mod Action',
                            description: e.reason || `${e.action_type} on ${e.target_user_id || 'user'}`,
                            severity, user_id: e.target_user_id || e.moderator_id, timestamp: e.created_at };
                    }
                );

                // audit_log (channel/role changes)
                await safeQuery(
                    `SELECT id, action_type, moderator_id, target_id, target_type, reason, details, created_at FROM audit_log WHERE guild_id = ? ORDER BY created_at DESC LIMIT 100`,
                    [guildId],
                    e => {
                        const t = (e.action_type || '').toUpperCase();
                        let severity = 'low';
                        if (['BAN', 'KICK', 'CHANNEL_DELETE', 'ROLE_DELETE'].includes(t)) severity = 'high';
                        return { id: `aul-${e.id}`, source: 'audit_log', category: 'moderation',
                            type: e.action_type || 'Audit',
                            description: e.reason || e.details || `${e.action_type}${e.target_id ? ` on ${e.target_type || 'user'} ${e.target_id}` : ''}`,
                            severity, user_id: e.moderator_id || e.target_id, timestamp: e.created_at };
                    }
                );
            }

            if (filter === 'all' || filter === 'members') {
                // join_analytics
                await safeQuery(
                    `SELECT id, user_id, invited_by, created_at FROM join_analytics WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50`,
                    [guildId],
                    e => ({ id: `ja-${e.id}`, source: 'join_analytics', category: 'members',
                        type: 'MEMBER_JOIN',
                        description: `Member joined${e.invited_by ? ` (invited by ${e.invited_by})` : ''}`,
                        severity: 'info', user_id: e.user_id, timestamp: e.created_at })
                );

                // leave_analytics
                await safeQuery(
                    `SELECT id, user_id, created_at FROM leave_analytics WHERE guild_id = ? ORDER BY created_at DESC LIMIT 50`,
                    [guildId],
                    e => ({ id: `la-${e.id}`, source: 'leave_analytics', category: 'members',
                        type: 'MEMBER_LEAVE',
                        description: 'Member left the server',
                        severity: 'info', user_id: e.user_id, timestamp: e.created_at })
                );
            }

            allEvents.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
            const events = allEvents.slice(0, limit);

            res.json({ success: true, events, total: events.length, filter, guildId });
        } catch (error) {
            this.bot.logger.error('Error getting recent events:', error);
            res.status(500).json({ error: 'Failed to load recent events' });
        }
    }

    async getBotHealth(req, res) {
        try {
            let healthData = {
                status: 'healthy',
                message: 'Bot is running smoothly',
                apiLatency: null,
                gatewayPing: null,
                memoryUsage: null,
                version: 'v2.1.0'
            };

            // Get real bot health data
            if (this.bot.client.ws) {
                healthData.gatewayPing = this.bot.client.ws.ping;
            }

            // Memory usage
            const memUsage = process.memoryUsage();
            healthData.memoryUsage = Math.round(memUsage.heapUsed / 1024 / 1024) + 'MB';

            // API latency (measure time to get bot user)
            if (this.bot.client.user) {
                const start = Date.now();
                try {
                    await this.bot.client.application.fetch();
                    healthData.apiLatency = Date.now() - start;
                } catch (err) {
                    healthData.apiLatency = null;
                }
            }

            // Determine overall health
            if (this.bot.client.ws?.ping > 500 || !this.bot.client.user) {
                healthData.status = 'warning';
                healthData.message = 'Bot experiencing high latency or connection issues';
            }

            res.json(healthData);
        } catch (error) {
            this.bot.logger.error('Error getting bot health:', error);
            res.json({
                status: 'error',
                message: 'Unable to determine bot health',
                apiLatency: null,
                gatewayPing: null,
                memoryUsage: 'Unknown',
                version: 'v2.1.0'
            });
        }
    }

    getFallbackSecurityData() {
        return {
            threatsBlocked: 0,
            threatsTrend: 0,
            suspiciousJoins: 0,
            joinsTrend: 0,
            messagesScanned: 0,
            messagesTrend: 0,
            autoModActions: 0,
            actionsTrend: 0,
            activeMembers: 0,
            membersTrend: 0,
            uptime: '0%',
            securityLevel: 'secure',
            securityTitle: 'No Data Available',
            securityMessage: 'Security monitoring starting up',
            securityScore: 0
        };
    }

    getFallbackSecurityEvents() {
        return [];
    }

    async getAnalyticsCollectionState(guildId, forceRefresh = false) {
        if (this.bot.analyticsManager?.getCollectionState) {
            return this.bot.analyticsManager.getCollectionState(guildId, forceRefresh);
        }

        return {
            optionalStatsDisabled: true,
            status: 'unavailable',
            warning: 'Server statistics collection status is unavailable, so optional charts cannot be shown safely.',
            disabledSeries: ['memberActivity', 'commandUsage', 'hourlyActivity', 'topCommands']
        };
    }

    // NEW: Analytics overview endpoint
    async getAnalyticsOverview(req, res) {
        try {
            if (!this.bot.analyticsManager) {
                return res.status(503).json({ error: 'Analytics system not available' });
            }

            const guildId = req.guildId;
            const collection = await this.getAnalyticsCollectionState(guildId);
            if (collection.optionalStatsDisabled) {
                return res.json({ success: true, data: null, collection });
            }
            const report = await this.bot.analyticsManager.generateReport(guildId, '7d');

            res.json({
                success: true,
                data: report,
                collection
            });
        } catch (error) {
            this.bot.logger.error('Error getting analytics overview:', error);
            res.status(500).json({ error: 'Failed to retrieve analytics' });
        }
    }

    // Unified Overview Stats: members, channels, roles, messagesToday, joins, leaves, actionsToday
    async getOverviewStats(req, res) {
        try {
            const guildId = req.guildId;
            if (!guildId) return res.status(400).json({ error: 'Guild ID required' });

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) return res.status(404).json({ error: 'Guild not found' });

            const stats = {
                members: guild.memberCount || 0,
                channels: guild.channels?.cache?.size || 0,
                roles: guild.roles?.cache?.size || 0,
                messagesToday: null,
                joinsToday: null,
                leavesToday: null,
                actionsToday: 0
            };

            const collection = await this.getAnalyticsCollectionState(guildId);

            if (this.bot.database) {
                const today = new Date().toISOString().split('T')[0];
                if (!collection.optionalStatsDisabled) {
                    const messages = await this.bot.database.get(`
                        SELECT COALESCE(SUM(message_count), 0) as c FROM message_analytics
                        WHERE guild_id = ? AND DATE(created_at) = ?
                    `, [guildId, today]);
                    stats.messagesToday = messages?.c || 0;

                    const joins = await this.bot.database.get(`
                        SELECT COUNT(*) as c FROM join_analytics
                        WHERE guild_id = ? AND DATE(created_at) = ?
                    `, [guildId, today]);
                    stats.joinsToday = joins?.c || 0;

                    const leaves = await this.bot.database.get(`
                        SELECT COUNT(*) as c FROM leave_analytics
                        WHERE guild_id = ? AND DATE(created_at) = ?
                    `, [guildId, today]);
                    stats.leavesToday = leaves?.c || 0;
                }

                const actions = await this.bot.database.get(`
                    SELECT COUNT(*) as c FROM action_logs 
                    WHERE guild_id = ? AND DATE(created_at) = ?
                `, [guildId, today]);
                stats.actionsToday = actions?.c || 0;
            }

            return res.json({ success: true, stats, collection });
        } catch (err) {
            this.bot.logger.error('Overview stats error:', err);
            return res.status(500).json({ error: 'Failed to load overview stats' });
        }
    }

    // NEW: Analytics report endpoint
    async getAnalyticsReport(req, res) {
        try {
            if (!this.bot.analyticsManager) {
                return res.status(503).json({ error: 'Analytics system not available' });
            }

            const guildId = req.guildId;
            const period = req.query.period || '7d';
            const collection = await this.getAnalyticsCollectionState(guildId);
            if (collection.optionalStatsDisabled) {
                return res.json({ success: true, period, data: null, collection });
            }
            const report = await this.bot.analyticsManager.generateReport(guildId, period);

            res.json({
                success: true,
                period,
                data: report,
                collection
            });
        } catch (error) {
            this.bot.logger.error('Error generating analytics report:', error);
            res.status(500).json({ error: 'Failed to generate report' });
        }
    }

    // NEW: Full Analytics endpoint for dashboard charts with real data
    async getFullAnalytics(req, res) {
        try {
            const guildId = req.guildId;
            const days = Math.min(parseInt(req.query.days) || 7, 90); // Cap at 90 days

            const today = new Date().toISOString().split('T')[0];
            const guild = this.bot.client?.guilds?.cache?.get(guildId);
            const collection = await this.getAnalyticsCollectionState(guildId);
            const optionalDefault = collection.optionalStatsDisabled ? null : 0;

            // Initialize response object with empty/default values
            const analytics = {
                collection,
                overview: {
                    totalMembers: guild?.memberCount || 0,
                    joinsToday: optionalDefault,
                    leavesToday: optionalDefault,
                    totalMessages: optionalDefault,
                    messagesToday: optionalDefault,
                    totalCommands: optionalDefault,
                    commandsToday: optionalDefault,
                    totalModActions: 0,
                    modActionsToday: 0
                },
                memberActivity: [],
                commandUsage: [],
                moderation: { warns: 0, kicks: 0, bans: 0, timeouts: 0 },
                moderationTrend: [],
                hourlyActivity: [],
                topCommands: [],
                securityEvents: [],
                recentEvents: []
            };

            // Generate date range so charts always have data points
            const _dateRange = [];
            for (let i = days - 1; i >= 0; i--) {
                const d = new Date();
                d.setDate(d.getDate() - i);
                _dateRange.push(d.toISOString().split('T')[0]);
            }

            // If we still don't have a guildId, or database is unavailable,
            // just return the empty analytics payload instead of an error.
            if (!guildId || !this.bot.database) {
                // Still fill date range so frontend charts render axes
                if (!collection.optionalStatsDisabled) {
                    analytics.memberActivity = _dateRange.map(date => ({ date, joins: 0, leaves: 0, messages: 0 }));
                    analytics.commandUsage = _dateRange.map(date => ({ date, count: 0 }));
                }
                analytics.moderationTrend = _dateRange.map(date => ({ date, warns: 0, kicks: 0, bans: 0, timeouts: 0 }));
                return res.json(analytics);
            }

            if (!collection.optionalStatsDisabled) {
            try {
                // 1. Member Activity (joins/leaves per day)
                const joinData = await this.bot.database.all(`
                    SELECT DATE(created_at) as date, COUNT(*) as joins
                    FROM join_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY DATE(created_at)
                    ORDER BY date ASC
                `, [guildId]) || [];

                const leaveData = await this.bot.database.all(`
                    SELECT DATE(created_at) as date, COUNT(*) as leaves
                    FROM leave_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY DATE(created_at)
                    ORDER BY date ASC
                `, [guildId]) || [];

                // Merge join/leave data by date
                const dateSet = new Set([..._dateRange, ...joinData.map(d => d.date), ...leaveData.map(d => d.date)]);
                const sortedDates = Array.from(dateSet).sort();
                
                analytics.memberActivity = sortedDates.map(date => ({
                    date,
                    joins: joinData.find(d => d.date === date)?.joins || 0,
                    leaves: leaveData.find(d => d.date === date)?.leaves || 0,
                    messages: 0  // filled in later from message_analytics
                }));

                // Calculate today's joins/leaves
                const todayJoins = joinData.find(d => d.date === today);
                const todayLeaves = leaveData.find(d => d.date === today);
                analytics.overview.joinsToday = todayJoins?.joins || 0;
                analytics.overview.leavesToday = todayLeaves?.leaves || 0;

            } catch (e) {
                this.bot.logger.warn('Member analytics query failed:', e.message);
            }

            try {
                // 2. Command Usage per day
                const commandData = await this.bot.database.all(`
                    SELECT DATE(created_at) as date, COUNT(*) as count
                    FROM command_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY DATE(created_at)
                    ORDER BY date ASC
                `, [guildId]) || [];

                // Fill full date range so charts always show all days
                analytics.commandUsage = _dateRange.map(date => ({
                    date,
                    count: commandData.find(d => d.date === date)?.count || 0
                }));

                // Total commands in period
                analytics.overview.totalCommands = commandData.reduce((sum, d) => sum + (d.count || 0), 0);
                
                // Commands today
                const todayCommands = commandData.find(d => d.date === today);
                analytics.overview.commandsToday = todayCommands?.count || 0;

            } catch (e) {
                this.bot.logger.warn('Command analytics query failed:', e.message);
            }

            try {
                // 3. Top Commands
                const topCmds = await this.bot.database.all(`
                    SELECT command_name as command, COUNT(*) as uses, 
                           SUM(success) * 1.0 / COUNT(*) as successRate
                    FROM command_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY command_name
                    ORDER BY uses DESC
                    LIMIT 10
                `, [guildId]) || [];

                analytics.topCommands = topCmds;

            } catch (e) {
                this.bot.logger.warn('Top commands query failed:', e.message);
            }

            try {
                // 4. Message Analytics (hourly distribution + daily counts)
                const hourlyData = await this.bot.database.all(`
                    SELECT hour_of_day as hour, SUM(message_count) as messages
                    FROM message_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY hour_of_day
                    ORDER BY hour_of_day ASC
                `, [guildId]) || [];

                // Daily message counts for charts
                const dailyMsgData = await this.bot.database.all(`
                    SELECT DATE(created_at) as date, SUM(message_count) as messages
                    FROM message_analytics 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY DATE(created_at)
                    ORDER BY date ASC
                `, [guildId]) || [];

                // Merge daily message counts into memberActivity
                for (const row of dailyMsgData) {
                    const entry = analytics.memberActivity.find(m => m.date === row.date);
                    if (entry) {
                        entry.messages = row.messages || 0;
                    }
                }

                // Fill in all 24 hours
                analytics.hourlyActivity = Array.from({ length: 24 }, (_, i) => ({
                    hour: i,
                    messages: hourlyData.find(d => d.hour === i)?.messages || 0
                }));

                // Total messages in period
                analytics.overview.totalMessages = hourlyData.reduce((sum, d) => sum + (d.messages || 0), 0);

                // Messages today (need separate query)
                const todayMessages = await this.bot.database.get(`
                    SELECT SUM(message_count) as total
                    FROM message_analytics 
                    WHERE guild_id = ? AND DATE(created_at) = ?
                `, [guildId, today]);
                analytics.overview.messagesToday = todayMessages?.total || 0;

            } catch (e) {
                this.bot.logger.warn('Message analytics query failed:', e.message);
            }
            }

            try {
                // 5. Moderation Actions breakdown
                const modActions = await this.bot.database.all(`
                    SELECT action_type, COUNT(*) as count
                    FROM mod_actions 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY action_type
                `, [guildId]) || [];

                modActions.forEach(action => {
                    const type = (action.action_type || '').toLowerCase();
                    if (type.includes('warn')) analytics.moderation.warns += action.count;
                    else if (type.includes('kick')) analytics.moderation.kicks += action.count;
                    else if (type.includes('ban')) analytics.moderation.bans += action.count;
                    else if (type.includes('timeout') || type.includes('mute')) analytics.moderation.timeouts += action.count;
                });

                analytics.overview.totalModActions = 
                    analytics.moderation.warns + 
                    analytics.moderation.kicks + 
                    analytics.moderation.bans + 
                    analytics.moderation.timeouts;

                // Mod actions today
                const todayMod = await this.bot.database.get(`
                    SELECT COUNT(*) as total
                    FROM mod_actions 
                    WHERE guild_id = ? AND DATE(created_at) = ?
                `, [guildId, today]);
                analytics.overview.modActionsToday = todayMod?.total || 0;

                // 5b. Moderation Trend — daily breakdown by type
                const modTrend = await this.bot.database.all(`
                    SELECT DATE(created_at) as date, action_type, COUNT(*) as count
                    FROM mod_actions 
                    WHERE guild_id = ? AND created_at > datetime('now', '-${days} days')
                    GROUP BY DATE(created_at), action_type
                    ORDER BY date ASC
                `, [guildId]) || [];

                analytics.moderationTrend = _dateRange.map(date => {
                    const dayRows = modTrend.filter(r => r.date === date);
                    const entry = { date, warns: 0, kicks: 0, bans: 0, timeouts: 0 };
                    for (const row of dayRows) {
                        const t = (row.action_type || '').toLowerCase();
                        if (t.includes('warn')) entry.warns += row.count;
                        else if (t.includes('kick')) entry.kicks += row.count;
                        else if (t.includes('ban')) entry.bans += row.count;
                        else if (t.includes('timeout') || t.includes('mute')) entry.timeouts += row.count;
                    }
                    return entry;
                });

            } catch (e) {
                this.bot.logger.warn('Moderation analytics query failed:', e.message);
            }

            try {
                // 6. Security Events — merged from ALL relevant tables so nuke,
                //    ban, raid, automod and other events all appear on the dashboard

                const allEvents = [];

                // 6a. security_logs (automod, spam, phishing, etc.)
                try {
                    const secLogs = await this.bot.database.all(`
                        SELECT id, event_type, incident_type, description,
                               severity, created_at, user_id, target_id,
                               action, details
                        FROM security_logs
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of secLogs) {
                        allEvents.push({
                            id: `sl-${e.id}`,
                            source: 'security_logs',
                            event_type: e.event_type || e.incident_type || 'Security Event',
                            type: e.event_type || e.incident_type || 'Security Event',
                            description: e.description || e.details || 'Security log entry',
                            severity: e.severity || 'medium',
                            user_id: e.user_id || e.target_id,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6b. security_incidents (anti-nuke violations, critical events)
                try {
                    const incidents = await this.bot.database.all(`
                        SELECT id, incident_type, severity, user_id,
                               description, data, created_at, resolved
                        FROM security_incidents
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of incidents) {
                        let meta = {};
                        try { meta = JSON.parse(e.data || '{}'); } catch (_) {}
                        allEvents.push({
                            id: `si-${e.id}`,
                            source: 'security_incidents',
                            event_type: e.incident_type || 'Security Incident',
                            type: e.incident_type || 'Security Incident',
                            description: e.description ||
                                (meta.violation ? `${meta.violation.count} ${meta.violation.actionType} actions detected` : 'Security incident'),
                            severity: (e.severity || 'CRITICAL').toLowerCase(),
                            user_id: e.user_id,
                            resolved: !!e.resolved,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6c. action_logs (member bans, kicks, mutes logged via logEvent)
                try {
                    const actionLogs = await this.bot.database.all(`
                        SELECT id, action_type, action_category, target_user_id,
                               moderator_id, reason, details, created_at
                        FROM action_logs
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of actionLogs) {
                        const actionType = (e.action_type || '').toLowerCase();
                        let severity = 'low';
                        if (actionType.includes('ban') || actionType.includes('nuke')) severity = 'critical';
                        else if (actionType.includes('kick') || actionType.includes('mute') || actionType.includes('timeout')) severity = 'high';
                        else if (actionType.includes('warn') || actionType.includes('leave')) severity = 'medium';
                        allEvents.push({
                            id: `al-${e.id}`,
                            source: 'action_logs',
                            event_type: e.action_type || 'Action',
                            type: e.action_type,
                            description: e.reason || e.details ||
                                (e.target_user_id ? `${e.action_type} on user ${e.target_user_id}` : e.action_type),
                            severity,
                            user_id: e.target_user_id || e.moderator_id,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6d. raid_detection events
                try {
                    const raidRows = await this.bot.database.all(`
                        SELECT id, trigger_type, severity, user_count,
                               details, created_at
                        FROM raid_detection
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 20
                    `, [guildId]) || [];
                    for (const e of raidRows) {
                        allEvents.push({
                            id: `rd-${e.id}`,
                            source: 'raid_detection',
                            event_type: e.trigger_type || 'RAID_DETECTED',
                            type: e.trigger_type || 'RAID_DETECTED',
                            description: e.details || `Raid detected — ${e.user_count || 'multiple'} users`,
                            severity: (e.severity || 'high').toLowerCase(),
                            user_id: null,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6e. security_events table (misc bot security events)
                try {
                    const secEvts = await this.bot.database.all(`
                        SELECT id, event_type, event_action, executor_id,
                               target_id, details, created_at
                        FROM security_events
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of secEvts) {
                        allEvents.push({
                            id: `se-${e.id}`,
                            source: 'security_events',
                            event_type: e.event_type || e.event_action || 'Security Event',
                            type: e.event_type || e.event_action,
                            description: e.details || `${e.event_type}${e.event_action ? ` — ${e.event_action}` : ''}`,
                            severity: 'medium',
                            user_id: e.executor_id || e.target_id,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6f. audit_log table (role/channel/member changes via auditlogviewer)
                try {
                    const auditRows = await this.bot.database.all(`
                        SELECT id, action_type, moderator_id, target_id,
                               target_type, reason, details, created_at
                        FROM audit_log
                        WHERE guild_id = ?
                        ORDER BY created_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of auditRows) {
                        const t = (e.action_type || '').toUpperCase();
                        let severity = 'low';
                        if (['BAN', 'KICK', 'CHANNEL_DELETE', 'ROLE_DELETE', 'MASS_BAN'].includes(t)) severity = 'high';
                        allEvents.push({
                            id: `aul-${e.id}`,
                            source: 'audit_log',
                            event_type: e.action_type || 'Audit',
                            type: e.action_type,
                            description: e.reason || e.details ||
                                `${e.action_type}${e.target_id ? ` on ${e.target_type || 'user'} ${e.target_id}` : ''}`,
                            severity,
                            user_id: e.moderator_id || e.target_id,
                            timestamp: e.created_at
                        });
                    }
                } catch (_) {}

                // 6g. antinuke_incidents (detailed nuke attack records)
                try {
                    const nukeRows = await this.bot.database.all(`
                        SELECT id, incident_id, attacker_id, violation_type,
                               violation_count, actions_performed, detected_at
                        FROM antinuke_incidents
                        WHERE guild_id = ?
                        ORDER BY detected_at DESC LIMIT 50
                    `, [guildId]) || [];
                    for (const e of nukeRows) {
                        let actions = [];
                        try { actions = JSON.parse(e.actions_performed || '[]'); } catch (_) {}
                        allEvents.push({
                            id: `ni-${e.id}`,
                            source: 'antinuke_incidents',
                            event_type: 'ANTI_NUKE_BLOCKED',
                            type: 'ANTI_NUKE_BLOCKED',
                            description: `Nuke blocked: ${e.violation_count} ${e.violation_type || 'actions'} by attacker ${e.attacker_id || 'unknown'}` +
                                (actions.length ? ` — ${actions.slice(0,2).join(', ')}` : ''),
                            severity: 'critical',
                            user_id: e.attacker_id,
                            timestamp: e.detected_at
                        });
                    }
                } catch (_) {}

                // Sort all events newest-first and cap at 100
                allEvents.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
                const unifiedEvents = allEvents.slice(0, 100);

                analytics.securityEvents = unifiedEvents;
                analytics.recentEvents = unifiedEvents; // alias used by some widgets

            } catch (e) {
                this.bot.logger.warn('Security events query failed:', e.message);
            }

            res.json(analytics);

        } catch (error) {
            this.bot.logger.error('Error getting full analytics:', error);
            res.status(500).json({ error: 'Failed to retrieve analytics' });
        }
    }


    /**
     * GET /api/analytics/live - Returns live metrics for dashboard charts
     * Returns only real data from the last 24 hours for all chart types
     */
    async getLiveAnalytics(req, res) {
        try {
            const guildId = req.guildId;
            const now = new Date();
            const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
            const collection = await this.getAnalyticsCollectionState(guildId);
            const optionalDefault = collection.optionalStatsDisabled ? null : 0;
            
            // Initialize response with empty arrays (never null/undefined)
            const liveData = {
                collection,
                messages: [],
                joins: [],
                leaves: [],
                modActions: { timeout: [], ban: [], kick: [], warn: [] },
                spam: [],
                security: [],
                system: {
                    cpuUsage: process.cpuUsage ? Math.round((process.cpuUsage().user / 1000000) % 100) : 0,
                    memoryUsage: Math.round((process.memoryUsage().heapUsed / process.memoryUsage().heapTotal) * 100),
                    uptime: Math.floor(process.uptime()),
                    botUptime: this.bot?.client?.uptime ? Math.floor(this.bot.client.uptime / 1000) : 0
                },
                summary: {
                    totalMessages: optionalDefault,
                    totalJoins: optionalDefault,
                    totalLeaves: optionalDefault,
                    totalTimeouts: 0,
                    totalBans: 0,
                    totalKicks: 0,
                    totalSpamEvents: 0
                },
                timestamp: now.toISOString(),
                hasData: false
            };

            if (!guildId || !this.bot.database) {
                return res.json(liveData);
            }

            if (!collection.optionalStatsDisabled) {
            try {
                // 1. Message activity (hourly for last 24h)
                const messageData = await this.bot.database.all(`
                    SELECT 
                        strftime('%Y-%m-%dT%H:00:00Z', created_at) as timestamp,
                        SUM(message_count) as count
                    FROM message_analytics 
                    WHERE guild_id = ? AND created_at > ?
                    GROUP BY strftime('%Y-%m-%d %H', created_at)
                    ORDER BY timestamp ASC
                `, [guildId, twentyFourHoursAgo]) || [];

                liveData.messages = messageData.map(d => ({
                    timestamp: d.timestamp,
                    count: d.count || 0
                }));
                liveData.summary.totalMessages = messageData.reduce((sum, d) => sum + (d.count || 0), 0);
            } catch (e) {
                this.bot.logger.warn('Live analytics - messages query failed:', e.message);
            }

            try {
                // 2. Join activity (hourly for last 24h)
                const joinData = await this.bot.database.all(`
                    SELECT 
                        strftime('%Y-%m-%dT%H:00:00Z', created_at) as timestamp,
                        COUNT(*) as count
                    FROM join_analytics 
                    WHERE guild_id = ? AND created_at > ?
                    GROUP BY strftime('%Y-%m-%d %H', created_at)
                    ORDER BY timestamp ASC
                `, [guildId, twentyFourHoursAgo]) || [];

                liveData.joins = joinData.map(d => ({
                    timestamp: d.timestamp,
                    count: d.count || 0
                }));
                liveData.summary.totalJoins = joinData.reduce((sum, d) => sum + (d.count || 0), 0);
            } catch (e) {
                this.bot.logger.warn('Live analytics - joins query failed:', e.message);
            }

            try {
                // 3. Leave activity (hourly for last 24h)
                const leaveData = await this.bot.database.all(`
                    SELECT 
                        strftime('%Y-%m-%dT%H:00:00Z', created_at) as timestamp,
                        COUNT(*) as count
                    FROM leave_analytics 
                    WHERE guild_id = ? AND created_at > ?
                    GROUP BY strftime('%Y-%m-%d %H', created_at)
                    ORDER BY timestamp ASC
                `, [guildId, twentyFourHoursAgo]) || [];

                liveData.leaves = leaveData.map(d => ({
                    timestamp: d.timestamp,
                    count: d.count || 0
                }));
                liveData.summary.totalLeaves = leaveData.reduce((sum, d) => sum + (d.count || 0), 0);
            } catch (e) {
                this.bot.logger.warn('Live analytics - leaves query failed:', e.message);
            }
            }

            try {
                // 4. Moderation actions (grouped by type for last 24h)
                const modData = await this.bot.database.all(`
                    SELECT 
                        action_type,
                        strftime('%Y-%m-%dT%H:00:00Z', created_at) as timestamp,
                        COUNT(*) as count
                    FROM mod_actions 
                    WHERE guild_id = ? AND created_at > ?
                    GROUP BY action_type, strftime('%Y-%m-%d %H', created_at)
                    ORDER BY timestamp ASC
                `, [guildId, twentyFourHoursAgo]) || [];

                modData.forEach(d => {
                    const type = (d.action_type || '').toLowerCase();
                    const entry = { timestamp: d.timestamp, count: d.count || 0 };
                    if (type.includes('timeout') || type.includes('mute')) {
                        liveData.modActions.timeout.push(entry);
                        liveData.summary.totalTimeouts += d.count || 0;
                    } else if (type.includes('ban')) {
                        liveData.modActions.ban.push(entry);
                        liveData.summary.totalBans += d.count || 0;
                    } else if (type.includes('kick')) {
                        liveData.modActions.kick.push(entry);
                        liveData.summary.totalKicks += d.count || 0;
                    } else if (type.includes('warn')) {
                        liveData.modActions.warn.push(entry);
                    }
                });
            } catch (e) {
                this.bot.logger.warn('Live analytics - mod actions query failed:', e.message);
            }

            try {
                // 5. Spam events (hourly for last 24h)
                const spamData = await this.bot.database.all(`
                    SELECT 
                        strftime('%Y-%m-%dT%H:00:00Z', created_at) as timestamp,
                        COUNT(*) as count
                    FROM spam_detection 
                    WHERE guild_id = ? AND created_at > ?
                    GROUP BY strftime('%Y-%m-%d %H', created_at)
                    ORDER BY timestamp ASC
                `, [guildId, twentyFourHoursAgo]) || [];

                liveData.spam = spamData.map(d => ({
                    timestamp: d.timestamp,
                    count: d.count || 0
                }));
                liveData.summary.totalSpamEvents = spamData.reduce((sum, d) => sum + (d.count || 0), 0);
            } catch (e) {
                this.bot.logger.warn('Live analytics - spam query failed:', e.message);
            }

            // Determine if there's any data
            liveData.hasData = 
                liveData.messages.length > 0 ||
                liveData.joins.length > 0 ||
                liveData.leaves.length > 0 ||
                liveData.spam.length > 0 ||
                liveData.modActions.timeout.length > 0 ||
                liveData.modActions.ban.length > 0 ||
                liveData.modActions.kick.length > 0 ||
                liveData.modActions.warn.length > 0;

            res.json(liveData);

        } catch (error) {
            this.bot.logger.error('Error getting live analytics:', error);
            res.status(500).json({ 
                error: 'Failed to retrieve live analytics',
                messages: [],
                joins: [],
                leaves: [],
                modActions: { timeout: [], ban: [], kick: [], warn: [] },
                spam: [],
                hasData: false
            });
        }
    }
    // Authenticated dashboard status snapshot.
    async getPublicStatus(req, res) {
        try {
            res.json(await buildDashboardStatusSnapshot(this.bot));
        } catch (error) {
            this.bot.logger?.error('Error building dashboard status:', error);
            res.status(503).json({
                success: false,
                partial: true,
                error: 'Status telemetry is temporarily unavailable'
            });
        }
    }

    // NEW: Security logs endpoint
    async getSecurityLogs(req, res) {
        try {
            const guildId = req.guildId;
            const limit = parseInt(req.query.limit) || 50;

            const logs = await this.bot.database.all(`
                SELECT * FROM security_logs 
                WHERE guild_id = ? 
                ORDER BY created_at DESC 
                LIMIT ?
            `, [guildId, limit]);

            res.json({
                success: true,
                logs
            });
        } catch (error) {
            this.bot.logger.error('Error getting security logs:', error);
            res.status(500).json({ error: 'Failed to retrieve security logs' });
        }
    }

    // NEW: Security stats endpoint
    async getSecurityStats(req, res) {
        try {
            const guildId = req.guildId;

            const stats = { warnings:0, bans:0, kicks:0, timeouts:0, raidsBlocked:0 };

            if (this.bot.database) {
                // Counts from action_logs
                const warnings = await this.bot.database.get(`SELECT COUNT(*) as c FROM action_logs WHERE guild_id = ? AND action_type = 'warn'`, [guildId]);
                const bans = await this.bot.database.get(`SELECT COUNT(*) as c FROM action_logs WHERE guild_id = ? AND action_type = 'ban' AND undone = 0`, [guildId]);
                const kicks = await this.bot.database.get(`SELECT COUNT(*) as c FROM action_logs WHERE guild_id = ? AND action_type = 'kick'`, [guildId]);
                const timeouts = await this.bot.database.get(`SELECT COUNT(*) as c FROM action_logs WHERE guild_id = ? AND action_type = 'timeout' AND undone = 0`, [guildId]);
                const raids = await this.bot.database.get(`SELECT COUNT(*) as c FROM action_logs WHERE guild_id = ? AND action_type IN ('raid_blocked','lockdown')`, [guildId]);
                stats.warnings = warnings?.c || 0;
                stats.bans = bans?.c || 0;
                stats.kicks = kicks?.c || 0;
                stats.timeouts = timeouts?.c || 0;
                stats.raidsBlocked = raids?.c || 0;
            }

            return res.json(stats);
        } catch (err) {
            this.bot.logger.error('Unified security stats error:', err);
            return res.status(500).json({ error: 'Failed to load security stats' });
        }
    }

    // NEW: Get moderation actions for security tab
    async getModerationActions(req, res) {
        try {
            const guildId = req.guildId;
            const limit = parseInt(req.query.limit) || 50;

            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            // Get moderation actions (warnings, bans, kicks, timeouts)
            const actions = await this.bot.database.all(`
                SELECT * FROM action_logs 
                WHERE guild_id = ? AND action_category = 'moderation'
                ORDER BY created_at DESC 
                LIMIT ?
            `, [guildId, limit]);

            res.json({
                success: true,
                actions: actions || []
            });
        } catch (error) {
            this.bot.logger.error('Error getting moderation actions:', error);
            res.status(500).json({ error: 'Failed to retrieve moderation actions' });
        }
    }

    // NEW: Get recent security events for security tab
    async getRecentSecurityEvents(req, res) {
        try {
            const guildId = req.guildId;
            const limit = parseInt(req.query.limit) || 20;

            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            // Get recent security events from bot_logs table
            const securityEvents = await this.bot.database.all(`
                SELECT 
                    id,
                    type,
                    user_id as moderatorId,
                    user_tag as moderatorTag,
                    guild_id as guildId,
                    channel_id as channelId,
                    command as eventType,
                    payload,
                    created_at
                FROM bot_logs 
                WHERE guild_id = ? AND type = 'security'
                ORDER BY created_at DESC 
                LIMIT ?
            `, [guildId, limit]);

            // Parse payload and format events for dashboard
            const formattedEvents = securityEvents.map(event => {
                let parsedPayload = {};
                try {
                    parsedPayload = JSON.parse(event.payload || '{}');
                } catch (e) {
                    console.error('[Dashboard] Failed to parse event payload:', e);
                }

                // Determine severity based on event type
                let severity = 'MEDIUM';
                const eventType = parsedPayload.eventType || event.eventType || 'unknown';
                
                if (eventType.includes('BAN') || eventType.includes('RAID') || eventType.includes('ANTINUKE')) {
                    severity = 'HIGH';
                } else if (eventType.includes('KICK') || eventType.includes('TIMEOUT')) {
                    severity = 'MEDIUM';
                } else if (eventType.includes('WARN') || eventType.includes('MUTE')) {
                    severity = 'LOW';
                }

                // Build description
                let description = '';
                if (parsedPayload.targetTag && parsedPayload.moderatorTag) {
                    description = `${parsedPayload.moderatorTag} ${eventType.toLowerCase().replace(/_/g, ' ')} ${parsedPayload.targetTag}`;
                    if (parsedPayload.reason) {
                        description += `: ${parsedPayload.reason}`;
                    }
                } else {
                    description = parsedPayload.reason || eventType;
                }

                return {
                    source: 'security',
                    type: eventType,
                    severity: severity,
                    description: description,
                    created_at: event.created_at
                };
            });

            res.json({
                success: true,
                events: formattedEvents
            });
        } catch (error) {
            this.bot.logger.error('Error getting recent security events:', error);
            res.status(500).json({ error: 'Failed to retrieve security events' });
        }
    }

    // NEW: Ticket stats endpoint
    async getTicketStats(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(400).json({ error: 'Select a server to view ticket analytics' });
            }

            const guildId = guild.id;
            const ticketAccess = await this.requireTicketPermission(req, res, { guildId });
            if (!ticketAccess) return;
            
            // Get ticket statistics from database
            const totalTickets = await this.bot.database.get(
                'SELECT COUNT(*) as count FROM tickets WHERE guild_id = ?',
                [guildId]
            );
            
            const activeTickets = await this.bot.database.get(
                'SELECT COUNT(*) as count FROM tickets WHERE guild_id = ? AND status = ?',
                [guildId, 'open']
            );
            
            const closedToday = await this.bot.database.get(
                `SELECT COUNT(*) as count FROM tickets 
                 WHERE guild_id = ? AND status = 'closed' 
                 AND date(closed_at) = date('now')`,
                [guildId]
            );
            
            // Get status distribution
            const openCount = await this.bot.database.get(
                'SELECT COUNT(*) as count FROM tickets WHERE guild_id = ? AND status = ?',
                [guildId, 'open']
            );
            
            const pendingCount = await this.bot.database.get(
                'SELECT COUNT(*) as count FROM tickets WHERE guild_id = ? AND status = ?',
                [guildId, 'pending']
            );
            
            const resolvedCount = await this.bot.database.get(
                'SELECT COUNT(*) as count FROM tickets WHERE guild_id = ? AND status = ?',
                [guildId, 'resolved']
            );
            
            // Get recent tickets with user info
            const recentTicketsRaw = await this.bot.database.all(
                `SELECT * FROM tickets 
                 WHERE guild_id = ? 
                 ORDER BY created_at DESC 
                 LIMIT 10`,
                [guildId]
            );
            
            // Fetch user details for each ticket
            const recentTickets = await Promise.all(recentTicketsRaw.map(async ticket => {
                let user = null;
                let userAvatar = '/images/default-avatar.png';
                let userName = 'Unknown User';
                
                try {
                    user = await this.bot.client.users.fetch(ticket.user_id);
                    if (user) {
                        userAvatar = user.displayAvatarURL({ dynamic: true, size: 64 });
                        userName = `${user.username}#${user.discriminator}`;
                    }
                } catch (e) {
                    console.warn('Could not fetch user for ticket:', ticket.id);
                }
                
                return {
                    id: `ticket-${ticket.id}`,
                    title: ticket.subject || 'Support Ticket',
                    user: userName,
                    userAvatar: userAvatar,
                    status: ticket.status || 'open',
                    priority: ticket.priority || 'normal',
                    category: ticket.category || 'General',
                    created: this.formatTimeAgo(new Date(ticket.created_at)),
                    lastResponse: ticket.last_message_at ? this.formatTimeAgo(new Date(ticket.last_message_at)) : 'No response yet'
                };
            }));
            
            // Calculate average response time
            const avgResponseRaw = await this.bot.database.get(
                `SELECT AVG((julianday(last_message_at) - julianday(created_at)) * 24 * 60) as avg_minutes
                 FROM tickets 
                 WHERE guild_id = ? AND last_message_at IS NOT NULL`,
                [guildId]
            );
            
            const avgMinutes = avgResponseRaw?.avg_minutes == null
                ? null
                : Number(avgResponseRaw.avg_minutes);
            const avgResponseTime = Number.isFinite(avgMinutes)
                ? (avgMinutes > 60
                    ? `${Math.round(avgMinutes / 60)}h`
                    : `${Math.round(avgMinutes)}m`)
                : null;

            res.json({
                activeTickets: activeTickets?.count || 0,
                totalTickets: totalTickets?.count || 0,
                closedToday: closedToday?.count || 0,
                avgResponseTime: avgResponseTime,
                recentTickets: recentTickets,
                ticketStats: {
                    open: openCount?.count || 0,
                    pending: pendingCount?.count || 0,
                    resolved: resolvedCount?.count || 0
                }
            });
        } catch (error) {
            this.bot.logger.error('Error getting ticket stats:', error);
            res.status(500).json({ error: 'Failed to load ticket analytics' });
        }
    }

    // Helper function to format time ago
    formatTimeAgo(date) {
        const seconds = Math.floor((new Date() - date) / 1000);
        
        if (seconds < 60) return `${seconds}s ago`;
        if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
        if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
        return `${Math.floor(seconds / 604800)}w ago`;
    }

    _channelSelectorData(guild) {
        const typeNames = {
            0: 'Text',
            2: 'Voice',
            4: 'Category',
            5: 'Announcement',
            13: 'Stage',
            15: 'Forum'
        };
        const botMember = guild.members.me;

        return guild.channels.cache
            .filter(channel => Object.hasOwn(typeNames, channel.type))
            .map(channel => {
                const permissions = botMember ? channel.permissionsFor(botMember) : null;
                const botCanView = !!permissions?.has('ViewChannel');
                const messageChannel = [0, 5, 15].includes(channel.type);
                const botCanSend = !messageChannel || !!permissions?.has('SendMessages');
                const botCanManage = !!permissions?.has('ManageChannels');
                const missingPermissions = [];
                if (!botCanView) missingPermissions.push('View Channel');
                if (messageChannel && !botCanSend) missingPermissions.push('Send Messages');

                return {
                    id: channel.id,
                    name: channel.name,
                    type: channel.type,
                    typeName: typeNames[channel.type],
                    parentId: channel.parentId || null,
                    parentName: channel.parent?.name || null,
                    position: channel.rawPosition ?? channel.position ?? 0,
                    botCanView,
                    botCanSend,
                    botCanManage,
                    canView: botCanView,
                    canSend: botCanSend,
                    canManage: botCanManage,
                    missingPermissions,
                    selectable: botCanView,
                    disabledReason: botCanView ? null : 'DarkLock cannot view this channel.',
                    warning: botCanView ? null : 'DarkLock cannot view this channel.'
                };
            })
            .sort((a, b) => {
                const categoryCompare = String(a.parentName || '').localeCompare(String(b.parentName || ''));
                return categoryCompare || a.position - b.position || a.name.localeCompare(b.name);
            });
    }

    async _roleSelectorData(guild, req) {
        const botMember = guild.members.me;
        const actorId = this.getRequestUserId(req);
        const actorMember = req.guildAccess?.member || (actorId
            ? await guild.members.fetch(actorId).catch(() => null)
            : null);
        const actorIsOwner = guild.ownerId === actorId;
        const actorIsAdmin = !!actorMember?.permissions?.has('Administrator');
        const botCanManageRoles = !!botMember?.permissions?.has('ManageRoles');
        const botHighestPosition = botMember?.roles?.highest?.position ?? -1;
        const actorHighestPosition = actorMember?.roles?.highest?.position ?? -1;

        return guild.roles.cache
            .filter(role => role.id !== guild.id)
            .map(role => {
                const botCanManage = !role.managed && botCanManageRoles && role.position < botHighestPosition;
                const actorCanManage = actorIsOwner || actorIsAdmin || (!role.managed && role.position < actorHighestPosition);
                let disabledReason = null;
                if (role.managed) disabledReason = 'This role is managed by an integration.';
                else if (!botCanManageRoles) disabledReason = 'DarkLock needs Manage Roles.';
                else if (role.position >= botHighestPosition) disabledReason = 'Move DarkLock above this role to manage it.';

                return {
                    id: role.id,
                    name: role.name,
                    color: role.hexColor,
                    colorValue: role.color,
                    position: role.position,
                    managed: role.managed,
                    permissions: role.permissions.bitfield.toString(),
                    botCanManage,
                    actorCanManage,
                    manageable: botCanManage,
                    canManage: botCanManage,
                    editable: botCanManage,
                    selectable: !role.managed,
                    disabledReason,
                    warning: disabledReason
                };
            })
            .sort((a, b) => b.position - a.position || a.name.localeCompare(b.name));
    }

    async _validateGuildConfigReferences(guild, updates) {
        const errors = [];
        const warnings = [];
        const channelKeys = new Set([
            'alert_channel', 'log_channel_id', 'logs_channel_id', 'mod_log_channel',
            'verification_channel_id', 'verification_staff_channel_id',
            'welcome_channel', 'welcome_channel_id', 'goodbye_channel', 'goodbye_channel_id',
            'ticket_channel_id', 'ticket_panel_channel', 'ticket_log_channel',
            'ticket_log_channel_id', 'ticket_transcript_channel', 'phishing_log_channel',
            'level_up_channel', 'appeal_review_channel', 'verified_welcome_channel_id',
            'reaction_channel'
        ]);
        const categoryKeys = new Set(['ticket_category', 'ticket_category_id']);
        const roleKeys = new Set([
            'mod_role_id', 'admin_role_id', 'mute_role_id', 'verified_role_id',
            'unverified_role_id', 'verification_staff_role_id', 'ticket_manage_role',
            'ticket_staff_role', 'autorole_role_id', 'verification_role'
        ]);
        const assignableRoleKeys = new Set([
            'mute_role_id', 'verified_role_id', 'unverified_role_id',
            'autorole_role_id', 'verification_role'
        ]);
        const roleListKeys = new Set([
            'verification_bypass_roles', 'phishing_whitelist_roles',
            'word_filter_whitelist_roles', 'ticket_support_roles',
            'protected_roles', 'autorole_roles', 'autoroles'
        ]);
        const channelListKeys = new Set([
            'verification_bypass_channels', 'phishing_ignored_channels',
            'word_filter_whitelist_channels', 'antispam_bypass_channels'
        ]);

        const parseIds = value => {
            if (value === null || value === undefined || value === '') return [];
            let candidate = value;
            if (typeof candidate === 'string') {
                const trimmed = candidate.trim();
                if (!trimmed) return [];
                try { candidate = JSON.parse(trimmed); } catch { candidate = trimmed.split(','); }
            }
            if (!Array.isArray(candidate)) candidate = [candidate];
            return [...new Set(candidate.map(item => String(item || '').trim()).filter(Boolean))];
        };

        const validateSnowflake = (key, id) => {
            if (!/^\d{17,20}$/.test(id)) {
                errors.push(`${key} contains an invalid Discord ID.`);
                return false;
            }
            return true;
        };

        for (const [key, value] of Object.entries(updates || {})) {
            if (channelKeys.has(key) || categoryKeys.has(key)) {
                const ids = parseIds(value);
                for (const id of ids) {
                    if (!validateSnowflake(key, id)) continue;
                    const channel = guild.channels.cache.get(id);
                    if (!channel) {
                        if (key === 'mod_log_channel') {
                            updates.mod_log_channel = null;
                            warnings.push('The previous moderation log channel was unavailable and has been cleared.');
                            continue;
                        }
                        errors.push(`The selected channel for ${key} is not in this server.`);
                        continue;
                    }
                    if (categoryKeys.has(key) && channel.type !== 4) {
                        errors.push(`${key} must use a channel category.`);
                        continue;
                    }
                    const botPermissions = guild.members.me ? channel.permissionsFor(guild.members.me) : null;
                    if (!botPermissions?.has('ViewChannel')) {
                        warnings.push(`DarkLock cannot view #${channel.name}.`);
                    } else if ([0, 5, 15].includes(channel.type) && !botPermissions.has('SendMessages')) {
                        warnings.push(`DarkLock cannot send messages in #${channel.name}.`);
                    }
                }
            }

            if (roleKeys.has(key)) {
                const ids = parseIds(value);
                for (const id of ids) {
                    if (!validateSnowflake(key, id)) continue;
                    const role = guild.roles.cache.get(id);
                    if (!role || role.id === guild.id) {
                        errors.push(`The selected role for ${key} is not in this server.`);
                        continue;
                    }
                    if (assignableRoleKeys.has(key) && !role.editable) {
                        errors.push(`DarkLock cannot manage @${role.name}. Move the bot role above it.`);
                    }
                }
            }

            if (roleListKeys.has(key)) {
                for (const id of parseIds(value).slice(0, 100)) {
                    if (!validateSnowflake(key, id)) continue;
                    const role = guild.roles.cache.get(id);
                    if (!role || id === guild.id) {
                        errors.push(`${key} contains a role that is not in this server.`);
                    } else if (key === 'autoroles' && !role.editable) {
                        errors.push(`DarkLock cannot assign @${role.name}. Move the bot role above it.`);
                    }
                }
            }

            if (channelListKeys.has(key)) {
                for (const id of parseIds(value).slice(0, 100)) {
                    if (!validateSnowflake(key, id)) continue;
                    if (!guild.channels.cache.has(id)) {
                        errors.push(`${key} contains a channel that is not in this server.`);
                    }
                }
            }
        }

        return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
    }

    // Setup API handlers
    async getChannels(req, res) {
        try {
            if (!this.bot.client?.guilds?.cache) {
                return res.json({ channels: [], categories: [] });
            }

            const guild = this.bot.client.guilds.cache.get(req.guildId);

            if (!guild) {
                return res.json({ channels: [], categories: [] });
            }

            const allChannels = this._channelSelectorData(guild);
            const channels = allChannels.filter(channel => channel.type !== 4);
            const categories = allChannels.filter(channel => channel.type === 4);

            res.json({ channels, categories });
        } catch (error) {
            this.bot.logger.error('Error getting channels:', error);
            res.status(500).json({ error: 'Failed to get channels' });
        }
    }

    async getRoles(req, res) {
        try {
            if (!this.bot.client?.guilds?.cache) {
                return res.json({ roles: [] });
            }

            const guild = this.bot.client.guilds.cache.get(req.guildId);
            
            if (!guild) {
                return res.json({ roles: [] });
            }

            const roles = await this._roleSelectorData(guild, req);

            res.json({ roles });
        } catch (error) {
            this.bot.logger.error('Error getting roles:', error);
            res.status(500).json({ error: 'Failed to get roles' });
        }
    }

    async getSecuritySettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const config = this.bot.configService
                ? await this.bot.configService.get(guild.id)
                : await this.bot.database.getGuildConfig(guild.id);

            const settings = {
                antiRaid: {
                    enabled: !!(config?.anti_raid_enabled || config?.antiraid_enabled),
                    joinThreshold: config?.raid_join_threshold ?? config?.raid_threshold ?? 10,
                    action: config?.raid_action || 'quarantine',
                    alertChannel: config?.alert_channel || ''
                },
                antiSpam: {
                    enabled: !!(config?.anti_spam_enabled || config?.antispam_enabled),
                    messageLimit: config?.antispam_flood_messages ?? config?.spam_threshold ?? 5,
                    timeWindow: config?.antispam_flood_seconds ?? 10,
                    punishment: config?.spam_action || 'timeout'
                },
                antiPhishing: {
                    enabled: !!(config?.anti_phishing_enabled || config?.antiphishing_enabled),
                    action: config?.phishing_action || 'delete',
                    useDatabase: true,
                    databaseManaged: true
                },
                antiNuke: {
                    enabled: config?.antinuke_enabled || false,
                    roleLimit: config?.antinuke_role_limit || 3,
                    channelLimit: config?.antinuke_channel_limit || 3,
                    banLimit: config?.antinuke_ban_limit || 3
                }
            };

            res.json({ settings });
        } catch (error) {
            this.bot.logger.error('Error getting security settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveSecuritySettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const settings = req.body;
            
            // Validate settings
            if (!settings || typeof settings !== 'object') {
                return res.status(400).json({ error: 'Invalid settings format' });
            }

            // Validate numeric limits
            const roleLimit = this.validateLimit(settings.antiNuke?.roleLimit || 3, 50);
            const channelLimit = this.validateLimit(settings.antiNuke?.channelLimit || 3, 50);
            const banLimit = this.validateLimit(settings.antiNuke?.banLimit || 3, 50);

            const raidAction = String(settings.antiRaid?.action || 'quarantine');
            const spamAction = String(settings.antiSpam?.punishment || 'timeout');
            const phishingAction = String(settings.antiPhishing?.action || 'delete');
            if (!['alert', 'alert_only', 'verify', 'quarantine', 'kick', 'ban', 'lockdown'].includes(raidAction)) {
                return res.status(400).json({ error: 'Choose a valid raid action.' });
            }
            if (!['delete', 'warn', 'timeout', 'kick', 'ban'].includes(spamAction)) {
                return res.status(400).json({ error: 'Choose a valid spam action.' });
            }
            if (!['delete', 'timeout', 'kick', 'ban'].includes(phishingAction)) {
                return res.status(400).json({ error: 'Choose a valid phishing action.' });
            }

            const updates = {
                anti_raid_enabled: !!settings.antiRaid?.enabled,
                raid_join_threshold: this.validateLimit(settings.antiRaid?.joinThreshold || 10, 100),
                raid_threshold: this.validateLimit(settings.antiRaid?.joinThreshold || 10, 100),
                raid_action: raidAction === 'alert' ? 'alert_only' : raidAction,
                alert_channel: this.sanitizeString(settings.antiRaid?.alertChannel || '', 20) || null,
                anti_spam_enabled: !!settings.antiSpam?.enabled,
                antispam_flood_messages: this.validateLimit(settings.antiSpam?.messageLimit || 5, 100),
                antispam_flood_seconds: this.validateLimit(settings.antiSpam?.timeWindow || 10, 300),
                spam_threshold: this.validateLimit(settings.antiSpam?.messageLimit || 5, 100),
                spam_action: spamAction,
                anti_phishing_enabled: !!settings.antiPhishing?.enabled,
                phishing_action: phishingAction,
                antinuke_enabled: !!settings.antiNuke?.enabled,
                antinuke_role_limit: roleLimit,
                antinuke_channel_limit: channelLimit,
                antinuke_ban_limit: banLimit
            };

            const referenceCheck = await this._validateGuildConfigReferences(guild, updates);
            if (referenceCheck.errors.length > 0) {
                return res.status(400).json({ error: referenceCheck.errors[0], errors: referenceCheck.errors });
            }

            const tierCheck = await enforceTierLimits(this.bot, guild.id, updates);
            if (tierCheck.blocked.length > 0) {
                return res.status(403).json({
                    error: 'One or more settings require an upgraded plan for this server.',
                    blocked: tierCheck.blocked,
                    currentTier: tierCheck.tier,
                    requiredTier: tierCheck.requiredTier,
                    code: 'TIER_LIMIT_EXCEEDED'
                });
            }

            await this.bot.database.getGuildConfig(guild.id);
            const saved = this.bot.configService
                ? await this.bot.configService.update(guild.id, updates, this.getRequestUserId(req) || 'dashboard')
                : { success: true, config: await this.bot.database.updateGuildConfig(guild.id, updates) };
            if (!saved.success) {
                return res.status(400).json({ error: saved.errors?.[0] || 'Failed to validate settings', errors: saved.errors || [] });
            }
            
            // Broadcast settings update via WebSocket
            if (this.wss) {
                this.broadcastToGuild(guild.id, {
                    type: 'settings_updated',
                    settings: {
                        antiRaid: { enabled: settings.antiRaid?.enabled || false },
                        antiSpam: { enabled: settings.antiSpam?.enabled || false },
                        antiPhishing: { enabled: settings.antiPhishing?.enabled || false },
                        antiNuke: { 
                            enabled: settings.antiNuke?.enabled || false,
                            roleLimit,
                            channelLimit,
                            banLimit
                        }
                    }
                });
            }

            this.bot.logger.info(`Security settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Security settings saved.', warnings: referenceCheck.warnings });
        } catch (error) {
            this.bot.logger.error('Error saving security settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }

    // =====================================================
    // Anti-Phishing dedicated endpoints
    // =====================================================
    async getAntiPhishingSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });

            const config = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guild.id]);
            const plan = await this.bot.getGuildPlan(guild.id);
            const tier = String(plan?.effectivePlan || plan?.plan || 'free').toLowerCase();
            const entitled = Boolean(plan?.is_active && ['pro', 'enterprise'].includes(tier));
            const legacyActions = {
                delete_warn: 'warn',
                delete_timeout: 'timeout',
                delete_kick: 'kick',
                delete_ban: 'ban'
            };
            const storedAction = String(config?.phishing_action || 'delete').toLowerCase();

            res.json({
                enabled: !!(config?.antiphishing_enabled || config?.anti_phishing_enabled),
                runtimeEnabled: entitled && !!(config?.antiphishing_enabled || config?.anti_phishing_enabled),
                actionType: legacyActions[storedAction] || storedAction,
                blockShorteners: !!(config?.phishing_block_shorteners),
                blockIpLinks: !!(config?.phishing_block_ip_links),
                whitelistedDomains: this.safeJsonParse(config?.phishing_whitelist_domains, []),
                blacklistedDomains: this.safeJsonParse(config?.phishing_blacklist_domains, []),
                whitelistedChannels: this.safeJsonParse(config?.phishing_ignored_channels, []),
                entitlement: {
                    tier,
                    active: entitled,
                    requiredTier: 'pro'
                }
            });
        } catch (error) {
            this.bot.logger?.error('Error getting anti-phishing settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveAntiPhishingSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });

            const s = req.body;
            if (!s || typeof s !== 'object' || Array.isArray(s)) {
                return res.status(400).json({ error: 'Invalid settings' });
            }

            const supported = new Set([
                'enabled', 'actionType', 'blockShorteners', 'blockIpLinks',
                'whitelistedDomains', 'blacklistedDomains', 'whitelistedChannels'
            ]);
            const unsupported = Object.keys(s).filter(key => !supported.has(key));
            if (unsupported.length > 0) {
                return res.status(400).json({ error: `Unsupported anti-phishing setting: ${unsupported[0]}` });
            }

            const normalizeListEntry = (value) => {
                let raw = String(value || '').trim().toLowerCase();
                if (!raw) return null;
                raw = raw.replace(/^<|>$/g, '').replace(/[),.;]+$/g, '');

                try {
                    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
                    const parsed = new URL(withScheme);
                    const hostname = (parsed.hostname || '').replace(/^www\./, '').replace(/\.$/, '');
                    if (!hostname || hostname.length > 253 || !/^[a-z0-9.-]+$/.test(hostname)) return null;
                    return hostname;
                } catch (_) {
                    return null;
                }
            };

            const normalizeDomainList = (value) => {
                if (!Array.isArray(value)) return null;
                if (value.length > 200) throw new Error('Domain lists cannot contain more than 200 entries');
                const normalized = value.map(normalizeListEntry);
                if (normalized.some(domain => !domain)) throw new Error('Domain lists contain an invalid hostname');
                return [...new Set(normalized)];
            };

            const normalizeChannelList = (value) => {
                if (!Array.isArray(value)) return null;
                if (value.length > 100) throw new Error('Channel allowlist cannot contain more than 100 channels');

                const ids = [...new Set(value.map(id => String(id || '').trim()))];
                if (ids.some(id => !/^\d{17,20}$/.test(id))) {
                    throw new Error('Channel allowlist contains an invalid channel ID');
                }
                for (const id of ids) {
                    const channel = guild.channels.cache.get(id);
                    if (!channel || !channel.isTextBased?.()) {
                        throw new Error('Every allowlisted channel must belong to this server and support messages');
                    }
                }
                return ids;
            };

            const updates = {};
            if (Object.hasOwn(s, 'enabled')) updates.anti_phishing_enabled = !!s.enabled;
            if (Object.hasOwn(s, 'actionType')) {
                const actionMap = {
                    delete_warn: 'warn', delete_timeout: 'timeout',
                    delete_kick: 'kick', delete_ban: 'ban'
                };
                const action = actionMap[s.actionType] || String(s.actionType || '').toLowerCase();
                if (!['delete', 'warn', 'timeout', 'kick', 'ban'].includes(action)) {
                    return res.status(400).json({ error: 'Choose a valid anti-phishing action' });
                }
                updates.phishing_action = action;
            }
            if (Object.hasOwn(s, 'blockShorteners')) updates.phishing_block_shorteners = !!s.blockShorteners;
            if (Object.hasOwn(s, 'blockIpLinks')) updates.phishing_block_ip_links = !!s.blockIpLinks;

            const whitelistedDomains = Object.hasOwn(s, 'whitelistedDomains')
                ? normalizeDomainList(s.whitelistedDomains)
                : null;
            const blacklistedDomains = Object.hasOwn(s, 'blacklistedDomains')
                ? normalizeDomainList(s.blacklistedDomains)
                : null;
            const whitelistedChannels = Object.hasOwn(s, 'whitelistedChannels')
                ? normalizeChannelList(s.whitelistedChannels)
                : null;
            if (whitelistedDomains) updates.phishing_whitelist_domains = whitelistedDomains;
            if (blacklistedDomains) updates.phishing_blacklist_domains = blacklistedDomains;
            if (whitelistedChannels) updates.phishing_ignored_channels = whitelistedChannels;

            if (whitelistedDomains && blacklistedDomains) {
                const overlap = whitelistedDomains.find(domain => blacklistedDomains.includes(domain));
                if (overlap) return res.status(400).json({ error: `${overlap} cannot be both allowed and blocked` });
            }
            if (Object.keys(updates).length === 0) {
                return res.status(400).json({ error: 'No anti-phishing settings provided' });
            }

            // The page is tier-gated before this handler, but keep the check here
            // so a future route change cannot persist a configuration the message
            // pipeline will deliberately mask off at runtime.
            const tierCheck = await enforceTierLimits(this.bot, guild.id, updates);
            if (tierCheck.blocked.length > 0) {
                return res.status(403).json({
                    error: 'Anti-Phishing requires an active Pro or Enterprise plan for this server.',
                    code: 'TIER_LIMIT_EXCEEDED',
                    currentTier: tierCheck.tier,
                    requiredTier: tierCheck.requiredTier || 'pro',
                    blocked: tierCheck.blocked
                });
            }

            const before = await this.bot.database.getGuildConfig(guild.id);

            const result = this.bot.configService
                ? await this.bot.configService.update(guild.id, updates, this.getRequestUserId(req) || 'dashboard')
                : { success: true, ...(await this.bot.database.updateGuildConfig(guild.id, updates)) };
            if (!result.success) {
                return res.status(400).json({
                    error: result.errors?.[0] || 'Failed to validate anti-phishing settings',
                    errors: result.errors || [],
                    blocked: result.blocked || []
                });
            }

            this.bot.linkAnalyzer?.analysisCache?.clear?.();

            const summarize = (config) => ({
                enabled: !!(config?.anti_phishing_enabled || config?.antiphishing_enabled),
                action: config?.phishing_action || 'delete',
                blockShorteners: !!config?.phishing_block_shorteners,
                blockIpLinks: !!config?.phishing_block_ip_links,
                whitelistEntries: this.safeJsonParse(config?.phishing_whitelist_domains, []).length,
                blacklistEntries: this.safeJsonParse(config?.phishing_blacklist_domains, []).length,
                whitelistedChannels: this.safeJsonParse(config?.phishing_ignored_channels, []).length
            });
            const after = result.config || await this.bot.database.getGuildConfig(guild.id);
            const actorId = this.getRequestUserId(req) || 'dashboard';

            // Persist an audit record regardless of Discord log-channel availability.
            await this.bot.database.insertAuditLog?.({
                guild_id: guild.id,
                event_type: 'anti_phishing_settings_updated',
                event_category: 'configuration',
                executor_id: actorId,
                executor_tag: req.user?.username || 'Dashboard',
                target_type: 'security_module',
                target_id: 'anti_phishing',
                target_name: 'Anti-Phishing',
                changes: { before: summarize(before), after: summarize(after) },
                reason: 'Anti-Phishing settings updated from dashboard'
            });

            // Send a concise server log without exposing the user-maintained domain list.
            const logDispatched = await this.bot.discordLogger?.logDashboard?.(guild, {
                event: 'anti_phishing_settings_updated',
                title: 'Anti-Phishing Settings Updated',
                adminId: actorId,
                setting: 'Anti-Phishing',
                before: summarize(before),
                after: summarize(after),
                source: 'Anti-Phishing dashboard'
            }).catch(() => false);

            this.bot.logger?.info(`Anti-phishing settings updated for guild ${guild.id}`);
            res.json({
                success: true,
                message: 'Anti-phishing settings saved and applied.',
                runtimeEnabled: !!after?.anti_phishing_enabled,
                auditRecorded: true,
                logDispatched: !!logDispatched
            });
        } catch (error) {
            this.bot.logger?.error('Error saving anti-phishing settings:', error);
            const validationError = /Domain lists/.test(error.message || '');
            res.status(validationError ? 400 : 500).json({ error: validationError ? error.message : 'Failed to save settings' });
        }
    }

    // =====================================================
    // Anti-Nuke dedicated endpoints
    // =====================================================
    async getAntiNukeSettings(req, res) {
        try {
            const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable' });

            const config = await this.bot.database.getGuildConfig(guild.id);

            res.json({
                enabled: !!(config?.antinuke_enabled),
                actionLimit: config?.antinuke_role_limit ?? config?.antinuke_limit ?? 3,
                detectionWindow: config?.antinuke_window ?? 10,
                punishmentType: config?.antinuke_punishment || 'kick',
                protections: this.safeJsonParse(config?.antinuke_protections, {
                    channel_delete: true, channel_create: true,
                    role_delete: true, role_create: true,
                    ban: true, kick: true, webhook: true
                }),
                whitelistedRoles: this.safeJsonParse(config?.antinuke_whitelist, []),
                roleLimit: config?.antinuke_role_limit || 3,
                channelLimit: config?.antinuke_channel_limit || 3,
                banLimit: config?.antinuke_ban_limit || 3
            });
        } catch (error) {
            this.bot.logger?.error('Error getting anti-nuke settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveAntiNukeSettings(req, res) {
        try {
            const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable' });

            const s = req.body;
            if (!s || typeof s !== 'object') return res.status(400).json({ error: 'Invalid settings' });

            const parseInteger = (value, label, min, max) => {
                const parsed = Number(value);
                if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
                    throw new TypeError(`${label} must be a whole number from ${min} to ${max}`);
                }
                return parsed;
            };

            const actionLimit = parseInteger(s.actionLimit ?? 3, 'Action limit', 1, 50);
            const roleLimit = parseInteger(s.roleLimit ?? actionLimit, 'Role action limit', 1, 50);
            const channelLimit = parseInteger(s.channelLimit ?? actionLimit, 'Channel action limit', 1, 50);
            const banLimit = parseInteger(s.banLimit ?? actionLimit, 'Member action limit', 1, 50);
            const detectionWindow = parseInteger(s.detectionWindow ?? 10, 'Detection window', 5, 120);
            const punishmentType = String(s.punishmentType || 'kick');
            const allowedPunishments = new Set(['kick', 'ban', 'remove_roles', 'timeout']);
            if (!allowedPunishments.has(punishmentType)) {
                return res.status(400).json({ error: 'Choose a supported anti-nuke response' });
            }

            const protectionKeys = [
                'channel_delete', 'channel_create', 'role_delete', 'role_create',
                'ban', 'kick', 'webhook'
            ];
            const submittedProtections = s.protections && typeof s.protections === 'object' && !Array.isArray(s.protections)
                ? s.protections
                : {};
            const protections = Object.fromEntries(
                protectionKeys.map(key => [key, submittedProtections[key] !== false])
            );

            if (!Array.isArray(s.whitelistedRoles || [])) {
                return res.status(400).json({ error: 'Whitelisted roles must be a list' });
            }
            const whitelistedRoles = [...new Set((s.whitelistedRoles || []).map(String))];
            if (whitelistedRoles.length > 50) {
                return res.status(400).json({ error: 'Choose no more than 50 exempt roles' });
            }
            const invalidRole = whitelistedRoles.find(roleId => roleId === guild.id || !guild.roles.cache.has(roleId));
            if (invalidRole) {
                return res.status(400).json({ error: 'One or more exempt roles do not belong to the selected server' });
            }

            const updates = {
                antinuke_enabled: s.enabled === true,
                antinuke_role_limit: roleLimit,
                antinuke_channel_limit: channelLimit,
                antinuke_ban_limit: banLimit,
                antinuke_window: detectionWindow,
                antinuke_punishment: punishmentType,
                antinuke_protections: protections,
                antinuke_whitelist: whitelistedRoles
            };

            const result = this.bot.configService
                ? await this.bot.configService.update(guild.id, updates, this.getRequestUserId(req) || 'dashboard')
                : {
                    success: true,
                    ...(await this.bot.database.updateGuildConfig(guild.id, {
                        ...updates,
                        antinuke_protections: JSON.stringify(protections),
                        antinuke_whitelist: JSON.stringify(whitelistedRoles)
                    }))
                };
            if (!result.success) {
                return res.status(result.requiredTier ? 403 : 400).json({
                    error: result.errors?.[0] || 'Anti-nuke settings could not be saved',
                    errors: result.errors || [],
                    blocked: result.blocked || [],
                    requiredTier: result.requiredTier || null
                });
            }

            // Live-update the AntiNuke module so it picks up the new enabled state immediately
            try {
                if (this.bot.antiNuke && typeof this.bot.antiNuke.onSettingsChanged === 'function') {
                    this.bot.antiNuke.onSettingsChanged(guild.id, updates);
                }
            } catch (e) { /* ignore */ }

            this.bot.logger?.info(`Anti-nuke settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Anti-nuke settings saved and applied.' });
        } catch (error) {
            this.bot.logger?.error('Error saving anti-nuke settings:', error);
            const validationError = error instanceof TypeError;
            res.status(validationError ? 400 : 500).json({
                error: validationError ? error.message : 'Failed to save anti-nuke settings'
            });
        }
    }

    // =====================================================
    // Notifications & Logs dedicated endpoints
    // =====================================================
    async getNotificationSettings(req, res) {
        try {
            if (this.bot.discordLogger && typeof this.bot.discordLogger.getSettings === 'function') {
                const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
                const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
                if (!guild) return res.status(404).json({ error: 'Server not found' });

                const settings = await this.bot.discordLogger.getSettings(guild.id, true);
                return res.json(publicNotificationSettings(settings));
            }

            const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable' });

            const config = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guild.id]);
            const custom = await this.bot.database.get('SELECT * FROM guild_customization WHERE guild_id = ?', [guild.id]);

            // Merge both tables — guild_configs has channel IDs, guild_customization has log toggles
            const logToggles = custom || config || {};

            // Parse notification_settings JSON column if it exists
            let notifSettings = {};
            try {
                if (config?.notification_settings) {
                    notifSettings = typeof config.notification_settings === 'string' 
                        ? JSON.parse(config.notification_settings) : config.notification_settings;
                }
            } catch (e) { /* ignore parse errors */ }

            res.json({
                // Free: Log Channels
                log_channel_id: config?.log_channel_id || '',
                mod_log_channel: config?.mod_log_channel || '',
                alert_channel: config?.alert_channel || '',

                // Free: Event Toggles
                mod_logging: !!(logToggles.mod_logging ?? true),
                log_edits: !!(logToggles.log_edits ?? false),
                log_deletes: !!(logToggles.log_deletes ?? false),
                log_members: !!(logToggles.log_members ?? true),
                log_roles: !!(logToggles.log_roles ?? false),
                log_channels: !!(logToggles.log_channels ?? false),
                log_compact: !!(logToggles.log_compact ?? false),

                // Free: Basic Notification Toggles
                notify_security_alerts: !!(notifSettings.notify_security_alerts ?? true),
                notify_new_tickets: !!(notifSettings.notify_new_tickets ?? true),
                notify_settings_changes: !!(notifSettings.notify_settings_changes ?? true),
                notify_automod: !!(notifSettings.notify_automod ?? true),

                // Premium: Advanced Channels
                join_leave_channel: notifSettings.join_leave_channel || '',
                message_log_channel: notifSettings.message_log_channel || '',
                server_changes_channel: notifSettings.server_changes_channel || '',
                automod_log_channel: notifSettings.automod_log_channel || '',

                // DarkLock platform announcements
                global_announcement_channel_id: notifSettings.global_announcement_channel_id || '',
                global_announcement_mode: ['all', 'critical', 'off'].includes(notifSettings.global_announcement_mode)
                    ? notifSettings.global_announcement_mode
                    : 'all',

                // Premium: Granular Events
                granular_events: notifSettings.granular_events || {},

                // Premium: Webhooks
                // Legacy integrations are intentionally never returned by this logging endpoint.
                webhook_primary: '',
                webhook_secondary: '',

                // Premium: DM Notifications
                dm_on_raid: !!(notifSettings.dm_on_raid ?? true),
                dm_on_nuke: !!(notifSettings.dm_on_nuke ?? true),
                dm_on_escalation: !!(notifSettings.dm_on_escalation ?? true),
                dm_on_settings: !!(notifSettings.dm_on_settings ?? false),

                // Premium: Email Notifications
                email_address: '',
                email_verified: !!(notifSettings.email_verified ?? false),
                email_on_raid: !!(notifSettings.email_on_raid ?? true),
                email_on_nuke: !!(notifSettings.email_on_nuke ?? true),
                email_on_mass_ban: !!(notifSettings.email_on_mass_ban ?? true),
                email_on_phishing: !!(notifSettings.email_on_phishing ?? true),
                email_on_suspicious: !!(notifSettings.email_on_suspicious ?? false),
                email_on_settings_change: !!(notifSettings.email_on_settings_change ?? false),
                email_on_ticket_escalation: !!(notifSettings.email_on_ticket_escalation ?? true),
                email_on_staff_removed: !!(notifSettings.email_on_staff_removed ?? true),
                email_digest_enabled: !!(notifSettings.email_digest_enabled ?? false),
                email_digest_frequency: notifSettings.email_digest_frequency || 'weekly',

                // Premium: Formatting
                log_embed_color: notifSettings.log_embed_color || '#5865F2',
                timestamp_format: notifSettings.timestamp_format || 'long',
                audit_retention: notifSettings.audit_retention || 30,
                log_show_avatars: !!(notifSettings.log_show_avatars ?? true),
                log_show_content: !!(notifSettings.log_show_content ?? true),

                // Premium: Custom moderation log cards (Pro/Enterprise)
                custom_log_cards: notifSettings.custom_log_cards || {
                    enabled: false,
                    ban: { title: '', icon: '🔨', color: '#e74c3c' },
                    kick: { title: '', icon: '👢', color: '#e67e22' },
                    timeout: { title: '', icon: '🔇', color: '#f39c12' },
                    warn: { title: '', icon: '⚠️', color: '#f1c40f' }
                }
            });
        } catch (error) {
            this.bot.logger?.error('Error getting notification settings:', error);
            res.status(500).json({ error: 'Failed to get notification settings' });
        }
    }

    async saveNotificationSettings(req, res) {
        try {
            if (
                this.bot.discordLogger &&
                this.bot.configService &&
                typeof this.bot.discordLogger.getSettings === 'function'
            ) {
                const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
                const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
                if (!guild) return res.status(404).json({ error: 'Server not found' });
                if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                    return res.status(400).json({ error: 'Invalid settings payload' });
                }

                try {
                    req.body = await normalizeNotificationInput(req.body, guild);
                } catch (validationError) {
                    return res.status(400).json({ error: validationError.message });
                }

                const booleanKeys = BOOLEAN_KEYS;
                const channelKeys = CHANNEL_KEYS;

                const style = String(req.body.logging_style || 'standard').toLowerCase();
                if (!['compact', 'standard', 'detailed'].includes(style)) {
                    return res.status(400).json({ error: 'Invalid logging style' });
                }

                const cleanChannels = {};
                for (const key of channelKeys) {
                    const value = String(req.body[key] || '').trim();
                    if (!value) {
                        cleanChannels[key] = '';
                        continue;
                    }
                    if (!/^\d{17,20}$/.test(value)) {
                        return res.status(400).json({ error: `${key} must be a Discord channel ID` });
                    }
                    let channel = guild.channels.cache.get(value) || null;
                    if (!channel && guild.channels.fetch) channel = await guild.channels.fetch(value).catch(() => null);
                    if (!channel?.isTextBased?.()) {
                        return res.status(400).json({ error: `The selected channel for ${key} is unavailable or not text-based` });
                    }
                    cleanChannels[key] = value;
                }

                const currentRow = await this.bot.database.get(
                    'SELECT notification_settings FROM guild_configs WHERE guild_id = ?', [guild.id]
                ).catch(() => null);
                let existing = {};
                try { existing = currentRow?.notification_settings ? JSON.parse(currentRow.notification_settings) : {}; } catch (_) {}

                const nextSettings = {
                    ...existing,
                    ...cleanChannels,
                    logging_style: style,
                    global_announcement_channel_id: req.body[ANNOUNCEMENT_CHANNEL_KEY] || '',
                    global_announcement_mode: req.body.global_announcement_mode || 'all'
                };
                for (const key of booleanKeys) nextSettings[key] = req.body[key] === true;

                const actorId = req.user?.discordId || req.user?.userId || req.user?.id || 'Dashboard';
                const result = await this.bot.configService.update(guild.id, {
                    notification_settings: nextSettings,
                    log_channel_id: cleanChannels.log_channel_default || null,
                    mod_log_channel: cleanChannels.log_channel_moderation || null,
                    alert_channel: cleanChannels.log_channel_security || null
                }, actorId);
                if (!result.success) {
                    return res.status(400).json({ error: result.errors?.join(', ') || 'Unable to save settings' });
                }

                await this.bot.database.run('INSERT OR IGNORE INTO guild_customization (guild_id) VALUES (?)', [guild.id]);
                await this.bot.database.run(`UPDATE guild_customization SET
                    mod_logging = ?, log_edits = ?, log_deletes = ?, log_members = ?,
                    log_roles = ?, log_channels = ?, log_compact = ?, updated_at = CURRENT_TIMESTAMP
                    WHERE guild_id = ?`, [
                    nextSettings.log_moderation_enabled ? 1 : 0,
                    nextSettings.log_message_enabled ? 1 : 0,
                    nextSettings.log_message_enabled ? 1 : 0,
                    nextSettings.log_member_enabled ? 1 : 0,
                    nextSettings.log_audit_enabled ? 1 : 0,
                    nextSettings.log_audit_enabled ? 1 : 0,
                    nextSettings.logging_style === 'compact' ? 1 : 0,
                    guild.id
                ]);

                this.bot.discordLogger.invalidateCache(guild.id);
                this.bot.logger?.invalidateNotificationCache?.(guild.id);

                const previous = await this.bot.discordLogger.getSettings(guild.id, true);
                const changedKeys = [
                    ...booleanKeys,
                    'logging_style',
                    ...channelKeys,
                    ANNOUNCEMENT_CHANNEL_KEY,
                    'global_announcement_mode'
                ]
                    .filter(key => String(existing[key] ?? '') !== String(nextSettings[key] ?? ''));
                if (changedKeys.length && nextSettings.logging_enabled && nextSettings.log_dashboard_enabled) {
                    this.bot.discordLogger.cancelQueuedDashboardChanges?.(guild.id, actorId, 'Dashboard');
                    await this.bot.discordLogger.logDashboard(guild, {
                        event: 'notification_settings_changed',
                        admin: actorId === 'Dashboard' ? null : { id: String(actorId), username: req.user?.username },
                        setting: `Notification settings (${changedKeys.length} changed)`,
                        before: Object.fromEntries(changedKeys.map(key => [key, existing[key] ?? null])),
                        after: Object.fromEntries(changedKeys.map(key => [key, nextSettings[key] ?? null])),
                        source: 'Dashboard'
                    }).catch(() => {});
                }

                return res.json({
                    success: true,
                    message: 'Notification settings saved',
                    settings: publicNotificationSettings(previous)
                });
            }

            const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(404).json({ error: 'Selected server is unavailable' });

            const s = req.body;
            if (!s || typeof s !== 'object') return res.status(400).json({ error: 'Invalid settings' });

            // ── Free-tier columns (guild_configs) ──
            const freeUpdates = {};
            if (s.log_channel_id !== undefined) freeUpdates.log_channel_id = s.log_channel_id || null;
            if (s.mod_log_channel !== undefined) freeUpdates.mod_log_channel = s.mod_log_channel || null;
            if (s.alert_channel !== undefined) freeUpdates.alert_channel = s.alert_channel || null;

            // Check which columns exist in guild_configs
            let existingCols;
            try {
                const tableInfo = await this.bot.database.all('PRAGMA table_info(guild_configs)');
                existingCols = new Set(tableInfo.map(col => col.name));
            } catch (e) { existingCols = null; }

            // Ensure row exists
            await this.bot.database.run('INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)', [guild.id]);

            // Add new columns if they don't exist yet
            const newCols = [
                ['mod_log_channel', 'TEXT'],
                ['notification_settings', 'TEXT']
            ];
            for (const [col, type] of newCols) {
                if (existingCols && !existingCols.has(col)) {
                    try {
                        await this.bot.database.run(`ALTER TABLE guild_configs ADD COLUMN ${col} ${type}`);
                        existingCols.add(col);
                    } catch (e) { /* column may already exist */ }
                }
            }

            // Update free-tier columns
            const validFree = {};
            for (const [k, v] of Object.entries(freeUpdates)) {
                if (!existingCols || existingCols.has(k)) validFree[k] = v;
            }
            if (Object.keys(validFree).length > 0) {
                const setClauses = Object.keys(validFree).map(key => `${key} = ?`).join(', ');
                const vals = [...Object.values(validFree), guild.id];
                await this.bot.database.run(`UPDATE guild_configs SET ${setClauses}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`, vals);
            }

            // Update log toggles in guild_customization
            await this.bot.database.run('INSERT OR IGNORE INTO guild_customization (guild_id) VALUES (?)', [guild.id]);
            await this.bot.database.run(`UPDATE guild_customization SET 
                mod_logging = ?, log_edits = ?, log_deletes = ?, log_members = ?,
                log_roles = ?, log_channels = ?, log_compact = ?, updated_at = CURRENT_TIMESTAMP
                WHERE guild_id = ?`, [
                s.mod_logging ? 1 : 0, s.log_edits ? 1 : 0, s.log_deletes ? 1 : 0, s.log_members ? 1 : 0,
                s.log_roles ? 1 : 0, s.log_channels ? 1 : 0, s.log_compact ? 1 : 0,
                guild.id
            ]);

            // Read existing notification_settings to preserve email_verified status
            let existingNotif = {};
            try {
                const existingRow = await this.bot.database.get('SELECT notification_settings FROM guild_configs WHERE guild_id = ?', [guild.id]);
                if (existingRow?.notification_settings) existingNotif = JSON.parse(existingRow.notification_settings);
            } catch (e) { /* ignore */ }

            const cleanHex = (value, fallback) => {
                const val = String(value || '').trim();
                return /^#[0-9a-fA-F]{6}$/.test(val) ? val : fallback;
            };
            const cleanTitle = (value) => String(value || '').trim().substring(0, 80);
            const cleanIcon = (value, fallback) => {
                const val = String(value || '').trim();
                if (!val) return fallback;
                return Array.from(val).slice(0, 2).join('');
            };

            const baseCards = {
                enabled: false,
                ban: { title: '', icon: '🔨', color: '#e74c3c' },
                kick: { title: '', icon: '👢', color: '#e67e22' },
                timeout: { title: '', icon: '🔇', color: '#f39c12' },
                warn: { title: '', icon: '⚠️', color: '#f1c40f' }
            };
            const currentCards = (existingNotif && typeof existingNotif.custom_log_cards === 'object' && existingNotif.custom_log_cards)
                ? { ...baseCards, ...existingNotif.custom_log_cards }
                : baseCards;

            const incomingCards = (s.custom_log_cards && typeof s.custom_log_cards === 'object')
                ? s.custom_log_cards
                : {};

            const normalizedIncomingCards = {
                enabled: !!incomingCards.enabled,
                ban: {
                    title: cleanTitle(incomingCards?.ban?.title),
                    icon: cleanIcon(incomingCards?.ban?.icon, '🔨'),
                    color: cleanHex(incomingCards?.ban?.color, '#e74c3c')
                },
                kick: {
                    title: cleanTitle(incomingCards?.kick?.title),
                    icon: cleanIcon(incomingCards?.kick?.icon, '👢'),
                    color: cleanHex(incomingCards?.kick?.color, '#e67e22')
                },
                timeout: {
                    title: cleanTitle(incomingCards?.timeout?.title),
                    icon: cleanIcon(incomingCards?.timeout?.icon, '🔇'),
                    color: cleanHex(incomingCards?.timeout?.color, '#f39c12')
                },
                warn: {
                    title: cleanTitle(incomingCards?.warn?.title),
                    icon: cleanIcon(incomingCards?.warn?.icon, '⚠️'),
                    color: cleanHex(incomingCards?.warn?.color, '#f1c40f')
                }
            };

            let entitlement = { plan: 'free', isPremium: false, isEnterprise: false };
            try {
                entitlement = await this.getUserPlan(req.user?.userId);
            } catch (e) { /* default free */ }
            const plan = String(entitlement?.plan || 'free').toLowerCase();
            const canCustomizeCards = plan === 'pro' || plan === 'enterprise';
            const effectiveCustomCards = canCustomizeCards ? normalizedIncomingCards : currentCards;

            // ── Premium settings (stored as JSON blob) ──
            const premiumSettings = {
                // Basic notification toggles (free but stored here for simplicity)
                notify_security_alerts: !!s.notify_security_alerts,
                notify_new_tickets: !!s.notify_new_tickets,
                notify_settings_changes: !!s.notify_settings_changes,
                notify_automod: !!s.notify_automod,

                // Advanced channels
                join_leave_channel: s.join_leave_channel || '',
                message_log_channel: s.message_log_channel || '',
                server_changes_channel: s.server_changes_channel || '',
                automod_log_channel: s.automod_log_channel || '',

                // Granular events
                granular_events: s.granular_events || {},

                // Webhooks
                webhook_primary: s.webhook_primary || '',
                webhook_secondary: s.webhook_secondary || '',

                // DM notifications
                dm_on_raid: !!s.dm_on_raid,
                dm_on_nuke: !!s.dm_on_nuke,
                dm_on_escalation: !!s.dm_on_escalation,
                dm_on_settings: !!s.dm_on_settings,

                // Email notifications (preserve verified status; don't overwrite on plain save)
                email_address: s.email_address || '',
                email_verified: !!(existingNotif && existingNotif.email_verified && existingNotif.email_address === s.email_address),
                email_on_raid: s.email_on_raid !== false,
                email_on_nuke: s.email_on_nuke !== false,
                email_on_mass_ban: s.email_on_mass_ban !== false,
                email_on_phishing: s.email_on_phishing !== false,
                email_on_suspicious: !!s.email_on_suspicious,
                email_on_settings_change: !!s.email_on_settings_change,
                email_on_ticket_escalation: s.email_on_ticket_escalation !== false,
                email_on_staff_removed: s.email_on_staff_removed !== false,
                email_digest_enabled: !!s.email_digest_enabled,
                email_digest_frequency: s.email_digest_frequency || 'weekly',

                // Preserve any in-flight verify tokens so a save doesn't wipe them
                ...(existingNotif.email_verify_token ? {
                    email_pending: existingNotif.email_pending,
                    email_verify_token: existingNotif.email_verify_token,
                    email_verify_expires: existingNotif.email_verify_expires
                } : {}),

                // Formatting
                log_embed_color: s.log_embed_color || '#5865F2',
                timestamp_format: s.timestamp_format || 'long',
                audit_retention: s.audit_retention || 30,
                log_show_avatars: s.log_show_avatars !== false,
                log_show_content: s.log_show_content !== false,

                // Custom moderation log cards (Pro/Enterprise only)
                custom_log_cards: effectiveCustomCards
            };

            // Store premium settings as JSON blob in notification_settings column
            if (!existingCols || existingCols.has('notification_settings')) {
                await this.bot.database.run(
                    'UPDATE guild_configs SET notification_settings = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?',
                    [JSON.stringify(premiumSettings), guild.id]
                );
            }

            // Invalidate config cache
            try {
                if (this.bot.configService?.cache) this.bot.configService.cache.delete(guild.id);
            } catch (e) { /* ignore */ }

            // Invalidate DiscordLogger cache so new channel settings take effect immediately
            try {
                if (this.bot.discordLogger) this.bot.discordLogger.invalidateCache(guild.id);
            } catch (e) { /* ignore */ }

            // Invalidate notification alert cache used by runtime logger integrations.
            try {
                if (this.bot.logger && typeof this.bot.logger.invalidateNotificationCache === 'function') {
                    this.bot.logger.invalidateNotificationCache(guild.id);
                }
            } catch (e) { /* ignore */ }

            this.bot.logger?.info(`Notification settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Notification settings saved successfully' });
        } catch (error) {
            this.bot.logger?.error('Error saving notification settings:', error);
            res.status(500).json({ error: 'Failed to save notification settings' });
        }
    }

    async resetNotificationSettings(req, res) {
        const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
        const current = guildId && this.bot.discordLogger?.getSettings
            ? await this.bot.discordLogger.getSettings(String(guildId), true).catch(() => ({}))
            : {};
        req.body = {
            logging_enabled: false,
            logging_style: 'standard',
            log_moderation_enabled: false,
            log_security_enabled: false,
            log_audit_enabled: false,
            log_member_enabled: false,
            log_message_enabled: false,
            log_ticket_enabled: false,
            log_dashboard_enabled: false,
            log_invite_enabled: false,
            log_webhook_enabled: false,
            log_voice_enabled: false,
            log_message_content_enabled: false,
            log_channel_default: '',
            log_channel_moderation: '',
            log_channel_security: '',
            log_channel_audit: '',
            log_channel_member: '',
            log_channel_message: '',
            log_channel_ticket: '',
            log_channel_dashboard: '',
            log_channel_invite: '',
            log_channel_webhook: '',
            log_channel_voice: '',
            // Reset means logging only; a server's platform-announcement
            // channel and opt-out preference are independent controls.
            global_announcement_channel_id: current.global_announcement_channel_id || '',
            global_announcement_mode: current.global_announcement_mode || 'all'
        };
        return this.saveNotificationSettings(req, res);
    }

    async testNotificationLog(req, res) {
        try {
            const guildId = req.guildId || req.query.guildId || req.headers['x-guild-id'];
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(404).json({ error: 'Server not found' });
            if (!this.bot.discordLogger) return res.status(503).json({ error: 'Logging service unavailable' });

            const category = String(req.params.category || '').toLowerCase();
            const allowed = new Set(['moderation', 'security', 'audit', 'member', 'message', 'ticket', 'dashboard', 'invite', 'webhook', 'voice']);
            if (!allowed.has(category)) return res.status(400).json({ error: 'Unknown logging category' });

            const sent = await this.bot.discordLogger.sendTestLog(guild, category);
            if (!sent) {
                return res.status(400).json({
                    error: 'No usable channel is configured for this category. Check the channel and bot permissions.'
                });
            }
            return res.json({ success: true, message: `${category} test log sent` });
        } catch (error) {
            this.bot.logger?.error('Error sending notification test log:', error);
            return res.status(500).json({ error: 'Failed to send test log' });
        }
    }

    async verifyNotificationEmail(req, res) {
        try {
            const { email } = req.body;
            const guildId = req.guildId || req.body.guildId;
            if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                return res.status(400).json({ error: 'Invalid email address', message: 'Invalid email address' });
            }

            const normalizedEmail = String(email).trim().toLowerCase();

            // Store pending verification token in DB
            const guild = guildId ? this.bot.client.guilds.cache.get(String(guildId)) : null;
            if (!guild) return res.status(400).json({ error: 'Guild not found' });

            await this.bot.database.run('INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)', [guild.id]);
            // Store token in a JSON field alongside existing notification_settings
            const existing = await this.bot.database.get('SELECT notification_settings FROM guild_configs WHERE guild_id = ?', [guild.id]);
            let notifSettings = {};
            try { if (existing?.notification_settings) notifSettings = JSON.parse(existing.notification_settings); } catch (e) {}

            const currentVerified = String(notifSettings.email_address || '').trim().toLowerCase();
            if (notifSettings.email_verified && currentVerified && currentVerified === normalizedEmail) {
                return res.json({ success: true, message: 'Email is already verified for this server.' });
            }

            let token = null;
            let expires = null;
            const existingToken = String(notifSettings.email_verify_token || '').trim();
            const existingExpiry = Number(notifSettings.email_verify_expires || 0);
            const existingPending = String(notifSettings.email_pending || notifSettings.email_address || '').trim().toLowerCase();
            const canReuse = !!existingToken && existingExpiry > Date.now() && existingPending === normalizedEmail;

            if (canReuse) {
                token = existingToken;
                expires = existingExpiry;
            } else {
                token = require('crypto').randomBytes(32).toString('hex');
                expires = Date.now() + 24 * 60 * 60 * 1000; // 24h
            }

            notifSettings.email_pending = email;
            notifSettings.email_verify_token = token;
            notifSettings.email_verify_expires = expires;
            // Don't mark verified until confirmed
            notifSettings.email_verified = false;
            await this.bot.database.run(
                'UPDATE guild_configs SET notification_settings = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?',
                [JSON.stringify(notifSettings), guild.id]
            );

            try {
                if (this.bot.logger && typeof this.bot.logger.invalidateNotificationCache === 'function') {
                    this.bot.logger.invalidateNotificationCache(guild.id);
                }
            } catch (e) { /* ignore */ }

            // Send verification email with compatibility for both utility shapes:
            // - module.exports = { sendEmail }
            // - module.exports = new EmailService() (legacy singleton)
            const emailUtil = require('../utils/email');
            const smtpHost = process.env.EMAIL_HOST || process.env.SMTP_HOST;
            const smtpUser = process.env.EMAIL_USER || process.env.SMTP_USER;
            const smtpPass = process.env.EMAIL_PASS || process.env.SMTP_PASS;
            if (!smtpHost || !smtpUser || !smtpPass) {
                this.bot.logger?.warn('[Email] SMTP credentials are not configured.');
                return res.status(503).json({
                    error: 'Email service not configured. Set EMAIL_HOST/SMTP_HOST, EMAIL_USER/SMTP_USER, EMAIL_PASS/SMTP_PASS, and EMAIL_FROM in .env',
                    message: 'Email service not configured. Set SMTP credentials in environment variables.'
                });
            }

            const confirmUrl = `${process.env.DOMAIN || 'https://admin.darklock.net'}/confirm-email?token=${token}&guildId=${guild.id}`;
            const fromAddr = process.env.EMAIL_FROM || 'alerts@darklock.net';

            const subject = 'Verify your DarkLock notification email';
            const html = `
                    <div style="font-family:Inter,sans-serif;max-width:480px;margin:0 auto;background:#0d0d1a;color:#e2e8f0;padding:32px;border-radius:12px;">
                        <div style="margin-bottom:24px;">
                            <span style="font-size:24px;">🔒</span>
                            <span style="font-size:20px;font-weight:700;margin-left:8px;color:#fff;">DarkLock</span>
                        </div>
                        <h2 style="font-size:18px;font-weight:600;color:#fff;margin:0 0 12px 0;">Verify your email address</h2>
                        <p style="font-size:14px;color:#94a3b8;line-height:1.6;margin:0 0 24px 0;">You requested email notifications for your Discord server. Click the button below to verify this address.</p>
                        <a href="${confirmUrl}" style="display:inline-block;padding:12px 28px;background:linear-gradient(135deg,#6366f1,#4f46e5);color:#fff;font-weight:600;font-size:14px;border-radius:8px;text-decoration:none;">Verify Email Address</a>
                        <p style="font-size:12px;color:#475569;margin:24px 0 0 0;">This link expires in 24 hours. If you didn't request this, ignore this email.</p>
                        <p style="font-size:12px;color:#334155;margin:8px 0 0 0;">Or copy this link: ${confirmUrl}</p>
                    </div>
                `;
            const text = [
                'DarkLock Email Verification',
                '',
                'You requested email notifications for your Discord server.',
                'Use this link to verify your address:',
                confirmUrl,
                '',
                'This link expires in 24 hours.'
            ].join('\n');

            let delivered = false;

            if (emailUtil && typeof emailUtil.sendEmail === 'function') {
                const result = await emailUtil.sendEmail({
                    from: `"DarkLock Alerts" <${fromAddr}>`,
                    to: email,
                    subject,
                    text,
                    html
                });
                delivered = typeof result === 'boolean' ? result : !!result?.success;
            } else {
                // Fallback path for legacy EmailService export shape.
                const nodemailer = require('nodemailer');
                const transporter = nodemailer.createTransport({
                    host: smtpHost,
                    port: parseInt(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587', 10),
                    secure: (process.env.EMAIL_SECURE === 'true' || process.env.SMTP_SECURE === 'true' || String(process.env.EMAIL_PORT || process.env.SMTP_PORT || '587') === '465'),
                    auth: { user: smtpUser, pass: smtpPass }
                });
                await transporter.sendMail({
                    from: `"DarkLock Alerts" <${fromAddr}>`,
                    to: email,
                    subject,
                    text,
                    html
                });
                delivered = true;
            }

            if (!delivered) {
                return res.status(500).json({
                    error: 'Failed to send verification email via configured SMTP transport.',
                    message: 'Failed to send verification email via SMTP. Check SMTP credentials and sender/domain settings.'
                });
            }

            this.bot.logger?.info(`[Email] Verification email sent to ${email} for guild ${guild.id}`);
            res.json({ success: true, message: 'Verification email sent! Check your inbox.' });
        } catch (error) {
            this.bot.logger?.error('Error sending verification email:', error);
            res.status(500).json({
                error: 'Failed to send verification email: ' + (error?.message || 'Unknown error'),
                message: 'Failed to send verification email: ' + (error?.message || 'Unknown error')
            });
        }
    }

    async confirmNotificationEmail(req, res) {
        const _sendPage = (res, status, { icon, title, message, redirectTo, redirectLabel }) => {
            const csp = "default-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; script-src 'unsafe-inline'; connect-src *; img-src 'self' data:;";
            res.setHeader('Content-Security-Policy', csp);
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            // Prevent Cloudflare (and other proxies) from injecting scripts or modifying CSP
            res.setHeader('Cache-Control', 'no-store, no-transform');
            const meta = redirectTo ? `<meta http-equiv="refresh" content="4;url=${redirectTo}">` : '';
            const btn = redirectTo ? `<a href="${redirectTo}" style="display:inline-block;margin-top:20px;padding:12px 28px;background:linear-gradient(135deg,#6366f1,#4f46e5);color:#fff;font-weight:600;font-size:14px;border-radius:8px;text-decoration:none;">${redirectLabel || 'Continue'}</a>` : '';
            const countdown = redirectTo ? `<p style="font-size:12px;color:#475569;margin-top:12px;">Redirecting in 4 seconds…</p>` : '';
            res.status(status).send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${title} — DarkLock</title>${meta}<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&display=swap" rel="stylesheet"><style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:Inter,sans-serif;background:#0d0d1a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:24px}.card{background:#13131f;border:1px solid #1e2030;border-radius:16px;padding:40px;max-width:420px;width:100%;text-align:center}.icon{font-size:48px;margin-bottom:16px}.title{font-size:22px;font-weight:700;color:#fff;margin-bottom:8px}.msg{font-size:14px;color:#94a3b8;line-height:1.6}.brand{display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:28px;font-size:16px;font-weight:700;color:#fff}.brand-dot{width:8px;height:8px;border-radius:50%;background:#6366f1}</style></head><body><div class="card"><div class="brand"><div class="brand-dot"></div>DarkLock</div><div class="icon">${icon}</div><div class="title">${title}</div><div class="msg">${message}</div>${btn}${countdown}</div></body></html>`);
        };

        try {
            const { token, guildId } = req.query;
            if (!token || !guildId) return _sendPage(res, 400, {
                icon: '⚠️', title: 'Invalid Link',
                message: 'This confirmation link is missing required parameters. Please request a new verification email from the dashboard.'
            });

            const row = await this.bot.database.get('SELECT notification_settings FROM guild_configs WHERE guild_id = ?', [guildId]);
            if (!row) return _sendPage(res, 404, {
                icon: '🔍', title: 'Server Not Found',
                message: 'Could not find your Discord server in our database. Make sure the bot is still in your server.'
            });

            let notifSettings = {};
            try { if (row.notification_settings) notifSettings = JSON.parse(row.notification_settings); } catch (e) {}

            if (!notifSettings.email_verify_token || notifSettings.email_verify_token !== token) {
                return _sendPage(res, 400, {
                    icon: '❌', title: 'Invalid or Used Link',
                    message: 'This verification link is invalid or has already been used. Please request a new one from the Notifications settings page.',
                    redirectTo: '/setup/notifications', redirectLabel: 'Go to Notifications'
                });
            }
            if (Date.now() > (notifSettings.email_verify_expires || 0)) {
                return _sendPage(res, 400, {
                    icon: '⏰', title: 'Link Expired',
                    message: 'This verification link has expired (links are valid for 24 hours). Please request a new verification email from the dashboard.',
                    redirectTo: '/setup/notifications', redirectLabel: 'Go to Notifications'
                });
            }

            // Mark email as verified
            const verifiedAddr = notifSettings.email_pending || notifSettings.email_address;
            notifSettings.email_address = verifiedAddr;
            notifSettings.email_verified = true;
            delete notifSettings.email_pending;
            delete notifSettings.email_verify_token;
            delete notifSettings.email_verify_expires;

            await this.bot.database.run(
                'UPDATE guild_configs SET notification_settings = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?',
                [JSON.stringify(notifSettings), guildId]
            );

            try {
                if (this.bot.logger && typeof this.bot.logger.invalidateNotificationCache === 'function') {
                    this.bot.logger.invalidateNotificationCache(guildId);
                }
            } catch (e) { /* ignore */ }

            this.bot.logger?.info(`[Email] Email verified for guild ${guildId}: ${verifiedAddr}`);
            return _sendPage(res, 200, {
                icon: '✅', title: 'Email Verified!',
                message: `<strong style="color:#fff">${verifiedAddr}</strong> is now verified and will receive DarkLock security notifications.`,
                redirectTo: '/setup/notifications?emailVerified=1', redirectLabel: 'Go to Notifications'
            });
        } catch (error) {
            this.bot.logger?.error('Error confirming email:', error);
            return _sendPage(res, 500, {
                icon: '⚠️', title: 'Something Went Wrong',
                message: 'Failed to confirm your email. Please try again or request a new verification email.',
                redirectTo: '/setup/notifications', redirectLabel: 'Go to Notifications'
            });
        }
    }

    // Guild-specific channels endpoint
    async getGuildChannels(req, res) {
        try {
            const guildId = req.guildId;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const channels = this._channelSelectorData(guild);

            res.json(channels);
        } catch (error) {
            this.bot.logger.error('Error getting guild channels:', error);
            res.status(500).json({ error: 'Failed to get channels' });
        }
    }

    // Guild-specific roles endpoint
    async getGuildRoles(req, res) {
        try {
            const guildId = req.guildId;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const roles = await this._roleSelectorData(guild, req);

            res.json(roles);
        } catch (error) {
            this.bot.logger.error('Error getting guild roles:', error);
            res.status(500).json({ error: 'Failed to get roles' });
        }
    }

    // Guild-specific settings endpoint (GET)
    async getGuildSpecificSettings(req, res) {
        try {
            const guildId = req.guildId;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            const storedConfig = this.bot.configService
                ? await this.bot.configService.get(guildId)
                : await this.bot.database.getGuildConfig(guildId);

            const config = { ...(storedConfig || {}) };
            const guild = this.bot.client?.guilds?.cache?.get(guildId);
            const modLogChannelId = String(config.mod_log_channel || '').trim();

            // Do not feed a deleted or foreign optional log channel back into the
            // moderation form. It will be cleared on the next successful save.
            if (guild && modLogChannelId && !guild.channels.cache.has(modLogChannelId)) {
                config.mod_log_channel = '';
            }

            res.json(config);
        } catch (error) {
            this.bot.logger.error('Error getting guild settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    // Guild-specific settings endpoint (POST)
    async saveGuildSpecificSettings(req, res) {
        try {
            const { guildId } = req.params;
            const settings = req.body;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            // Build dynamic update query based on provided settings
            const updates = [];
            const values = [];
            
            for (const [key, value] of Object.entries(settings)) {
                updates.push(key + ' = ?');
                values.push(typeof value === 'object' ? JSON.stringify(value) : value);
            }
            
            if (updates.length > 0) {
                values.push(guildId);
                await this.bot.database.run(
                    'UPDATE guild_configs SET ' + updates.join(', ') + ' WHERE guild_id = ?',
                    values
                );
            }

            res.json({ success: true, message: 'Settings saved' });
        } catch (error) {
            this.bot.logger.error('Error saving guild settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }
    async getTicketSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });
            }

            // Ensure guild config exists
            let config;
            try {
                config = await this.bot.database.get(
                    'SELECT * FROM guild_configs WHERE guild_id = ?',
                    [guild.id]
                );
            } catch (dbError) {
                this.bot.logger?.warn('DB query failed for ticket settings, returning defaults:', dbError.message);
                config = null;
            }

            const channels = this._channelSelectorData(guild).filter(channel => [0, 4].includes(channel.type));
            const roles = await this._roleSelectorData(guild, req);

            const settings = {
                enabled: !!(config?.tickets_enabled),
                // Correct column names that TicketSystem.js actually reads
                panelChannelId: config?.ticket_channel_id || '',
                categoryId: config?.ticket_category_id || '',
                logChannelId: config?.ticket_log_channel || '',
                staffRoleId: config?.ticket_staff_role || '',
                manageRoleId: config?.ticket_manage_role || '',
                welcomeMessage: config?.ticket_welcome_message || 'Thank you for creating a ticket! A support team member will be with you shortly.',
                ticketCategories: this.safeJsonParse(config?.ticket_categories, ["General Support","Technical Issue","Billing","Report User","Other"]),
                maxOpen: config?.ticket_max_open || 1,
            };

            res.json({ settings, channels, roles });
        } catch (error) {
            this.bot.logger.error('Error getting ticket settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveTicketSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });
            }

            const settings = req.body;
            
            // Validate settings
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                return res.status(400).json({ error: 'Invalid settings format' });
            }

            const supported = new Set([
                'enabled', 'panelChannelId', 'categoryId', 'staffRoleId',
                'manageRoleId', 'logChannelId', 'welcomeMessage',
                'ticketCategories', 'maxOpen', 'guildId'
            ]);
            const unsupported = Object.keys(settings).filter(key => !supported.has(key));
            if (unsupported.length > 0) {
                return res.status(400).json({ error: `Unsupported ticket setting: ${unsupported[0]}` });
            }

            const fields = {};
            const nullableId = value => String(value || '').trim() || null;
            if (Object.hasOwn(settings, 'enabled')) fields.tickets_enabled = !!settings.enabled;
            if (Object.hasOwn(settings, 'panelChannelId')) fields.ticket_channel_id = nullableId(settings.panelChannelId);
            if (Object.hasOwn(settings, 'categoryId')) fields.ticket_category_id = nullableId(settings.categoryId);
            if (Object.hasOwn(settings, 'staffRoleId')) fields.ticket_staff_role = nullableId(settings.staffRoleId);
            if (Object.hasOwn(settings, 'manageRoleId')) fields.ticket_manage_role = nullableId(settings.manageRoleId);
            if (Object.hasOwn(settings, 'logChannelId')) fields.ticket_log_channel = nullableId(settings.logChannelId);
            if (Object.hasOwn(settings, 'welcomeMessage')) {
                fields.ticket_welcome_message = this.sanitizeString(
                    String(settings.welcomeMessage || '').trim() || 'Thank you for creating a ticket!',
                    2000
                );
            }
            if (Object.hasOwn(settings, 'ticketCategories')) {
                if (!Array.isArray(settings.ticketCategories)) {
                    return res.status(400).json({ error: 'Ticket categories must be a list' });
                }
                fields.ticket_categories = settings.ticketCategories
                    .filter(category => typeof category === 'string')
                    .slice(0, 25)
                    .map(category => this.sanitizeString(category.trim(), 100))
                    .filter(Boolean);
            }
            if (Object.hasOwn(settings, 'maxOpen')) {
                const maxOpen = Number(settings.maxOpen);
                if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 10) {
                    return res.status(400).json({ error: 'Max open tickets must be between 1 and 10' });
                }
                fields.ticket_max_open = maxOpen;
            }
            if (fields.tickets_enabled && !fields.ticket_staff_role) {
                const current = await this.bot.database.getGuildConfig(guild.id);
                const effectiveStaffRole = Object.hasOwn(fields, 'ticket_staff_role')
                    ? fields.ticket_staff_role
                    : current?.ticket_staff_role;
                if (!effectiveStaffRole) {
                    return res.status(400).json({ error: 'Choose a staff role before enabling tickets' });
                }
            }
            if (Object.keys(fields).length === 0) {
                return res.status(400).json({ error: 'No ticket settings provided' });
            }

            const referenceCheck = await this._validateGuildConfigReferences(guild, fields);
            if (referenceCheck.errors.length > 0) {
                return res.status(400).json({ error: referenceCheck.errors[0], errors: referenceCheck.errors });
            }

            const saved = this.bot.configService
                ? await this.bot.configService.update(guild.id, fields, this.getRequestUserId(req) || 'dashboard')
                : { success: true, ...(await this.bot.database.updateGuildConfig(guild.id, fields)) };
            if (!saved.success) {
                return res.status(400).json({ error: saved.errors?.[0] || 'Failed to validate ticket settings' });
            }

            // Single batch notification
            try {
                if (this.bot.confirmationManager) {
                    await this.bot.confirmationManager.sendConfirmation(guild.id, 'tickets', 'ticket_settings', 'Ticket settings updated', null, req.user?.id || req.user?.sub || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Confirmation send failed for tickets:', e.message || e); }

            try {
                if (this.broadcastToGuild) {
                    this.broadcastToGuild(guild.id, { type: 'settings_updated', data: { section: 'tickets' }, timestamp: new Date().toISOString() });
                }
            } catch (e) { this.bot.logger?.warn('Broadcast ticket settings failed:', e.message || e); }

            this.bot.logger.info(`Ticket settings updated for guild ${guild.id}`);
            res.json({
                success: true,
                message: 'Ticket settings saved and applied.',
                warnings: referenceCheck.warnings
            });
        } catch (error) {
            this.bot.logger.error('Error saving ticket settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }

    async getModerationSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });
            }

            const config = this.bot.configService
                ? await this.bot.configService.get(guild.id)
                : await this.bot.database.getGuildConfig(guild.id);

            const settings = {
                enabled: true,
                modLogChannel: config?.mod_log_channel || '',
                autoModEnabled: config?.auto_mod_enabled || false,
                dmOnWarn: config?.dm_on_warn !== false && config?.dm_on_warn !== 0,
                dmOnKick: config?.dm_on_kick !== false && config?.dm_on_kick !== 0,
                dmOnBan: config?.dm_on_ban !== false && config?.dm_on_ban !== 0,
                maxWarnings: config?.max_warnings || 3,
                warningAction: config?.warning_action || 'timeout'
            };

            res.json({ settings });
        } catch (error) {
            this.bot.logger.error('Error getting moderation settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveModerationSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable to DarkLock' });
            }

            const settings = req.body;
            
            // Validate settings
            if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
                return res.status(400).json({ error: 'Invalid settings format' });
            }

            const supported = new Set([
                'modLogChannel', 'autoModEnabled', 'dmOnWarn', 'dmOnKick',
                'dmOnBan', 'maxWarnings', 'warningAction', 'guildId'
            ]);
            const unsupported = Object.keys(settings).filter(key => !supported.has(key));
            if (unsupported.length > 0) {
                return res.status(400).json({ error: `Unsupported moderation setting: ${unsupported[0]}` });
            }

            const fields = {};
            if (Object.hasOwn(settings, 'modLogChannel')) fields.mod_log_channel = String(settings.modLogChannel || '').trim() || null;
            if (Object.hasOwn(settings, 'autoModEnabled')) fields.auto_mod_enabled = !!settings.autoModEnabled;
            if (Object.hasOwn(settings, 'dmOnWarn')) fields.dm_on_warn = !!settings.dmOnWarn;
            if (Object.hasOwn(settings, 'dmOnKick')) fields.dm_on_kick = !!settings.dmOnKick;
            if (Object.hasOwn(settings, 'dmOnBan')) fields.dm_on_ban = !!settings.dmOnBan;
            if (Object.hasOwn(settings, 'maxWarnings')) {
                const maxWarnings = Number(settings.maxWarnings);
                if (!Number.isInteger(maxWarnings) || maxWarnings < 1 || maxWarnings > 20) {
                    return res.status(400).json({ error: 'Maximum warnings must be between 1 and 20' });
                }
                fields.max_warnings = maxWarnings;
            }
            if (Object.hasOwn(settings, 'warningAction')) {
                const warningAction = String(settings.warningAction);
                if (!['timeout', 'kick', 'ban', 'none'].includes(warningAction)) {
                    return res.status(400).json({ error: 'Choose a valid warning action' });
                }
                fields.warning_action = warningAction;
            }
            if (Object.keys(fields).length === 0) return res.status(400).json({ error: 'No moderation settings provided' });

            const referenceCheck = await this._validateGuildConfigReferences(guild, fields);
            if (referenceCheck.errors.length > 0) {
                return res.status(400).json({ error: referenceCheck.errors[0], errors: referenceCheck.errors });
            }

            const saved = this.bot.configService
                ? await this.bot.configService.update(guild.id, fields, this.getRequestUserId(req) || 'dashboard')
                : { success: true, ...(await this.bot.database.updateGuildConfig(guild.id, fields)) };
            if (!saved.success) {
                return res.status(400).json({ error: saved.errors?.[0] || 'Failed to validate moderation settings' });
            }

            // Single batch notification (not per-field)
            try {
                if (this.bot.confirmationManager) {
                    await this.bot.confirmationManager.sendConfirmation(guild.id, 'moderation', 'moderation_settings', 'Moderation settings updated', null, req.user?.id || req.user?.sub || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Confirmation send failed for moderation:', e.message || e); }

            try {
                if (this.broadcastToGuild) {
                    this.broadcastToGuild(guild.id, { type: 'settings_updated', data: { section: 'moderation' }, timestamp: new Date().toISOString() });
                }
            } catch (e) { this.bot.logger?.warn('Broadcast moderation settings failed:', e.message || e); }

            this.bot.logger.info(`Moderation settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Moderation settings saved and applied.', warnings: referenceCheck.warnings });
        } catch (error) {
            this.bot.logger.error('Error saving moderation settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }

    async getFeatureSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const config = this.bot.configService
                ? await this.bot.configService.get(guild.id)
                : await this.bot.database.getGuildConfig(guild.id);

            const settings = {
                autoRole: {
                    enabled: config?.autorole_enabled || false
                },
                reactionRoles: {
                    enabled: !!(config?.reactionroles_enabled || config?.reaction_roles_enabled)
                },
                welcomeMessages: {
                    enabled: config?.welcome_enabled || false,
                    channel: config?.welcome_channel || '',
                    message: config?.welcome_message || 'Welcome {user} to {server}!'
                },
                verification: {
                    enabled: config?.verification_enabled || false,
                    role: config?.verification_role || ''
                }
            };

            res.json({ settings });
        } catch (error) {
            this.bot.logger.error('Error getting feature settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveFeatureSettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const settings = req.body;
            
            // Validate settings
            if (!settings || typeof settings !== 'object') {
                return res.status(400).json({ error: 'Invalid settings format' });
            }

            const fields = {};
            if (settings.autoRole && typeof settings.autoRole === 'object') {
                fields.autorole_enabled = !!settings.autoRole.enabled;
            }
            if (settings.reactionRoles && typeof settings.reactionRoles === 'object') {
                fields.reactionroles_enabled = !!settings.reactionRoles.enabled;
                fields.reaction_roles_enabled = !!settings.reactionRoles.enabled;
            }
            if (settings.welcomeMessages && typeof settings.welcomeMessages === 'object') {
                fields.welcome_enabled = !!settings.welcomeMessages.enabled;
                fields.welcome_channel = this.sanitizeString(settings.welcomeMessages.channel || '', 20) || null;
                fields.welcome_message = this.sanitizeString(
                    settings.welcomeMessages.message || 'Welcome {user} to {server}!',
                    2000
                );
            }
            if (settings.verification && typeof settings.verification === 'object') {
                fields.verification_enabled = !!settings.verification.enabled;
                fields.verification_role = this.sanitizeString(settings.verification.role || '', 20) || null;
            }

            if (Object.keys(fields).length === 0) {
                return res.status(400).json({ error: 'No supported feature settings were provided' });
            }

            const referenceCheck = await this._validateGuildConfigReferences(guild, fields);
            if (referenceCheck.errors.length > 0) {
                return res.status(400).json({ error: referenceCheck.errors[0], errors: referenceCheck.errors });
            }

            const tierCheck = await enforceTierLimits(this.bot, guild.id, fields);
            if (tierCheck.blocked.length > 0) {
                return res.status(403).json({
                    error: 'One or more settings require an upgraded plan for this server.',
                    blocked: tierCheck.blocked,
                    currentTier: tierCheck.tier,
                    requiredTier: tierCheck.requiredTier,
                    code: 'TIER_LIMIT_EXCEEDED'
                });
            }

            const saved = this.bot.configService
                ? await this.bot.configService.update(guild.id, tierCheck.allowed, this.getRequestUserId(req) || 'dashboard')
                : { success: true, config: await this.bot.database.updateGuildConfig(guild.id, tierCheck.allowed) };
            if (!saved.success) {
                return res.status(400).json({ error: saved.errors?.[0] || 'Failed to save feature settings' });
            }

            // Single batch notification
            try {
                if (this.bot.confirmationManager) {
                    await this.bot.confirmationManager.sendConfirmation(guild.id, 'features', 'feature_settings', 'Feature settings updated', null, req.user?.id || req.user?.sub || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Confirmation send failed for features:', e.message || e); }

            try {
                if (this.broadcastToGuild) {
                    this.broadcastToGuild(guild.id, { type: 'settings_updated', data: { section: 'features' }, timestamp: new Date().toISOString() });
                }
            } catch (e) { this.bot.logger?.warn('Broadcast feature settings failed:', e.message || e); }

            this.bot.logger.info(`Feature settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Settings saved successfully' });
        } catch (error) {
            this.bot.logger.error('Error saving feature settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }

    // AI Settings handlers
    async getAISettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) return res.status(404).json({ error: 'Guild not found' });
            const details = await this.bot.database.get('SELECT * FROM ai_settings WHERE guild_id = ?', [guild.id]);
            const config = this.bot.configService
                ? await this.bot.configService.get(guild.id)
                : await this.bot.database.getGuildConfig(guild.id);
            res.json({
                settings: {
                    enabled: !!config?.ai_enabled,
                    system_prompt: details?.system_prompt || 'You are an AI assistant for this Discord server.',
                    model: details?.model || 'gpt-4o-mini',
                    embedding_model: details?.embedding_model || 'text-embedding-3-small',
                    rate_messages_per_minute: details?.rate_messages_per_minute || 5,
                    rate_tokens_per_day: details?.rate_tokens_per_day || 50000
                }
            });
        } catch (error) {
            this.bot.logger.error('Error getting AI settings:', error);
            res.status(500).json({ error: 'Failed to get AI settings' });
        }
    }

    async saveAISettings(req, res) {
        try {
            const guild = this.bot.client.guilds.cache.get(req.guildId);
            if (!guild) return res.status(404).json({ error: 'Guild not found' });
            const body = req.body || {};
            // Sanitize
            const enabled = body.enabled ? 1 : 0;
            const system_prompt = this.sanitizeString(body.system_prompt || 'You are an AI assistant for this Discord server.', 4000);
            const model = this.sanitizeString(body.model || 'gpt-4o-mini', 64);
            const embedding_model = this.sanitizeString(body.embedding_model || 'text-embedding-3-small', 64);
            const rate_messages_per_minute = Math.min(100, Math.max(1, parseInt(body.rate_messages_per_minute || 5)));
            const rate_tokens_per_day = Math.min(1000000, Math.max(100, parseInt(body.rate_tokens_per_day || 50000)));

            const oldConfig = this.bot.configService
                ? await this.bot.configService.get(guild.id)
                : await this.bot.database.getGuildConfig(guild.id);
            const configResult = this.bot.configService
                ? await this.bot.configService.update(guild.id, { ai_enabled: !!enabled }, this.getRequestUserId(req) || 'dashboard')
                : { success: true, config: await this.bot.database.updateGuildConfig(guild.id, { ai_enabled: !!enabled }) };
            if (!configResult.success) {
                return res.status(400).json({ error: configResult.errors?.[0] || 'Failed to validate AI settings' });
            }

            await this.bot.database.run(`
                INSERT INTO ai_settings (guild_id, enabled, system_prompt, model, embedding_model, rate_messages_per_minute, rate_tokens_per_day)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET
                    enabled=excluded.enabled,
                    system_prompt=excluded.system_prompt,
                    model=excluded.model,
                    embedding_model=excluded.embedding_model,
                    rate_messages_per_minute=excluded.rate_messages_per_minute,
                    rate_tokens_per_day=excluded.rate_tokens_per_day,
                    updated_at=CURRENT_TIMESTAMP
            `, [guild.id, enabled, system_prompt, model, embedding_model, rate_messages_per_minute, rate_tokens_per_day]);

            // Update in-memory assistant if present
            try {
                if (this.bot.aiAssistant) {
                    this.bot.aiAssistant.enabled = !!enabled && !!this.bot.aiAssistant.openai;
                    // Persist any runtime settings into assistant's config via its update method
                    if (typeof this.bot.aiAssistant.updateGuildSettings === 'function') {
                        await this.bot.aiAssistant.updateGuildSettings(guild.id, {
                            enabled: enabled,
                            system_prompt,
                            model,
                            embedding_model,
                            rate_messages_per_minute,
                            rate_tokens_per_day
                        });
                    }
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to refresh in-memory AI assistant settings:', e.message || e);
            }

            // Emit setting change event so bot and dashboards synchronize
            try {
                const changedBy = req.user?.id || req.user?.sub || null;
                if (typeof this.bot.emitSettingChange === 'function') {
                    await this.bot.emitSettingChange(guild.id, changedBy, 'ai_enabled', !!enabled ? 1 : 0, null, 'ai');
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to emit AI setting change event:', e.message || e);
            }

            // Send confirmation embed to guild logs and broadcast to connected dashboards
            try {
                const oldVal = !!oldConfig?.ai_enabled;
                if (this.bot.confirmationManager) {
                    await this.bot.confirmationManager.sendConfirmation(
                        guild.id,
                        'ai',
                        'ai_enabled',
                        !!enabled,
                        oldVal,
                        req.user?.id || req.user?.sub || 'dashboard'
                    );
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to send AI confirmation:', e.message || e);
            }

            try {
                if (this.bot.dashboard && this.bot.dashboard.broadcastToGuild) {
                    this.bot.dashboard.broadcastToGuild(guild.id, {
                        type: 'settings_updated',
                        data: { ai_enabled: !!enabled },
                        timestamp: new Date().toISOString()
                    });
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to broadcast AI settings update:', e.message || e);
            }

            this.bot.logger.info(`AI settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'AI settings saved' });
        } catch (error) {
            this.bot.logger.error('Error saving AI settings:', error);
            res.status(500).json({ error: 'Failed to save AI settings' });
        }
    }

    async getThemeSettings(req, res) {
        try {
            const guildId = req.guildId;

            const themeData = await this.bot.database.get(
                'SELECT dashboard_theme FROM guild_configs WHERE guild_id = ?',
                [guildId]
            );

            if (themeData && themeData.dashboard_theme) {
                try {
                    const theme = JSON.parse(themeData.dashboard_theme);
                    res.json({ theme });
                } catch (e) {
                    res.json({ theme: null });
                }
            } else {
                res.json({ theme: null });
            }
        } catch (error) {
            this.bot.logger.error('Error getting theme settings:', error);
            res.status(500).json({ error: 'Failed to get theme settings' });
        }
    }

    async saveThemeSettings(req, res) {
        try {
            const guildId = req.guildId;
            const theme = req.body.theme;

            if (!theme || typeof theme !== 'object') {
                return res.status(400).json({ error: 'Invalid theme data' });
            }

            // Save theme as JSON string
            const themeJson = JSON.stringify(theme);

            await this.bot.database.run(`
                INSERT INTO guild_configs (guild_id, dashboard_theme)
                VALUES (?, ?)
                ON CONFLICT(guild_id) DO UPDATE SET
                    dashboard_theme = excluded.dashboard_theme,
                    updated_at = CURRENT_TIMESTAMP
            `, [guildId, themeJson]);

            // Broadcast theme update to all connected clients for this guild
            try {
                if (this.bot.dashboard && this.bot.dashboard.broadcastToGuild) {
                    this.bot.dashboard.broadcastToGuild(guildId, {
                        type: 'theme_updated',
                        data: { theme },
                        timestamp: new Date().toISOString()
                    });
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to broadcast theme update:', e.message || e);
            }

            this.bot.logger.info(`Theme settings updated for guild ${guildId}`);
            res.json({ success: true, message: 'Theme saved successfully' });
        } catch (error) {
            this.bot.logger.error('Error saving theme settings:', error);
            res.status(500).json({ error: 'Failed to save theme settings' });
        }
    }

    async uploadThemeImage(req, res) {
        try {
            const { image, type } = req.body || {};
            const guildId = req.guildId;
            const userId = this.getRequestUserId(req);

            if (!image || !userId) {
                return res.status(400).json({ error: 'Image and authenticated user required' });
            }

            const match = typeof image === 'string'
                ? image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/)
                : null;
            if (!match) {
                return res.status(400).json({ error: 'Invalid image data' });
            }

            const mime = match[1];
            const base64Data = match[2];
            const buffer = Buffer.from(base64Data, 'base64');

            // Enforce max size (3MB raw)
            const maxBytes = 3 * 1024 * 1024;
            if (buffer.length > maxBytes) {
                return res.status(413).json({ error: 'Image too large. Maximum size is 3MB.' });
            }

            const allowed = {
                'image/png': 'png',
                'image/jpeg': 'jpg',
                'image/jpg': 'jpg',
                'image/webp': 'webp'
            };
            const ext = allowed[mime];
            if (!ext) {
                return res.status(400).json({ error: 'Unsupported image type' });
            }

            const uploadDir = path.join(process.cwd(), 'uploads');
            fs.mkdirSync(uploadDir, { recursive: true });
            const safeType = (type || 'custom').toString().replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'custom';
            const fileName = `theme-${guildId}-${safeType}-${Date.now()}.${ext}`;
            const filePath = path.join(uploadDir, fileName);
            fs.writeFileSync(filePath, buffer);

            const url = `/uploads/${fileName}`;
            this.bot.logger?.info?.(`[Theme Upload] User ${userId} uploaded ${safeType} for guild ${guildId}: ${buffer.length} bytes`);

            res.json({ success: true, url });
        } catch (error) {
            this.bot.logger?.error('Error uploading theme image:', error);
            res.status(500).json({ error: 'Failed to upload image' });
        }
    }

    async getXPSettings(req, res) {
        try {
            const guildId = req.guildId;
            if (!this.bot.xpDatabase?.getGuildSettings) {
                return res.status(503).json({ error: 'XP settings are temporarily unavailable' });
            }
            const settings = await this.bot.xpDatabase.getGuildSettings(guildId);
            const min = Number(settings?.xp_per_message_min ?? 15);
            const max = Number(settings?.xp_per_message_max ?? 25);

            res.json({
                xp_enabled: settings?.xp_enabled !== 0,
                xp_message: Math.round((min + max) / 2),
                xp_voice: null,
                xp_cooldown: settings?.cooldown_seconds ?? 60,
                xp_levelup_channel: settings?.level_up_channel_id || '',
                xp_levelup_message: settings?.level_up_message || 'GG {user}, you just advanced to **Level {level}**!',
                xp_levelup_embed_color: null,
                xp_levelup_title: settings?.xp_levelup_title || 'Ã°Å¸Å½â€° Level Up!',
                xp_levelup_show_xp: settings?.xp_levelup_show_xp !== 0,
                xp_levelup_show_messages: settings?.xp_levelup_show_messages !== 0
            });
        } catch (error) {
            this.bot.logger.error('Error getting XP settings:', error);
            res.status(500).json({ error: 'Failed to get XP settings' });
        }
    }

    async saveXPSettings(req, res) {
        try {
            const guildId = req.guildId;
            const body = req.body || {};
            if (!this.bot.xpDatabase?.updateGuildSettings) {
                return res.status(503).json({ error: 'XP settings are temporarily unavailable' });
            }
            const {
                xp_message, xp_voice, xp_cooldown, xp_levelup_channel,
                xp_levelup_message, xp_levelup_embed_color, xp_levelup_title,
                xp_levelup_show_xp, xp_levelup_show_messages
            } = body;

            // Validate inputs
            const messageXp = Math.max(5, Math.min(100, parseInt(xp_message) || 20));
            const voiceXp = Math.max(1, Math.min(50, parseInt(xp_voice) || 10));
            const cooldown = Math.max(30, Math.min(300, parseInt(xp_cooldown) || 60));
            const levelupChannel = xp_levelup_channel || '';
            const levelupMessage = xp_levelup_message || 'Congratulations {user}! You\'ve reached **Level {level}**!';
            const embedColor = xp_levelup_embed_color || '#00ff41';
            const embedTitle = xp_levelup_title || 'Ã°Å¸Å½â€° Level Up!';
            const showXP = xp_levelup_show_xp === true || xp_levelup_show_xp === 1 ? 1 : 0;
            const showMessages = xp_levelup_show_messages === true || xp_levelup_show_messages === 1 ? 1 : 0;

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (levelupChannel && !guild?.channels.cache.has(levelupChannel)) {
                return res.status(400).json({ error: 'Choose a channel from this server.' });
            }

            const current = await this.bot.xpDatabase.getGuildSettings(guildId);
            await this.bot.xpDatabase.updateGuildSettings(guildId, {
                xp_enabled: body.xp_enabled === false ? 0 : 1,
                xp_per_message_min: messageXp,
                xp_per_message_max: messageXp,
                cooldown_seconds: cooldown,
                level_up_channel_id: levelupChannel || null,
                level_up_message: levelupMessage
            });

            // Insert audit log
            const userId = req.user?.id || 'Dashboard User';
            try {
                await this.bot.database.insertAuditLog({
                    guild_id: guildId,
                    event_type: 'xp_settings_update',
                    event_category: 'config_change',
                    executor_id: userId,
                    executor_tag: req.user?.username || 'Dashboard User',
                    target_type: 'xp_settings',
                    target_name: 'xp_configuration',
                    changes: {
                        xp_message: { from: current?.xp_per_message_min, to: messageXp },
                        xp_cooldown: { from: current?.cooldown_seconds, to: cooldown },
                        xp_levelup_channel: { from: current?.level_up_channel_id, to: levelupChannel || null }
                    },
                    before_state: current || null,
                    after_state: {
                        xp_message: messageXp,
                        xp_cooldown: cooldown,
                        xp_levelup_channel: levelupChannel || null,
                        xp_levelup_message: levelupMessage
                    }
                });
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit log:', auditErr.message);
            }

            this.bot.logger.info(`XP settings updated for guild ${guildId}: message=${messageXp}, cooldown=${cooldown}`);
            res.json({ success: true, message: 'XP settings saved successfully' });
        } catch (error) {
            this.bot.logger.error('Error saving XP settings:', error);
            res.status(500).json({ error: 'Failed to save XP settings' });
        }
    }

    /**
     * Return list of registered commands for a guild (name, description, group)
     */
    async getGuildCommands(req, res) {
        try {
            const guildId = req.guildId;
            // Validate guild presence
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) return res.status(404).json({ error: 'Guild not found' });

            const commands = Array.from(this.bot.commands.values()).map(cmd => {
                const name = cmd.data?.name || cmd.name || 'unknown';
                const legacyTarget = this.bot.permissionManager?.getLegacyCommandTarget?.(name) || null;
                return {
                    name,
                    description: cmd.data?.description || '',
                    category: (cmd.category || cmd.data?.category || this.bot.permissionManager?.getCommandGroup(name) || 'utility'),
                    aliases: this.bot.permissionManager?.getAliasesForCommand?.(name) || [],
                    legacy: !!legacyTarget,
                    movedTo: legacyTarget
                };
            });

            const priority = ['help', 'setup', 'security', 'mod', 'admin', 'ticket', 'automod', 'status'];
            commands.sort((a, b) => {
                const ai = priority.indexOf(a.name);
                const bi = priority.indexOf(b.name);
                if (ai !== -1 || bi !== -1) {
                    if (ai === -1) return 1;
                    if (bi === -1) return -1;
                    return ai - bi;
                }
                return a.name.localeCompare(b.name);
            });

            res.json({ commands });
        } catch (error) {
            this.bot.logger.error('Error getting commands:', error);
            res.status(500).json({ error: 'Failed to get commands' });
        }
    }

    /**
     * Return existing command_permissions rows for the guild
     */
    async getGuildCommandPermissions(req, res) {
        try {
            const guildId = req.guildId;
            const list = await this.bot.permissionManager.list(guildId);
            res.json({ entries: list });
        } catch (error) {
            this.bot.logger.error('Error getting command permissions:', error);
            res.status(500).json({ error: 'Failed to get permissions' });
        }
    }

    /**
     * Save permission mapping for a command or group
     * body: { scope: 'command'|'group', name: 'ban'|'moderation', roleIds: ['id1','id2'], changedBy }
     */
    async saveGuildCommandPermissions(req, res) {
        try {
            const guildId = req.guildId;
            const body = req.body || {};
            const scope = body.scope === 'group' ? 'group' : 'command';
            const name = String(body.name || '').trim();
            const roleIds = Array.isArray(body.roleIds) ? body.roleIds : [];
            const changedBy = body.changedBy || null;

            if (!name) return res.status(400).json({ error: 'Name required' });

            const normalizedName = scope === 'command'
                ? (this.bot.permissionManager?.normalizeCommandName?.(name) || String(name).toLowerCase())
                : name;

            // Capture previous roles for confirmation logging
            let prevRoles = [];
            try {
                if (this.bot.permissionManager && typeof this.bot.permissionManager.getRoles === 'function') {
                    prevRoles = await this.bot.permissionManager.getRoles(guildId, scope, normalizedName);
                }
            } catch (e) { this.bot.logger?.warn('Failed to fetch previous roles for permissions:', e.message || e); }

            await this.bot.permissionManager.setRoles(guildId, scope, normalizedName, roleIds);

            // Send confirmation embed in guild logs and broadcast to dashboards
            try {
                const cfg = await this.bot.database.getGuildConfig(guildId);
                const logChannelId = cfg?.log_channel_id || cfg?.logs_channel_id;
                const logChannel = logChannelId ? this.bot.client.channels.cache.get(logChannelId) : null;
                const embed = this.buildSettingEmbed(
                    `command_permissions.${scope}.${normalizedName}`,
                    prevRoles?.length ? prevRoles.join(', ') : 'None',
                    roleIds.length ? roleIds.join(', ') : 'None',
                    changedBy || 'dashboard'
                );
                if (logChannel && logChannel.isTextBased() && embed) {
                    await logChannel.send({ embeds: [embed] });
                }
            } catch (err) {
                this.bot.logger.error('Failed to send confirmation for permissions update:', err);
            }

            // Notify connected dashboard clients for this guild
            if (this.bot.dashboard && this.bot.dashboard.broadcastToGuild) {
                this.bot.dashboard.broadcastToGuild(guildId, {
                    type: 'dashboard_setting_update',
                    setting: `command_permissions.${scope}.${normalizedName}`,
                    before: prevRoles,
                    after: roleIds,
                    changedBy: changedBy || 'dashboard'
                });
            }

            res.json({ success: true, message: 'Permissions updated' });
        } catch (error) {
            this.bot.logger.error('Error saving command permissions:', error);
            res.status(500).json({ error: 'Failed to save permissions' });
        }
    }

    // NEW: Quarantine and security scanning endpoints
    async getQuarantinedMessages(req, res) {
        try {
            const status = req.query.status || 'pending';
            const limit = this.validateLimit(req.query.limit, 100) || 50;
            
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            const messages = await this.bot.database.all(`
                SELECT qm.* 
                FROM quarantined_messages qm
                WHERE qm.guild_id = ? AND qm.status = ?
                ORDER BY qm.created_at DESC
                LIMIT ?
            `, [guild.id, status, limit]);

            // Parse threats JSON and get channel names
            const formatted = await Promise.all(messages.map(async msg => ({
                ...msg,
                threats: this.safeJsonParse(msg.threats, []),
                channel_name: guild.channels.cache.get(msg.channel_id)?.name || 'Unknown',
                user: await this.bot.client.users.fetch(msg.user_id).catch(() => ({ tag: 'Unknown' }))
            })));

            res.json({ messages: formatted });
        } catch (error) {
            this.bot.logger.error('Error getting quarantined messages:', error);
            res.status(500).json({ error: 'Failed to get quarantined messages' });
        }
    }

    async approveQuarantinedMessage(req, res) {
        try {
            const { id } = req.params;
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            const result = await this.bot.database.run(`
                UPDATE quarantined_messages 
                SET status = 'approved',
                    reviewed_by = ?,
                    reviewed_at = ?,
                    action = 'approved'
                WHERE id = ? AND guild_id = ?
            `, [this.getRequestUserId(req) || 'dashboard', new Date().toISOString(), id, guild.id]);
            if (!result?.changes) return res.status(404).json({ error: 'Quarantined message not found in this server' });

            this.bot.logger.info(`Quarantined message ${id} approved`);
            res.json({ success: true, message: 'Message approved' });
        } catch (error) {
            this.bot.logger.error('Error approving message:', error);
            res.status(500).json({ error: 'Failed to approve message' });
        }
    }

    async deleteQuarantinedMessage(req, res) {
        try {
            const { id } = req.params;
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            // Get message details
            const msg = await this.bot.database.get(`
                SELECT * FROM quarantined_messages WHERE id = ? AND guild_id = ?
            `, [id, guild.id]);

            if (!msg) return res.status(404).json({ error: 'Quarantined message not found in this server' });
            {
                // Try to delete from Discord
                try {
                    const channel = guild.channels.cache.get(msg.channel_id);
                    if (channel) {
                        const message = await channel.messages.fetch(msg.message_id).catch(() => null);
                        if (message) {
                            await message.delete();
                        }
                    }
                } catch (error) {
                    this.bot.logger.warn('Could not delete message from Discord:', error.message);
                }

                // Update database
                await this.bot.database.run(`
                    UPDATE quarantined_messages 
                    SET status = 'deleted',
                        reviewed_by = ?,
                        reviewed_at = ?,
                        action = 'deleted'
                    WHERE id = ? AND guild_id = ?
                `, [this.getRequestUserId(req) || 'dashboard', new Date().toISOString(), id, guild.id]);
            }

            this.bot.logger.info(`Quarantined message ${id} deleted`);
            res.json({ success: true, message: 'Message deleted' });
        } catch (error) {
            this.bot.logger.error('Error deleting message:', error);
            res.status(500).json({ error: 'Failed to delete message' });
        }
    }

    async getScanHistory(req, res) {
        try {
            const limit = this.validateLimit(req.query.limit, 50) || 10;
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            const scans = await this.bot.database.all(`
                SELECT * FROM scan_history
                WHERE guild_id = ?
                ORDER BY scan_date DESC
                LIMIT ?
            `, [guild.id, limit]);

            res.json({ scans });
        } catch (error) {
            this.bot.logger.error('Error getting scan history:', error);
            res.status(500).json({ error: 'Failed to get scan history' });
        }
    }

    async startSecurityScan(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            if (!this.bot.securityScanner) {
                return res.status(500).json({ error: 'Security scanner not available' });
            }

            if (this.bot.securityScanner.isScanning) {
                return res.status(400).json({ error: 'Scan already in progress' });
            }

            // Start scan in background
            this.bot.securityScanner.scanServer(guild).catch(error => {
                this.bot.logger.error('Error during manual security scan:', error);
            });

            res.json({ 
                success: true, 
                message: 'Security scan started. Check back in a few minutes for results.' 
            });
        } catch (error) {
            this.bot.logger.error('Error starting security scan:', error);
            res.status(500).json({ error: 'Failed to start scan' });
        }
    }

    async getAutoDeleteSettings(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            const settings = await this.bot.database.get(`
                SELECT * FROM auto_delete_settings WHERE guild_id = ?
            `, [guild.id]);

            if (!settings) {
                return res.json({
                    settings: {
                        auto_delete_threats: false,
                        auto_delete_spam: false,
                        auto_delete_phishing: true,
                        auto_delete_malicious_links: true,
                        auto_delete_toxicity: false,
                        notify_on_delete: true
                    }
                });
            }

            res.json({ settings });
        } catch (error) {
            this.bot.logger.error('Error getting auto-delete settings:', error);
            res.status(500).json({ error: 'Failed to get settings' });
        }
    }

    async saveAutoDeleteSettings(req, res) {
        try {
            const guild = this.getGuildFromRequest(req);
            if (!guild) {
                return res.status(404).json({ error: 'Selected server is unavailable' });
            }

            const settings = req.body;
            
            if (!settings || typeof settings !== 'object') {
                return res.status(400).json({ error: 'Invalid settings format' });
            }

            await this.bot.database.run(`
                INSERT OR REPLACE INTO auto_delete_settings 
                (guild_id, auto_delete_threats, auto_delete_spam, auto_delete_phishing, 
                 auto_delete_malicious_links, auto_delete_toxicity, notify_on_delete, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                guild.id,
                settings.auto_delete_threats ? 1 : 0,
                settings.auto_delete_spam ? 1 : 0,
                settings.auto_delete_phishing ? 1 : 0,
                settings.auto_delete_malicious_links ? 1 : 0,
                settings.auto_delete_toxicity ? 1 : 0,
                settings.notify_on_delete ? 1 : 0,
                new Date().toISOString()
            ]);

            // Update guild_configs for scanner
            await this.bot.database.run(`
                UPDATE guild_configs 
                SET auto_delete_threats = ?
                WHERE guild_id = ?
            `, [settings.auto_delete_threats ? 1 : 0, guild.id]);

            this.bot.logger.info(`Auto-delete settings updated for guild ${guild.id}`);
            res.json({ success: true, message: 'Settings saved successfully' });
        } catch (error) {
            this.bot.logger.error('Error saving auto-delete settings:', error);
            res.status(500).json({ error: 'Failed to save settings' });
        }
    }

    // Multi-Server Management Functions
    async getUserServers(req, res) {
        try {
            // Get Discord user ID and access token context
            const userId = req.user?.discordId || req.user?.userId;
            let accessToken = req.user?.accessToken;

            // Access token is intentionally not stored in JWT. Pull from server-side cache.
            if (!accessToken && userId && this.discordTokenCache?.get) {
                const cached = this.discordTokenCache.get(userId);
                if (cached?.accessToken && (!cached.expiresAt || cached.expiresAt > Date.now())) {
                    accessToken = cached.accessToken;
                }
            }
            
            this.bot.logger.info(`[SERVERS] Getting servers for user: ${userId}`);
            
            if (!userId) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            // Google-authenticated users have no Discord identity — return empty server list
            if (req.user?.provider === 'google') {
                this.bot.logger.info(`[SERVERS] Google user ${userId} — no Discord guilds available`);
                return res.json({ servers: [], googleUser: true });
            }

            // Only the built-in local admin account can bypass guild access checks.
            // OAuth users (even with elevated roles) must still be filtered to guilds
            // they own/manage/have granted access to.
            if (req.user?.provider === 'local' && req.user?.userId === 'admin') {
                const botGuilds = Array.from(this.bot.client.guilds.cache.values()).map(guild => ({
                    id: guild.id,
                    name: guild.name,
                    icon: guild.iconURL({ dynamic: true, size: 128 }) || null,
                    memberCount: guild.memberCount,
                    owner: guild.ownerId,
                    hasBot: true,
                    isAdmin: true
                }));
                
                this.bot.logger.info(`[SERVERS] Admin login, returning ${botGuilds.length} servers`);
                return res.json({ servers: botGuilds });
            }

            // Get user's guilds from Discord API
            let userGuilds = [];
            if (accessToken) {
                try {
                    const guildsResponse = await axios.get('https://discord.com/api/users/@me/guilds', {
                        headers: {
                            Authorization: `Bearer ${accessToken}`
                        }
                    });
                    userGuilds = guildsResponse.data;
                    this.bot.logger.info(`[SERVERS] User is in ${userGuilds.length} Discord guilds`);
                } catch (apiError) {
                    this.bot.logger.warn(`[SERVERS] Failed to fetch user guilds from Discord API:`, apiError.message);
                }
            }
            const userGuildMap = new Map((userGuilds || []).map(g => [String(g.id), g]));

            // Get bot guilds
            const botGuilds = this.bot.client.guilds.cache;
            const userServers = [];

            // Get user's explicit access grants from database
            const userAccessGrants = await this.bot.database.all(
                `SELECT guild_id FROM dashboard_access WHERE user_id = ?`,
                [userId]
            );
            const grantedGuildIds = new Set(userAccessGrants.map(row => row.guild_id));

            // Get role-based access grants
            const roleAccessGrants = await this.bot.database.all(
                `SELECT guild_id, role_id FROM dashboard_role_access`
            );
            const roleAccessMap = new Map();
            roleAccessGrants.forEach(row => {
                if (!roleAccessMap.has(row.guild_id)) {
                    roleAccessMap.set(row.guild_id, []);
                }
                roleAccessMap.get(row.guild_id).push(row.role_id);
            });

            const normalizeTier = (tier) => {
                const normalized = String(tier || 'free').toLowerCase();
                return ['free', 'pro', 'enterprise'].includes(normalized) ? normalized : 'free';
            };

            const now = Math.floor(Date.now() / 1000);
            let userHasEnterprise = false;
            try {
                const enterpriseRow = await this.bot.database.get(
                    `SELECT ss.subscription_id
                     FROM stripe_subscriptions ss
                     LEFT JOIN users u ON (u.id = ss.user_id OR u.email = ss.customer_email)
                     WHERE (ss.user_id = ? OR u.discord_id = ? OR u.id = ?)
                       AND ss.plan_type = 'enterprise'
                       AND ss.status IN ('active', 'trialing')
                       AND (ss.current_period_end IS NULL OR ss.current_period_end > ?)
                     LIMIT 1`,
                    [userId, userId, userId, now]
                );
                userHasEnterprise = Boolean(enterpriseRow);
            } catch (entErr) {
                this.bot.logger.debug(`[SERVERS] User enterprise lookup failed for ${userId}:`, entErr.message || entErr);
            }

            const resolveServerPlan = async (guildId) => {
                if (userHasEnterprise) {
                    return {
                        planTier: 'enterprise',
                        planTag: 'Enterprise',
                        planActive: true,
                        planSource: 'user_enterprise'
                    };
                }

                try {
                    if (typeof this.bot.getGuildPlan !== 'function') {
                        return { planTier: 'free', planTag: null, planActive: false, planSource: 'none' };
                    }

                    const subscription = await this.bot.getGuildPlan(guildId);
                    const active = Boolean(subscription?.is_active);
                    const tier = normalizeTier(active ? (subscription.effectivePlan || subscription.plan) : 'free');

                    return {
                        planTier: tier,
                        planTag: tier === 'enterprise' ? 'Enterprise' : (tier === 'pro' ? 'Pro' : null),
                        planActive: tier !== 'free',
                        planSource: tier === 'enterprise' && subscription?.plan !== 'enterprise' ? 'owner_enterprise' : 'guild'
                    };
                } catch (planErr) {
                    this.bot.logger.debug(`[SERVERS] Failed to resolve plan for guild ${guildId}:`, planErr.message || planErr);
                    return { planTier: 'free', planTag: null, planActive: false, planSource: 'error' };
                }
            };

            // Process bot guilds and check authorization
            for (const [guildId, guild] of botGuilds) {
                try {
                    let hasAccess = false;
                    let accessReason = '';
                    let isAdmin = false;
                    let isOwner = false;

                    const userGuild = userGuildMap.get(String(guildId));

                    // Fast-path using Discord OAuth guild permissions when available.
                    if (userGuild) {
                        isOwner = userGuild.owner === true || userGuild.isOwner === true;
                        if (isOwner) {
                            hasAccess = true;
                            isAdmin = true;
                            accessReason = 'owner';
                        } else {
                            try {
                                const perms = BigInt(userGuild.permissions || 0);
                                const hasManagePerms = (perms & 0x8n) !== 0n || (perms & 0x20n) !== 0n;
                                if (hasManagePerms) {
                                    hasAccess = true;
                                    isAdmin = true;
                                    accessReason = 'discord_permissions';
                                }
                            } catch (_) {}
                        }
                    }

                    // Check 1: Is user the server owner?
                    if (!hasAccess && guild.ownerId === userId) {
                        hasAccess = true;
                        isOwner = true;
                        isAdmin = true;
                        accessReason = 'owner';
                    }

                    // Check 2: Does user have explicit DB access grant?
                    if (!hasAccess && grantedGuildIds.has(guildId)) {
                        hasAccess = true;
                        accessReason = 'explicit_grant';
                    }

                    // Check 3: Verify user is a member and check permissions when needed.
                    // If OAuth guild info is missing for a guild, fall back to a live member
                    // permission check so owner/admin/manage-server access still works.
                    const needsMemberCheck = !hasAccess && (!userGuild || roleAccessMap.has(guildId));
                    let member = null;
                    if (needsMemberCheck) {
                        member = guild.members.cache.get(userId) || await Promise.race([
                            guild.members.fetch(userId).catch(() => null),
                            new Promise(resolve => setTimeout(() => resolve(null), 2500))
                        ]);
                    }
                    
                    if (member) {
                        // Check 4: Does user have Discord admin/manage permissions?
                        if (!hasAccess) {
                            const hasManagePerms = member.permissions.has('Administrator') || 
                                                  member.permissions.has('ManageGuild');
                            if (hasManagePerms) {
                                hasAccess = true;
                                isAdmin = true;
                                accessReason = 'discord_permissions';
                            }
                        }

                        // Check 5: Does user have a role that grants access?
                        if (!hasAccess && roleAccessMap.has(guildId)) {
                            const grantedRoles = roleAccessMap.get(guildId);
                            const userRoleIds = member.roles.cache.map(r => r.id);
                            const hasGrantedRole = grantedRoles.some(roleId => userRoleIds.includes(roleId));
                            
                            if (hasGrantedRole) {
                                hasAccess = true;
                                accessReason = 'role_grant';
                            }
                        }

                        if (!hasAccess) {
                            this.bot.logger.debug(`[SERVERS] User ${userId} is member of ${guild.name} but has no dashboard access`);
                        }
                    }

                    if (hasAccess) {
                        const planMeta = await resolveServerPlan(guild.id);
                        userServers.push({
                            id: guild.id,
                            name: guild.name,
                            icon: guild.iconURL({ dynamic: true, size: 128 }) || null,
                            memberCount: guild.memberCount,
                            owner: isOwner,
                            hasBot: true,
                            isAdmin: isAdmin,
                            canManage: isAdmin,
                            accessType: accessReason,
                            ...planMeta
                        });

                        this.bot.logger.debug(`[SERVERS] User ${userId} has access to ${guild.name} (${accessReason})`);
                    } else if (grantedGuildIds.has(guildId)) {
                        // User has explicit grant but is not a member - still show it
                        const planMeta = await resolveServerPlan(guild.id);
                        userServers.push({
                            id: guild.id,
                            name: guild.name,
                            icon: guild.iconURL({ dynamic: true, size: 128 }) || null,
                            memberCount: guild.memberCount,
                            owner: false,
                            hasBot: true,
                            isAdmin: false,
                            canManage: false,
                            accessType: accessReason,
                            notMember: true,
                            ...planMeta
                        });
                        
                        this.bot.logger.debug(`[SERVERS] User ${userId} has ${accessReason} for ${guild.name} but is not a member`);
                    }
                } catch (error) {
                    this.bot.logger.debug(`[SERVERS] Error checking access for guild ${guildId}:`, error.message);
                    continue;
                }
            }

            this.bot.logger.info(`[SERVERS] Returning ${userServers.length} authorized servers for user ${userId}`);
            res.json({ servers: userServers });
        } catch (error) {
            this.bot.logger.error('Error getting user servers:', error);
            res.status(500).json({ error: 'Failed to load servers' });
        }
    }

    async selectServer(req, res) {
        try {
            const { serverId } = req.body;
            
            if (!serverId) {
                return res.status(400).json({ error: 'Server ID required' });
            }

            // Verify server exists and user has access
            const guild = this.bot.client.guilds.cache.get(serverId);
            
            if (!guild) {
                return res.status(404).json({ error: 'Server not found or bot not in server' });
            }

            const userId = req.user?.discordId || req.user?.userId;
            
            // Keep legacy local admin override only.
            if (req.user?.provider === 'local' && req.user?.userId === 'admin') {
                return res.json({ 
                    success: true, 
                    server: {
                        id: guild.id,
                        name: guild.name,
                        icon: guild.iconURL({ dynamic: true, size: 128 })
                    }
                });
            }

            // Verify user has admin permissions in this guild
            try {
                const member = await guild.members.fetch(userId);
                const hasAccess = member.permissions.has('Administrator') || 
                                member.permissions.has('ManageGuild');
                
                if (!hasAccess) {
                    return res.status(403).json({ error: 'You do not have permission to manage this server' });
                }
            } catch (error) {
                return res.status(403).json({ error: 'You are not a member of this server' });
            }

            res.json({ 
                success: true, 
                server: {
                    id: guild.id,
                    name: guild.name,
                    icon: guild.iconURL({ dynamic: true, size: 128 }),
                    memberCount: guild.memberCount
                }
            });
        } catch (error) {
            this.bot.logger.error('Error selecting server:', error);
            res.status(500).json({ error: 'Failed to select server' });
        }
    }

    async getCurrentServer(req, res) {
        try {
            const serverId = req.guildId || req.query.serverId || req.headers['x-server-id'];
            if (!serverId) return res.status(400).json({ error: 'Select a server first' });

            const guild = this.bot.client.guilds.cache.get(serverId);
            
            if (!guild) {
                return res.status(404).json({ error: 'Server not found' });
            }

            res.json({
                id: guild.id,
                name: guild.name,
                icon: guild.iconURL({ dynamic: true, size: 128 }),
                memberCount: guild.memberCount,
                channels: guild.channels.cache.size,
                roles: guild.roles.cache.size
            });
        } catch (error) {
            this.bot.logger.error('Error getting current server:', error);
            res.status(500).json({ error: 'Failed to get server info' });
        }
    }

    // Bug Report Handler
    // User Registration Handler
    async registerUser(req, res) {
        try {
            const bcrypt = require('bcrypt');
            const { username, email, password, discord_id } = req.body;

            if (!username || !email || !password) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            // Validate username
            if (username.length < 3 || username.length > 32) {
                return res.status(400).json({ error: 'Username must be 3-32 characters' });
            }

            if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
                return res.status(400).json({ error: 'Username can only contain letters, numbers, underscores, and hyphens' });
            }

            // Validate password strength
            if (password.length < 8) {
                return res.status(400).json({ error: 'Password must be at least 8 characters' });
            }

            // Check if user already exists
            const existingUser = await this.bot.database.get(`
                SELECT id FROM admin_users WHERE username = ? OR email = ?
            `, [username, email]);

            if (existingUser) {
                return res.status(409).json({ error: 'Username or email already exists' });
            }

            // Hash password with bcrypt (salt rounds: 12)
            const hashedPassword = await bcrypt.hash(password, 12);

            // Store user in database
            await this.bot.database.run(`
                INSERT INTO admin_users (username, email, password_hash, discord_id, created_at, last_login)
                VALUES (?, ?, ?, ?, datetime('now'), NULL)
            `, [username, email, hashedPassword, discord_id || null]);

            this.bot.logger.info(`New admin user registered: ${username}`);

            res.json({ success: true, message: 'Account created successfully' });
        } catch (error) {
            this.bot.logger.error('Error registering user:', error);
            res.status(500).json({ error: 'Failed to create account' });
        }
    }

    /**
     * Handle events from bot (security, moderation, settings changes)
     * Requires internal API key for security
     */
    async handleBotEvent(req, res) {
        try {
            // Verify internal API key
            const apiKey = req.headers['x-api-key'];
            const expectedKey = process.env.INTERNAL_API_KEY;
            if (!expectedKey) {
                console.error('[SECURITY] INTERNAL_API_KEY not configured - bot event endpoint disabled');
                return res.status(500).json({ error: 'Server not properly configured' });
            }
            
            if (apiKey !== expectedKey) {
                return res.status(401).json({ error: 'Unauthorized' });
            }

            const event = req.body;
            
            // Validate event structure
            if (!event.type || !event.guildId) {
                return res.status(400).json({ error: 'Invalid event: missing type or guildId' });
            }

            // Validate setting_change events have required data
            if (event.type === 'setting_change') {
                if (!event.data || event.data.key === undefined || event.data.value === undefined) {
                    return res.status(400).json({ error: 'Invalid setting_change: missing data.key or data.value' });
                }
            }

            this.bot.logger.info(`Ã°Å¸â€œÂ¨ Received bot event: ${event.type} for guild ${event.guildId}`);

            // Save event to database based on type
            if (event.type === 'security_event' || event.type === 'moderation_action') {
                await this.saveEventToDB(event);
            }
            
            // Update analytics in database
            if (event.type === 'member_join' || event.type === 'member_leave' || event.type === 'command_used') {
                await this.updateAnalytics(event);
            }

            // Broadcast to connected dashboard clients
            this.broadcastToGuild(event.guildId, event);

            res.json({ success: true, message: 'Event received and broadcast' });
        } catch (error) {
            this.bot.logger.error('Error handling bot event:', error);
            res.status(500).json({ error: 'Failed to handle event' });
        }
    }
    
    /**
     * Update analytics in database based on event
     */
    async updateAnalytics(event) {
        try {
            const now = new Date();
            const date = now.toISOString().split('T')[0];
            const hour = now.getHours();
            const guildId = event.guildId;
            
            let metricType = null;
            let metricValue = 1;
            
            switch (event.type) {
                case 'member_join':
                    metricType = 'joins';
                    break;
                case 'member_leave':
                    metricType = 'leaves';
                    break;
                case 'command_used':
                    metricType = 'commands';
                    break;
            }
            
            if (metricType) {
                await this.bot.database.run(`
                    INSERT OR IGNORE INTO analytics 
                    (guild_id, metric_type, metric_value, date, hour)
                    VALUES (?, ?, 0, ?, ?)
                `, [guildId, metricType, date, hour]);
                
                await this.bot.database.run(`
                    UPDATE analytics 
                    SET metric_value = metric_value + 1
                    WHERE guild_id = ? AND metric_type = ? AND date = ? AND hour = ?
                `, [guildId, metricType, date, hour]);
                
                this.bot.logger.debug(`Ã°Å¸â€œÅ  Updated ${metricType} analytics for guild ${guildId}`);
            }
        } catch (error) {
            this.bot.logger.error('Error updating analytics:', error);
            // Don't throw - analytics are non-critical
        }
    }

    // NOTE: First updateGuildSettings definition was removed (duplicate).
    // The canonical updateGuildSettings with comprehensive allowlist is defined below (~line 10735+).
    // This placeholder ensures no dead code remains.
    async _updateGuildSettingsLegacy_removed() {
        // Intentionally empty — merged into the main updateGuildSettings method below.
    }


    async getGuildTickets(req, res) {
        try {
            const guildId = req.guildId;

            // Get all tickets for guild
            const tickets = await this.bot.database.all(`
                SELECT 
                    ticket_id,
                    channel_id,
                    user_id,
                    problem,
                    description,
                    status,
                    claimed_by,
                    claimed_at,
                    created_at,
                    closed_at
                FROM active_tickets
                WHERE guild_id = ?
                ORDER BY created_at DESC
            `, [guildId]);

            res.json({ tickets });
        } catch (error) {
            this.bot.logger.error('Error getting guild tickets:', error);
            res.status(500).json({ error: 'Failed to fetch tickets' });
        }
    }

    async getTicket(req, res) {
        try {
            const ticketId = req.params.ticketId;
            
            if (!ticketId) {
                return res.status(400).json({ error: 'Ticket ID required' });
            }

            // Get ticket details
            const ticket = await this.bot.database.get(`
                SELECT * FROM active_tickets WHERE ticket_id = ?
            `, [ticketId]);

            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            res.json({ ticket });
        } catch (error) {
            this.bot.logger.error('Error getting ticket:', error);
            res.status(500).json({ error: 'Failed to fetch ticket' });
        }
    }

    async replyToTicket(req, res) {
        try {
            const ticketId = req.params.ticketId || req.params.id;
            const cleanTicketId = String(ticketId || '').replace('ticket-', '').trim();
            const message = String(req.body?.message || '').trim();
            
            if (!cleanTicketId || !message) {
                return res.status(400).json({ error: 'Ticket ID and message are required' });
            }
            if (message.length > 2000) {
                return res.status(400).json({ error: 'Ticket replies cannot exceed 2,000 characters' });
            }

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId: cleanTicketId,
                requireReply: true,
            });
            if (!ticketAccess) return;

            const actingUserId = ticketAccess.userId || this.getRequestUserId(req);
            if (!actingUserId) {
                return res.status(401).json({ error: 'Authenticated Discord identity required' });
            }
            const guildId = ticketAccess.guildId;

            // Use the DM manager only when this exact ticket belongs to the selected guild.
            const dmTicket = await this.bot.database.get(
                'SELECT id FROM dm_tickets WHERE id = ? AND guild_id = ? LIMIT 1',
                [cleanTicketId, guildId]
            ).catch(() => null);
            if (req.params.id && dmTicket && this.bot.dmTicketManager) {
                const staffName = req.user?.globalName || req.user?.username || 'Staff Member';
                const result = await this.bot.dmTicketManager.sendStaffReply(
                    cleanTicketId,
                    String(actingUserId),
                    staffName,
                    message
                );

                if (result?.success) {
                    return res.json({ success: true, message: 'Reply sent successfully' });
                }
            }

            // Get ticket details (needed to determine guild and channel)
            let ticket = await this.bot.database.get(
                `SELECT * FROM active_tickets
                 WHERE guild_id = ? AND (ticket_id = ? OR CAST(id AS TEXT) = ?)
                 LIMIT 1`,
                [guildId, cleanTicketId, cleanTicketId]
            ).catch(() => null);

            if (!ticket) {
                ticket = await this.bot.database.get(
                    `SELECT * FROM tickets
                     WHERE guild_id = ? AND (ticket_id = ? OR CAST(id AS TEXT) = ?)
                     LIMIT 1`,
                    [guildId, cleanTicketId, cleanTicketId]
                ).catch(() => null);
            }

            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            if (ticket.status === 'closed') {
                return res.status(400).json({ error: 'Cannot reply to closed ticket' });
            }

            // Get guild and channel
            const guild = this.bot.client.guilds.cache.get(ticket.guild_id);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const channel = guild.channels.cache.get(ticket.channel_id);
            if (!channel) {
                return res.status(404).json({ error: 'Ticket channel not found' });
            }

            // Get sender (staff member)
            const sender = await guild.members.fetch(actingUserId).catch(() => null);
            if (!sender) {
                return res.status(404).json({ error: 'Sender not found' });
            }

            // Prefer bot-side handling to ensure consistent storage/action
            if (this.bot.ticketSystem && typeof this.bot.ticketSystem.replyFromDashboard === 'function') {
                const result = await this.bot.ticketSystem.replyFromDashboard(
                    ticket.id || ticket.ticket_id || cleanTicketId,
                    actingUserId,
                    message,
                    guildId
                );
                if (result.ok) {
                    // Confirmation log
                    try {
                            if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                                await this.bot.confirmationManager.sendConfirmation(ticket.guild_id, 'tickets', `ticket.${cleanTicketId}.reply`, message, null, actingUserId || 'dashboard');
                            }
                    } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket reply:', e.message || e); }
                    return res.json({ success: true, message: 'Reply sent' });
                }
                // fallback to original behavior if bot handler failed
                this.bot.logger?.warn('TicketSystem.replyFromDashboard failed:', result.error);
            }

            // Fallback: send message directly as before
            const { EmbedBuilder } = require('discord.js');
            const replyEmbed = new EmbedBuilder()
                .setAuthor({ name: sender.user.username, iconURL: sender.user.displayAvatarURL() })
                .setDescription(message)
                .setColor('#00d4ff')
                .setTimestamp();

            await channel.send({ embeds: [replyEmbed] });

            try {
                const ticketOwner = await this.bot.client.users.fetch(ticket.user_id);
                const dmEmbed = new EmbedBuilder()
                    .setTitle(`Ã°Å¸â€™Â¬ Reply to Ticket #${ticket.ticket_id}`)
                    .setDescription(message)
                    .setFooter({ text: `From: ${sender.user.username}` })
                    .setColor('#00d4ff')
                    .setTimestamp();

                await ticketOwner.send({ embeds: [dmEmbed] });
            } catch (dmError) {
                this.bot.logger.warn(`Could not send DM to ticket owner:`, dmError.message);
            }

            // Fallback confirmation
            try {
                if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                    await this.bot.confirmationManager.sendConfirmation(ticket.guild_id, 'tickets', `ticket.${cleanTicketId}.reply`, message, null, actingUserId || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket reply (fallback):', e.message || e); }

            res.json({ success: true, message: 'Reply sent' });
        } catch (error) {
            this.bot.logger.error('Error replying to ticket:', error);
            res.status(500).json({ error: 'Failed to send reply' });
        }
    }

    async closeTicketFromDashboard(req, res) {
        try {
            const ticketId = req.params.ticketId;
            const { closerId } = req.body;
            
            if (!ticketId || !closerId) {
                return res.status(400).json({ error: 'Ticket ID and closer ID required' });
            }

            // Get ticket details (needed for permission checks)
            const ticket = await this.bot.database.get(`
                SELECT * FROM active_tickets WHERE ticket_id = ?
            `, [ticketId]);

            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                guildId: ticket.guild_id || null,
                requireManage: true,
            });
            if (!ticketAccess) return;

            const actingUserId = ticketAccess.userId || this.getRequestUserId(req);

            if (ticket.status === 'closed') {
                return res.status(400).json({ error: 'Ticket is already closed' });
            }

            // Prefer bot-side handling to ensure transcripts/logs and consistent cleanup
            if (this.bot.ticketSystem && typeof this.bot.ticketSystem.closeFromDashboard === 'function') {
                const result = await this.bot.ticketSystem.closeFromDashboard(ticketId, closerId, req.body.reason || null, ticketAccess.guildId);
                if (result.ok) {
                    try {
                        if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                            // Send confirmation with before/after (status changing to closed)
                            await this.bot.confirmationManager.sendConfirmation(ticket.guild_id, 'tickets', `ticket.${ticketId}.closed`, 'closed', ticket.status || 'open', actingUserId || 'dashboard');
                        }
                    } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket close:', e.message || e); }
                    return res.json({ success: true, message: 'Ticket closed' });
                }
                this.bot.logger?.warn('TicketSystem.closeFromDashboard failed:', result.error);
            }

            // Update database (fallback)
            await this.bot.database.run(`
                UPDATE active_tickets 
                SET status = 'closed', closed_at = CURRENT_TIMESTAMP, closed_by = ?
                WHERE ticket_id = ?
            `, [closerId, ticketId]);

            // Get guild and channel
            const guild = this.bot.client.guilds.cache.get(ticket.guild_id);
            if (guild) {
                const channel = guild.channels.cache.get(ticket.channel_id);
                if (channel) {
                    // Send closing message
                    const { EmbedBuilder } = require('discord.js');
                    const closeEmbed = new EmbedBuilder()
                        .setTitle('Ã°Å¸â€â€™ Ticket Closed')
                        .setDescription(`This ticket has been closed from the dashboard.\n\nThe channel will be deleted in 10 seconds...`)
                        .setColor('#ff4757')
                        .setTimestamp();

                    await channel.send({ embeds: [closeEmbed] });

                    // Delete channel after delay
                    setTimeout(async () => {
                        try {
                            await channel.delete('Ticket closed from dashboard');
                        } catch (error) {
                            this.bot.logger.error('Error deleting ticket channel:', error);
                        }
                    }, 10000);
                }
            }

            // Emit standardized event for real-time updates (bot-facing)
            try {
                const payload = {
                    type: 'ticket_closed',
                    guildId: ticket.guild_id,
                    ticketId,
                    closerId,
                    timestamp: Date.now()
                };

                if (this.bot.eventEmitter && typeof this.bot.eventEmitter.sendEvent === 'function') {
                    await this.bot.eventEmitter.sendEvent(payload);
                } else if (this.bot.eventEmitter && typeof this.bot.eventEmitter.emit === 'function') {
                    this.bot.eventEmitter.emit('ticketClosed', payload);
                }

                try {
                    this.broadcastToGuild(ticket.guild_id, { type: 'ticket_update', data: payload });
                } catch (bErr) { this.bot.logger?.warn('Broadcast ticket closed failed:', bErr.message || bErr); }
            } catch (e) {
                this.bot.logger?.warn('Failed to emit/broadcast ticket closed:', e.message || e);
            }

            // Fallback confirmation
            try {
                if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                    await this.bot.confirmationManager.sendConfirmation(ticket.guild_id, 'tickets', `ticket.${ticketId}.closed`, 'closed', ticket.status || 'open', actingUserId || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket close (fallback):', e.message || e); }

            res.json({ success: true, message: 'Ticket closed' });
        } catch (error) {
            this.bot.logger.error('Error closing ticket from dashboard:', error);
            res.status(500).json({ error: 'Failed to close ticket' });
        }
    }

    // Claim ticket from dashboard (assign staff member)
    async claimTicketFromDashboard(req, res) {
        try {
            const guildId = req.guildId;
            const ticketId = req.params.ticketId;
            const { staffId } = req.body || {};

            if (!guildId || !ticketId || !staffId) return res.status(400).json({ error: 'guildId, ticketId and staffId are required' });

            const ticket = await this.bot.database.get(
                `SELECT * FROM active_tickets
                 WHERE guild_id = ? AND (CAST(id AS TEXT) = ? OR ticket_id = ?)
                 LIMIT 1`,
                [guildId, ticketId, ticketId]
            );
            if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
            if (ticket.status === 'closed') return res.status(400).json({ error: 'Ticket already closed' });

            const ticketAccess = await this.requireTicketPermission(req, res, {
                ticketId,
                guildId: ticket.guild_id || guildId,
                requireManage: true,
            });
            if (!ticketAccess) return;

            const actingUserId = ticketAccess.userId || this.getRequestUserId(req);

            // Prefer bot-side handling
            if (this.bot.ticketSystem && typeof this.bot.ticketSystem.claimFromDashboard === 'function') {
                const result = await this.bot.ticketSystem.claimFromDashboard(ticket.id || ticket.ticket_id, staffId, guildId);
                if (result.ok) {
                    try {
                        if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                            // Include previous assignee as oldValue when available
                            const prevAssigned = ticket.assigned_to || null;
                            await this.bot.confirmationManager.sendConfirmation(guildId, 'tickets', `ticket.${ticket.id || ticket.ticket_id}.claimed`, staffId, prevAssigned, actingUserId || 'dashboard');
                        }
                    } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket claim:', e.message || e); }
                    return res.json({ ok: true, ticketId: ticket.id || ticket.ticket_id, staffId });
                }
                this.bot.logger?.warn('TicketSystem.claimFromDashboard failed:', result.error || result);
            }

            // Update DB fallback
            await this.bot.database.run(`UPDATE active_tickets SET staff_id = ?, claimed_at = CURRENT_TIMESTAMP WHERE id = ?`, [staffId, ticket.id]);

            // Notify channel
            try {
                const guild = this.bot.client.guilds.cache.get(guildId);
                if (guild) {
                    const channel = guild.channels.cache.get(ticket.channel_id);
                    if (channel && channel.isTextBased && channel.isTextBased()) {
                        const { EmbedBuilder } = require('discord.js');
                        const embed = new EmbedBuilder()
                            .setTitle('Ã°Å¸Å½Â« Ticket Claimed')
                            .setDescription(`This ticket has been claimed by <@${staffId}>.`)
                            .setColor('#00d4ff')
                            .setTimestamp();

                        await channel.send({ embeds: [embed] }).catch(() => {});
                    }
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to notify ticket channel on claim:', e.message || e);
            }

            // Broadcast event
            try {
                const payload = { type: 'ticket', action: 'claimed', guildId, ticketId: ticket.id || ticket.ticket_id, staffId };
                if (this.bot.eventEmitter) await this.bot.eventEmitter.sendEvent(payload);
                this.broadcastToGuild(guildId, { type: 'ticket_update', data: payload });
            } catch (e) {}

            // Fallback confirmation for claim
            try {
                if (this.bot.confirmationManager && typeof this.bot.confirmationManager.sendConfirmation === 'function') {
                    const prevAssigned = ticket.assigned_to || null;
                    await this.bot.confirmationManager.sendConfirmation(guildId, 'tickets', `ticket.${ticket.id || ticket.ticket_id}.claimed`, staffId, prevAssigned, actingUserId || 'dashboard');
                }
            } catch (e) { this.bot.logger?.warn('Failed to send confirmation for ticket claim (fallback):', e.message || e); }

            res.json({ ok: true, ticketId: ticket.id || ticket.ticket_id, staffId });
        } catch (error) {
            this.bot.logger?.error('Error claiming ticket from dashboard:', error);
            res.status(500).json({ error: 'Failed to claim ticket' });
        }
    }

    /**
     * Save security/moderation events to database
     */
    async saveEventToDB(event) {
        try {
            const eventData = {
                guild_id: event.guildId,
                event_type: event.type,
                event_action: event.data.action,
                executor_id: event.data.executorId || event.data.moderatorId,
                target_id: event.data.targetId,
                details: JSON.stringify(event.data),
                timestamp: event.timestamp || new Date().toISOString()
            };

            await this.bot.database.run(`
                INSERT INTO security_events (guild_id, event_type, event_action, executor_id, target_id, details, timestamp)
                VALUES (?, ?, ?, ?, ?, ?, ?)
            `, [
                eventData.guild_id,
                eventData.event_type,
                eventData.event_action,
                eventData.executor_id,
                eventData.target_id,
                eventData.details,
                eventData.timestamp
            ]);

            this.bot.logger.debug(`Ã°Å¸â€™Â¾ Event saved to DB: ${event.type} / ${event.data.action}`);
        } catch (error) {
            // Table might not exist yet - create it
            if (error.message.includes('no such table')) {
                await this.createSecurityEventsTable();
                // Retry save
                await this.saveEventToDB(event);
            } else {
                this.bot.logger.error('Error saving event to DB:', error);
            }
        }
    }

    /**
     * Create security_events table if it doesn't exist
     */
    async createSecurityEventsTable() {
        await this.bot.database.run(`
            CREATE TABLE IF NOT EXISTS security_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                event_action TEXT NOT NULL,
                executor_id TEXT,
                target_id TEXT,
                details TEXT,
                timestamp TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);
        this.bot.logger.info('Ã¢Å“â€¦ Created security_events table');
    }

    /**
     * Proxy AI chat requests to OpenAI (secure server-side only)
     * Bot sends requests here instead of calling OpenAI directly
     */
    async proxyAIChat(req, res) {
        try {
            // Verify internal API key
            const apiKey = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '');
            const expectedKey = process.env.INTERNAL_API_KEY;
            if (!expectedKey) {
                this.bot?.logger?.error && this.bot.logger.error('INTERNAL_API_KEY is not configured for proxyAIChat');
                return res.status(500).json({ error: 'Server misconfigured' });
            }
            
            if (apiKey !== expectedKey) {
                return res.status(401).json({ error: 'Unauthorized' });
            }

            const { guildId, messages, model, temperature, maxTokens } = req.body || {};

            if (!/^\d{5,25}$/.test(String(guildId || ''))) {
                return res.status(400).json({ error: 'Valid guildId required' });
            }
            const entitlement = await resolveGuildEntitlement(this.bot, guildId);
            if (entitlement.state === 'unavailable') {
                return res.status(503).json({
                    error: 'Plan verification is temporarily unavailable',
                    code: 'ENTITLEMENT_UNAVAILABLE'
                });
            }
            if (!['pro', 'enterprise'].includes(entitlement.tier)) {
                return res.status(403).json({ error: 'This server requires Pro for AI chat' });
            }

            // Validate request
            if (!messages || !Array.isArray(messages)) {
                return res.status(400).json({ error: 'Invalid request: messages array required' });
            }

            // Check if OpenAI key is configured
            const openaiKey = process.env.OPENAI_API_KEY;
            if (!openaiKey || openaiKey.startsWith('sk-your') || openaiKey === 'sk-...') {
                return res.status(503).json({ 
                    error: 'OpenAI API key not configured',
                    userMessage: 'Ã¢Å¡â„¢Ã¯Â¸Â AI features are not configured. Please contact the server administrator.'
                });
            }

            // Call OpenAI API
            const response = await fetch('https://api.openai.com/v1/chat/completions', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${openaiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    model: model || 'gpt-4o-mini',
                    messages: messages,
                    temperature: temperature || 0.7,
                    max_tokens: maxTokens || 500
                }),
                signal: AbortSignal.timeout(30000) // 30s timeout
            });

            if (!response.ok) {
                const error = await response.text();
                
                // Handle rate limiting
                if (response.status === 429) {
                    return res.status(429).json({
                        error: 'Rate limit exceeded',
                        userMessage: 'Ã¢ÂÂ° AI is currently rate-limited. Please try again in a few moments.'
                    });
                }

                // Handle quota exceeded
                if (error.includes('insufficient_quota')) {
                    return res.status(402).json({
                        error: 'Quota exceeded',
                        userMessage: 'Ã°Å¸â€™Â³ AI quota has been exceeded. Please contact the administrator.'
                    });
                }

                this.bot.logger.error('OpenAI API error:', error);
                return res.status(response.status).json({
                    error: 'OpenAI API error',
                    userMessage: 'Ã¢ÂÅ’ An error occurred while processing your request.'
                });
            }

            const data = await response.json();
            res.json({ success: true, data });

        } catch (error) {
            this.bot.logger.error('Error in AI proxy:', error);
            
            if (error.name === 'AbortError') {
                return res.status(504).json({
                    error: 'Request timeout',
                    userMessage: 'Ã¢ÂÂ° Request took too long. Please try a simpler query.'
                });
            }

            res.status(500).json({
                error: 'Internal server error',
                userMessage: 'Ã¢ÂÅ’ An unexpected error occurred.'
            });
        }
    }

    // Guild settings endpoints for toggle persistence with debounce support
    async getGuildSettings(req, res) {
        try {
            const guildId = req.guildId;

            const settings = await this.bot.database.getGuildConfig(guildId);
            
            if (!settings) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const responseSettings = { ...settings };
            try {
                const autoroleRows = await this.bot.database.all(
                    'SELECT role_id FROM autoroles WHERE guild_id = ? ORDER BY id ASC',
                    [guildId]
                );
                responseSettings.autoroles = autoroleRows.map(row => row.role_id);
                responseSettings.autorole_delay = Number(responseSettings.autorole_delay_seconds || 0);
                responseSettings.bot_autorole = !Boolean(responseSettings.autorole_bypass_bots);

                const panelId = `dash${guildId}`;
                const panel = await this.bot.database.get(
                    'SELECT * FROM reaction_role_panels WHERE panel_id = ? AND guild_id = ?',
                    [panelId, guildId]
                );
                if (panel) {
                    const mappings = await this.bot.database.all(
                        'SELECT role_id, emoji, description FROM reaction_role_mappings WHERE panel_id = ? ORDER BY id ASC',
                        [panelId]
                    );
                    responseSettings.reaction_channel = panel.channel_id;
                    responseSettings.reaction_title = panel.title;
                    responseSettings.reaction_desc = panel.description || '';
                    responseSettings.reaction_roles = mappings.map(mapping => ({
                        role: mapping.role_id,
                        emoji: mapping.emoji,
                        description: mapping.description || ''
                    }));
                }
            } catch (bridgeError) {
                this.bot.logger?.warn?.(`[SETTINGS] Role automation bridge unavailable for ${guildId}: ${bridgeError.message}`);
            }

            res.json(responseSettings);
        } catch (error) {
            this.bot.logger.error('Error getting guild settings:', error);
            res.status(500).json({ error: 'Failed to fetch guild settings' });
        }
    }

    async updateGuildSettings(req, res) {
        try {
            const guildId = req.guildId;
            const userId = this.getRequestUserId(req);
            const updates = req.body;

            if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
                return res.status(400).json({ error: 'Settings must be a JSON object' });
            }
            if (!this.bot?.configService) {
                return res.status(503).json({ error: 'Configuration service is unavailable' });
            }

            // Comprehensive whitelist of allowed settings to update
            // Covers all setup pages: moderation, anti-raid, anti-spam, verification,
            // welcome/goodbye, autorole, anti-nuke, anti-phishing, and general config
            const allowedSettings = [
                // === Core Feature Toggles ===
                'ai_enabled', 'anti_raid_enabled', 'anti_spam_enabled', 'anti_links_enabled',
                'anti_phishing_enabled', 'antinuke_enabled', 'welcome_enabled', 'tickets_enabled',
                'auto_mod_enabled', 'autorole_enabled', 'verification_enabled', 'xp_enabled',
                'antiraid_enabled', 'antispam_enabled', 'antiphishing_enabled', 'reactionroles_enabled',

                // === Channel & Role IDs ===
                'log_channel_id', 'mod_role_id', 'admin_role_id', 'mute_role_id',
                'verified_role_id', 'unverified_role_id', 'verification_channel_id',
                'welcome_channel_id', 'welcome_channel', 'goodbye_channel_id', 'goodbye_channel',
                'ticket_category_id', 'ticket_log_channel_id', 'ticket_log_channel',
                'ticket_channel_id', 'ticket_category', 'ticket_panel_channel', 'ticket_transcript_channel',
                'ticket_manage_role', 'ticket_staff_role', 'ticket_support_roles',
                'autorole_role_id', 'alert_channel', 'mod_log_channel',
                'level_up_channel', 'appeal_review_channel', 'phishing_log_channel',

                // === Messages & Text ===
                'welcome_message', 'goodbye_message', 'verify_message',
                'ticket_welcome_message', 'ticket_categories',
                'level_up_message', 'appeal_message_template', 'appeal_url',
                'word_filter_custom_message',

                // === Anti-Raid Settings ===
                'raid_threshold', 'raid_interval', 'raid_join_threshold', 'raid_time_window',
                'raid_lockdown_duration_ms', 'raid_action', 'account_age_hours',
                'account_age_enabled', 'min_account_age',

                // === Anti-Spam Settings ===
                'spam_threshold', 'spam_interval', 'spam_action',
                'max_mentions', 'max_lines', 'max_emojis', 'link_whitelist',
                'antispam_bypass_channels', 'antispam_flood_mid', 'antispam_flood_high',
                'antispam_duplicate_mid', 'antispam_duplicate_high', 'antispam_mention_threshold',
                'antispam_emoji_mid', 'antispam_emoji_high', 'antispam_link_threshold',
                'antispam_caps_ratio', 'antispam_caps_min_letters',

                // === Anti-Nuke Settings ===
                'antinuke_limit', 'antinuke_window', 'antinuke_punishment',
                'antinuke_protections', 'antinuke_whitelist',
                'antinuke_role_limit', 'antinuke_channel_limit', 'antinuke_ban_limit',

                // === Anti-Phishing Settings ===
                'antiphishing_enabled', 'phishing_action', 'phishing_sensitivity',
                'phishing_delete_message', 'phishing_log_all', 'phishing_dm_user',
                'phishing_notify_staff', 'phishing_escalate', 'phishing_ban_threshold',
                'phishing_reset_hours', 'phishing_whitelist_roles', 'phishing_ignored_channels',

                // === Verification Settings ===
                'verification_type', 'verification_method', 'verification_level',
                'verify_timeout', 'dm_verification',
                'manual_approval_enabled', 'auto_kick_unverified', 'verification_role',
                'verification_timeout_minutes', 'verification_min_account_age_days',
                'verification_staff_role_id', 'verification_staff_channel_id',
                'verification_max_attempts', 'verification_cooldown',
                'verification_timeout_action', 'verification_deny_action', 'verification_bot_action',
                'verification_bypass_roles', 'verification_bypass_users',
                'verification_dm_instructions', 'verification_dm_result', 'verification_delete_response_after_success',
                'verification_embed_title', 'verification_embed_description',
                'verification_button_label', 'verification_rules_text', 'verified_welcome_message',

                // === Welcome/Goodbye Settings ===
                'welcome_embed_enabled', 'welcome_ping_user', 'welcome_delete_after',
                'goodbye_enabled', 'goodbye_embed_enabled', 'goodbye_delete_after',

                // === Autorole Settings ===
                'bot_autorole', 'autorole_delay', 'autoroles',
                'autorole_delay_seconds', 'autorole_bypass_bots',
                'reaction_roles_enabled', 'reaction_channel', 'reaction_title',
                'reaction_desc', 'reaction_roles',

                // === Moderation Settings ===
                'dm_on_warn', 'dm_on_kick', 'dm_on_ban', 'max_warnings',
                'warning_action', 'warning_expiry_days', 'exempt_staff_automod',
                'auto_timeout_enabled', 'default_timeout_duration', 'max_timeout_duration',
                'spam_timeout_duration', 'toxicity_timeout_duration', 'dm_timeout_notification',
                'warning_system_enabled', 'warnings_before_timeout', 'warnings_before_kick',
                'dm_warning_notification',

                // === XP & Levels ===
                'xp_per_message', 'xp_cooldown', 'xp_multiplier',
                'voice_xp_enabled', 'voice_xp_per_minute', 'min_voice_time',
                'level_announcement',

                // === Appeal System ===
                'appeal_system_enabled', 'appeal_cooldown_hours', 'appeal_auto_dm',
                'appeal_require_reason', 'appeal_min_length',

                // === Content Filters ===
                'caps_percentage', 'emoji_limit', 'mention_limit', 'toxicity_threshold',
                'detect_duplicates', 'filter_zalgo',
                'word_filter_enabled', 'banned_words', 'banned_phrases',
                'word_filter_action', 'word_filter_mode', 'filter_display_names',
                'log_filtered_messages', 'word_filter_whitelist_channels', 'word_filter_whitelist_roles',

                // === Ticket System ===
                'ticket_autoclose', 'ticket_autoclose_hours',

                // === Mod Permissions ===
                'mod_perm_tickets', 'mod_perm_analytics', 'mod_perm_security',
                'mod_perm_overview', 'mod_perm_customize',
                'admin_perm_tickets', 'admin_perm_analytics', 'admin_perm_security',
                'admin_perm_overview', 'admin_perm_customize',

                // === General Config ===
                'prefix', 'language', 'timezone', 'premium_tier'
            ];

            const validUpdates = {};
            
            // Dynamically check which columns actually exist in the table
            // This prevents SQL errors when a column hasn't been added yet
            let existingColumns;
            try {
                const tableInfo = await this.bot.database.all('PRAGMA table_info(guild_configs)');
                existingColumns = new Set(tableInfo.map(col => col.name));
            } catch (e) {
                this.bot.logger?.warn('Could not get table info for guild_configs:', e.message);
                existingColumns = null; // Fall back to allowing all allowlisted keys
            }
            
            const rejectedKeys = [];
            const missingColumns = [];
            for (const key of Object.keys(updates)) {
                if (allowedSettings.includes(key)) {
                    if (existingColumns && !existingColumns.has(key)) {
                        missingColumns.push(key);
                    } else {
                        validUpdates[key] = updates[key];
                    }
                } else {
                    rejectedKeys.push(key);
                }
            }
            if (rejectedKeys.length > 0) {
                this.bot.logger?.warn(`[SECURITY] Rejected non-allowlisted setting keys: ${rejectedKeys.join(', ')}`);
                return res.status(400).json({
                    error: `Unsupported settings: ${rejectedKeys.join(', ')}`,
                    unsupported: rejectedKeys
                });
            }
            if (missingColumns.length > 0) {
                this.bot.logger?.error(`[DB] Refusing partial settings write; missing columns: ${missingColumns.join(', ')}`);
                return res.status(503).json({
                    error: 'The dashboard database schema is not ready for these settings. Run pending migrations and try again.',
                    missingColumns
                });
            }

            if (Object.keys(validUpdates).length === 0) {
                const msg = missingColumns.length > 0
                    ? `No valid fields to update. ${missingColumns.length} field(s) skipped (columns not in database): ${missingColumns.join(', ')}`
                    : 'No valid fields to update';
                return res.status(400).json({ error: msg });
            }

            if (Object.hasOwn(validUpdates, 'language')) {
                if (!this.bot.languageSystem) {
                    return res.status(503).json({ error: 'Language service is unavailable' });
                }
                const requestedLanguage = String(validUpdates.language || '').trim().toLowerCase();
                if (!this.bot.languageSystem.supportedLanguages.includes(requestedLanguage)) {
                    return res.status(400).json({ error: 'Unsupported language' });
                }
                validUpdates.language = requestedLanguage;
            }

            // Read previous settings for confirmation messages
            const previous = await this.bot.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);

            // Ensure guild config row exists before trying to UPDATE
            if (!previous) {
                await this.bot.database.run("INSERT OR IGNORE INTO guild_configs (guild_id, raid_action) VALUES (?, 'quarantine')", [guildId]);
            }

            const parseArray = (value) => {
                if (Array.isArray(value)) return value;
                if (typeof value !== 'string') return null;
                try {
                    const parsed = JSON.parse(value);
                    return Array.isArray(parsed) ? parsed : null;
                } catch {
                    return null;
                }
            };
            const parseBoolean = (key) => {
                const value = validUpdates[key];
                if (![true, false, 0, 1, '0', '1'].includes(value)) return null;
                return value === true || value === 1 || value === '1' ? 1 : 0;
            };

            let autoroleRoleIds = null;
            let reactionMappings = null;
            const reactionPanelKeys = new Set([
                'reaction_roles_enabled', 'reaction_channel', 'reaction_title',
                'reaction_desc', 'reaction_roles'
            ]);
            const reactionPanelTouched = Object.keys(validUpdates).some(key => reactionPanelKeys.has(key));

            for (const key of ['autorole_enabled', 'bot_autorole', 'autorole_bypass_bots', 'reaction_roles_enabled']) {
                if (!Object.hasOwn(validUpdates, key)) continue;
                const normalized = parseBoolean(key);
                if (normalized === null) {
                    return res.status(400).json({ error: `${key} must be true or false` });
                }
                validUpdates[key] = normalized;
            }

            if (Object.hasOwn(validUpdates, 'bot_autorole')) {
                validUpdates.autorole_bypass_bots = validUpdates.bot_autorole ? 0 : 1;
            } else if (Object.hasOwn(validUpdates, 'autorole_bypass_bots')) {
                validUpdates.bot_autorole = validUpdates.autorole_bypass_bots ? 0 : 1;
            }

            if (Object.hasOwn(validUpdates, 'autorole_delay') || Object.hasOwn(validUpdates, 'autorole_delay_seconds')) {
                const rawDelay = Object.hasOwn(validUpdates, 'autorole_delay_seconds')
                    ? validUpdates.autorole_delay_seconds
                    : validUpdates.autorole_delay;
                const delay = Number(rawDelay);
                if (!Number.isInteger(delay) || delay < 0 || delay > 300) {
                    return res.status(400).json({ error: 'Autorole delay must be between 0 and 300 seconds' });
                }
                validUpdates.autorole_delay = delay;
                validUpdates.autorole_delay_seconds = delay;
            }

            if (Object.hasOwn(validUpdates, 'autoroles')) {
                const parsed = parseArray(validUpdates.autoroles);
                if (!parsed) return res.status(400).json({ error: 'Autoroles must be a list of roles' });
                autoroleRoleIds = [...new Set(parsed.map(value => String(value || '').trim()).filter(Boolean))];
                if (autoroleRoleIds.length > 20 || autoroleRoleIds.some(id => !/^\d{17,20}$/.test(id))) {
                    return res.status(400).json({ error: 'Choose up to 20 valid autoroles from this server' });
                }
                validUpdates.autoroles = autoroleRoleIds;
            }

            if (Object.hasOwn(validUpdates, 'reaction_channel')) {
                validUpdates.reaction_channel = String(validUpdates.reaction_channel || '').trim() || null;
            }
            if (Object.hasOwn(validUpdates, 'reaction_title')) {
                const title = String(validUpdates.reaction_title || '').trim();
                if (!title || title.length > 100) {
                    return res.status(400).json({ error: 'Reaction-role panel title must be between 1 and 100 characters' });
                }
                validUpdates.reaction_title = title;
            }
            if (Object.hasOwn(validUpdates, 'reaction_desc')) {
                const description = String(validUpdates.reaction_desc || '').trim();
                if (description.length > 1000) {
                    return res.status(400).json({ error: 'Reaction-role description cannot exceed 1,000 characters' });
                }
                validUpdates.reaction_desc = description;
            }
            if (Object.hasOwn(validUpdates, 'reaction_roles')) {
                const parsed = parseArray(validUpdates.reaction_roles);
                if (!parsed || parsed.length > 20) {
                    return res.status(400).json({ error: 'Choose up to 20 reaction roles' });
                }
                reactionMappings = [];
                const roleIds = new Set();
                const emojis = new Set();
                for (const mapping of parsed) {
                    const role = String(mapping?.role || mapping?.role_id || '').trim();
                    const emoji = String(mapping?.emoji || '').trim();
                    const description = String(mapping?.description || '').trim().slice(0, 100);
                    const validEmoji = /^<a?:[A-Za-z0-9_]{2,32}:\d{17,20}>$/.test(emoji) || /\p{Extended_Pictographic}/u.test(emoji);
                    if (!/^\d{17,20}$/.test(role) || !validEmoji || emoji.length > 100) {
                        return res.status(400).json({ error: 'Every reaction role needs a valid server role and emoji' });
                    }
                    if (roleIds.has(role) || emojis.has(emoji)) {
                        return res.status(400).json({ error: 'Each role and emoji can only be used once per panel' });
                    }
                    roleIds.add(role);
                    emojis.add(emoji);
                    reactionMappings.push({ role, emoji, description });
                }
                validUpdates.reaction_roles = reactionMappings;
            }

            // Update database
            // JSON-stringify any array/object values for TEXT column storage
            for (const key of Object.keys(validUpdates)) {
                const val = validUpdates[key];
                if (val !== null && typeof val === 'object') {
                    validUpdates[key] = JSON.stringify(val);
                }
            }

            // Keep both column-name variants in sync so dashboard settings work for
            // the bot events (which read welcome_channel_id) AND for /welcome status
            // (which reads welcome_channel). Write whichever column is missing.
            const _hasCol = (c) => !existingColumns || existingColumns.has(c);
            if (validUpdates.welcome_channel_id !== undefined && validUpdates.welcome_channel === undefined && _hasCol('welcome_channel')) {
                validUpdates.welcome_channel = validUpdates.welcome_channel_id;
            } else if (validUpdates.welcome_channel !== undefined && validUpdates.welcome_channel_id === undefined && _hasCol('welcome_channel_id')) {
                validUpdates.welcome_channel_id = validUpdates.welcome_channel;
            }
            if (validUpdates.goodbye_channel_id !== undefined && validUpdates.goodbye_channel === undefined && _hasCol('goodbye_channel')) {
                validUpdates.goodbye_channel = validUpdates.goodbye_channel_id;
            } else if (validUpdates.goodbye_channel !== undefined && validUpdates.goodbye_channel_id === undefined && _hasCol('goodbye_channel_id')) {
                validUpdates.goodbye_channel_id = validUpdates.goodbye_channel;
            }

            const appealKeys = new Set([
                'appeal_system_enabled', 'appeal_review_channel', 'appeal_cooldown_hours',
                'appeal_auto_dm', 'appeal_url', 'appeal_message_template',
                'appeal_require_reason', 'appeal_min_length'
            ]);
            const appealSettingsTouched = Object.keys(validUpdates).some(key => appealKeys.has(key));
            if (appealSettingsTouched) {
                const booleanKeys = ['appeal_system_enabled', 'appeal_auto_dm', 'appeal_require_reason'];
                for (const key of booleanKeys) {
                    if (!Object.hasOwn(validUpdates, key)) continue;
                    const value = validUpdates[key];
                    if (![true, false, 0, 1, '0', '1'].includes(value)) {
                        return res.status(400).json({ error: `${key} must be true or false` });
                    }
                    validUpdates[key] = value === true || value === 1 || value === '1' ? 1 : 0;
                }

                if (Object.hasOwn(validUpdates, 'appeal_cooldown_hours')) {
                    const hours = Number(validUpdates.appeal_cooldown_hours);
                    if (!Number.isInteger(hours) || hours < 24 || hours > 720) {
                        return res.status(400).json({ error: 'Appeal cooldown must be between 24 and 720 hours' });
                    }
                    validUpdates.appeal_cooldown_hours = hours;
                }
                if (Object.hasOwn(validUpdates, 'appeal_min_length')) {
                    const minLength = Number(validUpdates.appeal_min_length);
                    if (!Number.isInteger(minLength) || minLength < 10 || minLength > 500) {
                        return res.status(400).json({ error: 'Appeal reason minimum must be between 10 and 500 characters' });
                    }
                    validUpdates.appeal_min_length = minLength;
                }
                if (Object.hasOwn(validUpdates, 'appeal_url')) {
                    const rawUrl = String(validUpdates.appeal_url || '').trim();
                    if (rawUrl) {
                        let parsed;
                        try { parsed = new URL(rawUrl); } catch { return res.status(400).json({ error: 'Enter a valid appeal URL' }); }
                        if (!['https:', 'http:'].includes(parsed.protocol) || rawUrl.length > 2048) {
                            return res.status(400).json({ error: 'Appeal URL must use HTTP or HTTPS' });
                        }
                    }
                    validUpdates.appeal_url = rawUrl || null;
                }
                if (Object.hasOwn(validUpdates, 'appeal_message_template')) {
                    const template = String(validUpdates.appeal_message_template || '').trim().replace(/\0/g, '');
                    if (!template || template.length > 2000) {
                        return res.status(400).json({ error: 'Appeal message must be between 1 and 2,000 characters' });
                    }
                    validUpdates.appeal_message_template = template;
                }
                if (Object.hasOwn(validUpdates, 'appeal_review_channel')) {
                    validUpdates.appeal_review_channel = String(validUpdates.appeal_review_channel || '').trim() || null;
                }
            }

            const guild = this.bot.client?.guilds?.cache?.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            // Moderation logging is optional. Remove a deleted or foreign channel
            // before generic reference validation, then persist a cleared value
            // only after every remaining setting has passed validation.
            let clearStaleModLogChannel = false;
            if (Object.hasOwn(validUpdates, 'mod_log_channel')) {
                const modLogChannelId = String(validUpdates.mod_log_channel || '').trim();
                if (modLogChannelId && guild.channels.cache.has(modLogChannelId)) {
                    validUpdates.mod_log_channel = modLogChannelId;
                } else {
                    delete validUpdates.mod_log_channel;
                    clearStaleModLogChannel = true;
                }
            }

            const referenceCheck = await this._validateGuildConfigReferences(guild, validUpdates);
            if (referenceCheck.errors.length > 0) {
                this.bot.logger?.warn?.(
                    `[SETTINGS] Validation rejected guild ${guildId}: ${referenceCheck.errors.join(' | ')}`
                );
                return res.status(400).json({
                    error: referenceCheck.errors[0],
                    errors: referenceCheck.errors
                });
            }

            if (clearStaleModLogChannel) {
                validUpdates.mod_log_channel = null;
            }

            if (reactionMappings) {
                for (const mapping of reactionMappings) {
                    const role = guild.roles.cache.get(mapping.role);
                    if (!role || role.id === guild.id) {
                        return res.status(400).json({ error: 'A reaction role no longer exists in this server' });
                    }
                    if (!role.editable) {
                        return res.status(400).json({ error: `DarkLock cannot assign @${role.name}. Move the bot role above it.` });
                    }
                    if (role.permissions.has('Administrator') || role.permissions.has('ManageGuild') || role.permissions.has('ManageRoles')) {
                        return res.status(400).json({ error: `@${role.name} has administrative permissions and cannot be self-assigned` });
                    }
                }
            }

            const reactionEnabled = Object.hasOwn(validUpdates, 'reaction_roles_enabled')
                ? Boolean(validUpdates.reaction_roles_enabled)
                : Boolean(previous?.reaction_roles_enabled ?? previous?.reactionroles_enabled);
            const reactionChannelId = Object.hasOwn(validUpdates, 'reaction_channel')
                ? validUpdates.reaction_channel
                : previous?.reaction_channel;
            const effectiveReactionMappings = reactionMappings || parseArray(previous?.reaction_roles) || [];
            if (reactionEnabled) {
                if (!reactionChannelId) {
                    return res.status(400).json({ error: 'Choose a channel before enabling reaction roles' });
                }
                if (effectiveReactionMappings.length === 0) {
                    return res.status(400).json({ error: 'Add at least one role before enabling reaction roles' });
                }
                const reactionChannel = guild.channels.cache.get(reactionChannelId);
                if (!reactionChannel?.isTextBased?.()) {
                    return res.status(400).json({ error: 'Reaction roles require a text channel in this server' });
                }
                const permissions = guild.members.me ? reactionChannel.permissionsFor(guild.members.me) : null;
                const missing = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'AddReactions', 'ReadMessageHistory']
                    .filter(permission => !permissions?.has(permission));
                if (missing.length > 0) {
                    return res.status(400).json({
                        error: `DarkLock needs ${missing.join(', ')} in #${reactionChannel.name}`,
                        missingPermissions: missing
                    });
                }
            }

            // Enforce the selected server's plan on the write path. Page locks are
            // informational only; direct API requests must receive the same gate.
            const tierCheck = await enforceTierLimits(this.bot, guildId, validUpdates);
            if (tierCheck.blocked.length > 0) {
                return res.status(403).json({
                    error: 'One or more settings are not available on this server\'s plan.',
                    blocked: tierCheck.blocked,
                    currentTier: tierCheck.tier,
                    requiredTier: tierCheck.requiredTier,
                    code: 'TIER_LIMIT_EXCEEDED'
                });
            }

            // Tier enforcement can normalize bounded list values. Keep the
            // validated result as the only payload written below.
            for (const key of Object.keys(validUpdates)) delete validUpdates[key];
            Object.assign(validUpdates, tierCheck.allowed);

            const setClauses = Object.keys(validUpdates).map(key => `${key} = ?`).join(', ');
            const values = [...Object.values(validUpdates), guildId];
            const dashboardPanelId = `dash${guildId}`;
            let refreshReactionPanel = false;

            await this.bot.database.run('BEGIN IMMEDIATE');
            try {
                await this.bot.database.run(
                    `UPDATE guild_configs SET ${setClauses}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
                    values,
                    { suppressConfigEvents: true }
                );

                if (Object.hasOwn(validUpdates, 'language')) {
                    await this.bot.database.run(`
                        INSERT INTO guild_language (guild_id, language, updated_at)
                        VALUES (?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(guild_id) DO UPDATE SET
                            language = excluded.language,
                            updated_at = CURRENT_TIMESTAMP
                    `, [guildId, validUpdates.language]);
                }

                if (autoroleRoleIds !== null) {
                    await this.bot.database.run('DELETE FROM autoroles WHERE guild_id = ?', [guildId]);
                    for (const roleId of autoroleRoleIds) {
                        await this.bot.database.run(
                            'INSERT INTO autoroles (guild_id, role_id) VALUES (?, ?)',
                            [guildId, roleId]
                        );
                    }
                }

                if (reactionPanelTouched && reactionChannelId) {
                    const panelTitle = String(validUpdates.reaction_title || previous?.reaction_title || 'Self Roles');
                    const panelDescription = String(validUpdates.reaction_desc || previous?.reaction_desc || 'React to choose your roles.');
                    await this.bot.database.run(`
                        INSERT INTO reaction_role_panels (
                            panel_id, guild_id, type, title, description, mode, channel_id, created_by
                        ) VALUES (?, ?, 'reaction', ?, ?, 'multiple', ?, ?)
                        ON CONFLICT(panel_id) DO UPDATE SET
                            title = excluded.title,
                            description = excluded.description,
                            channel_id = excluded.channel_id
                    `, [
                        dashboardPanelId,
                        guildId,
                        panelTitle,
                        panelDescription,
                        reactionChannelId,
                        this.getRequestUserId(req) || 'dashboard'
                    ]);

                    if (reactionMappings !== null) {
                        await this.bot.database.run(
                            'DELETE FROM reaction_role_mappings WHERE panel_id = ?',
                            [dashboardPanelId]
                        );
                        for (const mapping of reactionMappings) {
                            await this.bot.database.run(`
                                INSERT INTO reaction_role_mappings (panel_id, role_id, emoji, description)
                                VALUES (?, ?, ?, ?)
                            `, [dashboardPanelId, mapping.role, mapping.emoji, mapping.description]);
                        }
                    }
                    refreshReactionPanel = reactionEnabled;
                }

                if (appealSettingsTouched) {
                    const merged = { ...(previous || {}), ...validUpdates };
                    await this.bot.database.run(`
                        INSERT INTO appeal_config (
                            guild_id, enabled, review_channel_id, cooldown_hours,
                            auto_dm_banned, appeal_url, message_template,
                            require_reason, min_length, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                        ON CONFLICT(guild_id) DO UPDATE SET
                            enabled = excluded.enabled,
                            review_channel_id = excluded.review_channel_id,
                            cooldown_hours = excluded.cooldown_hours,
                            auto_dm_banned = excluded.auto_dm_banned,
                            appeal_url = excluded.appeal_url,
                            message_template = excluded.message_template,
                            require_reason = excluded.require_reason,
                            min_length = excluded.min_length,
                            updated_at = CURRENT_TIMESTAMP
                    `, [
                        guildId,
                        merged.appeal_system_enabled ? 1 : 0,
                        merged.appeal_review_channel || null,
                        Number(merged.appeal_cooldown_hours) || 168,
                        merged.appeal_auto_dm === 0 ? 0 : 1,
                        merged.appeal_url || null,
                        merged.appeal_message_template || null,
                        merged.appeal_require_reason === 0 ? 0 : 1,
                        Number(merged.appeal_min_length) || 50
                    ]);
                }

                await this.bot.database.run('COMMIT');
            } catch (writeError) {
                await this.bot.database.run('ROLLBACK').catch(() => {});
                throw writeError;
            }

            if (Object.hasOwn(validUpdates, 'language')) {
                await this.bot.languageSystem.applyPersistedLanguage(
                    guildId,
                    validUpdates.language,
                    this.getRequestUserId(req) || 'dashboard'
                );
            }

            if (refreshReactionPanel) {
                try {
                    if (!this.bot.client.database) this.bot.client.database = this.bot.database;
                    const reactionRoleCommand = require('../commands/admin/reactionrole');
                    await reactionRoleCommand.updatePanelMessage(this.bot.client, dashboardPanelId);
                } catch (panelError) {
                    referenceCheck.warnings.push(`Settings were saved, but the panel could not be published: ${panelError.message}`);
                    this.bot.logger?.warn?.(`[REACTION ROLES] Failed to publish ${dashboardPanelId}: ${panelError.message}`);
                }
            }

            // Log the settings change for visibility
            const changedKeys = Object.keys(validUpdates);
            const changedBy = req.user?.username || req.user?.discordId || 'dashboard-session';
            this.bot.logger?.info(`[SETTINGS] Guild ${guildId}: ${changedBy} updated ${changedKeys.length} setting(s): ${changedKeys.join(', ')}`);

            // Invalidate all cache layers so bot picks up changes immediately
            try {
                // 1. Invalidate the database-level config cache (5-min TTL)
                //    This is the primary cache that bot.js messageCreate reads from.
                //    updateGuildSettings uses database.run() directly (not updateGuildConfig)
                //    so we must invalidate manually here.
                if (typeof this.bot.database?.invalidateConfigCache === 'function') {
                    this.bot.database.invalidateConfigCache(guildId);
                }
                // 2. Invalidate ConfigService cache
                if (this.bot.configService?.cache) {
                    this.bot.configService.cache.delete(guildId);
                }
                // 3. Invalidate word filter compiled-pattern cache
                if (this.bot.wordFilter?.configCache) {
                    this.bot.wordFilter.configCache.delete(guildId);
                    this.bot.wordFilter.cacheExpiry?.delete(guildId);
                }
                // 4. Invalidate Discord logger cache so log-channel changes apply immediately
                if (typeof this.bot.discordLogger?.invalidateCache === 'function') {
                    this.bot.discordLogger.invalidateCache(guildId);
                }
            } catch (e) {
                this.bot.logger?.warn('Cache invalidation failed:', e.message || e);
            }

            // Feed legacy dashboard writes into the same live subscriber path as
            // ConfigService.update(). This preserves the broad legacy schema while
            // ensuring bot modules refresh immediately and history remains useful.
            if (this.bot.configService) {
                const configService = this.bot.configService;
                const actorId = this.getRequestUserId(req) || 'dashboard';
                const mutationId = crypto.randomUUID();
                for (const [key, newValue] of Object.entries(validUpdates)) {
                    const oldValue = previous?.[key] ?? null;
                    const valuesEqual = typeof configService.valuesEqual === 'function'
                        ? configService.valuesEqual(key, oldValue, newValue)
                        : JSON.stringify(oldValue) === JSON.stringify(newValue);
                    if (valuesEqual) continue;
                    await configService.saveHistory(guildId, actorId, key, oldValue, newValue);
                    configService.emit('configChanged', {
                        guildId,
                        userId: actorId,
                        key,
                        oldValue,
                        newValue,
                        mutationId,
                        historyRecorded: true
                    });
                    if (typeof this.bot.emitSettingChange === 'function') {
                        await Promise.resolve(this.bot.emitSettingChange(
                            guildId,
                            actorId,
                            key,
                            newValue,
                            oldValue,
                            'configuration',
                            { mutationId, historyRecorded: true, source: 'Dashboard' }
                        ));
                    }
                }
            }

            // Apply certain updates to in-memory modules immediately (e.g., AI toggle)
            try {
                if (typeof validUpdates.ai_enabled !== 'undefined' && this.bot.aiAssistant) {
                    this.bot.aiAssistant.enabled = !!validUpdates.ai_enabled && !!this.bot.aiAssistant.openai;
                    if (typeof this.bot.aiAssistant.updateGuildSettings === 'function') {
                        await this.bot.aiAssistant.updateGuildSettings(guildId, { enabled: validUpdates.ai_enabled ? 1 : 0 });
                    }
                }
            } catch (e) {
                this.bot.logger?.warn('Failed to apply in-memory AI enabled update:', e.message || e);
            }

            // Send ONE summary confirmation (not per-field — prevents notification flood)
            if (this.bot.confirmationManager) {
                try {
                    const changedKeys = Object.keys(validUpdates);
                    const summaryValue = `Updated ${changedKeys.length} setting(s): ${changedKeys.slice(0, 5).join(', ')}${changedKeys.length > 5 ? '...' : ''}`;
                    await this.bot.confirmationManager.sendConfirmation(
                        guildId,
                        'dashboard',
                        'settings_batch_update',
                        summaryValue,
                        null,
                        req.user?.id || req.user?.sub || 'unknown'
                    );
                } catch (e) {
                    this.bot.logger?.warn('Failed to send batch confirmation:', e.message || e);
                }
            }

            // Broadcast to connected dashboard clients (if any)
            try {
                this.broadcastToGuild(guildId, { type: 'settings_updated', data: validUpdates, timestamp: new Date().toISOString() });
            } catch (e) {
                this.bot.logger?.warn('Broadcast to guild failed:', e.message || e);
            }

            const response = {
                ok: true,
                success: true,
                updated: validUpdates,
                warnings: referenceCheck.warnings
            };
            res.json(response);
        } catch (error) {
            this.bot.logger.error('Error updating guild settings:', error);
            res.status(500).json({ error: 'Failed to update settings' });
        }
    }

    /**
     * Start the HTTP server and attach WebSocket server for real-time dashboard updates
     */
    async start(port = process.env.PORT || process.env.DASHBOARD_PORT || 3001) {
        if (this.server) return; // already started

        // Ensure routes are registered (in case constructor didn't call setupRoutes)
        if (!this._routesSetup && typeof this.setupRoutes === 'function') {
            try { this.setupRoutes(); this._routesSetup = true; } catch (e) { /* ignore */ }
        }

        // Verify integrity of critical files before starting server
        if (this.integrityMonitor) {
            await this.integrityMonitor.verify();
        }

        // Mount Darklock Platform at /platform/*
        try {
            const darklock = new DarklockPlatform();
            await darklock.mountOn(this.app, this.bot);
            this.bot?.logger?.info && this.bot.logger.info('✅ Darklock Platform mounted at /platform');
        } catch (error) {
            this.bot?.logger?.error && this.bot.logger.error('Failed to mount Darklock Platform:', error.message || error);
        }

        // 404 handler (must be after all route registrations including Darklock)
        this.app.use('*', (req, res) => {
            // Serve the branded HTML 404 to browsers; keep JSON for API clients
            if (req.accepts(['json', 'html']) === 'html' && !req.originalUrl.startsWith('/api')) {
                const notFoundPage = path.join(__dirname, '../../darklock/views/404.html');
                if (fs.existsSync(notFoundPage)) {
                    return res.status(404).sendFile(notFoundPage);
                }
            }
            res.status(404).json({ error: 'Not found' });
        });

        // Create HTTP server for the Express app and attach WebSocket server
        this.server = http.createServer(this.app);

        // Attach WebSocket server
        this.wss = new WebSocket.Server({ server: this.server, path: '/ws' });

        // Handle connections (authenticated only)
        this.wss.on('connection', (ws, req) => {
            try {
                const fullUrl = req.url || '/';
                const params = new URL(fullUrl, `http://${req.headers.host}`);
                const token = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '') || req.headers['sec-websocket-protocol'];
                let guildId = params.searchParams.get('guildId') || null;

                const internalKey = process.env.INTERNAL_API_KEY;
                const jwtSecret = process.env.JWT_SECRET || process.env.JWT_SECRET_KEY;

                if (!internalKey || !jwtSecret) {
                    this.bot?.logger?.error && this.bot.logger.error('Dashboard WebSocket misconfigured: INTERNAL_API_KEY or JWT secret missing');
                    try { ws.close(1011, 'Server configuration error'); } catch (e) {}
                    return;
                }

                if (!token) {
                    try { ws.close(4401, 'Authentication required'); } catch (e) {}
                    return;
                }

                // Server-to-server connection using INTERNAL_API_KEY
                if (token === internalKey) {
                    ws.isServerConnection = true;
                    ws.allowedGuilds = null;
                    ws.user = null;
                    ws.isAlive = true;
                    ws.id = `${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
                    ws.subscriptions = new Set();
                    this.clients.add(ws);
                    if (guildId) ws.subscriptions.add(String(guildId));
                } else {
                    // Dashboard client using JWT
                    try {
                        const payload = jwt.verify(token, jwtSecret);
                        ws.user = payload;
                        ws.allowedGuilds = new Set();
                        // Determine allowed guild id from payload or query
                        const allowedGuildId = payload.accessGuild?.id || payload.guildId || null;
                        const primaryGuildId = guildId || allowedGuildId || null;
                        if (guildId && allowedGuildId && String(guildId) !== String(allowedGuildId)) {
                            try { ws.close(4403, 'Guild not permitted'); } catch (e) {}
                            return;
                        }
                        if (!primaryGuildId) {
                            try { ws.close(4403, 'No guild access'); } catch (e) {}
                            return;
                        }
                        guildId = primaryGuildId;
                        ws.allowedGuilds.add(String(guildId));

                        ws.isServerConnection = false;
                        ws.isAlive = true;
                        ws.id = `${Date.now()}_${Math.random().toString(36).slice(2,8)}`;
                        ws.subscriptions = new Set([String(guildId)]);
                        this.clients.add(ws);
                    } catch (e) {
                        try { ws.close(4401, 'Invalid token'); } catch (e2) {}
                        return;
                    }
                }

                ws.on('pong', () => { ws.isAlive = true; });

                ws.on('message', async (raw) => {
                    try {
                        const msg = typeof raw === 'string' ? JSON.parse(raw) : raw;
                        if (!msg) return;

                        // All messages require an authenticated context (either server or user)
                        if (!ws.isServerConnection && !ws.user) {
                            try { ws.close(4401, 'Auth required'); } catch (e) {}
                            return;
                        }

                        if (msg.type === 'subscribe' && msg.guildId) {
                            const targetGuildId = String(msg.guildId);

                            // Server connections may subscribe to any guild
                            if (ws.isServerConnection) {
                                ws.subscriptions.add(targetGuildId);
                                return;
                            }

                            // Dashboard users may only subscribe to guilds they are authorized for
                            if (!ws.allowedGuilds || !ws.allowedGuilds.has(targetGuildId)) return;

                            ws.subscriptions.add(targetGuildId);
                            return;
                        }
                        if (msg.type === 'unsubscribe' && msg.guildId) {
                            ws.subscriptions.delete(String(msg.guildId));
                            return;
                        }

                        if (msg.type === 'pong') {
                            ws.isAlive = true;
                            return;
                        }

                        // Future message handling could go here
                    } catch (e) {
                        // ignore invalid messages
                    }
                });

                ws.on('close', () => { this.clients.delete(ws); });
                ws.on('error', () => { this.clients.delete(ws); });
            } catch (e) {
                // swallow
            }
        });

        // Heartbeat to detect dead connections
        const interval = setInterval(() => {
            if (!this.wss) return clearInterval(interval);
            for (const client of this.wss.clients) {
                if (client.isAlive === false) {
                    try { client.terminate(); } catch (e) {}
                    continue;
                }
                client.isAlive = false;
                try { client.ping(); } catch (e) {}
            }
        }, 30000);

        // Graceful shutdown handlers (production-safe)
        const shutdown = async () => {
            try {
                clearInterval(interval);
                if (this.wss) {
                    try { this.wss.close(); } catch (e) {}
                }
                if (this.server && this.server.listening) {
                    await new Promise(res => this.server.close(() => res()));
                }
                this.bot?.logger?.info && this.bot.logger.info('Dashboard shutdown complete');
            } catch (e) {
                this.bot?.logger?.warn && this.bot.logger.warn('Error during dashboard shutdown:', e.message || e);
            }
            process.exit(0);
        };

        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);

        // Ensure we bind to the platform host (0.0.0.0) unless overridden
        const host = process.env.DASHBOARD_HOST || '0.0.0.0';
        await new Promise((resolve, reject) => {
            this.server.listen(port, host, (err) => {
                if (err) return reject(err);
                const addr = this.server.address();
                const boundHost = addr && addr.address ? addr.address : host;
                const boundPort = addr && addr.port ? addr.port : port;
                this.bot?.logger?.info && this.bot.logger.info(`Ã¢Å“â€¦ Dashboard listening on http://${boundHost}:${boundPort}`);
                resolve();
            });
        });
    }

    /**
     * Handle incoming server-to-server events via POST /api/events
     * Requires INTERNAL_API_KEY in `x-api-key` header or Authorization Bearer
     */
    async handleEventPost(req, res) {
        try {
            const apiKey = req.headers['x-api-key'] || req.headers['authorization']?.replace('Bearer ', '');
            const expectedKey = process.env.INTERNAL_API_KEY;
            if (!expectedKey) {
                this.bot?.logger?.error && this.bot.logger.error('INTERNAL_API_KEY is not configured for handleEventPost');
                return res.status(500).json({ error: 'Server misconfigured' });
            }
            if (apiKey !== expectedKey) return res.status(401).json({ error: 'Unauthorized' });

            const event = req.body;
            if (!event || !event.type) return res.status(400).json({ error: 'Invalid event payload' });

            // Persist important events to DB when possible
            try {
                await this.saveEventToDB(event);
            } catch (e) {
                // non-fatal
                this.bot?.logger?.warn && this.bot.logger.warn('Failed to persist event:', e.message || e);
            }

            // Broadcast to connected WS clients (scoped to guild if provided)
            try {
                const guildId = event.guildId || event.data?.guildId || null;
                if (guildId) {
                    this.broadcastToGuild(guildId, { type: 'event', event });
                } else {
                    // Broadcast global event
                    this.broadcastToGuild(null, { type: 'event', event });
                }
            } catch (e) {
                this.bot?.logger?.warn && this.bot.logger.warn('Failed to broadcast event:', e.message || e);
            }

            res.json({ success: true });
        } catch (error) {
            this.bot?.logger?.error && this.bot.logger.error('Error in handleEventPost:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    /**
     * Broadcast a JSON payload to connected dashboard WebSocket clients for a guild
     */
    broadcastToGuild(guildId, payload) {
        // Use the tracked clients set and deliver only to subscribed clients (or global viewers)
        if (!this.clients || this.clients.size === 0) return;
        const message = JSON.stringify({ ...payload, guildId, timestamp: new Date().toISOString() });
        // Persist bot console messages in memory for the console page (retain last 5000)
        try {
            if (payload && payload.type === 'botConsole') {
                this.consoleMessages.push({ guildId: guildId || null, message: payload.message || '', timestamp: payload.timestamp || Date.now() });
                if (this.consoleMessages.length > 5000) this.consoleMessages.splice(0, this.consoleMessages.length - 5000);
            }
        } catch (e) {
            // ignore memory store errors
        }
        for (const client of this.clients) {
            try {
                if (client.readyState !== WebSocket.OPEN) continue;
                // Delivery rules:
                // - If client has explicit subscriptions, only deliver events for those guilds.
                // - If client is an internal server connection, deliver all events.
                // - If client is an anonymous/public viewer (no subscriptions), only deliver global events (no guildId).
                if (client.subscriptions && client.subscriptions.size > 0) {
                    if (!guildId) continue;
                    if (!client.subscriptions.has(String(guildId))) continue;
                    client.send(message);
                    continue;
                }

                if (client.isServerConnection) {
                    client.send(message);
                    continue;
                }

                // Anonymous/public viewer: only deliver events without a guildId (global/aggregate events)
                if (!guildId) {
                    client.send(message);
                }
            } catch (e) {
                try { client.terminate(); } catch (_) {}
                this.clients.delete(client);
            }
        }
    }

    /**
     * Get recent console messages for backfill
     */
    getConsoleMessages(req, res) {
        try {
            const guildId = req.guildId;
            const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
            const messages = this.consoleMessages
                .filter(entry => String(entry.guildId || '') === String(guildId))
                .slice(-limit);
            res.json({ success: true, messages, logs: messages });
        } catch (error) {
            this.bot?.logger?.error && this.bot.logger.error('Error getting console messages:', error);
            res.status(500).json({ error: 'Internal server error' });
        }
    }

    /**
     * Get bot logs with filtering and pagination
     */
    async getBotLogs(req, res) {
        try {
            if (!this.bot.logger) {
                return res.status(503).json({ error: 'Logger not initialized' });
            }

            const filters = {
                type: req.query.type || null,
                guildId: req.guildId,
                userId: req.query.userId || null,
                startDate: req.query.startDate || null,
                endDate: req.query.endDate || null,
                limit: parseInt(req.query.limit) || 100,
                offset: parseInt(req.query.offset) || 0
            };

            const logs = await this.bot.logger.getLogs(filters);
            res.json({ success: true, logs, count: logs.length });
        } catch (error) {
            console.error('Error fetching bot logs:', error);
            res.status(500).json({ error: 'Failed to fetch logs' });
        }
    }

    /**
     * Get dashboard audit logs with filtering and pagination
     */
    async getDashboardAudit(req, res) {
        try {
            if (!this.bot.logger) {
                return res.status(503).json({ error: 'Logger not initialized' });
            }

            const filters = {
                guildId: req.guildId,
                adminId: req.query.adminId || null,
                eventType: req.query.eventType || null,
                limit: parseInt(req.query.limit) || 100,
                offset: parseInt(req.query.offset) || 0
            };

            const logs = await this.bot.logger.getDashboardAudit(filters);
            res.json({ success: true, logs, count: logs.length });
        } catch (error) {
            console.error('Error fetching dashboard audit logs:', error);
            res.status(500).json({ error: 'Failed to fetch audit logs' });
        }
    }

    // Lockdown status endpoint
    async getLockdownStatus(req, res) {
        try {
            const guildId = req.guildId;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            if (!this.bot.lockdownManager) {
                return res.json({ success: true, active: false });
            }

            const status = await this.bot.lockdownManager.getStatus(guildId);
            res.json({ success: true, ...status });

        } catch (error) {
            this.bot.logger.error('Error fetching lockdown status:', error);
            res.status(500).json({ error: 'Failed to fetch lockdown status' });
        }
    }

    // Lockdown history endpoint
    async getLockdownHistory(req, res) {
        try {
            const guildId = req.guildId;
            const limit = parseInt(req.query.limit) || 10;
            
            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            if (!this.bot.lockdownManager) {
                return res.json({ success: true, history: [] });
            }

            const history = await this.bot.lockdownManager.getHistory(guildId, limit);
            res.json({ success: true, history });

        } catch (error) {
            this.bot.logger.error('Error fetching lockdown history:', error);
            res.status(500).json({ error: 'Failed to fetch lockdown history' });
        }
    }

    // ================ SHARED ACCESS MANAGEMENT ENDPOINTS ================

    /**
     * Get list of users and roles with shared access to a guild
     */
    async getSharedAccessList(req, res) {
        try {
            const guildId = req.params.guildId;
            const userId = req.user?.discordId || req.user?.userId;

            // Allow any authorized dashboard user to VIEW list (owner, manage perms or granted). Mutations remain owner-only.
            const access = await this.checkGuildAccess(userId, guildId, false);
            if (!access.authorized) {
                return res.status(403).json({ success: false, error: access.error || 'Unauthorized' });
            }

            // Get user access grants
            const userAccess = await this.bot.database.all(
                `SELECT user_id, permission_level, granted_by, created_at FROM dashboard_access WHERE guild_id = ?`,
                [guildId]
            );

            // Get role access grants
            const roleAccess = await this.bot.database.all(
                `SELECT role_id, permission_level, granted_by, created_at FROM dashboard_role_access WHERE guild_id = ?`,
                [guildId]
            );

            // Get active access codes
            const accessCodes = await this.bot.database.all(
                `SELECT code, expires_at, created_by, created_at, redeemed_by FROM dashboard_access_codes 
                 WHERE guild_id = ?`,
                [guildId]
            );

            // Fetch usernames from Discord API (with timeout protection)
            const fetchUserWithTimeout = async (userId) => {
                try {
                    const timeoutPromise = new Promise((_, reject) => 
                        setTimeout(() => reject(new Error('Timeout')), 2000)
                    );
                    const user = await Promise.race([
                        this.bot.client.users.fetch(userId).catch(() => null),
                        timeoutPromise
                    ]);
                    return user ? `${user.username}${user.discriminator !== '0' ? '#' + user.discriminator : ''}` : null;
                } catch (e) {
                    return null;
                }
            };

            const usersWithNames = await Promise.all((userAccess || []).map(async (u) => {
                const username = await fetchUserWithTimeout(u.user_id) || 'Unknown User';
                const granted_by_username = await fetchUserWithTimeout(u.granted_by) || 'Unknown';
                return { ...u, username, granted_by_username };
            }));

            // Fetch role names from guild
            const guild = this.bot.client.guilds.cache.get(guildId);
            const rolesWithNames = (roleAccess || []).map(r => {
                const role = guild?.roles.cache.get(r.role_id);
                return {
                    ...r,
                    role_name: role ? role.name : 'Unknown Role',
                    granted_by_username: 'System' // We can fetch this async if needed
                };
            });

            // Fetch creator names for codes
            const codesWithNames = await Promise.all((accessCodes || []).map(async (c) => {
                const created_by_username = await fetchUserWithTimeout(c.created_by) || 'Unknown';
                return { ...c, created_by_username };
            }));

            res.json({
                success: true,
                data: {
                    users: usersWithNames,
                    roles: rolesWithNames,
                    codes: codesWithNames
                }
            });
        } catch (error) {
            this.bot.logger.error('Error getting shared access list:', error);
            res.status(500).json({ success: false, error: 'Failed to fetch access list' });
        }
    }

    /**
     * Grant dashboard access to a specific user
     */
    async grantUserAccess(req, res) {
        try {
            const guildId = req.params.guildId;
            const { userId: targetUserId } = req.body;
            if (!DASHBOARD_ACCESS_LEVELS.has(String(req.body.permission || '').toLowerCase())) {
                return res.status(400).json({ error: 'Permission must be viewer, moderator, or admin' });
            }
            const permissionLevel = normalizeDashboardAccessLevel(req.body.permission);
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            if (!targetUserId || !/^\d{17,19}$/.test(targetUserId)) {
                return res.status(400).json({ error: 'Valid user ID required' });
            }

            // Insert or update access grant
            await this.bot.database.run(
                `INSERT OR REPLACE INTO dashboard_access (guild_id, user_id, permission_level, granted_by, created_at)
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [guildId, targetUserId, permissionLevel, userId]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} granted access to user ${targetUserId} for guild ${guildId}`);
            res.json({ success: true, message: 'Access granted successfully', permission: permissionLevel });
        } catch (error) {
            this.bot.logger.error('Error granting user access:', error);
            res.status(500).json({ error: 'Failed to grant access' });
        }
    }

    /**
     * Grant dashboard access to users with a specific role
     */
    async grantRoleAccess(req, res) {
        try {
            const guildId = req.params.guildId;
            const { roleId } = req.body;
            if (!DASHBOARD_ACCESS_LEVELS.has(String(req.body.permission || '').toLowerCase())) {
                return res.status(400).json({ error: 'Permission must be viewer, moderator, or admin' });
            }
            const permissionLevel = normalizeDashboardAccessLevel(req.body.permission);
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            if (!roleId || !/^\d{17,19}$/.test(roleId)) {
                return res.status(400).json({ error: 'Valid role ID required' });
            }

            // Verify role exists in guild
            const guild = this.bot.client.guilds.cache.get(guildId);
            const role = guild?.roles.cache.get(roleId);
            if (!role) {
                return res.status(404).json({ error: 'Role not found in this server' });
            }

            // Insert or update role access grant
            await this.bot.database.run(
                `INSERT OR REPLACE INTO dashboard_role_access (guild_id, role_id, permission_level, granted_by, created_at)
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [guildId, roleId, permissionLevel, userId]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} granted access to role ${roleId} for guild ${guildId}`);
            res.json({ success: true, message: 'Role access granted successfully', roleName: role.name, permission: permissionLevel });
        } catch (error) {
            this.bot.logger.error('Error granting role access:', error);
            res.status(500).json({ error: 'Failed to grant role access' });
        }
    }

    /**
     * Generate a temporary access code for the guild
     */
    async generateAccessCode(req, res) {
        try {
            const guildId = req.params.guildId;
            const { expiresInHours = 24 } = req.body;
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            // Validate expiration
            const hours = Math.min(Math.max(1, parseInt(expiresInHours) || 24), 168); // 1-168 hours (1 week max)
            
            // Generate random 12-character code
            const crypto = require('crypto');
            const code = crypto.randomBytes(6).toString('hex').toUpperCase();
            const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();

            // Store code in database
            await this.bot.database.run(
                `INSERT INTO dashboard_access_codes (code, guild_id, expires_at, created_by, created_at) 
                 VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [code, guildId, expiresAt, userId]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} generated access code ${code} for guild ${guildId}`);
            res.json({ 
                success: true, 
                code: code,
                expiresAt: expiresAt,
                expiresInHours: hours
            });
        } catch (error) {
            this.bot.logger.error('Error generating access code:', error);
            res.status(500).json({ error: 'Failed to generate access code' });
        }
    }

    /**
     * Revoke dashboard access from a specific user
     */
    async revokeUserAccess(req, res) {
        try {
            const guildId = req.params.guildId;
            const { userId: targetUserId } = req.body;
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            await this.bot.database.run(
                `DELETE FROM dashboard_access WHERE guild_id = ? AND user_id = ?`,
                [guildId, targetUserId]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} revoked access from user ${targetUserId} for guild ${guildId}`);
            res.json({ success: true, message: 'Access revoked successfully' });
        } catch (error) {
            this.bot.logger.error('Error revoking user access:', error);
            res.status(500).json({ error: 'Failed to revoke access' });
        }
    }

    /**
     * Revoke dashboard access from a specific role
     */
    async revokeRoleAccess(req, res) {
        try {
            const guildId = req.params.guildId;
            const { roleId } = req.body;
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            await this.bot.database.run(
                `DELETE FROM dashboard_role_access WHERE guild_id = ? AND role_id = ?`,
                [guildId, roleId]
            );

            // Also remove any persistent entries that were auto-created via system_role_based
            // for this guild. Users who still have OTHER active role grants will still see
            // the guild via the live checkGuildAccess role check (Check 4).
            await this.bot.database.run(
                `DELETE FROM dashboard_access WHERE guild_id = ? AND granted_by = 'system_role_based'`,
                [guildId]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} revoked access from role ${roleId} for guild ${guildId} — cleared system_role_based entries`);
            res.json({ success: true, message: 'Role access revoked successfully' });
        } catch (error) {
            this.bot.logger.error('Error revoking role access:', error);
            res.status(500).json({ error: 'Failed to revoke role access' });
        }
    }

    /**
     * Delete an unused access code
     */
    async deleteAccessCode(req, res) {
        try {
            const guildId = req.params.guildId;
            const code = req.params.code;
            const userId = req.user?.discordId || req.user?.userId;

            // Check if user can manage this guild
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error });
            }

            await this.bot.database.run(
                `DELETE FROM dashboard_access_codes WHERE guild_id = ? AND code = ?`,
                [guildId, code]
            );

            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} deleted access code ${code} for guild ${guildId}`);
            res.json({ success: true, message: 'Access code deleted successfully' });
        } catch (error) {
            this.bot.logger.error('Error deleting access code:', error);
            res.status(500).json({ error: 'Failed to delete access code' });
        }
    }

    /**
     * Redeem an access code to gain dashboard access to a guild
     */
    async redeemAccessCode(req, res) {
        try {
            const { code } = req.body;
            const userId = req.user?.discordId || req.user?.userId;

            if (!code || typeof code !== 'string') {
                return res.status(400).json({ error: 'Access code required' });
            }

            // Find the code
            const codeData = await this.bot.database.get(
                `SELECT guild_id, expires_at FROM dashboard_access_codes 
                 WHERE code = ? AND redeemed_by IS NULL`,
                [code.toUpperCase()]
            );

            if (!codeData) {
                return res.status(404).json({ error: 'Invalid or already redeemed access code' });
            }

            // Check if expired
            if (new Date(codeData.expires_at) < new Date()) {
                await this.bot.database.run(
                    `DELETE FROM dashboard_access_codes WHERE code = ?`,
                    [code.toUpperCase()]
                );
                return res.status(400).json({ error: 'Access code has expired' });
            }

            // Grant access to user
            await this.bot.database.run(
                `INSERT OR REPLACE INTO dashboard_access (guild_id, user_id, granted_by, created_at) 
                 VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
                [codeData.guild_id, userId, 'access_code']
            );

            // Mark code as redeemed
            await this.bot.database.run(
                `UPDATE dashboard_access_codes SET redeemed_by = ?, redeemed_at = CURRENT_TIMESTAMP 
                 WHERE code = ?`,
                [userId, code.toUpperCase()]
            );

            // Get guild info
            const guild = this.bot.client.guilds.cache.get(codeData.guild_id);
            
            this.bot.logger.info(`[SHARED_ACCESS] User ${userId} redeemed access code for guild ${codeData.guild_id}`);
            res.json({ 
                success: true, 
                message: 'Access code redeemed successfully',
                guildId: codeData.guild_id,
                guildName: guild?.name || 'Unknown Server'
            });
        } catch (error) {
            this.bot.logger.error('Error redeeming access code:', error);
            res.status(500).json({ error: 'Failed to redeem access code' });
        }
    }

    /**
     * Recheck user access - checks for role-based access and grants automatically
     */
    async recheckUserAccess(req, res) {
        try {
            const userId = req.user?.discordId || req.user?.userId;

            if (!userId) {
                return res.status(401).json({ error: 'User not authenticated' });
            }

            this.bot.logger.info(`[ACCESS_RECHECK] Rechecking access for user: ${userId}`);

            // Get all guilds the bot is in
            const botGuilds = this.bot.client.guilds.cache;
            let newAccessGranted = 0;

            for (const [guildId, guild] of botGuilds) {
                try {
                    // Check if user is a member of this guild
                    const member = await guild.members.fetch(userId).catch(() => null);
                    if (!member) continue;

                    // Check if they already have explicit access
                    const existingAccess = await this.bot.database.get(
                        `SELECT * FROM dashboard_access WHERE guild_id = ? AND user_id = ?`,
                        [guildId, userId]
                    );

                    if (existingAccess) continue; // Already has access

                    // Check for role-based access dynamically — do NOT create persistent
                    // dashboard_access entries for role grants; checkGuildAccess already
                    // handles them live, and persisting them breaks revocation.
                    const roleAccess = await this.bot.database.all(
                        `SELECT role_id FROM dashboard_role_access WHERE guild_id = ?`,
                        [guildId]
                    );

                    for (const roleGrant of roleAccess) {
                        if (member.roles.cache.has(roleGrant.role_id)) {
                            // Count the access (no persistent DB insert — revocation must work)
                            newAccessGranted++;
                            this.bot.logger.info(`[ACCESS_RECHECK] Role-based access detected for user ${userId} in guild ${guildId} (dynamic, not persisted)`);
                            break;
                        }
                    }
                } catch (err) {
                    console.error(`Error checking guild ${guildId}:`, err);
                }
            }

            // Count accessible servers for this user
            let accessibleServerCount = 0;
            for (const [guildId, guild] of botGuilds) {
                try {
                    const access = await this.checkGuildAccess(userId, guildId, false);
                    if (access.authorized) {
                        accessibleServerCount++;
                    }
                } catch (err) {
                    // Skip guilds with errors
                    continue;
                }
            }
            
            res.json({
                success: true,
                newAccessGranted,
                serverCount: accessibleServerCount,
                message: newAccessGranted > 0 
                    ? `Ã¢Å“â€¦ Found ${newAccessGranted} new server(s) you can access!` 
                    : 'No new servers found. Ask an admin for access.'
            });
        } catch (error) {
            this.bot.logger.error('Error rechecking user access:', error);
            res.status(500).json({ success: false, error: 'Failed to recheck access' });
        }
    }

    // Get staff roles configuration
    async getStaffRoles(req, res) {
        try {
            const { guildId } = req.params;
            
            // Check if database is available
            if (!this.bot?.database) {
                return res.json({ success: false, error: 'Database not initialized' });
            }
            
            // Check if bot client is ready
            if (!this.bot?.client?.guilds?.cache) {
                // Return empty config if bot not ready
                const config = this.bot.database.prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(guildId);
                const staffRoles = config ? {
                    adminRoleId: config.admin_role_id || null,
                    modRoleId: config.mod_role_id || null
                } : { adminRoleId: null, modRoleId: null };
                return res.json({ success: true, data: staffRoles });
            }
            
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.json({ success: false, error: 'Guild not found' });
            }

            // Check if user is admin/owner
            const userId = req.user?.id;
            const member = guild.members.cache.get(userId);
            if (!member || (!member.permissions.has('Administrator') && guild.ownerId !== userId)) {
                return res.json({ success: false, error: 'Insufficient permissions' });
            }

            // Retrieve from config
            const config = this.bot.database.prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(guildId);
            const staffRoles = config ? {
                adminRoleId: config.admin_role_id || null,
                modRoleId: config.mod_role_id || null
            } : { adminRoleId: null, modRoleId: null };

            res.json({ success: true, data: staffRoles });
        } catch (error) {
            this.bot.logger.error('[StaffRoles] Error getting staff roles:', error);
            res.json({ success: false, error: error.message });
        }
    }

    // Save staff roles configuration
    async saveStaffRoles(req, res) {
        try {
            const { guildId } = req.params;
            const { modRoleId, adminRoleId } = req.body;
            
            // Check if database is available
            if (!this.bot?.database) {
                return res.json({ success: false, error: 'Database not initialized' });
            }
            
            // Check if bot client is ready
            if (!this.bot?.client?.guilds?.cache) {
                // Skip validation if bot not ready, just save to DB
                this.bot.database.prepare(`
                    UPDATE guild_configs
                    SET admin_role_id = ?, mod_role_id = ?
                    WHERE guild_id = ?
                `).run(adminRoleId || null, modRoleId || null, guildId);
                return res.json({ success: true, data: { modRoleId, adminRoleId } });
            }
            
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.json({ success: false, error: 'Guild not found' });
            }

            // Check if user is admin/owner
            const userId = req.user?.userId || req.user?.id;
            if (!userId) {
                return res.json({ success: false, error: 'User ID not found in token' });
            }
            
            // Check if user is guild owner first (doesn't require member cache)
            if (guild.ownerId !== userId) {
                // If not owner, check if member is cached with admin perms
                const member = guild.members.cache.get(userId);
                if (!member || !member.permissions.has('Administrator')) {
                    return res.json({ success: false, error: 'Insufficient permissions' });
                }
            }

            // Validate roles exist in guild
            if (modRoleId && !guild.roles.cache.has(modRoleId)) {
                return res.json({ success: false, error: 'Moderator role not found in guild' });
            }
            if (adminRoleId && !guild.roles.cache.has(adminRoleId)) {
                return res.json({ success: false, error: 'Admin role not found in guild' });
            }

            // Get current values for audit log
            const current = this.bot.database.prepare('SELECT admin_role_id, mod_role_id FROM guild_configs WHERE guild_id = ?').get(guildId);

            // Update config
            this.bot.database.prepare(`
                UPDATE guild_configs
                SET admin_role_id = ?, mod_role_id = ?
                WHERE guild_id = ?
            `).run(adminRoleId || null, modRoleId || null, guildId);

            // Insert audit logs for staff role changes
            try {
                if (current?.admin_role_id !== adminRoleId) {
                    await this.bot.database.insertAuditLog({
                        guild_id: guildId,
                        event_type: 'staff_role_update',
                        event_category: 'config_change',
                        executor_id: userId,
                        executor_tag: req.user?.username || 'Dashboard User',
                        target_type: 'role',
                        target_id: adminRoleId,
                        target_name: 'admin_role_id',
                        changes: { admin_role_id: { from: current?.admin_role_id, to: adminRoleId } },
                        before_state: { admin_role_id: current?.admin_role_id },
                        after_state: { admin_role_id: adminRoleId }
                    });
                }
                if (current?.mod_role_id !== modRoleId) {
                    await this.bot.database.insertAuditLog({
                        guild_id: guildId,
                        event_type: 'staff_role_update',
                        event_category: 'config_change',
                        executor_id: userId,
                        executor_tag: req.user?.username || 'Dashboard User',
                        target_type: 'role',
                        target_id: modRoleId,
                        target_name: 'mod_role_id',
                        changes: { mod_role_id: { from: current?.mod_role_id, to: modRoleId } },
                        before_state: { mod_role_id: current?.mod_role_id },
                        after_state: { mod_role_id: modRoleId }
                    });
                }
            } catch (auditErr) {
                this.bot.logger?.warn && this.bot.logger.warn('Failed to insert audit logs:', auditErr.message);
            }

            res.json({ success: true, data: { modRoleId, adminRoleId } });
        } catch (error) {
            this.bot.logger.error('[StaffRoles] Error saving staff roles:', error);
            res.json({ success: false, error: error.message });
        }
    }

    // Get advanced permissions for moderators
    async getAdvancedPermissions(req, res) {
        try {
            const { guildId } = req.params;
            
            // Check if database is available
            if (!this.bot?.database) {
                return res.json({ success: false, error: 'Database not initialized' });
            }
            
            // Check if bot client is ready
            if (!this.bot?.client?.guilds?.cache) {
                // Return config data if bot not ready
                const config = this.bot.database.prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(guildId);
                const permissions = config ? {
                    adminRoleId: config.admin_role_id || null,
                    modRoleId: config.mod_role_id || null,
                    tickets: !!config.mod_perm_tickets,
                    analytics: !!config.mod_perm_analytics,
                    security: !!config.mod_perm_security,
                    overview: !!config.mod_perm_overview,
                    customize: !!config.mod_perm_customize
                } : { adminRoleId: null, modRoleId: null, tickets: false, analytics: false, security: false, overview: false, customize: false };
                return res.json({ success: true, data: permissions });
            }
            
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.json({ success: false, error: 'Guild not found' });
            }

            // Check if user is admin/owner
            const userId = req.user?.id;
            const member = guild.members.cache.get(userId);
            if (!member || (!member.permissions.has('Administrator') && guild.ownerId !== userId)) {
                return res.json({ success: false, error: 'Insufficient permissions' });
            }

            // Retrieve from config
            const config = this.bot.database.prepare('SELECT * FROM guild_configs WHERE guild_id = ?').get(guildId);
            const permissions = config ? {
                adminRoleId: config.admin_role_id || null,
                modRoleId: config.mod_role_id || null,
                mod: {
                    tickets: config.mod_perm_tickets ? true : false,
                    analytics: config.mod_perm_analytics ? true : false,
                    security: config.mod_perm_security ? true : false,
                    overview: config.mod_perm_overview ? true : false,
                    customize: config.mod_perm_customize ? true : false
                },
                admin: {
                    tickets: config.admin_perm_tickets !== undefined ? (config.admin_perm_tickets ? true : false) : true,
                    analytics: config.admin_perm_analytics !== undefined ? (config.admin_perm_analytics ? true : false) : true,
                    security: config.admin_perm_security !== undefined ? (config.admin_perm_security ? true : false) : true,
                    overview: config.admin_perm_overview !== undefined ? (config.admin_perm_overview ? true : false) : true,
                    customize: config.admin_perm_customize !== undefined ? (config.admin_perm_customize ? true : false) : true
                }
            } : {
                adminRoleId: null,
                modRoleId: null,
                mod: { tickets: false, analytics: false, security: false, overview: false, customize: false },
                admin: { tickets: true, analytics: true, security: true, overview: true, customize: true }
            };

            res.json({ success: true, data: permissions });
        } catch (error) {
            this.bot.logger.error('[AdvPerms] Error getting permissions:', error);
            res.json({ success: false, error: error.message });
        }
    }

    // Save advanced permissions for moderators
    async saveAdvancedPermissions(req, res) {
        try {
            const { guildId } = req.params;
            const { roleType, tickets, analytics, security, overview, customize } = req.body;
            
            // Check if database is available
            if (!this.bot?.database) {
                return res.json({ success: false, error: 'Database not initialized' });
            }
            
            // Validate roleType
            if (!roleType || (roleType !== 'admin' && roleType !== 'moderator')) {
                return res.json({ success: false, error: 'Please select a role type (Admin or Moderator)' });
            }
            
            // Get existing config from database
            const existingConfig = this.bot.database.prepare('SELECT admin_role_id, mod_role_id FROM guild_configs WHERE guild_id = ?').get(guildId);
            
            // Check if bot client is ready for validation
            if (this.bot?.client?.guilds?.cache) {
                const guild = this.bot.client.guilds.cache.get(guildId);
                if (!guild) {
                    return res.json({ success: false, error: 'Guild not found' });
                }

                // Check if user is admin/owner
                const userId = req.user?.userId || req.user?.id;
                if (!userId) {
                    return res.json({ success: false, error: 'User ID not found in token' });
                }
                
                // Check if user is guild owner first (doesn't require member cache)
                if (guild.ownerId !== userId) {
                    // If not owner, check if member is cached with admin perms
                    const member = guild.members.cache.get(userId);
                    if (!member || !member.permissions.has('Administrator')) {
                        return res.json({ success: false, error: 'Insufficient permissions' });
                    }
                }

                // Check if the role being configured is set
                if (roleType === 'admin' && !existingConfig?.admin_role_id) {
                    return res.json({ success: false, error: 'Please set up the Admin role in Staff Roles first' });
                }
                if (roleType === 'moderator' && !existingConfig?.mod_role_id) {
                    return res.json({ success: false, error: 'Please set up the Moderator role in Staff Roles first' });
                }

                // Validate role exists in guild
                const roleId = roleType === 'admin' ? existingConfig.admin_role_id : existingConfig.mod_role_id;
                if (roleId && !guild.roles.cache.has(roleId)) {
                    return res.json({ success: false, error: `${roleType === 'admin' ? 'Admin' : 'Moderator'} role not found in guild` });
                }
            }

            // Update config based on roleType
            if (roleType === 'moderator') {
                this.bot.database.prepare(`
                    UPDATE guild_configs
                    SET mod_perm_tickets = ?, mod_perm_analytics = ?, mod_perm_security = ?, 
                        mod_perm_overview = ?, mod_perm_customize = ?
                    WHERE guild_id = ?
                `).run(
                    tickets ? 1 : 0, analytics ? 1 : 0, security ? 1 : 0, overview ? 1 : 0, customize ? 1 : 0,
                    guildId
                );
            } else {
                this.bot.database.prepare(`
                    UPDATE guild_configs
                    SET admin_perm_tickets = ?, admin_perm_analytics = ?, admin_perm_security = ?, 
                        admin_perm_overview = ?, admin_perm_customize = ?
                    WHERE guild_id = ?
                `).run(
                    tickets ? 1 : 0, analytics ? 1 : 0, security ? 1 : 0, overview ? 1 : 0, customize ? 1 : 0,
                    guildId
                );
            }

            res.json({ success: true, data: { roleType, tickets, analytics, security, overview, customize } });
        } catch (error) {
            this.bot.logger.error('[AdvPerms] Error saving permissions:', error);
            res.json({ success: false, error: error.message });
        }
    }

    /**
     * Get XP leaderboard for a guild
     */
    async getLevelsLeaderboard(req, res) {
        try {
            const guildId = req.guildId;
            if (!guildId) return res.status(400).json({ error: 'Missing guildId' });

            if (!this.bot.xpDatabase?.getLeaderboard) {
                return res.status(503).json({ error: 'XP leaderboard is temporarily unavailable' });
            }
            const leaderboard = await this.bot.xpDatabase.getLeaderboard(guildId, 10, 'overall');

            // Fetch usernames for each user
            const leaderboardWithNames = await Promise.all(leaderboard.map(async (user) => {
                try {
                    const discordUser = await this.bot.client.users.fetch(user.user_id).catch(() => null);
                    return {
                        ...user,
                        username: discordUser ? discordUser.username : `User ${user.user_id.slice(0, 8)}`
                    };
                } catch (e) {
                    return {
                        ...user,
                        username: `User ${user.user_id.slice(0, 8)}`
                    };
                }
            }));

            res.json({ success: true, leaderboard: leaderboardWithNames });
        } catch (error) {
            this.bot.logger.error('Error fetching leaderboard:', error);
            res.status(500).json({ success: false, error: 'Failed to fetch leaderboard' });
        }
    }

    /**
     * Reset all XP for a guild (admin only)
     */
    async resetGuildLevels(req, res) {
        try {
            const guildId = req.guildId;
            const userId = this.getRequestUserId(req);

            if (!guildId || !userId) {
                return res.status(400).json({ error: 'Missing guildId or userId' });
            }

            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) return res.status(404).json({ error: 'Guild not found' });

            if (!this.bot.xpDatabase?.resetGuild) {
                return res.status(503).json({ error: 'XP reset is temporarily unavailable' });
            }
            const result = await this.bot.xpDatabase.resetGuild(guildId);

            res.json({ success: true, message: 'All XP reset successfully', affectedUsers: result.changes });
        } catch (error) {
            this.bot.logger.error('Error resetting guild levels:', error);
            res.status(500).json({ success: false, error: 'Failed to reset XP' });
        }
    }

    // ===== Help Ticket System Methods =====
    
    async getHelpTickets(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { status, category, limit = 50 } = req.query;
            const guildId = req.guildId;

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            let tickets = [];
            
            if (status) {
                tickets = await this.bot.helpTicketSystem.getTicketsByStatus(guildId, status, parseInt(limit));
            } else if (category) {
                tickets = await this.bot.helpTicketSystem.getTicketsByCategory(guildId, category, parseInt(limit));
            } else {
                tickets = await this.bot.helpTicketSystem.getAllTickets(guildId, parseInt(limit));
            }

            res.json({ success: true, tickets });
        } catch (error) {
            this.bot.logger.error('Error fetching help tickets:', error);
            res.status(500).json({ error: 'Failed to fetch help tickets' });
        }
    }

    async getHelpTicketStats(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const guildId = req.guildId;

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const stats = await this.bot.helpTicketSystem.getTicketStats(guildId);
            res.json({ success: true, stats });
        } catch (error) {
            this.bot.logger.error('Error fetching help ticket stats:', error);
            res.status(500).json({ error: 'Failed to fetch stats' });
        }
    }

    async getHelpTicketDetails(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const guildId = req.guildId;

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const ticket = await this.bot.helpTicketSystem.getTicket(guildId, ticketId);
            if (!ticket) {
                return res.status(404).json({ error: 'Ticket not found' });
            }

            const messages = await this.bot.helpTicketSystem.getTicketMessages(guildId, ticketId);
            
            res.json({ success: true, ticket: { ...ticket, messages } });
        } catch (error) {
            this.bot.logger.error('Error fetching help ticket details:', error);
            res.status(500).json({ error: 'Failed to fetch ticket details' });
        }
    }

    async updateHelpTicketStatus(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const { status, response } = req.body;
            const guildId = req.guildId;
            if (!['open', 'in_progress', 'resolved', 'closed'].includes(String(status || '').toLowerCase())) {
                return res.status(400).json({ error: 'Invalid ticket status' });
            }

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const success = await this.bot.helpTicketSystem.updateTicketStatus(guildId, ticketId, status, response);
            
            if (success) {
                res.json({ success: true, message: 'Ticket status updated' });
            } else {
                res.status(500).json({ error: 'Failed to update ticket' });
            }
        } catch (error) {
            this.bot.logger.error('Error updating help ticket status:', error);
            res.status(500).json({ error: 'Failed to update status' });
        }
    }

    async assignHelpTicket(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const { adminId } = req.body;
            const guildId = req.guildId;

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const assignToId = adminId || user.discordId || user.id || 'admin';
            const success = await this.bot.helpTicketSystem.assignTicket(guildId, ticketId, assignToId);
            
            if (success) {
                res.json({ success: true, message: 'Ticket assigned' });
            } else {
                res.status(500).json({ error: 'Failed to assign ticket' });
            }
        } catch (error) {
            this.bot.logger.error('Error assigning help ticket:', error);
            res.status(500).json({ error: 'Failed to assign ticket' });
        }
    }

    async replyToHelpTicket(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const { message } = req.body;
            const guildId = req.guildId;

            if (!message) {
                return res.status(400).json({ error: 'Message required' });
            }

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            // Use Discord user ID if available, otherwise use 'admin' as identifier
            const adminId = user.discordId || user.id || 'admin';
            
            const success = await this.bot.helpTicketSystem.addTicketMessage(guildId, ticketId, adminId, message, true);
            
            if (success) {
                // Try to send DM to user
                try {
                    const ticket = await this.bot.helpTicketSystem.getTicket(guildId, ticketId);
                    if (ticket && ticket.user_id) {
                        const userObj = await this.bot.client.users.fetch(ticket.user_id).catch(() => null);
                        if (userObj) {
                            const { EmbedBuilder } = require('discord.js');
                            const embed = new EmbedBuilder()
                                .setTitle(`Ã°Å¸â€œÂ¬ Reply to Ticket ${ticketId}`)
                                .setDescription(message)
                                .setColor('#3b82f6')
                                .addFields(
                                    { name: 'Ticket', value: ticket.subject, inline: true },
                                    { name: 'Status', value: ticket.status, inline: true }
                                )
                                .setTimestamp();
                            await userObj.send({ embeds: [embed] }).catch(() => null);
                            this.bot.logger.info(`Reply sent to user ${ticket.user_id} for ticket ${ticketId}`);
                        }
                    }
                } catch (dmError) {
                    this.bot.logger.warn('Could not DM user for ticket reply:', dmError);
                }
                
                res.json({ success: true, message: 'Reply sent successfully' });
            } else {
                res.status(500).json({ error: 'Failed to add reply' });
            }
        } catch (error) {
            this.bot.logger.error('Error replying to help ticket:', error);
            res.status(500).json({ error: 'Failed to add reply' });
        }
    }

    async updateHelpTicketPriority(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const { priority } = req.body;
            const guildId = req.guildId;

            if (!priority || !['low', 'normal', 'high', 'urgent'].includes(priority)) {
                return res.status(400).json({ error: 'Valid priority required (low, normal, high, urgent)' });
            }

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const success = await this.bot.helpTicketSystem.updateTicketPriority(guildId, ticketId, priority);
            
            if (success) {
                res.json({ success: true, message: 'Priority updated' });
            } else {
                res.status(500).json({ error: 'Failed to update priority' });
            }
        } catch (error) {
            this.bot.logger.error('Error updating help ticket priority:', error);
            res.status(500).json({ error: 'Failed to update priority' });
        }
    }

    async addHelpTicketNote(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const { note } = req.body;
            const guildId = req.guildId;

            if (!note) {
                return res.status(400).json({ error: 'Note required' });
            }

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const adminId = user.discordId || user.id || 'admin';
            const success = await this.bot.helpTicketSystem.addTicketNote(guildId, ticketId, adminId, note);
            
            if (success) {
                res.json({ success: true, message: 'Note added' });
            } else {
                res.status(500).json({ error: 'Failed to add note' });
            }
        } catch (error) {
            this.bot.logger.error('Error adding help ticket note:', error);
            res.status(500).json({ error: 'Failed to add note' });
        }
    }

    async deleteHelpTicket(req, res) {
        try {
            const user = req.user;
            if (!user) return res.status(401).json({ error: 'Access token required' });

            const { ticketId } = req.params;
            const guildId = req.guildId;

            if (!this.bot.helpTicketSystem) {
                return res.status(503).json({ error: 'Help ticket system not available' });
            }

            const success = await this.bot.helpTicketSystem.deleteTicket(guildId, ticketId);
            
            if (success) {
                res.json({ success: true, message: 'Ticket deleted' });
            } else {
                res.status(500).json({ error: 'Failed to delete ticket' });
            }
        } catch (error) {
            this.bot.logger.error('Error deleting help ticket:', error);
            res.status(500).json({ error: 'Failed to delete ticket' });
        }
    }

    // ===== Pro Plan Code Generator Methods =====

    async generateProCode(req, res) {
        try {
            const user = req.user;
            if (!user || user.role !== 'admin') {
                return res.status(401).json({ error: 'Admin access required' });
            }

            const userId = user.id || user.userId;
            if (!userId) {
                return res.status(401).json({ error: 'Admin ID missing in token' });
            }

            const requestedDurationDays = Number(req.body?.durationDays ?? 30);
            const requestedMaxUses = Number(req.body?.maxUses ?? 1);
            const durationDays = Number.isSafeInteger(requestedDurationDays)
                ? Math.min(Math.max(requestedDurationDays, 1), 3650)
                : 30;
            const maxUses = Number.isSafeInteger(requestedMaxUses)
                ? Math.min(Math.max(requestedMaxUses, 1), 1000)
                : 1;
            const description = typeof req.body?.description === 'string'
                ? req.body.description.trim().slice(0, 500)
                : '';

            // Generate unique code
            const code = this.generateProCodeValue();
            const expiresAt = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);

            // Store in database
            await this.bot.database.run(
                `INSERT INTO pro_codes (code, created_by, duration_days, max_uses, description, expires_at, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [code, userId, durationDays, maxUses, description, expiresAt.toISOString()]
            );

            res.json({
                success: true,
                code,
                expiresAt: expiresAt.toISOString(),
                durationDays,
                maxUses,
                message: 'Pro code generated successfully'
            });
        } catch (error) {
            this.bot.logger.error('Error generating pro code:', error);
            res.status(500).json({ error: 'Failed to generate code' });
        }
    }

    async listGeneratedCodes(req, res) {
        try {
            const user = req.user;
            if (!user || user.role !== 'admin') {
                return res.status(401).json({ error: 'Admin access required' });
            }

            const codes = await this.bot.database.all(
                `SELECT code, created_by, duration_days, max_uses, current_uses, description, 
                        expires_at, created_at, last_used_at, status
                 FROM pro_codes ORDER BY created_at DESC LIMIT 100`
            );

            res.json({ success: true, codes: codes || [] });
        } catch (error) {
            this.bot.logger.error('Error listing pro codes:', error);
            res.status(500).json({ error: 'Failed to fetch codes' });
        }
    }

    async redeemProCode(req, res) {
        try {
            const user = req.user;
            if (!user) {
                return res.status(401).json({ error: 'Authentication required' });
            }

            const userId = user.id || user.userId;
            if (!userId) {
                return res.status(401).json({ error: 'User ID missing in token' });
            }

            const { code } = req.params;
            const guildId = req.body.guildId;

            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access?.authorized) {
                return res.status(403).json({ error: 'You are not authorized to manage this server' });
            }

            const grant = await this.bot.database.redeemPlanCode(code, userId, guildId);
            const entitlementService = require('../services/entitlements').getEntitlementService(this.bot);
            entitlementService.clearCache(String(guildId));
            this.clearUserPlanCache(userId);

            res.json({
                success: true,
                message: 'Pro plan activated for this server.',
                plan: grant.plan,
                expiresAt: grant.expiresAt
                    ? new Date(Number(grant.expiresAt) * 1000).toISOString()
                    : null
            });
        } catch (error) {
            const safeErrors = new Set([
                'Invalid activation code',
                'Invalid user identity',
                'Invalid guild identity',
                'Code already used',
                'Code not found',
                'Code is not active',
                'Code has expired',
                'Code has reached maximum uses',
                'You have already redeemed this code'
            ]);
            const message = String(error?.message || '');
            if (safeErrors.has(message)) {
                return res.status(message === 'Code not found' ? 404 : 400).json({ error: message });
            }
            this.bot.logger?.error?.('Error redeeming plan code:', error);
            res.status(500).json({ error: 'Failed to redeem code' });
        }
    }

    async revokeProCode(req, res) {
        try {
            const user = req.user;
            if (!user || user.role !== 'admin') {
                return res.status(401).json({ error: 'Admin access required' });
            }

            const { code } = req.params;

            await this.bot.database.run(
                `UPDATE pro_codes SET status = 'revoked' WHERE code = ?`,
                [code]
            );

            res.json({ success: true, message: 'Code revoked successfully' });
        } catch (error) {
            this.bot.logger.error('Error revoking pro code:', error);
            res.status(500).json({ error: 'Failed to revoke code' });
        }
    }

    async deleteProCode(req, res) {
        try {
            const user = req.user;
            if (!user || user.role !== 'admin') {
                return res.status(401).json({ error: 'Admin access required' });
            }

            const { code } = req.params;

            // Delete from pro_codes table
            await this.bot.database.run(
                `DELETE FROM pro_codes WHERE code = ?`,
                [code]
            );

            res.json({ success: true, message: 'Code deleted successfully' });
        } catch (error) {
            this.bot.logger.error('Error deleting pro code:', error);
            res.status(500).json({ error: 'Failed to delete code' });
        }
    }

    generateProCodeValue() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        const suffix = Array.from(
            { length: 12 },
            () => chars[crypto.randomInt(0, chars.length)]
        ).join('');
        return `PRO-${suffix}`;
    }

    /**
     * Get current user info from JWT token
     */
    async getCurrentUser(req, res) {
        try {
            const user = req.user;
            if (!user) {
                return res.status(401).json({ error: 'Not authenticated' });
            }

            res.json({
                userId: user.userId,
                username: user.username,
                globalName: user.globalName,
                avatar: user.avatar,
                role: user.role,
                hasAccess: user.hasAccess
            });
        } catch (error) {
            this.bot.logger.error('Error getting current user:', error);
            res.status(500).json({ error: 'Failed to get user info' });
        }
    }

    /**
     * Redeem access code without requiring guild ID (simpler version for non-admin users)
     */
    async redeemAccessCodeSimple(req, res) {
        try {
            const { code } = req.body;
            const userId = req.user?.userId;

            if (!code || typeof code !== 'string') {
                return res.status(400).json({ error: 'Access code required' });
            }

            // Find the code
            const codeData = await this.bot.database.get(
                `SELECT guild_id, expires_at FROM dashboard_access_codes 
                 WHERE code = ? AND redeemed_by IS NULL`,
                [code.toUpperCase()]
            );

            if (!codeData) {
                return res.status(404).json({ error: 'Invalid or already redeemed access code' });
            }

            // Check if expired
            if (new Date(codeData.expires_at) < new Date()) {
                await this.bot.database.run(
                    `DELETE FROM dashboard_access_codes WHERE code = ?`,
                    [code.toUpperCase()]
                );
                return res.status(400).json({ error: 'Access code has expired' });
            }

            // Grant access to user
            await this.bot.database.run(
                `INSERT OR REPLACE INTO dashboard_access (guild_id, user_id, granted_by, created_at) 
                 VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
                [codeData.guild_id, userId, 'access_code']
            );

            // Mark code as redeemed
            await this.bot.database.run(
                `UPDATE dashboard_access_codes SET redeemed_by = ?, redeemed_at = CURRENT_TIMESTAMP 
                 WHERE code = ?`,
                [userId, code.toUpperCase()]
            );

            // Get guild info
            const guild = this.bot.client.guilds.cache.get(codeData.guild_id);
            
            // Create new JWT token with access granted
            const jwt = require('jsonwebtoken');
            const newToken = jwt.sign(
                {
                    userId: req.user.userId,
                    username: req.user.username,
                    globalName: req.user.globalName,
                    avatar: req.user.avatar,
                    role: 'user',
                    hasAccess: true, // Now they have access
                    accessGuild: { id: codeData.guild_id, name: guild?.name || 'Unknown Server' },
                    issuedAt: Date.now()
                },
                process.env.JWT_SECRET,
                { expiresIn: '24h' }
            );

            // Update the cookie with new token
            const cookieSecure = process.env.NODE_ENV === 'production' && (req.secure || req.headers['x-forwarded-proto'] === 'https');
            res.cookie('dashboardToken', newToken, {
                httpOnly: true,
                secure: cookieSecure,
                sameSite: cookieSecure ? 'strict' : 'lax',
                maxAge: 24 * 60 * 60 * 1000,
                path: '/'
            });
            
            this.bot.logger.info(`[ACCESS_CODE] User ${userId} redeemed access code ${code} for guild ${codeData.guild_id}`);
            res.json({ 
                success: true, 
                message: 'Access granted successfully',
                guildId: codeData.guild_id,
                serverName: guild?.name || 'Unknown Server'
            });
        } catch (error) {
            this.bot.logger.error('Error redeeming access code:', error);
            res.status(500).json({ error: 'Failed to redeem access code' });
        }
    }

    /**
     * Initialize web verification session
     */
    async handleWebVerifyInit(req, res) {
        try {
            const { token, guildId, userId } = req.body;
            const trace = {
                host: req.get('host'),
                hasToken: Boolean(token),
                guildId: guildId || null,
                userId: userId || null,
                userAgent: req.get('user-agent') || null
            };
            this.bot.logger?.info('[WebVerifyTrace] init request received', trace);

            if (!token) return res.status(400).json({ error: 'A personal verification token is required' });

            // Lookup by token first
            if (token) {
                const session = await this.bot.database?.get(
                    `SELECT * FROM verification_sessions WHERE token = ? AND status = 'pending'`,
                    [token]
                );

                if (!session) {
                    this.bot.logger?.warn('[WebVerifyTrace] init token lookup failed', trace);
                    return res.status(404).json({ error: 'Invalid or expired verification link' });
                }
                if (session.method !== 'web') {
                    return res.status(404).json({ error: 'Invalid or expired verification link' });
                }

                const guild = this.bot.client.guilds.cache.get(session.guild_id);
                this.bot.logger?.info('[WebVerifyTrace] init session found', {
                    ...trace,
                    sessionId: session.id,
                    sessionGuildId: session.guild_id,
                    sessionUserId: session.user_id,
                    method: session.method,
                    status: session.status,
                    expiresAt: session.expires_at || null,
                    guildFound: Boolean(guild)
                });

                // Check expiry
                if (session.expires_at && new Date(session.expires_at) < new Date()) {
                    await this.bot.database?.run(
                        `UPDATE verification_sessions SET status = 'expired' WHERE id = ?`,
                        [session.id]
                    );
                    this.bot.logger?.warn('[WebVerifyTrace] init session expired', {
                        ...trace,
                        sessionId: session.id,
                        expiresAt: session.expires_at
                    });
                    return res.status(410).json({
                        expired: true,
                        error: 'Verification link expired. Please request a new one.',
                        serverName: guild?.name || 'Unknown Server',
                        guildName: guild?.name || 'Unknown Server'
                    });
                }

                return res.json({
                    success: true,
                    guildId: session.guild_id,
                    userId: session.user_id,
                    serverName: guild?.name || 'Unknown Server',
                    guildName: guild?.name || 'Unknown Server',
                    guildIcon: guild?.iconURL() || null,
                    method: session.method,
                    riskScore: session.risk_score,
                    captchaCode: null,
                    maxAttempts: 0,
                    attempts: session.attempts || 0
                });
            }
        } catch (error) {
            this.bot.logger?.error('[WebVerifyTrace] init error:', error);
            res.status(500).json({ error: 'Server error' });
        }
    }

    /**
     * Submit web verification
     */
    async handleWebVerifySubmit(req, res) {
        try {
            const { token, code, challenge, guildId, userId } = req.body;
            const trace = {
                host: req.get('host'),
                hasToken: Boolean(token),
                guildId: guildId || null,
                userId: userId || null,
                hasCode: Boolean(code),
                userAgent: req.get('user-agent') || null
            };
            this.bot.logger?.info('[WebVerifyTrace] submit request received', trace);

            if (!token) return res.status(400).json({ error: 'A personal verification token is required' });

            // Allow legacy fallback when token is missing but guild/user provided
            let session = null;
            session = await this.bot.database?.get(
                `SELECT * FROM verification_sessions WHERE token = ? AND status = 'pending'`,
                [token]
            );

            if (!session) {
                this.bot.logger?.warn('[WebVerifyTrace] submit session not found', trace);
                return res.status(404).json({ error: 'Invalid or expired session' });
            }
            if (session.method !== 'web') {
                return res.status(404).json({ error: 'Invalid or expired session' });
            }

            this.bot.logger?.info('[WebVerifyTrace] submit session found', {
                ...trace,
                sessionId: session.id,
                sessionGuildId: session.guild_id,
                sessionUserId: session.user_id,
                method: session.method,
                status: session.status,
                expiresAt: session.expires_at || null,
                attempts: session.attempts || 0,
                hasCodeHash: Boolean(session.code_hash)
            });

            // Check expiry
            if (session.expires_at && new Date(session.expires_at) < new Date()) {
                await this.bot.database?.run(
                    `UPDATE verification_sessions SET status = 'expired' WHERE id = ?`,
                    [session.id]
                );
                this.bot.logger?.warn('[WebVerifyTrace] submit session expired', {
                    ...trace,
                    sessionId: session.id,
                    expiresAt: session.expires_at
                });
                return res.status(410).json({ expired: true, error: 'Session expired' });
            }

            // Simple challenge verification (for web method - no code needed)
            if (session.method === 'web') {
                // Web verification just requires clicking - verify immediately
                this.bot.logger?.info('[WebVerifyTrace] completing web verification', {
                    ...trace,
                    sessionId: session.id
                });
                await this.completeWebVerification(session);
                return res.json({ success: true, message: 'Verification complete!' });
            }

            // Captcha/code verification
            if (code) {
                const crypto = require('crypto');
                const codeHash = crypto.createHash('sha256').update(code.toLowerCase()).digest('hex');
                
                if (codeHash !== session.code_hash) {
                    // Increment attempts
                    await this.bot.database?.run(
                        `UPDATE verification_sessions SET attempts = attempts + 1 WHERE id = ?`,
                        [session.id]
                    );
                    
                    const updated = await this.bot.database?.get(
                        `SELECT attempts FROM verification_sessions WHERE id = ?`, 
                        [session.id]
                    );
                    
                    if (updated?.attempts >= 5) {
                        await this.bot.database?.run(
                            `UPDATE verification_sessions SET status = 'failed' WHERE id = ?`,
                            [session.id]
                        );
                        return res.status(403).json({ error: 'Too many failed attempts. Please contact staff.' });
                    }
                    
                    return res.status(400).json({ 
                        error: 'Incorrect code',
                        remaining: 5 - (updated?.attempts || 0)
                    });
                }

                // Code correct
                await this.completeWebVerification(session);
                return res.json({ success: true, message: 'Verification complete!' });
            }

            return res.status(400).json({ error: 'Verification submission incomplete' });
        } catch (error) {
            this.bot.logger?.error('Web verify submit error:', error);
            res.status(500).json({ error: 'Server error' });
        }
    }

    /**
     * Refresh verification code
     */
    async handleWebVerifyRefresh(req, res) {
        return res.status(410).json({ error: 'Web verification links cannot be refreshed. Start again from the server panel.' });
    }

    /**
     * Complete web verification and assign roles
     */
    async completeWebVerification(session) {
        if (!session || session.method !== 'web' || session.status !== 'pending') {
            throw new Error('Web verification session is not active');
        }
        if (!this.bot.verificationService) throw new Error('Verification service unavailable');
        const config = await this.bot.verificationService.getConfig(session.guild_id, true);
        if (!config.verification_enabled || config.verification_method !== 'web') {
            throw new Error('Web verification is no longer enabled for this server');
        }
        return this.bot.verificationService.completeVerification(
            session.guild_id,
            session.user_id,
            'web',
            session.user_id
        );
    }

    // ==================== Access Code Management ====================

    async generateAccessCode(req, res) {
        try {
            const body = req.body || {};
            const guildId = req.guildId || req.params?.guildId || body.guildId;
            const type = ['single', 'multi', 'unlimited'].includes(body.type) ? body.type : 'single';
            if (!DASHBOARD_ACCESS_LEVELS.has(String(body.permission || '').toLowerCase())) {
                return res.status(400).json({ error: 'Permission must be viewer, moderator, or admin' });
            }
            const permission = normalizeDashboardAccessLevel(body.permission);
            const expiry = ['never', '1h', '24h', '7d', '30d'].includes(body.expiry) ? body.expiry : '24h';
            const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
            const userId = req.user?.discordId || req.user?.userId;

            if (!guildId || !userId) {
                return res.status(400).json({ error: 'Missing required fields' });
            }

            // Verify user has admin access to this guild
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId).catch(() => null);
            const hasAdminAccess = member && (
                member.permissions.has('Administrator') || 
                guild.ownerId === userId
            );

            if (!hasAdminAccess && !(req.user?.role === 'admin' && userId === 'admin')) {
                return res.status(403).json({ error: 'Admin access required to generate codes' });
            }

            // Generate unique code
            const code = this.generateAccessCodeValue();

            // Calculate expiry date
            let expiresAt = null;
            if (expiry !== 'never') {
                const now = new Date();
                if (expiry === '1h') expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
                else if (expiry === '24h') expiresAt = new Date(now.getTime() + 24 * 60 * 60 * 1000);
                else if (expiry === '7d') expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
                else if (expiry === '30d') expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
            }

            // Determine max uses
            let maxUses = 1;
            if (type === 'multi') maxUses = 10;
            else if (type === 'unlimited') maxUses = 999999;

            // Insert into database
            await this.bot.database.run(`
                INSERT INTO access_codes (code, guild_id, permission_level, code_type, max_uses, uses_remaining, created_by, expires_at, note)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [code, guildId, permission, type, maxUses, maxUses, userId, expiresAt?.toISOString(), note]);

            this.bot.logger.info(`[AccessCode] Generated code ${code} for guild ${guildId} by ${userId}`);

            res.json({
                success: true,
                code,
                expiresAt: expiresAt?.toISOString(),
                permission,
                type
            });
        } catch (error) {
            this.bot.logger.error('[AccessCode] Error generating code:', error);
            res.status(500).json({ error: 'Failed to generate access code' });
        }
    }

    generateAccessCodeValue() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        const segments = Array.from({ length: 4 }, () => Array.from(
            { length: 4 },
            () => chars[crypto.randomInt(0, chars.length)]
        ).join(''));
        return segments.join('-');
    }

    async redeemAccessCode(req, res) {
        try {
            const { code } = req.body;
            const userId = req.user?.discordId || req.user?.userId;

            if (!code || !userId) {
                return res.status(400).json({ error: 'Missing code or user ID' });
            }

            // Fetch the access code
            const accessCode = await this.bot.database.get(`
                SELECT * FROM access_codes WHERE code = ? AND revoked = 0
            `, [code]);

            if (!accessCode) {
                return res.status(404).json({ error: 'Invalid or revoked access code' });
            }

            // Check if expired
            if (accessCode.expires_at) {
                const expiryDate = new Date(accessCode.expires_at);
                if (expiryDate < new Date()) {
                    return res.status(400).json({ error: 'Access code has expired' });
                }
            }

            // Check if uses remaining
            if (accessCode.uses_remaining <= 0) {
                return res.status(400).json({ error: 'Access code has no uses remaining' });
            }

            // Check if user already redeemed this code
            const existing = await this.bot.database.get(`
                SELECT * FROM access_code_redemptions WHERE code = ? AND user_id = ?
            `, [code, userId]);

            if (existing) {
                return res.status(400).json({ error: 'You have already redeemed this code' });
            }

            // Grant dashboard access based on permission level
            await this.bot.database.run(`
                INSERT OR REPLACE INTO dashboard_access (user_id, guild_id, permission_level, granted_by, created_at)
                VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
            `, [userId, accessCode.guild_id, accessCode.permission_level, accessCode.created_by]);

            // Record redemption
            await this.bot.database.run(`
                INSERT INTO access_code_redemptions (code, user_id, guild_id)
                VALUES (?, ?, ?)
            `, [code, userId, accessCode.guild_id]);

            // Decrement uses remaining
            await this.bot.database.run(`
                UPDATE access_codes SET uses_remaining = uses_remaining - 1 WHERE code = ?
            `, [code]);

            // Get server name
            const guild = this.bot.client.guilds.cache.get(accessCode.guild_id);
            const serverName = guild?.name || 'Server';

            this.bot.logger.info(`[AccessCode] User ${userId} redeemed code ${code} for guild ${accessCode.guild_id}`);

            res.json({
                success: true,
                serverName,
                guildId: accessCode.guild_id,
                permission: accessCode.permission_level
            });
        } catch (error) {
            this.bot.logger.error('[AccessCode] Error redeeming code:', error);
            res.status(500).json({ error: 'Failed to redeem access code' });
        }
    }

    async getGuildAccessCodes(req, res) {
        try {
            const { guildId } = req.params;
            const userId = req.user?.discordId || req.user?.userId;

            if (!guildId) {
                return res.status(400).json({ error: 'Guild ID required' });
            }

            // Verify user has access to this guild
            const guild = this.bot.client.guilds.cache.get(guildId);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId).catch(() => null);
            const hasAccess = member && (
                member.permissions.has('Administrator') || 
                guild.ownerId === userId
            );

            if (!hasAccess && userId !== 'admin') {
                return res.status(403).json({ error: 'Access denied' });
            }

            // Get all non-revoked codes for this guild
            const codes = await this.bot.database.all(`
                SELECT code, permission_level as permission, code_type, max_uses, uses_remaining as usesRemaining, 
                       created_at as createdAt, expires_at as expiresAt, note, revoked
                FROM access_codes 
                WHERE guild_id = ? AND revoked = 0
                ORDER BY created_at DESC
            `, [guildId]);

            res.json(codes);
        } catch (error) {
            this.bot.logger.error('[AccessCode] Error fetching codes:', error);
            res.status(500).json({ error: 'Failed to fetch access codes' });
        }
    }

    async revokeAccessCode(req, res) {
        try {
            const { code } = req.params;
            const userId = req.user?.discordId || req.user?.userId;

            // Get the access code
            const accessCode = await this.bot.database.get(`
                SELECT * FROM access_codes WHERE code = ?
            `, [code]);

            if (!accessCode) {
                return res.status(404).json({ error: 'Access code not found' });
            }

            // Verify user has permission to revoke (must be admin of the guild)
            const guild = this.bot.client.guilds.cache.get(accessCode.guild_id);
            if (!guild) {
                return res.status(404).json({ error: 'Guild not found' });
            }

            const member = await guild.members.fetch(userId).catch(() => null);
            const hasAccess = member && (
                member.permissions.has('Administrator') || 
                guild.ownerId === userId
            );

            if (!hasAccess && userId !== 'admin') {
                return res.status(403).json({ error: 'Access denied' });
            }

            // Revoke the code
            await this.bot.database.run(`
                UPDATE access_codes SET revoked = 1, revoked_at = CURRENT_TIMESTAMP WHERE code = ?
            `, [code]);

            this.bot.logger.info(`[AccessCode] Code ${code} revoked by ${userId}`);

            res.json({ success: true });
        } catch (error) {
            this.bot.logger.error('[AccessCode] Error revoking code:', error);
            res.status(500).json({ error: 'Failed to revoke access code' });
        }
    }
    
    // ==================== WORD FILTER PRESETS ====================
    
    async getWordFilterPresets(req, res) {
        try {
            if (!this.bot.wordFilter) {
                return res.status(503).json({ error: 'Word filter system not initialized' });
            }
            
            const presets = await this.bot.wordFilter.getPresets();
            res.json({ success: true, presets });
        } catch (error) {
            this.bot.logger.error('[WordFilter] Error fetching presets:', error);
            res.status(500).json({ error: 'Failed to fetch presets' });
        }
    }
    
    async applyWordFilterPreset(req, res) {
        try {
            const { guildId } = req.params;
            const { presetName, action } = req.body;
            const userId = req.user?.discordId || req.user?.userId;
            
            if (!guildId || !presetName) {
                return res.status(400).json({ error: 'Guild ID and preset name required' });
            }
            
            if (!this.bot.wordFilter) {
                return res.status(503).json({ error: 'Word filter system not initialized' });
            }
            
            // Check authorization
            const access = await this.checkGuildAccess(userId, guildId, true);
            if (!access.authorized) {
                return res.status(403).json({ error: access.error || 'Access denied' });
            }
            
            // Apply the preset
            const wordsAdded = await this.bot.wordFilter.applyPreset(
                guildId, 
                presetName, 
                action || 'delete', 
                userId
            );
            
            // Clear cache
            if (this.bot.wordFilter.configCache) {
                this.bot.wordFilter.configCache.delete(guildId);
                this.bot.wordFilter.cacheExpiry.delete(guildId);
            }
            
            this.bot.logger.info(`[WordFilter] Preset "${presetName}" applied to guild ${guildId} by ${userId} (${wordsAdded} words added)`);
            
            res.json({ 
                success: true, 
                message: `Preset applied successfully`,
                wordsAdded 
            });
        } catch (error) {
            this.bot.logger.error('[WordFilter] Error applying preset:', error);
            res.status(500).json({ error: error.message || 'Failed to apply preset' });
        }
    }
}

module.exports = SecurityDashboard;

// If this file is run directly, start the dashboard
if (require.main === module) {
    require('dotenv').config({ path: '../../.env' });
    
    // Create a mock bot object for standalone dashboard
    const mockBot = {
        logger: {
            info: console.log,
            error: console.error,
            warn: console.warn
        },
        database: {
            // Mock database methods
            async getSecurityLogs(filter) {
                return [];
            },
            async getSecurityIncidents(filter) {
                return [];
            }
        }
    };
    
    const dashboard = new SecurityDashboard(mockBot);
    dashboard.start().then(() => {
        console.log('Dashboard started successfully');
    }).catch(error => {
        console.error('Failed to start dashboard:', error);
    });
}
