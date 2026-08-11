'use strict';

const ACTIVE_PURPOSE = 'profile-2fa-active';
const PENDING_PURPOSE = 'profile-2fa-pending';
const DEFAULT_PENDING_TTL_MS = 10 * 60 * 1000;

function enabledFor(record) {
    return record.source === 'db'
        ? record.user.two_factor_enabled === 1 || record.user.two_factor_enabled === true
        : !!record.user.twoFactorEnabled;
}

function parseBackupCodes(value) {
    if (Array.isArray(value)) return value.filter(code => typeof code === 'string');
    if (typeof value !== 'string' || !value) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter(code => typeof code === 'string') : [];
    } catch {
        return [];
    }
}

class TwoFactorSecretStore {
    constructor({ database, encryptionService, saveJsonUsers }) {
        if (!database || typeof database.updateUser !== 'function') {
            throw new TypeError('A user database is required');
        }
        if (
            !encryptionService
            || typeof encryptionService.encryptString !== 'function'
            || typeof encryptionService.decryptString !== 'function'
        ) {
            throw new TypeError('A tenant encryption service is required');
        }
        if (typeof saveJsonUsers !== 'function') {
            throw new TypeError('A JSON user persistence callback is required');
        }
        this.database = database;
        this.encryptionService = encryptionService;
        this.saveJsonUsers = saveJsonUsers;
    }

    isEnabled(record) {
        this.assertRecord(record);
        return enabledFor(record);
    }

    getBackupCodes(record) {
        this.assertRecord(record);
        return parseBackupCodes(record.source === 'db'
            ? record.user.two_factor_backup_codes
            : record.user.twoFactorBackupCodes);
    }

    async getActiveSecret(record) {
        this.assertRecord(record);
        const encrypted = record.source === 'db'
            ? record.user.two_factor_secret_enc
            : record.user.twoFactorSecretEncrypted;
        if (encrypted) {
            return this.encryptionService.decryptString(record.user.id, ACTIVE_PURPOSE, encrypted);
        }

        const legacyPlaintext = record.source === 'db'
            ? record.user.two_factor_secret
            : record.user.twoFactorSecret;
        if (!legacyPlaintext || !enabledFor(record)) return null;

        const ciphertext = await this.encryptionService.encryptString(
            record.user.id,
            ACTIVE_PURPOSE,
            legacyPlaintext
        );
        await this.persist(record, {
            db: { two_factor_secret_enc: ciphertext, two_factor_secret: null },
            json: { twoFactorSecretEncrypted: ciphertext, twoFactorSecret: undefined },
        });
        return legacyPlaintext;
    }

    async getPendingSecret(record) {
        this.assertRecord(record);
        const expiresAt = record.source === 'db'
            ? record.user.two_factor_pending_expires_at
            : record.user.twoFactorPendingExpiresAt;
        if (expiresAt && Date.parse(expiresAt) <= Date.now()) {
            await this.clearPending(record);
            return null;
        }

        const encrypted = record.source === 'db'
            ? record.user.two_factor_pending_secret_enc
            : record.user.twoFactorPendingSecretEncrypted;
        if (encrypted) {
            return this.encryptionService.decryptString(record.user.id, PENDING_PURPOSE, encrypted);
        }

        const legacyPlaintext = record.source === 'db'
            ? (!enabledFor(record) ? record.user.two_factor_secret : null)
            : record.user.twoFactorPendingSecret;
        if (!legacyPlaintext) return null;

        const migratedExpiry = expiresAt || new Date(Date.now() + DEFAULT_PENDING_TTL_MS).toISOString();
        await this.setPending(record, legacyPlaintext, migratedExpiry);
        return legacyPlaintext;
    }

    async setPending(record, plaintext, expiresAt) {
        this.assertRecord(record);
        const expiryTimestamp = Date.parse(expiresAt);
        if (
            typeof plaintext !== 'string'
            || !plaintext
            || !Number.isFinite(expiryTimestamp)
            || expiryTimestamp <= Date.now()
            || expiryTimestamp > Date.now() + (30 * 60 * 1000)
        ) {
            throw new Error('Invalid pending 2FA secret');
        }
        const ciphertext = await this.encryptionService.encryptString(
            record.user.id,
            PENDING_PURPOSE,
            plaintext
        );
        await this.persist(record, {
            db: {
                two_factor_pending_secret_enc: ciphertext,
                two_factor_pending_expires_at: expiresAt,
                two_factor_secret: null,
            },
            json: {
                twoFactorPendingSecretEncrypted: ciphertext,
                twoFactorPendingExpiresAt: expiresAt,
                twoFactorPendingSecret: undefined,
            },
        });
    }

    async activate(record, plaintext, { backupCodes, enabledAt }) {
        this.assertRecord(record);
        if (typeof plaintext !== 'string' || !plaintext || !Array.isArray(backupCodes)) {
            throw new Error('Invalid 2FA activation state');
        }
        const ciphertext = await this.encryptionService.encryptString(
            record.user.id,
            ACTIVE_PURPOSE,
            plaintext
        );
        const serializedBackupCodes = JSON.stringify(backupCodes);
        await this.persist(record, {
            db: {
                two_factor_enabled: 1,
                two_factor_secret_enc: ciphertext,
                two_factor_secret: null,
                two_factor_pending_secret_enc: null,
                two_factor_pending_expires_at: null,
                two_factor_backup_codes: serializedBackupCodes,
                two_factor_enabled_at: enabledAt,
            },
            json: {
                twoFactorEnabled: true,
                twoFactorSecretEncrypted: ciphertext,
                twoFactorSecret: undefined,
                twoFactorPendingSecretEncrypted: undefined,
                twoFactorPendingSecret: undefined,
                twoFactorPendingExpiresAt: undefined,
                twoFactorBackupCodes: backupCodes,
                twoFactorEnabledAt: enabledAt,
            },
        });
    }

    async disable(record) {
        this.assertRecord(record);
        await this.persist(record, {
            db: {
                two_factor_enabled: 0,
                two_factor_secret_enc: null,
                two_factor_secret: null,
                two_factor_pending_secret_enc: null,
                two_factor_pending_expires_at: null,
                two_factor_backup_codes: null,
                two_factor_enabled_at: null,
            },
            json: {
                twoFactorEnabled: false,
                twoFactorSecretEncrypted: undefined,
                twoFactorSecret: undefined,
                twoFactorPendingSecretEncrypted: undefined,
                twoFactorPendingSecret: undefined,
                twoFactorPendingExpiresAt: undefined,
                twoFactorBackupCodes: undefined,
                twoFactorEnabledAt: undefined,
            },
        });
    }

    async updateBackupCodes(record, backupCodes) {
        this.assertRecord(record);
        if (!Array.isArray(backupCodes) || backupCodes.some(code => typeof code !== 'string')) {
            throw new Error('Invalid 2FA backup codes');
        }
        await this.persist(record, {
            db: { two_factor_backup_codes: JSON.stringify(backupCodes) },
            json: { twoFactorBackupCodes: backupCodes },
        });
    }

    async clearPending(record) {
        this.assertRecord(record);
        await this.persist(record, {
            db: {
                two_factor_pending_secret_enc: null,
                two_factor_pending_expires_at: null,
                two_factor_secret: enabledFor(record) ? record.user.two_factor_secret : null,
            },
            json: {
                twoFactorPendingSecretEncrypted: undefined,
                twoFactorPendingSecret: undefined,
                twoFactorPendingExpiresAt: undefined,
            },
        });
    }

    async persist(record, updates) {
        if (record.source === 'db') {
            await this.database.updateUser(record.user.id, updates.db);
            Object.assign(record.user, updates.db);
            return;
        }

        for (const [field, value] of Object.entries(updates.json)) {
            if (value === undefined) delete record.user[field];
            else record.user[field] = value;
        }
        const saved = await this.saveJsonUsers(record.usersData);
        if (!saved) throw new Error('Failed to persist JSON user security state');
    }

    assertRecord(record) {
        if (
            !record
            || !['db', 'json'].includes(record.source)
            || !record.user
            || typeof record.user.id !== 'string'
        ) {
            throw new TypeError('A valid user record is required');
        }
        if (record.source === 'json' && !record.usersData) {
            throw new TypeError('JSON user data is required');
        }
    }
}

module.exports = {
    TwoFactorSecretStore,
    ACTIVE_PURPOSE,
    PENDING_PURPOSE,
    DEFAULT_PENDING_TTL_MS,
};
