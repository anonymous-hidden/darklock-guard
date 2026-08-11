'use strict';

const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();
const { TenantEncryptionService } = require('../src/security/TenantEncryptionService');
const { SqliteTenantKeyRepository } = require('../src/security/SqliteTenantKeyRepository');

function createAdapter(database) {
    return {
        run(sql, params = []) {
            return new Promise((resolve, reject) => {
                database.run(sql, params, function onRun(error) {
                    if (error) reject(error);
                    else resolve({ lastID: this.lastID, changes: this.changes });
                });
            });
        },
        get(sql, params = []) {
            return new Promise((resolve, reject) => {
                database.get(sql, params, (error, row) => {
                    if (error) reject(error);
                    else resolve(row);
                });
            });
        },
        all(sql, params = []) {
            return new Promise((resolve, reject) => {
                database.all(sql, params, (error, rows) => {
                    if (error) reject(error);
                    else resolve(rows);
                });
            });
        },
    };
}

function closeDatabase(database) {
    return new Promise((resolve, reject) => {
        database.close(error => error ? reject(error) : resolve());
    });
}

describe('SqliteTenantKeyRepository', () => {
    let database;
    let adapter;

    beforeEach(async () => {
        database = new sqlite3.Database(':memory:');
        adapter = createAdapter(database);
        await adapter.run(`
            CREATE TABLE tenant_encryption_keys (
                tenant_id TEXT NOT NULL,
                key_version INTEGER NOT NULL,
                wrapped_key TEXT NOT NULL,
                created_at TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (tenant_id, key_version)
            )
        `);
        await adapter.run(`
            CREATE UNIQUE INDEX idx_tenant_keys_active
            ON tenant_encryption_keys(tenant_id)
            WHERE active = 1
        `);
    });

    afterEach(async () => {
        await closeDatabase(database);
    });

    test('persists wrapped keys across service instances without plaintext', async () => {
        const masterKey = crypto.randomBytes(32);
        const firstRepository = new SqliteTenantKeyRepository(adapter);
        const firstService = new TenantEncryptionService({
            keyRepository: firstRepository,
            masterKey,
        });
        const ciphertext = await firstService.encryptString('user-1', 'profile-2fa', 'TOPSECRET');
        firstService.destroy();

        const rows = await adapter.all('SELECT * FROM tenant_encryption_keys');
        expect(JSON.stringify(rows)).not.toContain('TOPSECRET');

        const secondService = new TenantEncryptionService({
            keyRepository: new SqliteTenantKeyRepository(adapter),
            masterKey,
        });
        await expect(secondService.decryptString('user-1', 'profile-2fa', ciphertext))
            .resolves.toBe('TOPSECRET');
        secondService.destroy();
        masterKey.fill(0);
    });

    test('keeps one active key while retaining old versions', async () => {
        const repository = new SqliteTenantKeyRepository(adapter);
        const service = new TenantEncryptionService({
            keyRepository: repository,
            masterKey: crypto.randomBytes(32),
        });

        await service.encryptString('user-1', 'profile-2fa', 'first');
        await service.rotateTenantKey('user-1');

        const rows = await adapter.all(
            'SELECT key_version, active FROM tenant_encryption_keys WHERE tenant_id = ? ORDER BY key_version',
            ['user-1']
        );
        expect(rows).toEqual([
            { key_version: 1, active: 0 },
            { key_version: 2, active: 1 },
        ]);
        service.destroy();
    });

    test('crypto shredding removes every wrapped key for a tenant', async () => {
        const repository = new SqliteTenantKeyRepository(adapter);
        const service = new TenantEncryptionService({
            keyRepository: repository,
            masterKey: crypto.randomBytes(32),
        });
        const ciphertext = await service.encryptString('user-1', 'profile-2fa', 'secret');

        await service.cryptoShred('user-1');

        await expect(service.decryptString('user-1', 'profile-2fa', ciphertext))
            .rejects.toThrow('unavailable');
        service.destroy();
    });
});
