'use strict';

const crypto = require('crypto');
const { TenantEncryptionService } = require('../src/security/TenantEncryptionService');
const { TwoFactorSecretStore } = require('../darklock/services/TwoFactorSecretStore');

class MemoryKeyRepository {
    constructor() {
        this.keys = new Map();
        this.active = new Map();
    }

    async getActiveKey(tenantId) {
        const version = this.active.get(tenantId);
        return version ? this.getKey(tenantId, version) : null;
    }

    async getKey(tenantId, version) {
        return this.keys.get(`${tenantId}:${version}`) || null;
    }

    async putKey(record, { makeActive } = {}) {
        this.keys.set(`${record.tenantId}:${record.version}`, { ...record });
        if (makeActive) this.active.set(record.tenantId, record.version);
    }

    async deleteTenantKeys(tenantId) {
        for (const key of this.keys.keys()) {
            if (key.startsWith(`${tenantId}:`)) this.keys.delete(key);
        }
        this.active.delete(tenantId);
    }
}

function createStore() {
    const database = {
        async updateUser(userId, updates) {
            if (userId !== 'user-1') throw new Error('Unexpected user');
            Object.assign(database.user, updates);
            return database.user;
        },
        user: null,
    };
    const encryptionService = new TenantEncryptionService({
        keyRepository: new MemoryKeyRepository(),
        masterKey: crypto.randomBytes(32),
    });
    const saveJsonUsers = jest.fn().mockResolvedValue(true);
    return {
        database,
        encryptionService,
        saveJsonUsers,
        store: new TwoFactorSecretStore({ database, encryptionService, saveJsonUsers }),
    };
}

describe('TwoFactorSecretStore', () => {
    test('encrypts pending and active database secrets at rest', async () => {
        const context = createStore();
        const user = { id: 'user-1', two_factor_enabled: 0 };
        context.database.user = user;
        const record = { source: 'db', user, usersData: null };
        const expiresAt = new Date(Date.now() + 60_000).toISOString();

        await context.store.setPending(record, 'PENDINGSECRET', expiresAt);
        expect(user.two_factor_pending_secret_enc).toMatch(/^dl1\./);
        expect(JSON.stringify(user)).not.toContain('PENDINGSECRET');
        await expect(context.store.getPendingSecret(record)).resolves.toBe('PENDINGSECRET');

        await context.store.activate(record, 'PENDINGSECRET', {
            backupCodes: ['hash-1'],
            enabledAt: new Date().toISOString(),
        });
        expect(user.two_factor_secret_enc).toMatch(/^dl1\./);
        expect(user.two_factor_pending_secret_enc).toBeNull();
        expect(JSON.stringify(user)).not.toContain('PENDINGSECRET');
        await expect(context.store.getActiveSecret(record)).resolves.toBe('PENDINGSECRET');
        context.encryptionService.destroy();
    });

    test('lazily migrates a legacy plaintext database secret', async () => {
        const context = createStore();
        const user = {
            id: 'user-1',
            two_factor_enabled: 1,
            two_factor_secret: 'LEGACYSECRET',
        };
        context.database.user = user;
        const record = { source: 'db', user, usersData: null };

        await expect(context.store.getActiveSecret(record)).resolves.toBe('LEGACYSECRET');
        expect(user.two_factor_secret).toBeNull();
        expect(user.two_factor_secret_enc).toMatch(/^dl1\./);
        context.encryptionService.destroy();
    });

    test('removes expired pending secrets', async () => {
        const context = createStore();
        const user = {
            id: 'user-1',
            two_factor_enabled: 0,
            two_factor_pending_secret_enc: 'unused',
            two_factor_pending_expires_at: new Date(Date.now() - 1_000).toISOString(),
        };
        context.database.user = user;
        const record = { source: 'db', user, usersData: null };

        await expect(context.store.getPendingSecret(record)).resolves.toBeNull();
        expect(user.two_factor_pending_secret_enc).toBeNull();
        context.encryptionService.destroy();
    });

    test('does not write plaintext to JSON fallback records', async () => {
        const context = createStore();
        const user = { id: 'user-1', twoFactorEnabled: false };
        const usersData = { users: [user] };
        const record = { source: 'json', user, usersData };

        await context.store.setPending(
            record,
            'JSONSECRET',
            new Date(Date.now() + 60_000).toISOString()
        );

        expect(user.twoFactorPendingSecretEncrypted).toMatch(/^dl1\./);
        expect(JSON.stringify(usersData)).not.toContain('JSONSECRET');
        expect(context.saveJsonUsers).toHaveBeenCalledWith(usersData);
        context.encryptionService.destroy();
    });
});
