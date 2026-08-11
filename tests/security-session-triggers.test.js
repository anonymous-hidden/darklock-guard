'use strict';

jest.setTimeout(30000);

const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklock-session-triggers-'));
process.env.DARKLOCK_DB_PATH = path.join(tempDir, 'security.db');

const db = require('../darklock/utils/database');
const { initializeAdminSchema } = require('../darklock/utils/admin-schema');
const { initializeV4Schema } = require('../darklock/admin-v4/db/schema');
const AdminSessions = require('../darklock/services/AdminSessionService');

const now = new Date().toISOString();
const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

async function addUserSession(id) {
    await db.run(`
        INSERT INTO sessions (id, jti, user_id, created_at, last_active, expires_at)
        VALUES (?, ?, 'user-1', ?, ?, ?)
    `, [id, `jti-${id}`, now, now, future]);
}

async function expectUserSessionRevoked(id) {
    const session = await db.get(`SELECT revoked_at FROM sessions WHERE id = ?`, [id]);
    expect(session.revoked_at).not.toBeNull();
}

describe('atomic security session revocation', () => {
    beforeAll(async () => {
        jest.spyOn(console, 'log').mockImplementation(() => {});
        await db.initialize();
        await initializeAdminSchema();
        await initializeV4Schema();
        await db.run(`
            INSERT INTO users (id, username, email, password, created_at, updated_at)
            VALUES ('user-1', 'test-user', 'test@example.invalid', 'hash', ?, ?)
        `, [now, now]);
    });

    afterAll(async () => {
        await db.close();
        fs.rmSync(tempDir, { recursive: true, force: true });
        delete process.env.DARKLOCK_DB_PATH;
    });

    test('security-sensitive user profile changes revoke active sessions', async () => {
        await addUserSession('profile-session');
        await db.run(`UPDATE users SET username = 'renamed-user' WHERE id = 'user-1'`);
        await expectUserSessionRevoked('profile-session');
    });

    test('adding, revoking, and deleting passkeys revoke active sessions', async () => {
        await addUserSession('passkey-add-session');
        await db.run(`
            INSERT INTO passkey_credentials (
                user_id, credential_id_hash, credential_id_enc, public_key_enc,
                counter_enc, created_at
            ) VALUES ('user-1', 'credential-hash', 'id-enc', 'key-enc', 'counter-enc', ?)
        `, [now]);
        await expectUserSessionRevoked('passkey-add-session');

        await addUserSession('passkey-revoke-session');
        await db.run(`UPDATE passkey_credentials SET revoked_at = ? WHERE credential_id_hash = 'credential-hash'`, [now]);
        await expectUserSessionRevoked('passkey-revoke-session');

        await addUserSession('passkey-delete-session');
        await db.run(`DELETE FROM passkey_credentials WHERE credential_id_hash = 'credential-hash'`);
        await expectUserSessionRevoked('passkey-delete-session');
    });

    test('plan changes revoke active customer sessions', async () => {
        await addUserSession('plan-session');
        await db.run(`
            INSERT INTO admin_user_plans (user_id, plan, assigned_by)
            VALUES ('user-1', 'pro', 'owner-1')
        `);
        await expectUserSessionRevoked('plan-session');

        await addUserSession('plan-change-session');
        await db.run(`UPDATE admin_user_plans SET plan = 'enterprise' WHERE user_id = 'user-1'`);
        await expectUserSessionRevoked('plan-change-session');
    });

    test('admin role changes revoke server-side admin sessions', async () => {
        await db.run(`
            INSERT INTO admins (
                id, email, username, password_hash, role, created_at, updated_at,
                active, auth_epoch
            ) VALUES ('owner-1', 'owner@example.invalid', 'owner', 'hash', 'owner', ?, ?, 1, 0)
        `, [now, now]);
        await AdminSessions.registerSession({
            adminId: 'owner-1',
            authEpoch: 0,
            jti: 'admin-session-jti',
            expiresAt: future,
        });

        await db.run(`UPDATE admins SET role = 'coowner' WHERE id = 'owner-1'`);
        await expect(AdminSessions.isSessionActive({
            adminId: 'owner-1',
            authEpoch: 0,
            jti: 'admin-session-jti',
        })).resolves.toBe(false);
    });

    test('update attribution migration is installed during initialization', async () => {
        const columns = await db.all(`PRAGMA table_info(updates)`);
        expect(columns.map(column => column.name)).toContain('created_by_admin_id');
    });
});
