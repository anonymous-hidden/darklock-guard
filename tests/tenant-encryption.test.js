'use strict';

const crypto = require('crypto');
const { TenantEncryptionService } = require('../src/security/TenantEncryptionService');

class MemoryKeyRepository {
    constructor() {
        this.records = new Map();
        this.active = new Map();
    }

    async getActiveKey(tenantId) {
        const version = this.active.get(tenantId);
        return version ? this.getKey(tenantId, version) : null;
    }

    async getKey(tenantId, version) {
        return this.records.get(`${tenantId}:${version}`) || null;
    }

    async putKey(record, { makeActive } = {}) {
        this.records.set(`${record.tenantId}:${record.version}`, structuredClone(record));
        if (makeActive) this.active.set(record.tenantId, record.version);
    }

    async deleteTenantKeys(tenantId) {
        for (const key of this.records.keys()) {
            if (key.startsWith(`${tenantId}:`)) this.records.delete(key);
        }
        this.active.delete(tenantId);
    }
}

function createService(repository = new MemoryKeyRepository()) {
    return {
        repository,
        service: new TenantEncryptionService({
            keyRepository: repository,
            masterKey: crypto.randomBytes(32),
        }),
    };
}

describe('TenantEncryptionService', () => {
    test('round trips text without storing plaintext in key records', async () => {
        const { repository, service } = createService();
        const plaintext = 'private moderation evidence';
        const ciphertext = await service.encryptString('guild-1', 'audit-evidence', plaintext);

        expect(ciphertext).toMatch(/^dl1\.1\./);
        expect(ciphertext).not.toContain(plaintext);
        expect(await service.decryptString('guild-1', 'audit-evidence', ciphertext)).toBe(plaintext);
        expect(JSON.stringify([...repository.records.values()])).not.toContain(plaintext);
        service.destroy();
    });

    test('rejects tampered ciphertext', async () => {
        const { service } = createService();
        const ciphertext = await service.encryptString('guild-1', 'ticket', 'secret');
        const parts = ciphertext.split('.');
        const bytes = Buffer.from(parts[4], 'base64url');
        bytes[0] ^= 0xff;
        parts[4] = bytes.toString('base64url');

        await expect(service.decryptString('guild-1', 'ticket', parts.join('.')))
            .rejects.toThrow('authentication failed');
        service.destroy();
    });

    test('binds ciphertext to tenant and purpose', async () => {
        const { service } = createService();
        const ciphertext = await service.encryptString('guild-1', 'ticket', 'secret');

        await expect(service.decryptString('guild-2', 'ticket', ciphertext))
            .rejects.toThrow('unavailable');
        await expect(service.decryptString('guild-1', 'profile', ciphertext))
            .rejects.toThrow('authentication failed');
        service.destroy();
    });

    test('keeps old ciphertext decryptable after key rotation', async () => {
        const { service } = createService();
        const first = await service.encryptString('guild-1', 'ticket', 'before');
        const rotation = await service.rotateTenantKey('guild-1');
        const second = await service.encryptString('guild-1', 'ticket', 'after');

        expect(rotation.version).toBe(2);
        expect(first).toMatch(/^dl1\.1\./);
        expect(second).toMatch(/^dl1\.2\./);
        expect(await service.decryptString('guild-1', 'ticket', first)).toBe('before');
        expect(await service.decryptString('guild-1', 'ticket', second)).toBe('after');
        service.destroy();
    });

    test('fails closed when the master key is missing or invalid', () => {
        const repository = new MemoryKeyRepository();
        expect(() => new TenantEncryptionService({ keyRepository: repository, masterKey: '' }))
            .toThrow('required');
        expect(() => new TenantEncryptionService({ keyRepository: repository, masterKey: 'dGVzdA==' }))
            .toThrow('32 bytes');
    });

    test('fails when a referenced tenant key is missing', async () => {
        const { repository, service } = createService();
        const ciphertext = await service.encryptString('guild-1', 'ticket', 'secret');
        await repository.deleteTenantKeys('guild-1');

        await expect(service.decryptString('guild-1', 'ticket', ciphertext))
            .rejects.toThrow('unavailable');
        service.destroy();
    });

    test('crypto shredding makes existing ciphertext unrecoverable', async () => {
        const { service } = createService();
        const ciphertext = await service.encryptString('guild-1', 'ticket', 'secret');
        await service.cryptoShred('guild-1');

        await expect(service.decryptString('guild-1', 'ticket', ciphertext))
            .rejects.toThrow('unavailable');
        service.destroy();
    });

    test('rejects a wrapped key copied between tenants', async () => {
        const { repository, service } = createService();
        await service.encryptString('guild-1', 'ticket', 'secret');
        const original = await repository.getActiveKey('guild-1');
        await repository.putKey({ ...original, tenantId: 'guild-2' }, { makeActive: true });

        await expect(service.encryptString('guild-2', 'ticket', 'other'))
            .rejects.toThrow('authentication failed');
        service.destroy();
    });
});
