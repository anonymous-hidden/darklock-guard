'use strict';

process.env.ADMIN_JWT_SECRET ||= 'test-only_Admin-JWT-secret_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';

const db = require('../darklock/utils/database');
const queries = require('../darklock/admin-v4/db/queries');

describe('admin audit query redaction', () => {
    test('direct audit writers cannot persist protected identity or credential values', async () => {
        const run = jest.spyOn(db, 'run').mockResolvedValue({ changes: 1 });
        await queries.logAudit({
            admin_id: 'admin-id',
            admin_email: 'owner@example.com',
            action: 'account_update',
            category: 'accounts',
            target_type: 'user',
            target_id: 'user-id',
            old_value: { email: 'old@example.com', sessionId: 'old-session', enabled: false },
            new_value: { email: 'new@example.com', password: 'raw-password', enabled: true },
            ip_address: '10.1.2.3',
            user_agent: 'Browser owner@example.com'
        });

        expect(run).toHaveBeenCalledTimes(1);
        const params = run.mock.calls[0][1];
        expect(params[1]).toBeNull();
        expect(JSON.parse(params[6])).toEqual({ email: '[redacted]', sessionId: '[redacted]', enabled: false });
        expect(JSON.parse(params[7])).toEqual({ email: '[redacted]', password: '[redacted]', enabled: true });
        expect(params[8]).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(params[9]).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
        expect(JSON.stringify(params)).not.toMatch(/owner@example\.com|old@example\.com|new@example\.com|raw-password|10\.1\.2\.3/);
    });
});
