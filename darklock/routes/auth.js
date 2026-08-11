/**
 * Darklock Platform - Authentication Routes
 * Handles user registration, login, logout, and session management
 * Uses Argon2id with an external pepper and JWT session tokens
 *
 * UPDATED: Now uses SQLite database instead of JSON files for persistence
 *
 * Security Features:
 * - JWT with jti (JWT ID) for session invalidation
 * - Persistent SQLite storage on /data volume
 * - Rate limiting on sensitive endpoints
 * - Session tracking with IP/device info
 * - All sessions invalidated on password change
 * - FAIL-FAST: App exits if JWT_SECRET is missing or weak
 */

const express = require('express');
const router = express.Router();
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const speakeasy = require('speakeasy');
const axios = require('axios');
const {
    generateRegistrationOptions,
    verifyRegistrationResponse,
    generateAuthenticationOptions,
    verifyAuthenticationResponse
} = require('@simplewebauthn/server');

// Fail-fast environment validation
const { getJwtSecret } = require('../utils/env-validator');

// Database (SQLite)
const db = require('../utils/database');

// Email service
const emailService = require('../utils/email');
const { hashPassword, verifyPassword } = require('../services/PasswordHasher');

// Security utilities
const {
    rateLimitMiddleware,
    generateJti
} = require('../utils/security');

/**
 * Generate a secure JWT token with jti for invalidation
 * @param {object} user - User object
 * @param {string} secret - JWT secret
 * @param {string} jti - JWT ID for session tracking
 * @param {boolean} twoFactorVerified - Whether 2FA was completed for this session
 * @param {string} expiresIn - Token expiration time
 */
function generateToken(user, secret, jti, twoFactorVerified = false, expiresIn = '7d') {
    return jwt.sign(
        {
            userId: user.id,
            username: user.username,
            email: user.email,
            role: user.role || 'user',
            twoFactorVerified, // CRITICAL: Track 2FA completion for device linking
            jti // JWT ID for session tracking/invalidation
        },
        secret,
        { expiresIn }
    );
}

/**
 * Create a new session record with jti
 */
async function createSessionRecord(userId, jti, req) {
    // Generate session ID
    const sessionId = crypto.randomBytes(16).toString('hex');

    // Database automatically cleans up expired sessions
    const session = await db.createSession({
        id: sessionId,
        jti,
        userId,
        ip: getClientIP(req),
        userAgent: req.headers['user-agent'] || 'unknown',
        device: parseUserAgent(req.headers['user-agent'])
    });
    return session;
}

/**
 * Get client IP address (handles proxies)
 */
function getClientIP(req) {
    return req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
           req.headers['x-real-ip'] ||
           req.ip ||
           req.connection?.remoteAddress ||
           'unknown';
}

/**
 * Parse user agent for device info
 */
function parseUserAgent(ua) {
    if (!ua) return 'Unknown Device';

    // Browser detection
    let browser = 'Unknown Browser';
    if (ua.includes('Firefox/')) browser = 'Firefox';
    else if (ua.includes('Edg/')) browser = 'Edge';
    else if (ua.includes('Chrome/')) browser = 'Chrome';
    else if (ua.includes('Safari/') && !ua.includes('Chrome')) browser = 'Safari';

    // OS detection
    if (ua.includes('Windows NT 10')) return `Windows • ${browser}`;
    if (ua.includes('Windows')) return `Windows • ${browser}`;
    if (ua.includes('Mac OS X')) return `macOS • ${browser}`;
    if (ua.includes('Linux')) return `Linux • ${browser}`;
    if (ua.includes('iPhone')) return 'iPhone • Safari';
    if (ua.includes('iPad')) return 'iPad • Safari';
    if (ua.includes('Android')) return `Android • ${browser}`;

    return `Unknown Device • ${browser}`;
}

/**
 * Validate password strength
 */
function validatePassword(password) {
    const errors = [];

    if (password.length < 8) {
        errors.push('Password must be at least 8 characters long');
    }
    if (!/[A-Z]/.test(password)) {
        errors.push('Password must contain at least one uppercase letter');
    }
    if (!/[a-z]/.test(password)) {
        errors.push('Password must contain at least one lowercase letter');
    }
    if (!/[0-9]/.test(password)) {
        errors.push('Password must contain at least one number');
    }
    if (!/[^A-Za-z0-9]/.test(password)) {
        errors.push('Password must contain at least one special character');
    }

    return errors;
}

/**
 * Validate email format
 */
function validateEmail(email) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
}

/**
 * Validate username
 */
function validateUsername(username) {
    const errors = [];

    if (username.length < 3) {
        errors.push('Username must be at least 3 characters long');
    }
    if (username.length > 20) {
        errors.push('Username must be 20 characters or less');
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
        errors.push('Username can only contain letters, numbers, underscores, and hyphens');
    }

    return errors;
}

/**
 * Verify JWT token silently (no cookie clearing) and check database session
 */
async function verifyTokenSilent(token, secret) {
    try {
        const decoded = jwt.verify(token, secret);

        // Check if session is still valid (not revoked) in database
        const session = await db.getSessionByJti(decoded.jti);
        if (!session || session.revokedAt) {
            return null; // Session was revoked
        }

        return decoded;
    } catch (err) {
        return null;
    }
}

/**
 * Verify JWT token (with cookie clearing on failure)
 * This is used by routes and exported for other modules
 */
async function verifyToken(token, secret) {
    return await verifyTokenSilent(token, secret);
}

// ============================================================================
// PASSKEY / WEBAUTHN HELPERS
// ============================================================================

const PASSKEY_CEREMONY_TTL_MS = 5 * 60 * 1000;
const PASSKEY_REGISTRATION_AUTH_MAX_AGE_SECONDS = 10 * 60;
const PASSKEY_KEY_BYTES = 32;
const PASSKEY_FLOW_COOKIE = 'darklock_passkey_flow';
const PASSKEY_FLOW_PATH = '/platform/auth/passkeys';
let cachedPasskeyEncryptionKey = null;

function toBase64Url(value) {
    return Buffer.from(value).toString('base64url');
}

function fromBase64Url(value) {
    return Buffer.from(value, 'base64url');
}

function getPasskeyEncryptionKey() {
    if (cachedPasskeyEncryptionKey) return cachedPasskeyEncryptionKey;

    const source = String(process.env.PASSKEY_ENCRYPTION_KEY || '').trim();
    if (!source) throw new Error('PASSKEY_ENCRYPTION_KEY is required for passkey operations');

    let key;
    if (/^[a-f0-9]{64}$/i.test(source)) {
        key = Buffer.from(source, 'hex');
    } else if (/^[A-Za-z0-9+/]+={0,2}$/.test(source)) {
        key = Buffer.from(source, 'base64');
        const canonical = key.toString('base64').replace(/=+$/, '');
        if (canonical !== source.replace(/=+$/, '')) key = null;
    }

    if (!key || key.length !== PASSKEY_KEY_BYTES) {
        if (key) key.fill(0);
        throw new Error('PASSKEY_ENCRYPTION_KEY must be a dedicated 32-byte hex or base64 key');
    }

    const jwtKeyHash = crypto.createHash('sha256').update(getJwtSecret(), 'utf8').digest();
    const passkeySourceHash = crypto.createHash('sha256').update(source, 'utf8').digest();
    if (crypto.timingSafeEqual(jwtKeyHash, passkeySourceHash)) {
        key.fill(0);
        throw new Error('PASSKEY_ENCRYPTION_KEY must not reuse JWT_SECRET');
    }

    cachedPasskeyEncryptionKey = key;
    return cachedPasskeyEncryptionKey;
}

function encryptPasskeyField(value) {
    if (value === null || value === undefined) {
        return null;
    }

    const plaintext = typeof value === 'string' ? value : JSON.stringify(value);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getPasskeyEncryptionKey(), iv);

    const ciphertext = Buffer.concat([
        cipher.update(plaintext, 'utf8'),
        cipher.final()
    ]);

    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

function decryptPasskeyField(payload) {
    if (!payload || typeof payload !== 'string') {
        return null;
    }

    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== 'v1') {
        throw new Error('Invalid encrypted passkey payload format');
    }

    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');

    const decipher = crypto.createDecipheriv('aes-256-gcm', getPasskeyEncryptionKey(), iv);
    decipher.setAuthTag(tag);

    const plaintext = Buffer.concat([
        decipher.update(ciphertext),
        decipher.final()
    ]);

    return plaintext.toString('utf8');
}

function parseJson(value, fallback = null) {
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function hashCredentialId(credentialId) {
    return crypto.createHash('sha256').update(String(credentialId)).digest('hex');
}

function getForwardedValue(headerValue) {
    if (!headerValue || typeof headerValue !== 'string') {
        return '';
    }
    return headerValue.split(',')[0].trim();
}

function getRequestHost(req) {
    return getForwardedValue(req.headers['x-forwarded-host']) || req.get('host') || '';
}

function getRequestProtocol(req) {
    return getForwardedValue(req.headers['x-forwarded-proto']) || req.protocol || (process.env.NODE_ENV === 'production' ? 'https' : 'http');
}

function isTrustedAuthHost(hostname) {
    if (!hostname) {
        return false;
    }

    return hostname === 'localhost'
        || hostname === '127.0.0.1'
        || hostname === 'darklock.net'
        || hostname.endsWith('.darklock.net');
}

function getAuthCookieDomain(req) {
    if (process.env.NODE_ENV !== 'production') {
        return undefined;
    }

    const hostHeader = getRequestHost(req);
    const hostname = hostHeader.split(':')[0].trim().toLowerCase();

    if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1') {
        return undefined;
    }

    if (hostname === 'darklock.net' || hostname.endsWith('.darklock.net')) {
        return '.darklock.net';
    }

    return undefined;
}

function buildAuthCookieOptions(req, overrides = {}) {
    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        maxAge: 7 * 24 * 60 * 60 * 1000,
        ...overrides
    };

    const domain = getAuthCookieDomain(req);
    if (domain) {
        options.domain = domain;
    }

    return options;
}

function setAuthCookie(res, req, token, overrides = {}) {
    res.cookie('darklock_token', token, buildAuthCookieOptions(req, overrides));
}

function clearAuthCookie(res, req) {
    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict'
    };

    const domain = getAuthCookieDomain(req);
    if (domain) {
        options.domain = domain;
    }

    res.clearCookie('darklock_token', options);
}

const POST_AUTH_NEXT_COOKIE = 'platform_auth_next';
const POST_AUTH_NEXT_MAX_AGE_MS = 15 * 60 * 1000;
const DEFAULT_POST_AUTH_REDIRECT = '/platform/dashboard';

function sanitizeRelativeRedirectPath(value) {
    if (typeof value !== 'string') {
        return null;
    }

    const trimmed = value.trim();
    if (!trimmed.startsWith('/')) {
        return null;
    }

    if (trimmed.startsWith('//') || trimmed.includes('\n') || trimmed.includes('\r')) {
        return null;
    }

    return trimmed;
}

function setPostAuthNextCookie(res, req, nextPath) {
    const safeNext = sanitizeRelativeRedirectPath(nextPath);
    if (!safeNext) {
        return null;
    }

    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: POST_AUTH_NEXT_MAX_AGE_MS
    };

    const domain = getAuthCookieDomain(req);
    if (domain) {
        options.domain = domain;
    }

    res.cookie(POST_AUTH_NEXT_COOKIE, safeNext, options);
    return safeNext;
}

function clearPostAuthNextCookie(res, req) {
    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/'
    };

    const domain = getAuthCookieDomain(req);
    if (domain) {
        options.domain = domain;
    }

    res.clearCookie(POST_AUTH_NEXT_COOKIE, options);
}

function getRequestedPostAuthRedirect(req) {
    const bodyNext = sanitizeRelativeRedirectPath(req.body?.next);
    if (bodyNext) {
        return bodyNext;
    }

    const queryNext = sanitizeRelativeRedirectPath(req.query?.next);
    if (queryNext) {
        return queryNext;
    }

    return sanitizeRelativeRedirectPath(req.cookies?.[POST_AUTH_NEXT_COOKIE]);
}

function consumePostAuthRedirect(req, res, fallback = DEFAULT_POST_AUTH_REDIRECT) {
    const requested = getRequestedPostAuthRedirect(req);
    clearPostAuthNextCookie(res, req);
    return requested || fallback;
}

function getProviderRedirectUri(req, provider, configuredValue) {
    const configured = (configuredValue || '').trim();
    if (configured) {
        return configured;
    }

    const hostHeader = getRequestHost(req);
    const hostname = hostHeader.split(':')[0].trim().toLowerCase();
    const protocol = getRequestProtocol(req);

    if (isTrustedAuthHost(hostname) && hostHeader) {
        return `${protocol}://${hostHeader}/platform/auth/${provider}/callback`;
    }

    return `https://platform.darklock.net/platform/auth/${provider}/callback`;
}

function getDiscordRedirectUri(req) {
    return getProviderRedirectUri(req, 'discord', process.env.PLATFORM_DISCORD_REDIRECT_URI);
}

function getGoogleRedirectUri(req) {
    return getProviderRedirectUri(req, 'google', process.env.PLATFORM_GOOGLE_REDIRECT_URI);
}

function getPasskeyHost(req) {
    return getRequestHost(req);
}

function getPasskeyRpId(req) {
    const configured = (process.env.PASSKEY_RP_ID || '')
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);

    if (configured.length > 1) {
        throw new Error('PASSKEY_RP_ID must contain exactly one relying-party ID');
    }

    if (configured.length === 1) {
        const rpID = configured[0].toLowerCase();
        if (!/^[a-z0-9.-]+$/.test(rpID) || rpID.includes('..') || rpID.startsWith('.') || rpID.endsWith('.')) {
            throw new Error('PASSKEY_RP_ID is invalid');
        }
        return rpID;
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error('PASSKEY_RP_ID is required in production');
    }

    const host = getPasskeyHost(req).toLowerCase();
    const rpID = host.includes(':') ? host.split(':')[0] : host;
    if (!isTrustedAuthHost(rpID)) {
        throw new Error('Passkey relying-party host is not trusted');
    }
    return rpID;
}

function normalizePasskeyOrigin(value, rpID) {
    const parsed = new URL(value);
    const hostname = parsed.hostname.toLowerCase();
    const isLocalDevelopment = process.env.NODE_ENV !== 'production'
        && (hostname === 'localhost' || hostname === '127.0.0.1');

    if ((!isLocalDevelopment && parsed.protocol !== 'https:')
        || parsed.username
        || parsed.password
        || parsed.pathname !== '/'
        || parsed.search
        || parsed.hash
        || (hostname !== rpID && !hostname.endsWith(`.${rpID}`))) {
        throw new Error('PASSKEY_ORIGIN is invalid for the configured relying party');
    }

    return parsed.origin;
}

function getPasskeyExpectedOrigin(req, rpID) {
    const configuredOrigins = (process.env.PASSKEY_ORIGIN || '')
        .split(',')
        .map(v => v.trim())
        .filter(Boolean);

    if (configuredOrigins.length > 0) {
        const normalized = configuredOrigins.map(origin => normalizePasskeyOrigin(origin, rpID));
        return normalized.length === 1 ? normalized[0] : normalized;
    }

    if (process.env.NODE_ENV === 'production') {
        throw new Error('PASSKEY_ORIGIN is required in production');
    }

    const proto = getForwardedValue(req.headers['x-forwarded-proto']) || req.protocol || 'https';
    const host = getPasskeyHost(req);
    return normalizePasskeyOrigin(`${proto}://${host}`, rpID);
}

function hashPasskeyFlowToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function setPasskeyFlowCookie(res, token) {
    res.cookie(PASSKEY_FLOW_COOKIE, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: PASSKEY_FLOW_PATH,
        maxAge: PASSKEY_CEREMONY_TTL_MS
    });
}

function clearPasskeyFlowCookie(res) {
    res.clearCookie(PASSKEY_FLOW_COOKIE, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: PASSKEY_FLOW_PATH
    });
}

async function createPasskeyCeremony(res, payload) {
    const ceremonyId = crypto.randomUUID();
    const browserToken = crypto.randomBytes(32).toString('base64url');
    await db.createPasskeyCeremony({
        id: ceremonyId,
        ...payload,
        browserTokenHash: hashPasskeyFlowToken(browserToken),
        expiresAt: new Date(Date.now() + PASSKEY_CEREMONY_TTL_MS).toISOString()
    });
    setPasskeyFlowCookie(res, browserToken);
    return ceremonyId;
}

async function consumePasskeyCeremony(req, res, ceremonyId, expectedType, binding = {}) {
    const browserToken = req.cookies?.[PASSKEY_FLOW_COOKIE];
    clearPasskeyFlowCookie(res);
    if (!browserToken || !ceremonyId) return null;

    return db.consumePasskeyCeremony({
        id: String(ceremonyId),
        type: expectedType,
        browserTokenHash: hashPasskeyFlowToken(browserToken),
        userId: binding.userId || null,
        sessionJti: binding.sessionJti || null
    });
}

function getDecoyCredentialId(identifier) {
    return crypto
        .createHmac('sha256', getPasskeyEncryptionKey())
        .update(`darklock-passkey-decoy:${String(identifier).trim().toLowerCase()}`, 'utf8')
        .digest('base64url');
}

function rejectPasskeyAuthentication(req, res, status = 401) {
    req.recordAttempt(false);
    return res.status(status).json({
        success: false,
        error: 'Passkey authentication could not be completed'
    });
}

async function getAuthenticatedUser(req, res) {
    const token = req.cookies?.darklock_token;
    if (!token) {
        return null;
    }

    const secret = getJwtSecret();
    const decoded = await verifyToken(token, secret);
    if (!decoded) {
        clearAuthCookie(res, req);
        return null;
    }

    const user = await db.getUserById(decoded.userId);
    if (!user) {
        clearAuthCookie(res, req);
        return null;
    }

    return { decoded, user };
}

function hasRecentPrimaryAuthentication(decoded, nowSeconds = Math.floor(Date.now() / 1000)) {
    const issuedAt = Number(decoded?.iat);
    return Number.isFinite(issuedAt)
        && issuedAt > 0
        && nowSeconds - issuedAt >= 0
        && nowSeconds - issuedAt <= PASSKEY_REGISTRATION_AUTH_MAX_AGE_SECONDS;
}

async function rotateAuthenticatedSession(req, res, user, previousClaims = {}) {
    const jti = generateJti();
    const token = generateToken(
        user,
        getJwtSecret(),
        jti,
        previousClaims.twoFactorVerified === true
    );

    await createSessionRecord(user.id, jti, req);
    setAuthCookie(res, req, token);
}

// ============================================================================
// ROUTES
// ============================================================================

/**
 * GET /auth/login - Serve login page
 */
router.get('/login', async (req, res) => {
    const requestedNext = sanitizeRelativeRedirectPath(req.query?.next);
    if (requestedNext) {
        setPostAuthNextCookie(res, req, requestedNext);
    } else {
        clearPostAuthNextCookie(res, req);
    }

    const token = req.cookies?.darklock_token;
    if (token) {
        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);
        if (decoded) {
            clearPostAuthNextCookie(res, req);
            return res.redirect(requestedNext || DEFAULT_POST_AUTH_REDIRECT);
        }
        clearAuthCookie(res, req);
    }
    const { resolveView } = require('../utils/theme-resolver');
    res.sendFile(resolveView('login.html'));
});

/**
 * GET /auth/signup - Serve signup page
 */
router.get('/signup', async (req, res) => {
    const requestedNext = sanitizeRelativeRedirectPath(req.query?.next);
    if (requestedNext) {
        setPostAuthNextCookie(res, req, requestedNext);
    } else {
        clearPostAuthNextCookie(res, req);
    }

    const token = req.cookies?.darklock_token;
    if (token) {
        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);
        if (decoded) {
            clearPostAuthNextCookie(res, req);
            return res.redirect(requestedNext || DEFAULT_POST_AUTH_REDIRECT);
        }
        clearAuthCookie(res, req);
    }
    const { resolveView } = require('../utils/theme-resolver');
    res.sendFile(resolveView('signup.html'));
});

/**
 * POST /auth/signup - Handle user registration
 * Rate limited: 3 attempts per hour per IP
 */
router.post('/signup', rateLimitMiddleware('signup'), async (req, res) => {
    try {
        const { username, email, password, confirmPassword, emailUpdatesOptIn } = req.body;

        // Validate all fields present
        if (!username || !email || !password || !confirmPassword) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: 'All fields are required'
            });
        }

        // Validate username
        const usernameErrors = validateUsername(username);
        if (usernameErrors.length > 0) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: usernameErrors[0]
            });
        }

        // Validate email
        if (!validateEmail(email)) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: 'Please enter a valid email address'
            });
        }

        // Validate password
        const passwordErrors = validatePassword(password);
        if (passwordErrors.length > 0) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: passwordErrors[0]
            });
        }

        // Check password confirmation
        if (password !== confirmPassword) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: 'Passwords do not match'
            });
        }

        // Check for existing username (case-insensitive)
        const existingUsername = await db.getUserByUsername(username);
        const existingEmail = await db.getUserByEmail(email);
        if (existingUsername || existingEmail) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: 'Account creation failed. An account with this email or username may already exist.'
            });
        }

        const hashedPassword = await hashPassword(password);

        // Generate user ID
        const userId = crypto.randomBytes(16).toString('hex');

        // Create new user in database
        const newUser = await db.createUser({
            id: userId,
            username: username.trim(),
            email: email.toLowerCase().trim(),
            password: hashedPassword,
            role: 'user',
            lastLoginIp: getClientIP(req),
            settings: {
                emailUpdatesOptIn: emailUpdatesOptIn === true || emailUpdatesOptIn === 'true'
            }
        });

        // Also update the email_updates_opt_in field directly
        if (emailUpdatesOptIn === true || emailUpdatesOptIn === 'true') {
            await db.run(`
                UPDATE users
                SET email_updates_opt_in = 1
                WHERE id = ?
            `, [userId]);
        }

        if (!newUser) {
            return res.status(500).json({
                success: false,
                error: 'Failed to create account. Please try again.'
            });
        }

        // Generate JWT with jti (new users have no 2FA, so twoFactorVerified = false)
        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(newUser, secret, jti, false);

        // Create session record
        await createSessionRecord(newUser.id, jti, req);

        // Set secure cookie
        setAuthCookie(res, req, token);

        req.recordAttempt(true);
        console.log(`[Darklock Auth] New user registered: ${username}`);

        // Send welcome email (non-blocking)
        emailService.sendWelcomeEmail(newUser.email, newUser.username)
            .catch(err => console.error('[Email] Failed to send welcome email:', err));

        res.json({
            success: true,
            message: 'Account created successfully',
            redirect: consumePostAuthRedirect(req, res)
        });

    } catch (err) {
        console.error('[Darklock Auth] Signup error:', err);
        res.status(500).json({
            success: false,
            error: 'An unexpected error occurred. Please try again.'
        });
    }
});

/**
 * POST /auth/login - Handle user login
 * Rate limited: 5 attempts per 15 minutes per IP
 */
router.post('/login', rateLimitMiddleware('login'), async (req, res) => {
    try {
        const { username, email, identifier, password, totpCode } = req.body || {};
        const loginIdentifier = String(identifier || username || email || '').trim();

        // Validate required fields
        if (!loginIdentifier || !password) {
            req.recordAttempt(false);
            return res.status(400).json({
                success: false,
                error: 'Username/email and password are required'
            });
        }

        // Find user by username or email (case-insensitive)
        let user = await db.getUserByUsername(loginIdentifier);
        if (!user) {
            user = await db.getUserByEmail(loginIdentifier.toLowerCase());
        }

        if (!user) {
            req.recordAttempt(false);
            return res.status(401).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        // Verify password
        const passwordVerification = await verifyPassword(password, user.password);
        if (!passwordVerification.valid) {
            req.recordAttempt(false);
            return res.status(401).json({
                success: false,
                error: 'Invalid credentials'
            });
        }

        // Track 2FA verification status for this login session
        // CRITICAL: This determines if device linking is allowed
        let twoFactorVerified = false;

        // Check 2FA if enabled
        if (user.twoFactorEnabled) {
            if (!totpCode) {
                return res.status(200).json({
                    success: false,
                    requires2FA: true,
                    message: 'Two-factor authentication code required'
                });
            }

            // Verify TOTP code
            const verified = speakeasy.totp.verify({
                secret: user.twoFactorSecret,
                encoding: 'base32',
                token: totpCode.toString().replace(/\s/g, ''),
                window: 1
            });

            if (!verified) {
                req.recordAttempt(false);
                return res.status(401).json({
                    success: false,
                    error: 'Invalid authentication code'
                });
            }

            // 2FA was successfully verified
            twoFactorVerified = true;
        } else {
            // User doesn't have 2FA enabled, so they're "verified" by default
            twoFactorVerified = true;
        }

        if (passwordVerification.needsRehash) {
            await db.updateUser(user.id, { password: await hashPassword(password) });
        }

        // Generate JWT with jti and 2FA verification status
        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(user, secret, jti, twoFactorVerified);

        // Create session record
        await createSessionRecord(user.id, jti, req);

        // Update last login info in database
        await db.updateUserLastLogin(user.id, getClientIP(req));

        // Set secure cookie
        setAuthCookie(res, req, token);

        req.recordAttempt(true);
        console.log(`[Darklock Auth] User logged in: ${user.username}`);

        res.json({
            success: true,
            message: 'Login successful',
            redirect: consumePostAuthRedirect(req, res)
        });

    } catch (err) {
        console.error('[Darklock Auth] Login error:', err);
        res.status(500).json({
            success: false,
            error: 'An unexpected error occurred. Please try again.'
        });
    }
});

/**
 * POST /auth/api/login - API endpoint for programmatic login (desktop app)
 * Returns JWT token in response body instead of cookie
 */
router.post('/api/login', rateLimitMiddleware('login'), async (req, res) => {
    try {
        const { email, password } = req.body;

        // Validate required fields
        if (!email || !password) {
            return res.status(400).json({
                success: false,
                error: 'Email and password are required'
            });
        }

        // Find user by email
        const user = await db.getUserByEmail(email);

        if (!user) {
            return res.status(401).json({
                success: false,
                error: 'Invalid email or password'
            });
        }

        // Verify password
        const passwordVerification = await verifyPassword(password, user.password);
        if (!passwordVerification.valid) {
            return res.status(401).json({
                success: false,
                error: 'Invalid email or password'
            });
        }

        // Check if 2FA is enabled — require TOTP code for desktop app login
        if (user.twoFactorEnabled) {
            const { totpCode } = req.body;
            if (!totpCode) {
                return res.status(403).json({
                    success: false,
                    requires2FA: true,
                    error: '2FA verification required. Please provide your authenticator code.'
                });
            }
            const verified = speakeasy.totp.verify({
                secret: user.twoFactorSecret || user.two_factor_secret,
                encoding: 'base32',
                token: totpCode.toString().replace(/\s/g, ''),
                window: 1
            });
            if (!verified) {
                return res.status(401).json({
                    success: false,
                    error: 'Invalid 2FA code'
                });
            }
        }

        if (passwordVerification.needsRehash) {
            await db.updateUser(user.id, { password: await hashPassword(password) });
        }

        // Generate JWT with jti
        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(user, secret, jti, true);

        // Create session record
        await createSessionRecord(user.id, jti, req);

        // Update last login
        await db.updateUserLastLogin(user.id, getClientIP(req));

        console.log(`[Darklock Auth] Desktop app login: ${user.username}`);

        // Set token as httpOnly cookie instead of exposing in response body
        setAuthCookie(res, req, token, { sameSite: 'strict' });

        res.json({
            success: true,
            user: {
                username: user.username,
                email: user.email,
                role: user.role || 'user'
            }
        });

    } catch (err) {
        console.error('[Darklock Auth] API login error:', err);
        res.status(500).json({
            success: false,
            error: 'An unexpected error occurred. Please try again.'
        });
    }
});

/**
 * Logout helper used by both POST and GET logout routes.
 */
async function invalidateLoginSession(req, res) {
    try {
        const token = req.cookies?.darklock_token;

        if (token) {
            const secret = getJwtSecret();
            try {
                const decoded = jwt.verify(token, secret);
                await db.revokeSession(decoded.jti);
            } catch (err) {
                // Token invalid/expired; continue with cookie cleanup.
            }
        }

        clearAuthCookie(res, req);
        clearPostAuthNextCookie(res, req);
        return true;
    } catch (err) {
        console.error('[Darklock Auth] Logout error:', err);
        return false;
    }
}

/**
 * POST /auth/logout - API logout endpoint
 */
router.post('/logout', async (req, res) => {
    const ok = await invalidateLoginSession(req, res);
    if (!ok) {
        return res.status(500).json({
            success: false,
            error: 'Failed to logout'
        });
    }

    return res.json({
        success: true,
        message: 'Logged out successfully',
        redirect: '/platform'
    });
});

/**
 * GET /auth/logout - Browser compatibility route for legacy links
 */
router.get('/logout', async (req, res) => {
    await invalidateLoginSession(req, res);
    const next = sanitizeRelativeRedirectPath(req.query?.next) || '/platform/auth/login';
    return res.redirect(next);
});

/**
 * GET /auth/me - Get current user info
 * Validates session via jti
 */
router.get('/me', async (req, res) => {
    try {
        const token = req.cookies?.darklock_token;

        if (!token) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);

        if (!decoded) {
            clearAuthCookie(res, req);
            return res.status(401).json({
                success: false,
                error: 'Session expired or invalid'
            });
        }

        const user = await db.getUserById(decoded.userId);

        if (!user) {
            clearAuthCookie(res, req);
            return res.status(401).json({
                success: false,
                error: 'User not found'
            });
        }

        await db.updateSessionActivity(decoded.jti);

        return res.json({
            success: true,
            user: {
                id: user.id,
                username: user.username,
                email: user.email,
                role: user.role,
                avatar: user.avatar,
                banner: user.banner || null,
                displayName: user.displayName || null,
                timezone: user.timezone || 'UTC',
                language: user.language || 'en',
                createdAt: user.createdAt,
                lastLogin: user.lastLogin,
                lastLoginIp: user.lastLoginIp,
                twoFactorEnabled: user.twoFactorEnabled,
                preferences: user.preferences || {},
                notifications: user.notifications || {},
                settings: user.settings || {}
            }
        });
    } catch (err) {
        console.error('[Darklock Auth] Get user error:', err);
        return res.status(500).json({
            success: false,
            error: 'Failed to get user info'
        });
    }
});

/**
 * GET /auth/sessions - Get user's active sessions
 */
router.get('/sessions', async (req, res) => {
    try {
        const token = req.cookies?.darklock_token;

        if (!token) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);

        if (!decoded) {
            clearAuthCookie(res, req);
            return res.status(401).json({
                success: false,
                error: 'Session expired'
            });
        }

        // Get user's active sessions from database
        const userSessions = await db.getUserSessions(decoded.userId);

        // Format sessions for response
        const formattedSessions = userSessions.map(s => ({
            id: s.id,
            device: s.device,
            ip: s.ip,
            lastActive: s.lastActive || s.last_active,
            createdAt: s.createdAt || s.created_at,
            current: s.jti === decoded.jti
        })).sort((a, b) => new Date(b.lastActive) - new Date(a.lastActive));

        res.json({
            success: true,
            sessions: formattedSessions
        });

    } catch (err) {
        console.error('[Darklock Auth] Get sessions error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to get sessions'
        });
    }
});

/**
 * DELETE /auth/sessions/:sessionId - Revoke a specific session
 */
router.delete('/sessions/:sessionId', async (req, res) => {
    try {
        const token = req.cookies?.darklock_token;

        if (!token) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);

        if (!decoded) {
            return res.status(401).json({
                success: false,
                error: 'Session expired'
            });
        }

        const { sessionId } = req.params;

        // Get the session from database (only if it belongs to the user)
        const session = await db.getSessionById(sessionId);
        const sessionUserId = session?.userId || session?.user_id;
        const sessionRevokedAt = session?.revokedAt || session?.revoked_at;

        if (!session || sessionUserId !== decoded.userId || sessionRevokedAt) {
            return res.status(404).json({
                success: false,
                error: 'Session not found'
            });
        }

        // Revoke the session in database
        await db.revokeSessionById(sessionId);

        res.json({
            success: true,
            message: 'Session revoked successfully'
        });

    } catch (err) {
        console.error('[Darklock Auth] Revoke session error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to revoke session'
        });
    }
});

/**
 * POST /auth/sessions/revoke-all - Revoke all other sessions
 */
router.post('/sessions/revoke-all', async (req, res) => {
    try {
        const token = req.cookies?.darklock_token;

        if (!token) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        const secret = getJwtSecret();
        const decoded = await verifyToken(token, secret);

        if (!decoded) {
            return res.status(401).json({
                success: false,
                error: 'Session expired'
            });
        }

        // Revoke all sessions except current in database
        await db.revokeUserSessionsExcept(decoded.userId, decoded.jti);

        res.json({
            success: true,
            message: 'All other sessions revoked'
        });

    } catch (err) {
        console.error('[Darklock Auth] Revoke all sessions error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to revoke sessions'
        });
    }
});

// ============================================================================
// PASSKEY / WEBAUTHN ROUTES
// ============================================================================

router.post('/passkeys/register/options', async (req, res) => {
    try {
        clearPasskeyFlowCookie(res);
        const auth = await getAuthenticatedUser(req, res);
        if (!auth) {
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }
        if (!hasRecentPrimaryAuthentication(auth.decoded)) {
            return res.status(403).json({
                success: false,
                error: 'Please sign in again before adding a passkey'
            });
        }

        const rpID = getPasskeyRpId(req);
        const expectedOrigin = getPasskeyExpectedOrigin(req, rpID);

        const existingCredentials = await db.getPasskeyCredentialsByUser(auth.user.id);
        const excludeCredentials = [];

        for (const stored of existingCredentials) {
            try {
                const credentialId = decryptPasskeyField(stored.credentialIdEnc);
                const transports = parseJson(decryptPasskeyField(stored.transportsEnc), []);

                if (credentialId) {
                    excludeCredentials.push({
                        id: credentialId,
                        transports: Array.isArray(transports) ? transports : undefined
                    });
                }
            } catch (decryptErr) {
                console.warn('[Darklock Auth] Skipping malformed stored passkey credential:', decryptErr.message);
            }
        }

        const options = await generateRegistrationOptions({
            rpName: process.env.PASSKEY_RP_NAME || 'Darklock',
            rpID,
            userName: auth.user.email || auth.user.username,
            userDisplayName: auth.user.display_name || auth.user.displayName || auth.user.username,
            userID: Buffer.from(String(auth.user.id), 'utf8'),
            attestationType: 'none',
            timeout: 60000,
            excludeCredentials,
            authenticatorSelection: {
                residentKey: 'preferred',
                userVerification: 'preferred'
            },
            supportedAlgorithmIDs: [-7, -257]
        });

        const ceremonyId = await createPasskeyCeremony(res, {
            type: 'registration',
            userId: auth.user.id,
            sessionJti: auth.decoded.jti,
            challenge: options.challenge,
            rpID,
            expectedOrigin
        });

        res.json({
            success: true,
            ceremonyId,
            options
        });
    } catch (err) {
        console.error('[Darklock Auth] Passkey registration options error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to prepare passkey registration'
        });
    }
});

router.post('/passkeys/register/verify', async (req, res) => {
    try {
        const { ceremonyId, response, deviceLabel } = req.body || {};

        if (!ceremonyId || !response) {
            clearPasskeyFlowCookie(res);
            return res.status(400).json({
                success: false,
                error: 'Missing passkey registration payload'
            });
        }

        const auth = await getAuthenticatedUser(req, res);
        if (!auth) {
            clearPasskeyFlowCookie(res);
            return res.status(401).json({
                success: false,
                error: 'Not authenticated'
            });
        }

        const ceremony = await consumePasskeyCeremony(req, res, ceremonyId, 'registration', {
            userId: auth.user.id,
            sessionJti: auth.decoded.jti
        });
        if (!ceremony) {
            return res.status(400).json({
                success: false,
                error: 'Passkey registration session expired. Please try again.'
            });
        }

        const verification = await verifyRegistrationResponse({
            response,
            expectedChallenge: ceremony.challenge,
            expectedOrigin: ceremony.expectedOrigin,
            expectedRPID: ceremony.rpID,
            requireUserVerification: true
        });

        if (!verification.verified || !verification.registrationInfo) {
            return res.status(400).json({
                success: false,
                error: 'Passkey registration could not be verified'
            });
        }

        const credential = verification.registrationInfo.credential;
        const credentialId = credential.id;
        const credentialIdHash = hashCredentialId(credentialId);
        const publicKeyB64Url = toBase64Url(credential.publicKey);
        const counter = Number(credential.counter || 0);
        const transports = Array.isArray(response?.response?.transports)
            ? response.response.transports
            : (Array.isArray(credential.transports) ? credential.transports : []);

        await db.createPasskeyCredential({
            userId: auth.user.id,
            credentialIdHash,
            credentialIdEnc: encryptPasskeyField(credentialId),
            publicKeyEnc: encryptPasskeyField(publicKeyB64Url),
            counterEnc: encryptPasskeyField(String(counter)),
            transportsEnc: encryptPasskeyField(JSON.stringify(transports)),
            deviceTypeEnc: encryptPasskeyField(verification.registrationInfo.credentialDeviceType || ''),
            backedUpEnc: encryptPasskeyField(verification.registrationInfo.credentialBackedUp ? '1' : '0'),
            aaguidEnc: encryptPasskeyField(verification.registrationInfo.aaguid || ''),
            metadataEnc: encryptPasskeyField(JSON.stringify({
                deviceLabel: deviceLabel || null,
                createdVia: 'web'
            }))
        });

        // The credential-insert trigger revokes every existing session. Issue a
        // fresh session only after the verified credential is durably stored.
        await rotateAuthenticatedSession(req, res, auth.user, auth.decoded);

        res.json({
            success: true,
            message: 'Passkey registered successfully'
        });
    } catch (err) {
        console.error('[Darklock Auth] Passkey registration verification error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to verify passkey registration'
        });
    }
});

router.post('/passkeys/login/options', rateLimitMiddleware('login'), async (req, res) => {
    try {
        clearPasskeyFlowCookie(res);
        const identifier = String(
            req.body?.identifier || req.body?.username || req.body?.email || ''
        ).trim();

        const rpID = getPasskeyRpId(req);
        const expectedOrigin = getPasskeyExpectedOrigin(req, rpID);

        let targetUser = null;
        let selectedUserId = null;
        let allowCredentials;

        if (identifier) {
            targetUser = await db.getUserByUsername(identifier);
            if (!targetUser) {
                targetUser = await db.getUserByEmail(identifier);
            }

            const storedCredentials = targetUser
                ? await db.getPasskeyCredentialsByUser(targetUser.id)
                : [];

            const validCredentials = storedCredentials
                .map(stored => {
                    try {
                        const credentialId = decryptPasskeyField(stored.credentialIdEnc);
                        const transports = parseJson(decryptPasskeyField(stored.transportsEnc), []);

                        if (!credentialId) {
                            return null;
                        }

                        return {
                            id: credentialId,
                            transports: Array.isArray(transports) ? transports : undefined
                        };
                    } catch {
                        return null;
                    }
                })
                .filter(Boolean);

            if (validCredentials.length > 0) {
                allowCredentials = validCredentials;
                selectedUserId = targetUser.id;
            } else {
                allowCredentials = [{
                    id: getDecoyCredentialId(identifier),
                    type: 'public-key'
                }];
            }
        }

        const options = await generateAuthenticationOptions({
            rpID,
            allowCredentials,
            userVerification: 'preferred',
            timeout: 60000
        });

        const ceremonyId = await createPasskeyCeremony(res, {
            type: 'authentication',
            userId: selectedUserId,
            challenge: options.challenge,
            rpID,
            expectedOrigin
        });

        res.json({
            success: true,
            ceremonyId,
            options
        });
    } catch (err) {
        console.error('[Darklock Auth] Passkey authentication options error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to prepare passkey authentication'
        });
    }
});

router.post('/passkeys/login/verify', rateLimitMiddleware('login'), async (req, res) => {
    try {
        const { ceremonyId, response } = req.body || {};

        if (!ceremonyId || !response) {
            clearPasskeyFlowCookie(res);
            return rejectPasskeyAuthentication(req, res, 400);
        }

        const ceremony = await consumePasskeyCeremony(req, res, ceremonyId, 'authentication');
        if (!ceremony) {
            return rejectPasskeyAuthentication(req, res, 400);
        }

        const credentialId = String(response.id || response.rawId || '');
        if (!credentialId) {
            return rejectPasskeyAuthentication(req, res, 400);
        }

        const credentialIdHash = hashCredentialId(credentialId);
        const storedCredential = await db.getPasskeyCredentialByHash(credentialIdHash);
        if (!storedCredential || storedCredential.revokedAt) {
            return rejectPasskeyAuthentication(req, res);
        }

        if (ceremony.userId && ceremony.userId !== storedCredential.userId) {
            return rejectPasskeyAuthentication(req, res);
        }

        let storedCredentialId;
        let storedPublicKey;
        let storedCounterRaw;
        let storedTransports;
        try {
            storedCredentialId = decryptPasskeyField(storedCredential.credentialIdEnc);
            storedPublicKey = decryptPasskeyField(storedCredential.publicKeyEnc);
            storedCounterRaw = decryptPasskeyField(storedCredential.counterEnc);
            storedTransports = parseJson(decryptPasskeyField(storedCredential.transportsEnc), undefined);
        } catch {
            return rejectPasskeyAuthentication(req, res);
        }

        if (!storedCredentialId || !storedPublicKey) {
            return rejectPasskeyAuthentication(req, res);
        }

        const authenticator = {
            id: storedCredentialId,
            publicKey: fromBase64Url(storedPublicKey),
            counter: Number(storedCounterRaw || 0),
            transports: Array.isArray(storedTransports) ? storedTransports : undefined
        };

        let verification;
        try {
            verification = await verifyAuthenticationResponse({
                response,
                expectedChallenge: ceremony.challenge,
                expectedOrigin: ceremony.expectedOrigin,
                expectedRPID: ceremony.rpID,
                credential: authenticator,
                requireUserVerification: true
            });
        } catch {
            return rejectPasskeyAuthentication(req, res);
        }

        if (!verification.verified) {
            return rejectPasskeyAuthentication(req, res);
        }

        const user = await db.getUserById(storedCredential.userId);
        if (!user) {
            return rejectPasskeyAuthentication(req, res);
        }

        await db.updatePasskeyCredentialUsage(
            credentialIdHash,
            encryptPasskeyField(String(verification.authenticationInfo.newCounter)),
            encryptPasskeyField(verification.authenticationInfo.credentialBackedUp ? '1' : '0')
        );

        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(user, secret, jti, true);

        await createSessionRecord(user.id, jti, req);
        await db.updateUserLastLogin(user.id, getClientIP(req));

        setAuthCookie(res, req, token);

        req.recordAttempt(true);
        console.log('[Darklock Auth] Passkey login succeeded');

        res.json({
            success: true,
            message: 'Login successful',
            redirect: consumePostAuthRedirect(req, res)
        });
    } catch (err) {
        console.error('[Darklock Auth] Passkey authentication verification error:', err);
        res.status(500).json({
            success: false,
            error: 'Failed to verify passkey authentication'
        });
    }
});

// ============================================================================
// DISCORD OAUTH
// ============================================================================

/**
 * GET /auth/discord - Begin Discord OAuth flow
 */
router.get('/discord', (req, res) => {
    const requestedNext = sanitizeRelativeRedirectPath(req.query?.next);
    if (requestedNext) {
        setPostAuthNextCookie(res, req, requestedNext);
    }

    const clientId = process.env.DISCORD_CLIENT_ID;
    if (!clientId) {
        return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Discord login is not configured'));
    }

    // Generate and sign a state token to prevent CSRF
    const statePayload = crypto.randomBytes(32).toString('hex');
    const stateToken = jwt.sign(
        { state: statePayload, iat: Math.floor(Date.now() / 1000) },
        process.env.OAUTH_STATE_SECRET || getJwtSecret(),
        { expiresIn: '10m' }
    );

    const isProd = process.env.NODE_ENV === 'production';
    const redirectUri = getDiscordRedirectUri(req);
    res.cookie('platform_oauth_state', stateToken, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        maxAge: 10 * 60 * 1000,
        ...(isProd ? { domain: '.darklock.net' } : {})
    });

    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'identify email guilds',
        state: statePayload
    });

    res.redirect('https://discord.com/oauth2/authorize?' + params.toString());
});

/**
 * GET /auth/discord/callback - Handle Discord OAuth callback
 */
router.get('/discord/callback', async (req, res) => {
    try {
        const { code, state, error } = req.query;
        const redirectUri = getDiscordRedirectUri(req);

        if (error) {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Discord login was cancelled'));
        }

        // Verify state
        const stateCookie = req.cookies?.platform_oauth_state;
        if (!stateCookie || !state) {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Invalid OAuth state'));
        }
        try {
            const decoded = jwt.verify(stateCookie, process.env.OAUTH_STATE_SECRET || getJwtSecret());
            if (decoded.state !== state) throw new Error('State mismatch');
        } catch {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('OAuth session expired, please try again'));
        }
        res.clearCookie('platform_oauth_state', process.env.NODE_ENV === 'production' ? { domain: '.darklock.net' } : {});

        // Exchange code for token
        const tokenRes = await axios.post('https://discord.com/api/oauth2/token',
            new URLSearchParams({
                client_id: process.env.DISCORD_CLIENT_ID,
                client_secret: process.env.DISCORD_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: redirectUri
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const accessToken = tokenRes.data.access_token;

        // Fetch Discord user info
        const userRes = await axios.get('https://discord.com/api/users/@me', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        const dUser = userRes.data;

        const oauthProvider = 'discord';
        const oauthId = String(dUser.id);

        // Find or create platform user
        let user = await db.getUserByOAuth(oauthProvider, oauthId);

        if (!user) {
            // Try to link by email if account already exists
            const email = dUser.email || null;
            if (email) {
                const existing = await db.getUserByEmail(email);
                if (existing) {
                    // Link OAuth to existing account
                    await db.updateUser(existing.id, {
                        oauth_provider: oauthProvider,
                        oauth_id: oauthId
                    });
                    user = await db.getUserById(existing.id);
                }
            }

            if (!user) {
                // Create new user for this Discord account
                const baseUsername = (dUser.username || `discord_${oauthId}`)
                    .replace(/[^a-zA-Z0-9_-]/g, '_')
                    .slice(0, 18);
                let username = baseUsername;
                let suffix = 0;
                while (await db.getUserByUsername(username)) {
                    suffix++;
                    username = `${baseUsername}_${suffix}`;
                }
                const avatar = dUser.avatar
                    ? `https://cdn.discordapp.com/avatars/${dUser.id}/${dUser.avatar}.png?size=128`
                    : null;
                user = await db.createUser({
                    id: crypto.randomUUID(),
                    username,
                    email: email || `discord_${oauthId}@oauth.darklock.net`,
                    password: `OAUTH:discord:${oauthId}`,
                    displayName: dUser.global_name || dUser.username,
                    role: 'user'
                });
                // Set oauth fields and avatar
                await db.updateUser(user.id, {
                    oauth_provider: oauthProvider,
                    oauth_id: oauthId,
                    avatar
                });
                user = await db.getUserById(user.id);
            }
        }

        // Issue JWT + session (same as password login)
        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(user, secret, jti, true);
        await createSessionRecord(user.id, jti, req);
        await db.updateUserLastLogin(user.id, getClientIP(req));

        // Cache the user's Discord guild list so /api/servers/list can return it
        try {
            const guildsRes = await axios.get('https://discord.com/api/users/@me/guilds', {
                headers: { Authorization: `Bearer ${accessToken}` }
            });
            const discordGuilds = guildsRes.data.map(g => ({
                id: g.id,
                name: g.name,
                icon: g.icon ? `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=64` : null,
                isOwner: g.owner === true,
                permissions: g.permissions || '0', // bitmask string from Discord API
            }));
            // getUserById pre-parses settings to an object — use it directly
            const existingSettings = (typeof user.settings === 'object' && user.settings) ? user.settings : {};
            await db.updateUser(user.id, {
                settings: JSON.stringify({ ...existingSettings, discord_guilds: discordGuilds, discord_guilds_updated: Date.now() })
            });
            console.log(`[Darklock Auth] Cached ${discordGuilds.length} guilds for ${user.username}`);
        } catch (guildErr) {
            console.warn('[Darklock Auth] Failed to cache Discord guilds:', guildErr.message);
        }

        setAuthCookie(res, req, token);

        console.log(`[Darklock Auth] Discord OAuth login: ${user.username}`);
        const redirectTarget = consumePostAuthRedirect(req, res);
        res.redirect(redirectTarget);

    } catch (err) {
        console.error('[Darklock Auth] Discord OAuth error:', err.response?.data || err.message);
        res.redirect('/platform/auth/login?error=' + encodeURIComponent('Discord login failed, please try again'));
    }
});

// ============================================================================
// GOOGLE OAUTH
// ============================================================================

/**
 * GET /auth/google - Begin Google OAuth flow
 */
router.get('/google', (req, res) => {
    const requestedNext = sanitizeRelativeRedirectPath(req.query?.next);
    if (requestedNext) {
        setPostAuthNextCookie(res, req, requestedNext);
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    if (!clientId) {
        return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Google login is not configured'));
    }

    const statePayload = crypto.randomBytes(32).toString('hex');
    const stateToken = jwt.sign(
        { state: statePayload, iat: Math.floor(Date.now() / 1000) },
        process.env.OAUTH_STATE_SECRET || getJwtSecret(),
        { expiresIn: '10m' }
    );

    const isProdGoogle = process.env.NODE_ENV === 'production';
    const redirectUri = getGoogleRedirectUri(req);
    res.cookie('platform_oauth_state', stateToken, {
        httpOnly: true,
        secure: isProdGoogle,
        sameSite: 'lax',
        maxAge: 10 * 60 * 1000,
        ...(isProdGoogle ? { domain: '.darklock.net' } : {})
    });

    const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: 'openid email profile',
        state: statePayload,
        access_type: 'online',
        prompt: 'select_account'
    });

    res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + params.toString());
});

/**
 * GET /auth/google/callback - Handle Google OAuth callback
 */
router.get('/google/callback', async (req, res) => {
    try {
        const { code, state, error } = req.query;
        const redirectUri = getGoogleRedirectUri(req);

        if (error) {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Google login was cancelled'));
        }

        // Verify state
        const stateCookie = req.cookies?.platform_oauth_state;
        if (!stateCookie || !state) {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Invalid OAuth state'));
        }
        try {
            const decoded = jwt.verify(stateCookie, process.env.OAUTH_STATE_SECRET || getJwtSecret());
            if (decoded.state !== state) throw new Error('State mismatch');
        } catch {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('OAuth session expired, please try again'));
        }
        res.clearCookie('platform_oauth_state', process.env.NODE_ENV === 'production' ? { domain: '.darklock.net' } : {});

        // Exchange code for token
        const tokenRes = await axios.post('https://oauth2.googleapis.com/token',
            new URLSearchParams({
                client_id: process.env.GOOGLE_CLIENT_ID,
                client_secret: process.env.GOOGLE_CLIENT_SECRET,
                grant_type: 'authorization_code',
                code,
                redirect_uri: redirectUri
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
        );
        const accessToken = tokenRes.data.access_token;

        // Fetch Google user info
        const userRes = await axios.get('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { Authorization: `Bearer ${accessToken}` }
        });
        const gUser = userRes.data;

        if (!gUser.email_verified) {
            return res.redirect('/platform/auth/login?error=' + encodeURIComponent('Google account email is not verified'));
        }

        const oauthProvider = 'google';
        const oauthId = String(gUser.sub);

        // Find or create platform user
        let user = await db.getUserByOAuth(oauthProvider, oauthId);

        if (!user) {
            // Try to link by email if account already exists
            const existing = await db.getUserByEmail(gUser.email);
            if (existing) {
                await db.updateUser(existing.id, {
                    oauth_provider: oauthProvider,
                    oauth_id: oauthId
                });
                user = await db.getUserById(existing.id);
            }

            if (!user) {
                const baseName = (gUser.name || gUser.email.split('@')[0])
                    .replace(/[^a-zA-Z0-9_-]/g, '_')
                    .slice(0, 18);
                let username = baseName;
                let suffix = 0;
                while (await db.getUserByUsername(username)) {
                    suffix++;
                    username = `${baseName}_${suffix}`;
                }
                user = await db.createUser({
                    id: crypto.randomUUID(),
                    username,
                    email: gUser.email,
                    password: `OAUTH:google:${oauthId}`,
                    displayName: gUser.name || username,
                    role: 'user'
                });
                await db.updateUser(user.id, {
                    oauth_provider: oauthProvider,
                    oauth_id: oauthId,
                    avatar: gUser.picture || null
                });
                user = await db.getUserById(user.id);
            }
        }

        // Issue JWT + session
        const secret = getJwtSecret();
        const jti = generateJti();
        const token = generateToken(user, secret, jti, true);
        await createSessionRecord(user.id, jti, req);
        await db.updateUserLastLogin(user.id, getClientIP(req));

        setAuthCookie(res, req, token);

        console.log(`[Darklock Auth] Google OAuth login: ${user.username}`);
        const redirectTarget = consumePostAuthRedirect(req, res);
        res.redirect(redirectTarget);

    } catch (err) {
        console.error('[Darklock Auth] Google OAuth error:', err.response?.data || err.message);
        res.redirect('/platform/auth/login?error=' + encodeURIComponent('Google login failed, please try again'));
    }
});

// Export helpers for other modules
module.exports = router;
module.exports.verifyToken = verifyToken;
module.exports.getClientIP = getClientIP;
module.exports.clearAuthCookie = clearAuthCookie;
