'use strict';

const rateLimit = require('express-rate-limit');
const queries = require('./db/queries');
const {
    buildStructuredLogEvent,
    createCorrelationId,
    sanitizeForLog,
} = require('../../src/security/LogSanitizer');

const ALLOWED_SOURCES = new Set(['site', 'app']);
const ALLOWED_SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const FIELD_LIMITS = Object.freeze({
    reporter: 100,
    email: 254,
    title: 160,
    description: 8000,
    app_version: 64,
    environment: 500,
    reproduction_steps: 8000,
    expected_result: 8000,
    actual_result: 8000,
    browser: 160,
    device: 160,
    logs: 8000,
});

const publicBugReportLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, error: 'Too many reports. Please try again later.' },
});

function normalizeText(value, field, { required = false, multiline = false } = {}) {
    if (value === undefined || value === null || value === '') {
        if (required) throw new TypeError(`${field} is required`);
        return null;
    }
    if (typeof value !== 'string') throw new TypeError(`${field} must be text`);

    const normalized = value.trim();
    if (required && !normalized) throw new TypeError(`${field} is required`);
    if (!normalized) return null;
    if (normalized.length > FIELD_LIMITS[field]) throw new TypeError(`${field} is too long`);

    const forbiddenControls = multiline
        ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
        : /[\u0000-\u001f\u007f]/;
    if (forbiddenControls.test(normalized)) throw new TypeError(`${field} contains invalid characters`);
    return normalized;
}

function normalizeEmail(value) {
    const email = normalizeText(value, 'email');
    if (!email) return null;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new TypeError('email is invalid');
    }
    return email.toLowerCase();
}

function validatePublicBugReport(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new TypeError('A JSON report body is required');
    }

    const source = body.source === undefined ? 'site' : String(body.source).trim().toLowerCase();
    const severity = body.severity === undefined
        ? 'medium'
        : String(body.severity).trim().toLowerCase();

    if (!ALLOWED_SOURCES.has(source)) throw new TypeError('source is invalid');
    if (!ALLOWED_SEVERITIES.has(severity)) throw new TypeError('severity is invalid');

    return {
        source,
        severity,
        reporter: normalizeText(body.reporter, 'reporter') || 'Anonymous',
        email: normalizeEmail(body.email),
        title: normalizeText(body.title, 'title', { required: true }),
        description: normalizeText(body.description, 'description', { required: true, multiline: true }),
        app_version: normalizeText(body.app_version, 'app_version'),
        environment: normalizeText(body.environment, 'environment', { multiline: true }),
        reproduction_steps: normalizeText(body.reproduction_steps, 'reproduction_steps', { multiline: true }),
        expected_result: normalizeText(body.expected_result, 'expected_result', { multiline: true }),
        actual_result: normalizeText(body.actual_result, 'actual_result', { multiline: true }),
        browser: normalizeText(body.browser, 'browser'),
        device: normalizeText(body.device, 'device'),
        attachment_urls: [],
        logs: normalizeText(body.logs, 'logs', { multiline: true }),
        // Public submissions are rate-limited by the request IP, but raw network
        // identifiers and user-agent strings are not persisted with report text.
        user_agent: null,
        ip_address: null,
    };
}

async function submitPublicBugReport(req, res) {
    const correlationId = createCorrelationId(
        req.headers['x-request-id'] || req.headers['x-correlation-id']
    );
    res.setHeader('X-Correlation-Id', correlationId);

    let reportData;
    try {
        reportData = validatePublicBugReport(req.body);
    } catch (error) {
        return res.status(400).json({ success: false, error: error.message });
    }

    try {
        const report = await queries.createBugReport(reportData);
        return res.status(201).json({ success: true, id: report.id });
    } catch (error) {
        console.error(JSON.stringify(buildStructuredLogEvent('public_bug_report.write_failed', {
            error: sanitizeForLog(error),
            source: reportData.source,
        }, { correlationId })));
        return res.status(500).json({ success: false, error: 'Failed to submit bug report' });
    }
}

function registerPublicBugReportRoutes(app) {
    if (app.locals.darklockPublicBugReportRoutesRegistered) return;
    app.locals.darklockPublicBugReportRoutesRegistered = true;
    app.post('/api/bug-report', publicBugReportLimiter, submitPublicBugReport);
    app.post('/api/v4/admin/bug-reports/submit', publicBugReportLimiter, submitPublicBugReport);
}

module.exports = {
    ALLOWED_SEVERITIES,
    ALLOWED_SOURCES,
    FIELD_LIMITS,
    publicBugReportLimiter,
    registerPublicBugReportRoutes,
    submitPublicBugReport,
    validatePublicBugReport,
};
