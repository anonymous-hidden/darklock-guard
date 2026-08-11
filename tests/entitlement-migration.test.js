'use strict';

const sqlite3 = require('sqlite3').verbose();
const MigrationRunner = require('../src/database/MigrationRunner');

function openDatabase() {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(':memory:', error => {
            if (error) reject(error);
            else resolve(database);
        });
    });
}

function exec(database, sql) {
    return new Promise((resolve, reject) => {
        database.exec(sql, error => error ? reject(error) : resolve());
    });
}

function get(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
    });
}

function all(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows));
    });
}

function close(database) {
    return new Promise((resolve, reject) => {
        database.close(error => error ? reject(error) : resolve());
    });
}

function entitlementMigration(runner) {
    const migration = runner.getMigrations()
        .find(candidate => candidate.version === '032_entitlement_lifecycle');
    if (!migration) throw new Error('Entitlement lifecycle migration is missing');
    return migration;
}

async function createPredecessorTables(database, { includeStripeSubscriptions = true } = {}) {
    await exec(database, `
        CREATE TABLE guild_subscriptions (
            guild_id TEXT PRIMARY KEY,
            plan TEXT NOT NULL DEFAULT 'free',
            status TEXT NOT NULL DEFAULT 'inactive',
            current_period_end INTEGER,
            stripe_customer_id TEXT,
            stripe_subscription_id TEXT
        );
        CREATE TABLE stripe_webhook_events (
            event_id TEXT PRIMARY KEY,
            event_type TEXT,
            processed_at INTEGER NOT NULL
        );
    `);

    if (includeStripeSubscriptions) {
        await exec(database, `
            CREATE TABLE stripe_subscriptions (
                subscription_id TEXT PRIMARY KEY,
                customer_id TEXT NOT NULL,
                customer_email TEXT,
                guild_id TEXT,
                user_id TEXT,
                status TEXT NOT NULL DEFAULT 'inactive',
                plan_type TEXT,
                current_period_start INTEGER,
                current_period_end INTEGER,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            );
        `);
    }
}

describe('032 entitlement lifecycle migration', () => {
    let database;

    beforeEach(async () => {
        database = await openDatabase();
    });

    afterEach(async () => {
        await close(database);
    });

    test('upgrades legacy billing data, preserves it, and is idempotent', async () => {
        await createPredecessorTables(database);
        await exec(database, `
            INSERT INTO guild_subscriptions (
                guild_id, plan, status, current_period_end,
                stripe_customer_id, stripe_subscription_id
            ) VALUES ('guild-enterprise', 'enterprise', 'active', 1900000000, 'cus_legacy', 'sub_legacy');
            INSERT INTO stripe_subscriptions (
                subscription_id, customer_id, guild_id, user_id, status,
                plan_type, current_period_start, current_period_end
            ) VALUES ('sub_legacy', 'cus_legacy', 'guild-enterprise', 'user-owner', 'active',
                'enterprise', 1800000000, 1900000000);
            INSERT INTO stripe_webhook_events (event_id, event_type, processed_at)
            VALUES ('evt_legacy', 'customer.subscription.updated', 1800000100);
        `);

        const runner = new MigrationRunner(database, { info() {}, warn() {}, error() {} });
        const migration = entitlementMigration(runner);
        await migration.up();
        await migration.up();

        const subscriptionColumns = await all(database, 'PRAGMA table_info("stripe_subscriptions")');
        expect(subscriptionColumns.map(column => column.name)).toEqual(expect.arrayContaining([
            'cancel_at_period_end',
            'last_event_created'
        ]));

        await expect(get(database,
            'SELECT plan, source_type, source_id, source_user_id FROM guild_subscriptions WHERE guild_id = ?',
            ['guild-enterprise']
        )).resolves.toEqual({
            plan: 'enterprise',
            source_type: 'legacy_enterprise_projection',
            source_id: null,
            source_user_id: null
        });

        await expect(get(database,
            `SELECT status, attempt_count, received_at, updated_at, processed_at
             FROM stripe_webhook_events WHERE event_id = ?`,
            ['evt_legacy']
        )).resolves.toEqual({
            status: 'succeeded',
            attempt_count: 1,
            received_at: 1800000100,
            updated_at: 1800000100,
            processed_at: 1800000100
        });

        await expect(get(database,
            'SELECT customer_id, guild_id, user_id, status, plan_type FROM stripe_subscriptions WHERE subscription_id = ?',
            ['sub_legacy']
        )).resolves.toEqual({
            customer_id: 'cus_legacy',
            guild_id: 'guild-enterprise',
            user_id: 'user-owner',
            status: 'active',
            plan_type: 'enterprise'
        });
    });

    test('creates the canonical subscription ledger on a fresh predecessor schema', async () => {
        await createPredecessorTables(database, { includeStripeSubscriptions: false });
        const runner = new MigrationRunner(database, { info() {}, warn() {}, error() {} });

        await entitlementMigration(runner).up();

        const table = await get(database,
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'stripe_subscriptions'`
        );
        expect(table).toEqual({ name: 'stripe_subscriptions' });

        const columns = await all(database, 'PRAGMA table_info("stripe_subscriptions")');
        expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
            'subscription_id',
            'guild_id',
            'user_id',
            'cancel_at_period_end',
            'last_event_created'
        ]));
    });
});
