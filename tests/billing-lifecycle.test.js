'use strict';

const sqlite3 = require('sqlite3').verbose();
const Database = require('../src/database/database');

const USER_ID = '111111111111111111';
const GUILD_ID = '222222222222222222';

function openMemoryDatabase() {
    return new Promise((resolve, reject) => {
        const sqlite = new sqlite3.Database(':memory:', error => {
            if (error) reject(error);
            else resolve(sqlite);
        });
    });
}

function exec(sqlite, sql) {
    return new Promise((resolve, reject) => {
        sqlite.exec(sql, error => error ? reject(error) : resolve());
    });
}

async function makeDatabase() {
    const database = new Database();
    database.db = await openMemoryDatabase();
    await exec(database.db, `
        PRAGMA foreign_keys = ON;
        CREATE TABLE activation_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT,
            code TEXT UNIQUE,
            used INTEGER DEFAULT 0,
            used_at TEXT
        );
        CREATE TABLE pro_codes (
            code TEXT PRIMARY KEY,
            created_by TEXT NOT NULL,
            duration_days INTEGER DEFAULT 30,
            max_uses INTEGER DEFAULT 1,
            current_uses INTEGER DEFAULT 0,
            expires_at TEXT,
            last_used_at TEXT,
            status TEXT DEFAULT 'active'
        );
        CREATE TABLE pro_redemptions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            code TEXT NOT NULL,
            user_id TEXT NOT NULL,
            guild_id TEXT,
            redeemed_at TEXT DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(code) REFERENCES pro_codes(code)
        );
        CREATE TABLE manual_plan_grants (
            scope TEXT NOT NULL,
            target_id TEXT NOT NULL,
            plan TEXT NOT NULL DEFAULT 'free',
            granted_by TEXT,
            created_at INTEGER,
            updated_at INTEGER,
            reason TEXT,
            expires_at INTEGER,
            PRIMARY KEY (scope, target_id)
        );
        CREATE TABLE entitlement_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            action TEXT NOT NULL,
            scope TEXT,
            target_id TEXT,
            plan TEXT,
            reason TEXT,
            expires_at INTEGER,
            actor TEXT,
            details TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE stripe_webhook_events (
            event_id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL,
            event_created INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'processing',
            attempt_count INTEGER NOT NULL DEFAULT 1,
            received_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            lease_expires_at INTEGER,
            processed_at INTEGER NOT NULL DEFAULT 0,
            last_error_code TEXT
        );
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
            cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
            last_event_created INTEGER NOT NULL DEFAULT 0,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE guild_subscriptions (
            guild_id TEXT PRIMARY KEY,
            plan TEXT NOT NULL DEFAULT 'free',
            status TEXT NOT NULL DEFAULT 'inactive',
            current_period_end INTEGER,
            stripe_customer_id TEXT,
            stripe_subscription_id TEXT,
            source_type TEXT NOT NULL DEFAULT 'stripe',
            source_id TEXT,
            source_user_id TEXT
        );
        CREATE TABLE pro_server_changes (
            subscription_id TEXT PRIMARY KEY,
            user_id TEXT,
            previous_guild_id TEXT,
            new_guild_id TEXT,
            changed_at INTEGER NOT NULL
        );
    `);
    return database;
}

describe('plan-code redemption transaction', () => {
    let database;

    beforeEach(async () => {
        database = await makeDatabase();
    });

    afterEach(async () => {
        await database.close();
    });

    async function insertProCode(code = 'TEST-CODE-1234', overrides = {}) {
        await database.run(
            `INSERT INTO pro_codes (
                code, created_by, duration_days, max_uses, current_uses, expires_at, status
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                code,
                'owner',
                overrides.durationDays ?? 30,
                overrides.maxUses ?? 1,
                overrides.currentUses ?? 0,
                overrides.expiresAt ?? new Date(Date.now() + 86400000).toISOString(),
                overrides.status ?? 'active'
            ]
        );
        return code;
    }

    test('atomically claims a code and creates an expiring guild grant', async () => {
        const code = await insertProCode();
        const before = Math.floor(Date.now() / 1000);

        const result = await database.redeemPlanCode(code, USER_ID, GUILD_ID);

        expect(result).toMatchObject({ guildId: GUILD_ID, plan: 'pro', durationDays: 30 });
        expect(result.expiresAt).toBeGreaterThanOrEqual(before + (30 * 86400));
        await expect(database.get('SELECT current_uses FROM pro_codes WHERE code = ?', [code]))
            .resolves.toEqual({ current_uses: 1 });
        await expect(database.get(
            'SELECT plan, expires_at, granted_by FROM manual_plan_grants WHERE scope = ? AND target_id = ?',
            ['guild', GUILD_ID]
        )).resolves.toMatchObject({ plan: 'pro', granted_by: `activation:${USER_ID}` });

        const audit = await database.get(
            'SELECT action, details FROM entitlement_audit_log ORDER BY id DESC LIMIT 1'
        );
        expect(audit.action).toBe('plan_code_redeemed');
        expect(audit.details).not.toContain(code);
        expect(JSON.parse(audit.details)).toMatchObject({ codeType: 'pro' });
    });

    test('only one concurrent redemption can consume a single-use code', async () => {
        const code = await insertProCode();
        const results = await Promise.allSettled([
            database.redeemPlanCode(code, USER_ID, GUILD_ID),
            database.redeemPlanCode(code, '333333333333333333', '444444444444444444')
        ]);

        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
        await expect(database.get('SELECT current_uses FROM pro_codes WHERE code = ?', [code]))
            .resolves.toEqual({ current_uses: 1 });
        await expect(database.get('SELECT COUNT(*) AS count FROM pro_redemptions'))
            .resolves.toEqual({ count: 1 });
    });

    test('does not downgrade an existing current Enterprise grant', async () => {
        const code = await insertProCode();
        await database.run(
            `INSERT INTO manual_plan_grants (
                scope, target_id, plan, granted_by, created_at, updated_at, reason, expires_at
             ) VALUES ('guild', ?, 'enterprise', 'owner', 1, 1, 'Partner', NULL)`,
            [GUILD_ID]
        );

        const result = await database.redeemPlanCode(code, USER_ID, GUILD_ID);

        expect(result).toMatchObject({ plan: 'enterprise', expiresAt: null });
        await expect(database.get(
            'SELECT plan, expires_at FROM manual_plan_grants WHERE scope = ? AND target_id = ?',
            ['guild', GUILD_ID]
        )).resolves.toEqual({ plan: 'enterprise', expires_at: null });
    });

    test('legacy codes become temporary guild grants without touching a user premium flag', async () => {
        await database.run(
            'INSERT INTO activation_codes (email, code, used) VALUES (?, ?, 0)',
            ['private@example.test', 'LEGACY-CODE-1']
        );

        const result = await database.redeemPlanCode('legacy-code-1', USER_ID, GUILD_ID);

        expect(result).toMatchObject({ plan: 'pro', durationDays: 30 });
        await expect(database.get('SELECT used FROM activation_codes WHERE code = ?', ['LEGACY-CODE-1']))
            .resolves.toEqual({ used: 1 });
        await expect(database.get('SELECT plan FROM manual_plan_grants WHERE target_id = ?', [GUILD_ID]))
            .resolves.toEqual({ plan: 'pro' });
    });
});

describe('Stripe event lifecycle and ordering', () => {
    let database;

    beforeEach(async () => {
        database = await makeDatabase();
    });

    afterEach(async () => {
        await database.close();
    });

    test('succeeded events are terminal while failed events can be retried', async () => {
        expect(await database.claimStripeEvent('evt_retry_1', 'customer.subscription.updated', 100)).toBe(true);
        expect(await database.claimStripeEvent('evt_retry_1', 'customer.subscription.updated', 100)).toBe(false);

        await database.failStripeEvent('evt_retry_1', 'provider_timeout');
        expect(await database.claimStripeEvent('evt_retry_1', 'customer.subscription.updated', 100)).toBe(true);
        await database.completeStripeEvent('evt_retry_1');
        expect(await database.claimStripeEvent('evt_retry_1', 'customer.subscription.updated', 100)).toBe(false);

        await expect(database.get(
            'SELECT status, attempt_count, last_error_code FROM stripe_webhook_events WHERE event_id = ?',
            ['evt_retry_1']
        )).resolves.toEqual({ status: 'succeeded', attempt_count: 2, last_error_code: null });
    });

    test('an older provider event cannot overwrite newer subscription state', async () => {
        const base = {
            subscriptionId: 'sub_ordering_1',
            customerId: 'cus_owner_1',
            userId: USER_ID,
            guildId: GUILD_ID,
            plan: 'pro',
            currentPeriodEnd: Math.floor(Date.now() / 1000) + 86400
        };

        const current = await database.upsertStripeSubscription({
            ...base,
            status: 'active',
            cancelAtPeriodEnd: false,
            eventCreated: 200,
            eventId: 'evt_newer'
        });
        expect(current.applied).toBe(true);
        expect(current.record.cancel_at_period_end).toBe(0);

        const stale = await database.upsertStripeSubscription({
            ...base,
            status: 'canceled',
            cancelAtPeriodEnd: true,
            eventCreated: 100,
            eventId: 'evt_older'
        });
        expect(stale.applied).toBe(false);
        expect(stale.record).toMatchObject({ status: 'active', cancel_at_period_end: 0, last_event_created: 200 });

        const newest = await database.upsertStripeSubscription({
            ...base,
            status: 'canceled',
            cancelAtPeriodEnd: true,
            eventCreated: 300,
            eventId: 'evt_newest'
        });
        expect(newest.applied).toBe(true);
        expect(newest.record).toMatchObject({ status: 'canceled', cancel_at_period_end: 1, last_event_created: 300 });
    });
});
