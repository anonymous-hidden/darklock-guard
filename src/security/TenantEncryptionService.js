'use strict';

const crypto = require('crypto');

const CIPHERTEXT_VERSION = 'dl1';
const WRAP_VERSION = 'kw1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MAX_TENANT_ID_LENGTH = 128;
const MAX_PURPOSE_LENGTH = 128;

function encode(value) {
    return Buffer.from(value).toString('base64url');
}

function decode(value, label) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
        throw new Error(`Invalid ${label}`);
    }

    const decoded = Buffer.from(value, 'base64url');
    if (decoded.length === 0) throw new Error(`Invalid ${label}`);
    return decoded;
}

function normalizeContext(value, label, maxLength) {
    if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
    const normalized = value.trim();
    if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
        throw new Error(`Invalid ${label}`);
    }
    return normalized;
}

function parseMasterKey(value) {
    if (Buffer.isBuffer(value)) {
        if (value.length !== KEY_BYTES) throw new Error('Data master key must be 32 bytes');
        return Buffer.from(value);
    }

    if (typeof value !== 'string' || !value.trim()) {
        throw new Error('DARKLOCK_DATA_MASTER_KEY_B64 is required');
    }

    const normalized = value.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
        throw new Error('DARKLOCK_DATA_MASTER_KEY_B64 must be valid base64');
    }

    const key = Buffer.from(normalized, 'base64');
    if (key.length !== KEY_BYTES || key.toString('base64').replace(/=+$/, '') !== normalized.replace(/=+$/, '')) {
        key.fill(0);
        throw new Error('DARKLOCK_DATA_MASTER_KEY_B64 must decode to exactly 32 bytes');
    }
    return key;
}

function dataAad(tenantId, purpose, keyVersion) {
    return Buffer.from(`darklock:data:${CIPHERTEXT_VERSION}:${tenantId}:${purpose}:${keyVersion}`, 'utf8');
}

function wrapAad(tenantId, keyVersion) {
    return Buffer.from(`darklock:keywrap:${WRAP_VERSION}:${tenantId}:${keyVersion}`, 'utf8');
}

class TenantEncryptionService {
    constructor({
        keyRepository,
        masterKey = process.env.DARKLOCK_DATA_MASTER_KEY_B64,
        randomBytes = crypto.randomBytes,
    } = {}) {
        if (!keyRepository || typeof keyRepository !== 'object') {
            throw new TypeError('A tenant key repository is required');
        }

        for (const method of ['getActiveKey', 'getKey', 'putKey', 'deleteTenantKeys']) {
            if (typeof keyRepository[method] !== 'function') {
                throw new TypeError(`Tenant key repository must implement ${method}()`);
            }
        }

        if (typeof randomBytes !== 'function') throw new TypeError('randomBytes must be a function');

        this.keyRepository = keyRepository;
        this.masterKey = parseMasterKey(masterKey);
        this.randomBytes = randomBytes;
        this.tenantQueues = new Map();
    }

    async encrypt(tenantId, purpose, plaintext) {
        const context = this.normalizeContext(tenantId, purpose);
        const input = Buffer.isBuffer(plaintext)
            ? Buffer.from(plaintext)
            : Buffer.from(String(plaintext), 'utf8');

        const keyRecord = await this.ensureActiveKey(context.tenantId);
        const dek = this.unwrapKey(context.tenantId, keyRecord);
        try {
            const nonce = this.randomBytes(NONCE_BYTES);
            const cipher = crypto.createCipheriv('aes-256-gcm', dek, nonce, { authTagLength: TAG_BYTES });
            cipher.setAAD(dataAad(context.tenantId, context.purpose, keyRecord.version));
            const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
            const tag = cipher.getAuthTag();
            return [CIPHERTEXT_VERSION, keyRecord.version, encode(nonce), encode(tag), encode(ciphertext)].join('.');
        } finally {
            dek.fill(0);
            input.fill(0);
        }
    }

    async decrypt(tenantId, purpose, serialized) {
        const context = this.normalizeContext(tenantId, purpose);
        const parsed = this.parseCiphertext(serialized);
        const keyRecord = await this.keyRepository.getKey(context.tenantId, parsed.keyVersion);
        if (!keyRecord) throw new Error('Encryption key is unavailable');

        const dek = this.unwrapKey(context.tenantId, keyRecord);
        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', dek, parsed.nonce, { authTagLength: TAG_BYTES });
            decipher.setAAD(dataAad(context.tenantId, context.purpose, parsed.keyVersion));
            decipher.setAuthTag(parsed.tag);
            return Buffer.concat([decipher.update(parsed.ciphertext), decipher.final()]);
        } catch {
            throw new Error('Encrypted value authentication failed');
        } finally {
            dek.fill(0);
        }
    }

    async encryptString(tenantId, purpose, plaintext) {
        if (typeof plaintext !== 'string') throw new TypeError('Plaintext must be a string');
        return this.encrypt(tenantId, purpose, plaintext);
    }

    async decryptString(tenantId, purpose, serialized) {
        return (await this.decrypt(tenantId, purpose, serialized)).toString('utf8');
    }

    async rotateTenantKey(tenantId) {
        const normalizedTenant = normalizeContext(tenantId, 'tenantId', MAX_TENANT_ID_LENGTH);
        return this.queueForTenant(normalizedTenant, async () => {
            const active = await this.keyRepository.getActiveKey(normalizedTenant);
            const nextVersion = active ? Number(active.version) + 1 : 1;
            if (!Number.isSafeInteger(nextVersion) || nextVersion < 1) {
                throw new Error('Tenant key version is invalid');
            }

            const record = this.createWrappedKey(normalizedTenant, nextVersion);
            await this.keyRepository.putKey(record, { makeActive: true });
            return { tenantId: normalizedTenant, version: nextVersion, createdAt: record.createdAt };
        });
    }

    async cryptoShred(tenantId) {
        const normalizedTenant = normalizeContext(tenantId, 'tenantId', MAX_TENANT_ID_LENGTH);
        return this.queueForTenant(normalizedTenant, async () => {
            await this.keyRepository.deleteTenantKeys(normalizedTenant);
        });
    }

    destroy() {
        if (this.masterKey) {
            this.masterKey.fill(0);
            this.masterKey = null;
        }
    }

    async ensureActiveKey(tenantId) {
        const existing = await this.keyRepository.getActiveKey(tenantId);
        if (existing) return this.validateKeyRecord(existing, tenantId);

        return this.queueForTenant(tenantId, async () => {
            const rechecked = await this.keyRepository.getActiveKey(tenantId);
            if (rechecked) return this.validateKeyRecord(rechecked, tenantId);

            const record = this.createWrappedKey(tenantId, 1);
            await this.keyRepository.putKey(record, { makeActive: true });
            return record;
        });
    }

    createWrappedKey(tenantId, version) {
        const dek = this.randomBytes(KEY_BYTES);
        const nonce = this.randomBytes(NONCE_BYTES);
        try {
            const cipher = crypto.createCipheriv('aes-256-gcm', this.requireMasterKey(), nonce, { authTagLength: TAG_BYTES });
            cipher.setAAD(wrapAad(tenantId, version));
            const wrapped = Buffer.concat([cipher.update(dek), cipher.final()]);
            const tag = cipher.getAuthTag();
            return {
                tenantId,
                version,
                wrappedKey: [WRAP_VERSION, encode(nonce), encode(tag), encode(wrapped)].join('.'),
                createdAt: new Date().toISOString(),
            };
        } finally {
            dek.fill(0);
        }
    }

    unwrapKey(tenantId, rawRecord) {
        const record = this.validateKeyRecord(rawRecord, tenantId);
        const parts = record.wrappedKey.split('.');
        if (parts.length !== 4 || parts[0] !== WRAP_VERSION) throw new Error('Wrapped key format is invalid');

        const nonce = decode(parts[1], 'wrapped key nonce');
        const tag = decode(parts[2], 'wrapped key tag');
        const ciphertext = decode(parts[3], 'wrapped key ciphertext');
        if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES || ciphertext.length !== KEY_BYTES) {
            throw new Error('Wrapped key format is invalid');
        }

        try {
            const decipher = crypto.createDecipheriv('aes-256-gcm', this.requireMasterKey(), nonce, { authTagLength: TAG_BYTES });
            decipher.setAAD(wrapAad(tenantId, record.version));
            decipher.setAuthTag(tag);
            const dek = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
            if (dek.length !== KEY_BYTES) {
                dek.fill(0);
                throw new Error('Wrapped key length is invalid');
            }
            return dek;
        } catch {
            throw new Error('Wrapped key authentication failed');
        }
    }

    validateKeyRecord(record, expectedTenantId) {
        if (!record || typeof record !== 'object') throw new Error('Tenant key record is invalid');
        const tenantId = normalizeContext(record.tenantId, 'tenantId', MAX_TENANT_ID_LENGTH);
        if (tenantId !== expectedTenantId) throw new Error('Tenant key record does not match tenant');
        const version = Number(record.version);
        if (!Number.isSafeInteger(version) || version < 1) throw new Error('Tenant key version is invalid');
        if (typeof record.wrappedKey !== 'string') throw new Error('Wrapped key is invalid');
        return { ...record, tenantId, version };
    }

    parseCiphertext(serialized) {
        if (typeof serialized !== 'string' || serialized.length > 16 * 1024 * 1024) {
            throw new Error('Encrypted value format is invalid');
        }
        const parts = serialized.split('.');
        if (parts.length !== 5 || parts[0] !== CIPHERTEXT_VERSION) {
            throw new Error('Encrypted value format is invalid');
        }

        const keyVersion = Number(parts[1]);
        if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
            throw new Error('Encrypted value key version is invalid');
        }

        const nonce = decode(parts[2], 'encrypted value nonce');
        const tag = decode(parts[3], 'encrypted value tag');
        const ciphertext = decode(parts[4], 'encrypted value ciphertext');
        if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) {
            throw new Error('Encrypted value format is invalid');
        }
        return { keyVersion, nonce, tag, ciphertext };
    }

    normalizeContext(tenantId, purpose) {
        return {
            tenantId: normalizeContext(tenantId, 'tenantId', MAX_TENANT_ID_LENGTH),
            purpose: normalizeContext(purpose, 'purpose', MAX_PURPOSE_LENGTH),
        };
    }

    requireMasterKey() {
        if (!this.masterKey || this.masterKey.length !== KEY_BYTES) {
            throw new Error('Tenant encryption service has been destroyed');
        }
        return this.masterKey;
    }

    queueForTenant(tenantId, operation) {
        const previous = this.tenantQueues.get(tenantId) || Promise.resolve();
        const current = previous.then(operation, operation);
        this.tenantQueues.set(tenantId, current);
        return current.finally(() => {
            if (this.tenantQueues.get(tenantId) === current) this.tenantQueues.delete(tenantId);
        });
    }
}

module.exports = {
    TenantEncryptionService,
    CIPHERTEXT_VERSION,
};
