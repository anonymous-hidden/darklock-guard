/**
 * Darklock Admin v4 — Middleware
 * Authentication, RBAC, CSRF, rate-limiting, audit logging.
 *
 * Re-uses the existing admin auth system (host-only cookie + ADMIN_JWT_SECRET)
 * and layers our own role-based permission checks on top.
 */

'use strict';

const jwt          = require('jsonwebtoken');
const crypto       = require('crypto');
const rateLimit    = require('express-rate-limit');
const db           = require('../utils/database');
const AdminSessions = require('../services/AdminSessionService');
const queries      = require('./db/queries');
const { requireEnv } = require('../utils/env-validator');
const {
  getRoleLevel,
  normalizeRole,
  resolveCapabilityDecision,
} = require('../../src/core/capabilities');
const {
  buildStructuredLogEvent,
  createCorrelationId,
  fingerprintAuditValue,
  sanitizeForLog,
} = require('../../src/security/LogSanitizer');

function writeSecurityLog(level, event, fields = {}, correlationId = null) {
  const method = typeof console[level] === 'function' ? level : 'log';
  console[method](JSON.stringify(buildStructuredLogEvent(event, fields, { correlationId })));
}

const ROLE_HIERARCHY = Object.freeze(Object.fromEntries([
  'owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester', 'helper'
].map(role => [role, getRoleLevel(role)])));

// ── Re-usable helpers ───────────────────────────────────────────────────────────

function getClientIP(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || req.connection?.remoteAddress || 'unknown';
}

function isApiRequest(req) {
  return req.xhr ||
    req.headers.accept?.includes('application/json') ||
    req.headers['content-type']?.includes('application/json') ||
    (req.originalUrl || req.path).startsWith('/api/');
}

function attachRequestContext(req, res, next) {
  req.correlationId = createCorrelationId(req.headers['x-request-id'] || req.headers['x-correlation-id']);
  res.setHeader('X-Correlation-Id', req.correlationId);
  next();
}

// ── Authentication middleware ───────────────────────────────────────────────────
// Validates the host-only admin JWT cookie. Sets req.admin = { id, email, role }.

async function requireAuth(req, res, next) {
  try {
    const token = AdminSessions.readCookie(req);
    if (!token) {
      writeSecurityLog('warn', 'admin.auth.missing', { method: req.method, path: req.originalUrl }, req.correlationId);
      if (isApiRequest(req)) return res.status(401).json({ success: false, error: 'Authentication required' });
      return res.redirect('/signin');
    }

    const secret = requireEnv('ADMIN_JWT_SECRET');
    const decoded = jwt.verify(token, secret);

    if (!decoded.adminId || !decoded.jti || decoded.type !== 'admin') {
      writeSecurityLog('warn', 'admin.auth.invalid_payload', { method: req.method, path: req.originalUrl }, req.correlationId);
      if (isApiRequest(req)) return res.status(401).json({ success: false, error: 'Invalid token' });
      return res.redirect('/signin');
    }

    // Confirm admin still exists and is active
    const admin = await db.get(`SELECT id, email, role, active, auth_epoch FROM admins WHERE id = ?`, [decoded.adminId]);
    const tokenEpoch = Number.isInteger(decoded.authEpoch) ? decoded.authEpoch : -1;
    if (!admin
      || !admin.active
      || Number(admin.auth_epoch || 0) !== tokenEpoch
      || !(await AdminSessions.isSessionActive(decoded))) {
      writeSecurityLog('warn', 'admin.auth.inactive', {
        adminId: decoded.adminId,
        accountFound: Boolean(admin),
        method: req.method,
        path: req.originalUrl,
      }, req.correlationId);
      AdminSessions.clearCookies(res);
      if (isApiRequest(req)) return res.status(401).json({ success: false, error: 'Invalid or expired session' });
      return res.redirect('/signin');
    }

    req.admin = {
      id:    admin.id,
      email: admin.email,
      role:  admin.role,
      name:  admin.email.split('@')[0], // Use email prefix as display name
      level: getRoleLevel(admin.role),
    };

    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError') {
      writeSecurityLog('warn', 'admin.auth.token_rejected', {
        errorType: err.name,
        method: req.method,
        path: req.originalUrl,
      }, req.correlationId);
      AdminSessions.clearCookies(res);
      if (isApiRequest(req)) return res.status(401).json({ success: false, error: 'Session expired' });
      return res.redirect('/signin');
    }
    writeSecurityLog('error', 'admin.auth.failure', {
      error: sanitizeForLog(err),
      method: req.method,
      path: req.originalUrl,
    }, req.correlationId);
    if (isApiRequest(req)) return res.status(500).json({ success: false, error: 'Authentication failed' });
    return res.redirect('/signin');
  }
}

// ── Role-level gate ─────────────────────────────────────────────────────────────
// requireRole('coowner') → requires level >= ROLE_HIERARCHY.coowner (90)

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.admin) return res.status(401).json({ success: false, error: 'Not authenticated' });

    // Owner can do everything
    if (normalizeRole(req.admin.role) === 'owner') return next();

    // Ensure level is resolved (may be missing if req.admin was set by legacy middleware)
    const level = req.admin.level ?? getRoleLevel(req.admin.role);
    const allowedLevels = allowedRoles.map(getRoleLevel).filter(value => value >= 0);
    const minLevel = allowedLevels.length ? Math.min(...allowedLevels) : Number.POSITIVE_INFINITY;
    if (level >= minLevel) return next();

    writeSecurityLog('warn', 'admin.authorization.role_denied', {
      adminId: req.admin.id,
      role: normalizeRole(req.admin.role),
      level,
      requiredLevel: Number.isFinite(minLevel) ? minLevel : null,
      method: req.method,
      path: req.originalUrl,
    }, req.correlationId);
    return res.status(403).json({ success: false, error: 'Insufficient permissions' });
  };
}

// Convenience shortcuts
const ownerOnly       = requireRole('owner');
const ownerOrCoowner  = requireRole('coowner');
const adminOrAbove    = requireRole('admin');
const modOrAbove      = requireRole('mod');
const helperOrAbove   = requireRole('helper');

// ── Permission-key gate ─────────────────────────────────────────────────────────
// Checks admin_permissions table for the admin's role.

function requirePermission(permissionKey) {
  return async (req, res, next) => {
    if (!req.admin) return res.status(401).json({ success: false, error: 'Not authenticated' });
    const normalizedRole = normalizeRole(req.admin.role);
    if (normalizedRole === 'owner') {
      const ownerDecision = resolveCapabilityDecision(normalizedRole, permissionKey);
      if (ownerDecision.allowed) return next();
      writeSecurityLog('warn', 'admin.authorization.capability_denied', {
        adminId: req.admin.id,
        role: ownerDecision.role,
        capability: String(permissionKey || '').slice(0, 100),
        reason: ownerDecision.reason,
        method: req.method,
        path: req.originalUrl,
      }, req.correlationId);
      return res.status(403).json({ success: false, error: 'Permission denied', required: 'declared capability' });
    }
    try {
      const role = normalizedRole || req.admin.role;
      const permissions = await queries.getRolePermissions(role);
      const decision = resolveCapabilityDecision(role, permissionKey, permissions);
      if (decision.allowed) return next();

      writeSecurityLog('warn', 'admin.authorization.capability_denied', {
        adminId: req.admin.id,
        role: decision.role,
        capability: decision.capability || String(permissionKey || '').slice(0, 100),
        reason: decision.reason,
        method: req.method,
        path: req.originalUrl,
      }, req.correlationId);
      return res.status(403).json({
        success: false,
        error: 'Permission denied',
        required: decision.capability || 'declared capability',
      });
    } catch (error) {
      writeSecurityLog('error', 'admin.authorization.lookup_failed', {
        adminId: req.admin.id,
        capability: String(permissionKey || '').slice(0, 100),
        error: sanitizeForLog(error),
      }, req.correlationId);
      return res.status(503).json({ success: false, error: 'Authorization service unavailable' });
    }
  };
}

// ── Audit logger ────────────────────────────────────────────────────────────────
// Wraps req to auto-log write actions.

function auditLog(category) {
  return async (req, res, next) => {
    // Save original json method to intercept response
    const originalJson = res.json.bind(res);
    res.json = function(body) {
      // Log non-GET successful actions
      if (req.method !== 'GET' && req.admin && res.statusCode < 400) {
        queries.logAudit({
          admin_id:    req.admin.id,
          admin_email: null,
          action:      `${req.method} ${req.originalUrl}`,
          category,
          target_type: req.params?.id ? 'record' : null,
          target_id:   req.params?.id || null,
          ip_address:  fingerprintAuditValue(getClientIP(req), process.env.ADMIN_JWT_SECRET),
          user_agent:  fingerprintAuditValue(req.headers['user-agent'], process.env.ADMIN_JWT_SECRET),
        }).catch(err => writeSecurityLog('error', 'admin.audit.write_failed', {
          error: sanitizeForLog(err),
          category,
        }, req.correlationId));
      }
      return originalJson(body);
    };
    next();
  };
}

// ── Rate limiters ───────────────────────────────────────────────────────────────

const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 500,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'GET', // GETs are read-only; only rate-limit mutations
  keyGenerator: (req) => req.admin?.id || getClientIP(req),
  message: { success: false, error: 'Too many requests' },
});

const sensitiveActionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.admin?.id || getClientIP(req),
  message: { success: false, error: 'Rate limit exceeded for sensitive actions' },
});

// ── CSRF Protection ─────────────────────────────────────────────────────────────
// Double-submit cookie pattern: a signed csrf_token cookie is set on login/GET /shell,
// and must be echoed back in the X-CSRF-Token header for all state-changing requests.

const CSRF_SECRET = requireEnv('ADMIN_JWT_SECRET');

function generateCSRFToken(adminId) {
  const payload = `${adminId}:${Date.now()}`;
  const sig = crypto.createHmac('sha256', CSRF_SECRET).update(payload).digest('hex');
  return `${payload}:${sig}`;
}

function validateCSRFToken(token, adminId) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split(':');
  if (parts.length < 3) return false;

  const [tokenAdminId, timestamp, sig] = [parts[0], parts[1], parts.slice(2).join(':')];

  // Token must match the authenticated admin
  if (tokenAdminId !== String(adminId)) return false;

  // Validate timestamp is strictly numeric
  if (!/^\d+$/.test(timestamp)) return false;

  // Token must not be older than 12 hours
  const age = Date.now() - parseInt(timestamp, 10);
  if (isNaN(age) || age > 12 * 60 * 60 * 1000) return false;

  // Verify signature
  const expected = crypto.createHmac('sha256', CSRF_SECRET).update(`${tokenAdminId}:${timestamp}`).digest('hex');
  const actualBuffer = Buffer.from(sig);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * Middleware: Set the CSRF cookie on every authenticated GET request.
 * Must run AFTER requireAuth (needs req.admin).
 */
function setCSRFCookie(req, res, next) {
  if (req.method === 'GET' && req.admin) {
    const token = generateCSRFToken(req.admin.id);
    res.cookie('csrf_token', token, {
      httpOnly: false,  // Must be readable by JS for X-CSRF-Token header
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'Strict',
      maxAge: 12 * 60 * 60 * 1000,
      path: '/',
    });
  }
  next();
}

/**
 * Middleware: Validate CSRF token on state-changing methods (POST, PUT, PATCH, DELETE).
 */
function requireCSRF(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.admin) return next(); // Let auth middleware handle it

  const token = req.headers['x-csrf-token'] || req.body?._csrf;
  if (!validateCSRFToken(token, req.admin.id)) {
    writeSecurityLog('warn', 'admin.csrf.rejected', {
      adminId: req.admin.id,
      method: req.method,
      path: req.originalUrl,
    }, req.correlationId);
    return res.status(403).json({ success: false, error: 'CSRF token invalid or missing. Refresh the page and try again.' });
  }
  next();
}

// ── Confirmation middleware ─────────────────────────────────────────────────────
// Requires { confirm: true } in request body for destructive actions.

function requireConfirmation(req, res, next) {
  if (req.body?.confirm !== true) {
    return res.status(400).json({ success: false, error: 'Confirmation required. Send { confirm: true }' });
  }
  next();
}

module.exports = {
  attachRequestContext,
  requireAuth,
  requireRole,
  requirePermission,
  ownerOnly,
  ownerOrCoowner,
  adminOrAbove,
  modOrAbove,
  helperOrAbove,
  auditLog,
  apiLimiter,
  sensitiveActionLimiter,
  requireConfirmation,
  requireCSRF,
  setCSRFCookie,
  generateCSRFToken,
  getClientIP,
  ROLE_HIERARCHY,
};
