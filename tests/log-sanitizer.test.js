'use strict';

const {
    REDACTED,
    buildStructuredLogEvent,
    createCorrelationId,
    fingerprintAuditValue,
    isSensitiveLogKey,
    sanitizeForLog,
    sanitizeLogString
} = require('../src/security/LogSanitizer');

describe('central log sanitization', () => {
    test('recognizes protected authentication and identity fields without hiding IDs', () => {
        for (const key of [
            'password', 'newPassword', 'totpSecret', 'backupCodes', 'passkeyCredential',
            'rfidChallenge', 'accessToken', 'sessionId', 'encryptionKey', 'email', 'username'
        ]) {
            expect(isSensitiveLogKey(key)).toBe(true);
        }
        expect(isSensitiveLogKey('userId')).toBe(false);
        expect(isSensitiveLogKey('keyId')).toBe(false);
        expect(isSensitiveLogKey('errorCode')).toBe(false);
    });

    test('redacts nested secrets and PII while preserving diagnostic fields', () => {
        const value = sanitizeForLog({
            operation: 'account.update',
            errorCode: 'invalid_challenge',
            email: 'person@example.com',
            nested: {
                currentPassword: 'not-for-logs',
                sessionId: 'session-material',
                userId: '123456789012345678'
            }
        });
        expect(value).toEqual({
            operation: 'account.update',
            errorCode: 'invalid_challenge',
            email: REDACTED,
            nested: {
                currentPassword: REDACTED,
                sessionId: REDACTED,
                userId: '123456789012345678'
            }
        });
    });

    test('removes secrets, email addresses, IP addresses, and URL challenge values from strings', () => {
        const safe = sanitizeLogString(
            'user@example.com from 192.168.1.20 used Bearer abc.def.ghi at /verify?challenge=raw-value'
        );
        expect(safe).not.toContain('user@example.com');
        expect(safe).not.toContain('192.168.1.20');
        expect(safe).not.toContain('abc.def.ghi');
        expect(safe).not.toContain('raw-value');
    });

    test('handles Error, binary, and circular values without leaking or throwing', () => {
        const cyclic = { operation: 'upload' };
        cyclic.self = cyclic;
        const result = sanitizeForLog({
            error: Object.assign(new Error('failed for owner@example.com'), { code: 'EUPLOAD' }),
            bytes: Buffer.from('secret bytes'),
            cyclic
        });
        expect(result.error).toEqual({ name: 'Error', message: 'failed for [redacted-email]', code: 'EUPLOAD' });
        expect(result.bytes).toBe('[binary:12]');
        expect(result.cyclic.self).toBe('[circular]');
    });

    test('accepts only bounded incoming correlation identifiers', () => {
        expect(createCorrelationId('request_12345678')).toBe('request_12345678');
        expect(createCorrelationId('bad value')).toMatch(/^corr_[0-9a-f-]{36}$/);
        const event = buildStructuredLogEvent('security.denied', {
            correlationId: 'request_abcdefgh',
            password: 'hidden',
            reason: 'permission denied'
        });
        expect(event.correlationId).toBe('request_abcdefgh');
        expect(event.password).toBe(REDACTED);
        expect(event.reason).toBe('permission denied');
    });

    test('uses keyed audit fingerprints and never falls back to raw identifiers', () => {
        const secret = 'x'.repeat(64);
        const first = fingerprintAuditValue('person@example.com', secret);
        expect(first).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(first).toBe(fingerprintAuditValue('person@example.com', secret));
        expect(first).not.toContain('person@example.com');
        expect(fingerprintAuditValue('person@example.com', '')).toBe(REDACTED);
    });
});
