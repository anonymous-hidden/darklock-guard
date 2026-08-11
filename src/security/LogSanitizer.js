'use strict';

const crypto = require('crypto');

const REDACTED = '[redacted]';
const REDACTED_EMAIL = '[redacted-email]';
const REDACTED_IP = '[redacted-ip]';

function normalizeKey(key) {
    return String(key || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/[^a-zA-Z0-9]+/g, '_')
        .toLowerCase();
}

function isSensitiveLogKey(key) {
    const normalized = normalizeKey(key);
    if (!normalized) return false;
    if (/(^|_)(?:password|passphrase|pin)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:totp|otp|backup_code|backup_codes|recovery_code|recovery_codes)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:passkey|webauthn|credential|attestation|authenticator_data)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:rfid|challenge)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:token|session|cookie|authorization)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:secret|private_key|public_key|encryption_key|signing_key|api_key)(?:_|$)/.test(normalized)) return true;
    if (/(^|_)(?:email|username|user_tag|admin_tag|moderator_tag|target_tag|display_name)(?:_|$)/.test(normalized)) return true;
    return /webhook_(?:url|token|secret)$/.test(normalized);
}

function sanitizeLogString(value) {
    return String(value)
        .replace(/\b(password|passphrase|totp|otp|backup[_ -]?code|recovery[_ -]?code|api[_ -]?key|token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
        .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, REDACTED_EMAIL)
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, `Bearer ${REDACTED}`)
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED)
        .replace(/\bmfa\.[A-Za-z0-9_-]{20,}\b/g, REDACTED)
        .replace(/\b[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{20,}\b/g, REDACTED)
        .replace(/([?&](?:token|code|session|challenge|secret|key)=)[^&#\s]*/gi, `$1${encodeURIComponent(REDACTED)}`)
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, REDACTED_IP)
        .replace(/\b(?:[A-F0-9]{1,4}:){2,7}[A-F0-9]{1,4}\b/gi, REDACTED_IP);
}

function sanitizeForLog(value, options = {}, state = null) {
    const context = state || {
        depth: 0,
        maxDepth: Number.isInteger(options.maxDepth) ? options.maxDepth : 8,
        maxArrayLength: Number.isInteger(options.maxArrayLength) ? options.maxArrayLength : 50,
        seen: new WeakSet()
    };

    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
        return value;
    }
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'string') return sanitizeLogString(value);
    if (typeof value === 'function' || typeof value === 'symbol') return `[${typeof value}]`;
    if (context.depth >= context.maxDepth) return '[max-depth]';
    if (context.seen.has(value)) return '[circular]';
    context.seen.add(value);

    const nextState = { ...context, depth: context.depth + 1 };
    if (value instanceof Error) {
        const safeError = {
            name: sanitizeLogString(value.name || 'Error'),
            message: sanitizeLogString(value.message || 'Unexpected error')
        };
        if (value.code !== undefined) safeError.code = sanitizeForLog(value.code, options, nextState);
        return safeError;
    }
    if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `[binary:${value.byteLength}]`;
    if (Array.isArray(value)) {
        return value.slice(0, context.maxArrayLength).map(item => sanitizeForLog(item, options, nextState));
    }

    const result = {};
    for (const [key, item] of Object.entries(value)) {
        result[key] = isSensitiveLogKey(key)
            ? REDACTED
            : sanitizeForLog(item, options, nextState);
    }
    return result;
}

function createCorrelationId(existingValue) {
    const existing = String(existingValue || '').trim();
    if (/^[A-Za-z0-9._:-]{8,128}$/.test(existing)) return existing;
    return `corr_${crypto.randomUUID()}`;
}

function fingerprintAuditValue(value, secret) {
    if (value === undefined || value === null || value === '') return null;
    if (typeof secret !== 'string' || secret.length < 32) return REDACTED;
    return `hmac-sha256:${crypto.createHmac('sha256', secret).update(String(value)).digest('hex')}`;
}

function buildStructuredLogEvent(event, fields = {}, options = {}) {
    const correlationId = createCorrelationId(options.correlationId || fields.correlationId);
    return Object.freeze({
        timestamp: new Date().toISOString(),
        event: String(event || 'application.event').slice(0, 120),
        ...sanitizeForLog(fields, options),
        correlationId
    });
}

module.exports = {
    REDACTED,
    buildStructuredLogEvent,
    createCorrelationId,
    fingerprintAuditValue,
    isSensitiveLogKey,
    sanitizeForLog,
    sanitizeLogString
};
