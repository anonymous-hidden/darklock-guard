'use strict';

const crypto = require('crypto');
const db = require('../utils/database');

const PRODUCTION_COOKIE = '__Host-darklock_admin';
const DEVELOPMENT_COOKIE = 'darklock_admin';
const LEGACY_COOKIE = 'admin_token';

function getCookieName() {
    return process.env.NODE_ENV === 'production' ? PRODUCTION_COOKIE : DEVELOPMENT_COOKIE;
}

function cookieOptions(maxAge) {
    const options = {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/'
    };
    if (Number.isFinite(maxAge)) options.maxAge = maxAge;
    return options;
}

function hashJti(jti) {
    return crypto.createHash('sha256').update(String(jti), 'utf8').digest('hex');
}

async function initializeSchema() {
    await db.run(`
        CREATE TABLE IF NOT EXISTS admin_sessions (
            jti_hash TEXT PRIMARY KEY,
            admin_id TEXT NOT NULL,
            auth_epoch INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL,
            revoked_at TEXT,
            FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
        )
    `);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id)`);
    await db.run(`CREATE INDEX IF NOT EXISTS idx_admin_sessions_expiry ON admin_sessions(expires_at)`);
    await db.run(`
        CREATE TRIGGER IF NOT EXISTS revoke_admin_sessions_on_security_change
        AFTER UPDATE OF role, password_hash, active, auth_epoch ON admins
        WHEN OLD.role IS NOT NEW.role
          OR OLD.password_hash IS NOT NEW.password_hash
          OR OLD.active IS NOT NEW.active
          OR OLD.auth_epoch IS NOT NEW.auth_epoch
        BEGIN
            UPDATE admin_sessions
            SET revoked_at = datetime('now')
            WHERE admin_id = NEW.id AND revoked_at IS NULL;
        END
    `);
}

async function registerSession({ adminId, authEpoch, jti, expiresAt }) {
    if (!adminId || !jti || !expiresAt) throw new Error('Invalid admin session');
    const now = new Date().toISOString();

    await db.run(`
        DELETE FROM admin_sessions
        WHERE expires_at <= ?
           OR (revoked_at IS NOT NULL AND revoked_at <= ?)
    `, [now, new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()]);

    await db.run(`
        INSERT INTO admin_sessions (
            jti_hash, admin_id, auth_epoch, created_at, expires_at, revoked_at
        ) VALUES (?, ?, ?, ?, ?, NULL)
    `, [hashJti(jti), adminId, Number(authEpoch || 0), now, expiresAt]);
}

async function isSessionActive(decoded) {
    if (!decoded?.adminId || !decoded?.jti || !Number.isInteger(decoded.authEpoch)) return false;
    const row = await db.get(`
        SELECT 1 AS active
        FROM admin_sessions
        WHERE jti_hash = ?
          AND admin_id = ?
          AND auth_epoch = ?
          AND revoked_at IS NULL
          AND expires_at > ?
        LIMIT 1
    `, [hashJti(decoded.jti), decoded.adminId, decoded.authEpoch, new Date().toISOString()]);
    return Boolean(row?.active);
}

async function revokeSession(decoded) {
    if (!decoded?.jti) return false;
    const result = await db.run(`
        UPDATE admin_sessions
        SET revoked_at = ?
        WHERE jti_hash = ? AND revoked_at IS NULL
    `, [new Date().toISOString(), hashJti(decoded.jti)]);
    return result.changes === 1;
}

async function revokeAllSessions(adminId) {
    if (!adminId) return 0;
    const result = await db.run(`
        UPDATE admin_sessions
        SET revoked_at = ?
        WHERE admin_id = ? AND revoked_at IS NULL
    `, [new Date().toISOString(), adminId]);
    return result.changes || 0;
}

function readCookie(req) {
    return req.cookies?.[getCookieName()] || null;
}

function setCookie(res, token, maxAge) {
    clearCookies(res);
    res.cookie(getCookieName(), token, cookieOptions(maxAge));
}

function clearCookies(res) {
    const options = cookieOptions();
    res.clearCookie(PRODUCTION_COOKIE, { ...options, secure: true });
    res.clearCookie(DEVELOPMENT_COOKIE, options);
    res.clearCookie(LEGACY_COOKIE, options);
    res.clearCookie(LEGACY_COOKIE, { ...options, secure: true, domain: '.darklock.net' });
}

module.exports = {
    getCookieName,
    hashJti,
    initializeSchema,
    registerSession,
    isSessionActive,
    revokeSession,
    revokeAllSessions,
    readCookie,
    setCookie,
    clearCookies
};
