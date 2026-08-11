'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const sqlite3 = require('sqlite3');
const migration = require('../src/database/migrations/012_verification_rebuild');
const ActiveMigrationRunner = require('../src/database/MigrationRunner');

function memoryDatabase() {
    const raw = new sqlite3.Database(':memory:');
    return {
        run(sql, params = []) {
            return new Promise((resolve, reject) => raw.run(sql, params, function callback(error) {
                if (error) reject(error); else resolve({ changes: this.changes, lastID: this.lastID });
            }));
        },
        all(sql, params = []) {
            return new Promise((resolve, reject) => raw.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows)));
        },
        close() { return new Promise((resolve, reject) => raw.close(error => error ? reject(error) : resolve())); }
    };
}

test('verification migration upgrades an older schema and is idempotent', async () => {
    const db = memoryDatabase();
    try {
        await db.run('CREATE TABLE guild_configs (guild_id TEXT PRIMARY KEY, verification_enabled INTEGER DEFAULT 0)');
        await db.run(`CREATE TABLE verification_sessions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            guild_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            method TEXT NOT NULL,
            status TEXT DEFAULT 'pending',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);
        await migration.up(db);
        await migration.up(db);
        const configColumns = new Set((await db.all('PRAGMA table_info(guild_configs)')).map(column => column.name));
        const sessionColumns = new Set((await db.all('PRAGMA table_info(verification_sessions)')).map(column => column.name));
        const audit = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='verification_audit'");
        assert.equal(configColumns.has('verification_staff_role_id'), true);
        assert.equal(configColumns.has('verification_rules_text'), true);
        assert.equal(configColumns.has('verification_delete_response_after_success'), true);
        assert.equal(sessionColumns.has('cooldown_until'), true);
        assert.equal(sessionColumns.has('request_message_id'), true);
        assert.equal(audit.length, 1);
    } finally {
        await db.close();
    }
});

test('active startup migration runner includes the verification rebuild', async () => {
    const runner = new ActiveMigrationRunner({});
    const active = runner.getMigrations().find(item => item.version === '023_verification_rebuild');
    assert.ok(active);

    const columns = [];
    const tables = [];
    const indexes = [];
    runner.safeAddColumn = async (table, column) => columns.push(`${table}.${column}`);
    runner.safeCreateTable = async table => tables.push(table);
    runner.execSQL = async sql => indexes.push(sql);
    await active.up();

    assert.ok(columns.includes('guild_configs.verification_delete_response_after_success'));
    assert.ok(columns.includes('verification_sessions.cooldown_until'));
    assert.ok(tables.includes('verification_sessions'));
    assert.ok(tables.includes('verification_audit'));
    assert.ok(indexes.some(sql => sql.includes('idx_verification_sessions_active')));
});
