'use strict';

const MAX_TENANT_ID_LENGTH = 128;

function normalizeTenantId(value) {
    if (typeof value !== 'string') throw new TypeError('tenantId must be a string');
    const tenantId = value.trim();
    if (!tenantId || tenantId.length > MAX_TENANT_ID_LENGTH || /[\u0000-\u001f\u007f]/.test(tenantId)) {
        throw new Error('Invalid tenantId');
    }
    return tenantId;
}

function normalizeVersion(value) {
    const version = Number(value);
    if (!Number.isSafeInteger(version) || version < 1) {
        throw new Error('Invalid tenant key version');
    }
    return version;
}

function mapRow(row) {
    if (!row) return null;
    return {
        tenantId: row.tenant_id,
        version: Number(row.key_version),
        wrappedKey: row.wrapped_key,
        createdAt: row.created_at,
    };
}

class SqliteTenantKeyRepository {
    constructor(database) {
        if (!database || typeof database.run !== 'function' || typeof database.get !== 'function') {
            throw new TypeError('A SQLite database adapter is required');
        }
        this.database = database;
        this.writeQueue = Promise.resolve();
    }

    async getActiveKey(tenantId) {
        const normalizedTenantId = normalizeTenantId(tenantId);
        const row = await this.database.get(`
            SELECT tenant_id, key_version, wrapped_key, created_at
            FROM tenant_encryption_keys
            WHERE tenant_id = ? AND active = 1
            LIMIT 1
        `, [normalizedTenantId]);
        return mapRow(row);
    }

    async getKey(tenantId, version) {
        const normalizedTenantId = normalizeTenantId(tenantId);
        const normalizedVersion = normalizeVersion(version);
        const row = await this.database.get(`
            SELECT tenant_id, key_version, wrapped_key, created_at
            FROM tenant_encryption_keys
            WHERE tenant_id = ? AND key_version = ?
            LIMIT 1
        `, [normalizedTenantId, normalizedVersion]);
        return mapRow(row);
    }

    async putKey(record, { makeActive = false } = {}) {
        if (!record || typeof record !== 'object') throw new TypeError('A tenant key record is required');
        const tenantId = normalizeTenantId(record.tenantId);
        const version = normalizeVersion(record.version);
        if (typeof record.wrappedKey !== 'string' || !record.wrappedKey) {
            throw new Error('Invalid wrapped tenant key');
        }
        if (typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt))) {
            throw new Error('Invalid tenant key creation time');
        }

        return this.queueWrite(async () => {
            await this.database.run('BEGIN IMMEDIATE');
            try {
                if (makeActive) {
                    await this.database.run(
                        'UPDATE tenant_encryption_keys SET active = 0 WHERE tenant_id = ?',
                        [tenantId]
                    );
                }
                await this.database.run(`
                    INSERT INTO tenant_encryption_keys (
                        tenant_id, key_version, wrapped_key, created_at, active
                    ) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(tenant_id, key_version) DO UPDATE SET
                        wrapped_key = excluded.wrapped_key,
                        created_at = excluded.created_at,
                        active = excluded.active
                `, [tenantId, version, record.wrappedKey, record.createdAt, makeActive ? 1 : 0]);
                await this.database.run('COMMIT');
            } catch (error) {
                await this.database.run('ROLLBACK').catch(() => {});
                throw error;
            }
        });
    }

    async deleteTenantKeys(tenantId) {
        const normalizedTenantId = normalizeTenantId(tenantId);
        return this.queueWrite(() => this.database.run(
            'DELETE FROM tenant_encryption_keys WHERE tenant_id = ?',
            [normalizedTenantId]
        ));
    }

    queueWrite(operation) {
        const current = this.writeQueue.then(operation, operation);
        this.writeQueue = current.catch(() => {});
        return current;
    }
}

module.exports = { SqliteTenantKeyRepository };
