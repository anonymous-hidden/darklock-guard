/**
 * Darklock Platform - Secure Admin Authentication
 * 
 * SECURITY ARCHITECTURE:
 * - Admin-only access (roles: owner, admin)
 * - Argon2id password hashing with a dedicated external pepper
 * - JWT tokens in httpOnly secure cookies
 * - Rate limiting on signin endpoint
 * - Generic error messages to prevent user enumeration
 * - Audit logging for all authentication events
 * - Environment variables for all secrets (fail-fast if missing)
 */

const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const rateLimit = require('express-rate-limit');

// Database
const db = require('../utils/database');
const { getHardwareSecurityHub } = require('../services/HardwareSecurityHubService');
const AdminSessions = require('../services/AdminSessionService');
const { hashPassword, verifyPassword } = require('../services/PasswordHasher');
const {
    buildStructuredLogEvent,
    fingerprintAuditValue,
    sanitizeForLog,
} = require('../../src/security/LogSanitizer');

// Environment validator - fail-fast if secrets missing
const { requireEnv } = require('../utils/env-validator');

// ============================================================================
// ENVIRONMENT VALIDATION - Fail hard if secrets are missing
// ============================================================================

// SECURITY: Admin JWT must use a DIFFERENT secret than user JWT
const ADMIN_JWT_SECRET = requireEnv('ADMIN_JWT_SECRET');
const PASSWORD_HASH_ALGORITHM = 'Argon2id';
const BCRYPT_ROUNDS = 12; // Legacy export retained for one release.
const DUMMY_BCRYPT_HASH = '$2b$12$LQv3c1yqBWVHxkd0LHAkCOYz6TtxMQJqhN8/X4.V1VqOG0iM1f9Oe';

// ============================================================================
// RATE LIMITING - Prevent brute force attacks
// ============================================================================

const signinLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 5, // 5 attempts per window
    message: { success: false, error: 'Too many login attempts. Please try again later.' },
    standardHeaders: true,
    legacyHeaders: false
});

const rfidStatusLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 90,
    message: { success: false, error: 'Hardware verification is temporarily unavailable.' },
    standardHeaders: true,
    legacyHeaders: false
});

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Get client IP address, handling proxies
 */
function getClientIP(req) {
    return req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
           req.headers['x-real-ip'] ||
           req.connection?.remoteAddress ||
           req.ip ||
           'unknown';
}

/**
 * Generate secure random ID
 */
function generateId() {
    return crypto.randomUUID();
}

function logAuthenticationFailure(event, error, req) {
    console.error(JSON.stringify(buildStructuredLogEvent(event, {
        error: sanitizeForLog(error),
    }, { correlationId: req?.correlationId })));
}

/**
 * Log admin authentication events for audit trail
 */
async function logAdminAudit(eventType, adminId, details, req) {
    try {
        const ip = fingerprintAuditValue(getClientIP(req), ADMIN_JWT_SECRET);
        const userAgent = fingerprintAuditValue(req.headers['user-agent'], ADMIN_JWT_SECRET);
        const now = new Date().toISOString();

        await db.run(`
            INSERT INTO admin_audit_log (
                id, event_type, admin_id, ip_address, user_agent, details, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            generateId(),
            String(eventType || 'ADMIN_AUTH_EVENT').replace(/[^A-Z0-9_]/gi, '_').slice(0, 80),
            adminId,
            ip,
            userAgent,
            JSON.stringify(sanitizeForLog(details || {})),
            now
        ]);
    } catch (err) {
        // Log but don't fail the request - audit is secondary to auth
        console.error('[Admin Auth] Audit log error:', err.message);
    }
}

// ============================================================================
// DATABASE SCHEMA - Admin tables
// ============================================================================

/**
 * Initialize admin tables in database
 * Called during server startup
 */
async function initializeAdminTables() {
    // Admins table - separate from regular users for security isolation
    await db.run(`
        CREATE TABLE IF NOT EXISTS admins (
            id TEXT PRIMARY KEY,
            email TEXT UNIQUE NOT NULL,
            rfid_card_name TEXT,
            username TEXT,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL CHECK(role IN ('owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester', 'helper')),
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_login TEXT,
            last_login_ip TEXT,
            active INTEGER DEFAULT 1,
            auth_epoch INTEGER NOT NULL DEFAULT 0
        )
    `);

    // Migration: add username column to existing tables
    try {
        await db.run(`ALTER TABLE admins ADD COLUMN username TEXT`);
        console.log('[Admin Auth] \u2705 Migrated admins table: added username column');
    } catch (_) { /* column already exists */ }
    // Migration: add rfid_card_name column for RFID→admin mapping
    try {
        await db.run(`ALTER TABLE admins ADD COLUMN rfid_card_name TEXT`);
        console.log('[Admin Auth] ✅ Migrated admins table: added rfid_card_name column');
    } catch (_) { /* column already exists */ }
    try {
        await db.run(`ALTER TABLE admins ADD COLUMN auth_epoch INTEGER NOT NULL DEFAULT 0`);
    } catch (_) { /* column already exists */ }
    await AdminSessions.initializeSchema();
    // Audit log for all admin authentication events
    await db.run(`
        CREATE TABLE IF NOT EXISTS admin_audit_log (
            id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL,
            admin_id TEXT,
            ip_address TEXT,
            user_agent TEXT,
            details TEXT,
            created_at TEXT NOT NULL
        )
    `);

    // Indexes for performance
    await db.run(`CREATE INDEX IF NOT EXISTS idx_admins_email ON admins(email)`);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_admins_username ON admins(username) WHERE username IS NOT NULL`);
    await db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_admins_rfid_card_name ON admins(rfid_card_name) WHERE rfid_card_name IS NOT NULL`);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_admin_audit_admin_id ON admin_audit_log(admin_id)`);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_admin_audit_created_at ON admin_audit_log(created_at)`);

    console.log('[Admin Auth] ✅ Admin tables initialized');
}

// ============================================================================
// ADMIN CRUD OPERATIONS
// ============================================================================

/**
 * Create a new admin (used by CLI or owner)
 * @param {string} email - Admin email
 * @param {string} password - Plain text password (will be hashed)
 * @param {string} role - 'owner' or 'admin'
 */
async function createAdmin(email, password, role = 'admin') {
    const normalizedRole = String(role || '').trim().toLowerCase();
    const allowedRoles = ['owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester', 'helper'];
    if (!allowedRoles.includes(normalizedRole)) {
        throw new Error('Invalid admin role');
    }
    if (normalizedRole === 'owner') {
        const existingOwner = await db.get(`SELECT id FROM admins WHERE role = 'owner' LIMIT 1`);
        if (existingOwner) {
            throw new Error('The owner role already exists and cannot be assigned by this command');
        }
    }

    // Validate email format
    email = String(email || '').trim().toLowerCase();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        throw new Error('Invalid email format');
    }

    // Validate password strength
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
        throw new Error('Password must be at least 12 characters');
    }

    const passwordHash = await hashPassword(password);

    const now = new Date().toISOString();
    const id = generateId();

    await db.run(`
        INSERT INTO admins (id, email, password_hash, role, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `, [id, email, passwordHash, normalizedRole, now, now]);

    console.log('[Admin Auth] Created an admin account');
    return { id, email, role: normalizedRole };
}

/**
 * Get admin by email or username (case-insensitive)
 */
async function getAdminByEmail(identifier) {
    const lower = identifier.toLowerCase();
    return db.get(
        `SELECT * FROM admins WHERE (email = ? OR username = ?) AND active = 1`,
        [lower, lower]
    );
}

async function verifyAdminCredentials(identifier, password) {
    const normalizedIdentifier = typeof identifier === 'string' ? identifier.trim() : '';
    const candidatePassword = typeof password === 'string' ? password : '';
    const admin = normalizedIdentifier ? await getAdminByEmail(normalizedIdentifier) : null;
    const verification = await verifyPassword(
        candidatePassword,
        admin?.password_hash || DUMMY_BCRYPT_HASH
    );
    if (!admin || !verification.valid) return null;

    if (verification.needsRehash) {
        await db.run(
            'UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = ?',
            [await hashPassword(candidatePassword), new Date().toISOString(), admin.id]
        );
    }
    return admin;
}

function safeStringEqual(left, right) {
    if (typeof left !== 'string' || typeof right !== 'string') return false;
    const leftHash = crypto.createHash('sha256').update(left, 'utf8').digest();
    const rightHash = crypto.createHash('sha256').update(right, 'utf8').digest();
    return crypto.timingSafeEqual(leftHash, rightHash);
}

async function setAdminSessionCookie(res, admin, maxAge = 8 * 60 * 60 * 1000) {
    const issued = generateAdminToken(admin, maxAge);
    await AdminSessions.registerSession({
        adminId: admin.id,
        authEpoch: Number(admin.auth_epoch || 0),
        jti: issued.jti,
        expiresAt: issued.expiresAt
    });
    AdminSessions.setCookie(res, issued.token, maxAge);
}

function rfidFlowCookieName() {
    return process.env.NODE_ENV === 'production'
        ? '__Secure-darklock_admin_rfid'
        : 'darklock_admin_rfid';
}

function setRfidFlowCookie(res, challengeToken, expiresAt) {
    const remainingMs = Math.max(1_000, Math.min(5 * 60 * 1000, Date.parse(expiresAt) - Date.now()));
    res.cookie(rfidFlowCookieName(), challengeToken, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        maxAge: remainingMs,
        path: '/signin/rfid'
    });
}

function clearRfidFlowCookie(res) {
    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/signin/rfid'
    };
    res.clearCookie(rfidFlowCookieName(), options);
    res.clearCookie('admin_rfid_flow', options);
    res.clearCookie('admin_rfid_flow', { ...options, secure: true, domain: '.darklock.net' });
}

function getRequestBinding(req) {
    return crypto
        .createHmac('sha256', ADMIN_JWT_SECRET)
        .update(getClientIP(req), 'utf8')
        .digest('hex');
}

function challengeMatchesRequest(status, req) {
    return safeStringEqual(status?.metadata?.requestBinding, getRequestBinding(req));
}

async function startAdminRfidChallenge(admin, req, res) {
    const hub = getHardwareSecurityHub();
    if (!hub.isEnabled()) throw new Error('hardware_unavailable');

    const cards = await hub.listCards();
    const enrolledCard = cards.find((card) => (
        card.enabled
        && card.allowedPurposes?.includes('admin-login')
        && safeStringEqual(card.label, admin.rfid_card_name)
    ));
    if (!enrolledCard) throw new Error('factor_unavailable');

    const challenge = await hub.createChallenge({
        purpose: 'admin-login',
        adminUserId: admin.id,
        ttlSeconds: 120,
        metadata: {
            primaryAuthenticatedAt: new Date().toISOString(),
            requestBinding: getRequestBinding(req),
            expectedCardId: enrolledCard.id
        }
    });
    setRfidFlowCookie(res, challenge.challengeToken, challenge.expiresAt);
    return challenge;
}

/**
 * Get admin by ID
 */
async function getAdminById(id) {
    return db.get(`SELECT * FROM admins WHERE id = ? AND active = 1`, [id]);
}

/**
 * Update admin's last login timestamp
 */
async function updateLastLogin(adminId, ip) {
    const now = new Date().toISOString();
    await db.run(`
        UPDATE admins SET last_login = ?, last_login_ip = ?, updated_at = ?
        WHERE id = ?
    `, [now, ip, now, adminId]);
}

// ============================================================================
// JWT TOKEN MANAGEMENT
// ============================================================================

/**
 * Generate JWT token for authenticated admin
 * Short-lived (1 hour) for security
 */
function generateAdminToken(admin, maxAge = 8 * 60 * 60 * 1000) {
    const jti = generateId();
    const expiresIn = Math.max(60, Math.ceil(maxAge / 1000));
    const token = jwt.sign(
        {
            adminId: admin.id,
            authEpoch: Number(admin.auth_epoch || 0),
            type: 'admin' // Distinguishes from regular user tokens
        },
        ADMIN_JWT_SECRET,
        { expiresIn, jwtid: jti }
    );
    return {
        token,
        jti,
        expiresAt: new Date(Date.now() + (expiresIn * 1000)).toISOString()
    };
}

/**
 * Verify and decode admin JWT token
 */
function verifyAdminToken(token) {
    try {
        const decoded = jwt.verify(token, ADMIN_JWT_SECRET);
        
        // Ensure this is an admin token, not a regular user token
        if (decoded.type !== 'admin' || !decoded.adminId || !decoded.jti || !Number.isInteger(decoded.authEpoch)) {
            return null;
        }
        
        return decoded;
    } catch (err) {
        return null;
    }
}

// ============================================================================
// AUTHENTICATION MIDDLEWARE
// ============================================================================

/**
 * Middleware to protect admin-only routes
 * Validates JWT from httpOnly cookie
 * Rejects non-admin tokens
 */
async function requireAdminAuth(req, res, next) {
    const token = AdminSessions.readCookie(req);

    if (!token) {
        // Redirect to signin for page requests, 401 for API
        if (req.accepts('html')) {
            return res.redirect('/signin');
        }
        return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    const decoded = verifyAdminToken(token);

    if (!decoded) {
        // Clear invalid cookie
        AdminSessions.clearCookies(res);

        if (req.accepts('html')) {
            return res.redirect('/signin');
        }
        return res.status(401).json({ success: false, error: 'Invalid or expired session' });
    }

    // Verify admin still exists and is active
    const admin = await getAdminById(decoded.adminId);
    if (!admin
        || Number(admin.auth_epoch || 0) !== decoded.authEpoch
        || !(await AdminSessions.isSessionActive(decoded))) {
        AdminSessions.clearCookies(res);

        if (req.accepts('html')) {
            return res.redirect('/signin');
        }
        return res.status(401).json({ success: false, error: 'Invalid or expired session' });
    }

    // Attach admin to request for downstream use
    req.admin = {
        id: admin.id,
        email: admin.email,
        role: admin.role
    };

    next();
}

/**
 * Middleware to require owner role
 */
function requireOwner(req, res, next) {
    if (req.admin?.role !== 'owner') {
        return res.status(403).json({ success: false, error: 'Owner access required' });
    }
    next();
}

// ============================================================================
// ROUTES
// ============================================================================

/**
 * GET /signin - Serve admin signin page
 */
router.get('/signin', async (req, res) => {
    // If already authenticated, redirect to admin dashboard
    const token = AdminSessions.readCookie(req);
    const decoded = token ? verifyAdminToken(token) : null;
    if (decoded) {
        const admin = await getAdminById(decoded.adminId);
        if (admin
            && Number(admin.auth_epoch || 0) === decoded.authEpoch
            && await AdminSessions.isSessionActive(decoded)) {
            return res.redirect('/admin');
        }
        AdminSessions.clearCookies(res);
    }

    res.sendFile(path.join(__dirname, '../views/signin.html'));
});

// RFID is a second factor. This handler intentionally shadows the legacy
// alternative-login route below until that code is moved to quarantine.
router.post('/signin/rfid', signinLimiter, (req, res) => {
    return res.status(410).json({
        success: false,
        error: 'RFID sign-in now requires your password first.',
        next: '/signin/rfid/begin',
    });
});

router.post('/signin/rfid/begin', signinLimiter, async (req, res) => {
    try {
        const identifier = req.body?.email || req.body?.username;
        const admin = await verifyAdminCredentials(identifier, req.body?.password);
        if (!admin) {
            await logAdminAudit('LOGIN_FAILED', null, { method: 'password+rfid', reason: 'invalid_credentials' }, req);
            return res.status(401).json({ success: false, error: 'Invalid credentials' });
        }
        if (!admin.rfid_card_name) {
            await logAdminAudit('LOGIN_FAILED', admin.id, { method: 'password+rfid', reason: 'factor_not_enrolled' }, req);
            return res.status(409).json({ success: false, error: 'No hardware factor is enrolled for this account.' });
        }

        const challenge = await startAdminRfidChallenge(admin, req, res);

        await logAdminAudit('HARDWARE_CHALLENGE_CREATED', admin.id, { method: 'password+rfid' }, req);
        return res.status(202).json({
            success: true,
            challengeId: challenge.id,
            expiresAt: challenge.expiresAt,
        });
    } catch (err) {
        console.error('[Admin Auth] Hardware challenge start failed:', err.message);
        return res.status(500).json({ success: false, error: 'Could not start hardware verification. Try again.' });
    }
});

router.post('/signin/rfid/status', rfidStatusLimiter, async (req, res) => {
    try {
        const challengeId = String(req.body?.challengeId || '');
        const challengeToken = req.cookies?.[rfidFlowCookieName()];
        if (!challengeId || !challengeToken) {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification is unavailable.' });
        }

        const hub = getHardwareSecurityHub();
        const status = await hub.getChallengeStatus({ challengeId, challengeToken });
        if (!status || status.purpose !== 'admin-login' || !challengeMatchesRequest(status, req)) {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification is unavailable.' });
        }

        if (status.status === 'expired' || status.status === 'consumed') {
            clearRfidFlowCookie(res);
        }
        return res.json({
            success: true,
            status: status.status,
            expiresAt: status.expiresAt
        });
    } catch (_err) {
        clearRfidFlowCookie(res);
        return res.status(401).json({ success: false, error: 'Hardware verification is unavailable.' });
    }
});

router.post('/signin/rfid/complete', signinLimiter, async (req, res) => {
    try {
        const challengeId = String(req.body?.challengeId || '');
        const challengeToken = req.cookies?.[rfidFlowCookieName()];
        if (!challengeId || !challengeToken) {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification failed.' });
        }

        const hub = getHardwareSecurityHub();
        const status = await hub.getChallengeStatus({ challengeId, challengeToken });
        if (!status || status.purpose !== 'admin-login' || !challengeMatchesRequest(status, req)) {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification failed.' });
        }
        if (status.status === 'pending') {
            return res.status(202).json({ success: false, pending: true, expiresAt: status.expiresAt });
        }
        if (status.status !== 'approved') {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification failed.' });
        }

        const admin = await getAdminById(status.adminUserId);
        const cardMatchesAccount = admin?.rfid_card_name &&
            status.approvedCardLabel &&
            safeStringEqual(admin.rfid_card_name, status.approvedCardLabel);
        if (!admin || !cardMatchesAccount) {
            clearRfidFlowCookie(res);
            await logAdminAudit('LOGIN_FAILED', status.adminUserId || null, {
                method: 'password+rfid',
                reason: 'factor_account_mismatch',
            }, req);
            return res.status(401).json({ success: false, error: 'Hardware verification failed.' });
        }

        const consumed = await hub.consumeAdminLoginChallenge({ challengeId, challengeToken });
        if (!consumed) {
            clearRfidFlowCookie(res);
            return res.status(401).json({ success: false, error: 'Hardware verification failed.' });
        }

        const ip = getClientIP(req);
        await updateLastLogin(admin.id, ip);
        await setAdminSessionCookie(res, admin, 60 * 60 * 1000);
        clearRfidFlowCookie(res);
        await logAdminAudit('LOGIN_SUCCESS', admin.id, { method: 'password+rfid' }, req);
        return res.json({ success: true, redirect: '/admin' });
    } catch (err) {
        clearRfidFlowCookie(res);
        console.error('[Admin Auth] Hardware challenge completion failed:', err.message);
        return res.status(500).json({ success: false, error: 'Could not complete hardware verification. Try again.' });
    }
});

/**
 * POST /signin - Handle admin authentication
 * Rate limited: 5 attempts per 15 minutes per IP+email
 */
router.post('/signin', signinLimiter, async (req, res) => {
    try {
        const { email, password } = req.body;

        // Validate input presence
        if (!email || !password) {
            // Log failed attempt (missing credentials)
            await logAdminAudit('LOGIN_FAILED', null, { reason: 'missing_credentials' }, req);
            
            // Generic error - don't reveal which field is missing
            return res.status(400).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        // Look up admin by email
        const admin = await getAdminByEmail(email);

        // Always verify a real hash even if the account is missing. This keeps
        // response timing from disclosing registered admin identifiers.
        // This prevents timing attacks that could enumerate valid emails
        const passwordToCheck = admin?.password_hash || DUMMY_BCRYPT_HASH;
        
        const passwordVerification = await verifyPassword(password, passwordToCheck);

        // Check both conditions together to prevent timing attacks
        if (!admin || !passwordVerification.valid) {
            await logAdminAudit('LOGIN_FAILED', admin?.id || null, { 
                email: email.toLowerCase(),
                reason: !admin ? 'user_not_found' : 'invalid_password'
            }, req);

            // Generic error - don't reveal if email exists
            return res.status(401).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        if (passwordVerification.needsRehash) {
            await db.run(
                'UPDATE admins SET password_hash = ?, updated_at = ? WHERE id = ?',
                [await hashPassword(password), new Date().toISOString(), admin.id]
            );
        }

        if (admin.require_2fa && !admin.rfid_card_name) {
            await logAdminAudit('LOGIN_FAILED', admin.id, {
                method: 'password+second-factor',
                reason: 'required_factor_not_enrolled'
            }, req);
            return res.status(503).json({
                success: false,
                error: 'Required additional authentication is not available for this account.'
            });
        }

        if (admin.rfid_card_name) {
            try {
                const challenge = await startAdminRfidChallenge(admin, req, res);
                await logAdminAudit('HARDWARE_CHALLENGE_CREATED', admin.id, { method: 'password+rfid' }, req);
                return res.status(202).json({
                    success: true,
                    rfidRequired: true,
                    challengeId: challenge.id,
                    challengeExpiresAt: challenge.expiresAt
                });
            } catch (_err) {
                await logAdminAudit('LOGIN_FAILED', admin.id, {
                    method: 'password+rfid',
                    reason: 'factor_unavailable'
                }, req);
                return res.status(503).json({
                    success: false,
                    error: 'Hardware verification is unavailable. Try again later.'
                });
            }
        }

        // Authentication successful
        const ip = getClientIP(req);
        
        // Update last login
        await updateLastLogin(admin.id, ip);

        await setAdminSessionCookie(res, admin);


        // Log successful login
        await logAdminAudit('LOGIN_SUCCESS', admin.id, { method: 'password' }, req);

        console.log(`[Admin Auth] Admin session issued for subject ${crypto.createHash('sha256').update(admin.id).digest('hex').slice(0, 16)}`);

        res.json({
            success: true,
            redirect: '/admin'
        });

    } catch (err) {
        logAuthenticationFailure('admin.signin.failure', err, req);
        
        // Generic error - don't leak internal details
        res.status(500).json({
            success: false,
            error: 'An error occurred. Please try again.'
        });
    }
});

/**
 * POST /signout - Clear admin session
 */
router.post('/signout', async (req, res) => {
    const token = AdminSessions.readCookie(req);
    const decoded = token ? verifyAdminToken(token) : null;
    AdminSessions.clearCookies(res);

    try {
        if (decoded) {
            await AdminSessions.revokeSession(decoded);
            await logAdminAudit('LOGOUT', decoded.adminId, {}, req);
        }
        return res.json({ success: true, message: 'Signed out successfully' });
    } catch (err) {
        console.error('[Admin Auth] Session revocation failed during signout:', err.message);
        return res.status(503).json({ success: false, error: 'Could not revoke the admin session.' });
    }
});

/**
 * GET /signout - Handle GET request for signout (for links)
 */
router.get('/signout', async (req, res) => {
    const token = AdminSessions.readCookie(req);
    const decoded = token ? verifyAdminToken(token) : null;
    AdminSessions.clearCookies(res);

    try {
        if (decoded) {
            await AdminSessions.revokeSession(decoded);
            await logAdminAudit('LOGOUT', decoded.adminId, {}, req);
        }
        return res.redirect('/signin');
    } catch (err) {
        console.error('[Admin Auth] Session revocation failed during signout:', err.message);
        return res.redirect('/signin?error=session-revocation-failed');
    }
});

// ============================================================================
// EXPORTS
// ============================================================================

module.exports = {
    router,
    initializeAdminTables,
    createAdmin,
    getAdminByEmail,
    getAdminById,
    requireAdminAuth,
    requireOwner,
    verifyAdminToken,
    PASSWORD_HASH_ALGORITHM,
    BCRYPT_ROUNDS
};
