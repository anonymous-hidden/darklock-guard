'use strict';

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const MigrationRunner = require('../src/database/MigrationRunner');
const ModMail = require('../src/systems/modmail');

function run(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function callback(error) {
            if (error) reject(error);
            else resolve({ changes: this.changes, lastID: this.lastID });
        });
    });
}

function all(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (error, rows) => error ? reject(error) : resolve(rows || []));
    });
}

function close(db) {
    return new Promise((resolve, reject) => db.close(error => error ? reject(error) : resolve()));
}

describe('ModMail runtime wiring', () => {
    test('the bot initializes one shared ModMail service for commands and events', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'bot.js'), 'utf8');
        expect(source).toMatch(/const ModMail = require\('\.\/systems\/modmail'\)/);
        expect(source).toMatch(/this\.modmail = new ModMail\(this\)/);
        expect(source).toMatch(/await this\.modmail\.initialize\(\)/);
        expect(source).toMatch(/this\.client\.modmail = this\.modmail/);
    });

    test('migration 035 preserves legacy rows and creates the runtime schema', async () => {
        const db = new sqlite3.Database(':memory:');
        try {
            await run(db, `
                CREATE TABLE modmail_messages (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    thread_id INTEGER NOT NULL,
                    author_id TEXT NOT NULL,
                    content TEXT,
                    is_staff INTEGER DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await run(db, 'INSERT INTO modmail_messages (thread_id, author_id, content) VALUES (1, ?, ?)', ['user-1', 'legacy']);

            const runner = new MigrationRunner(db, { info() {}, warn() {}, error() {} });
            const migration = runner.getMigrations().find(item => item.version === '035_canonical_modmail_schema');
            expect(migration).toBeDefined();
            await migration.up();

            const canonicalColumns = (await all(db, 'PRAGMA table_info(modmail_messages)')).map(row => row.name);
            expect(canonicalColumns).toEqual(expect.arrayContaining([
                'ticket_id',
                'sender_id',
                'sender_type',
                'attachments',
                'sent_at'
            ]));
            const legacyRows = await all(db, 'SELECT * FROM modmail_messages_legacy_006');
            expect(legacyRows).toHaveLength(1);
            expect(legacyRows[0]).toEqual(expect.objectContaining({ author_id: 'user-1', content: 'legacy' }));
            for (const table of ['modmail_config', 'modmail_tickets', 'modmail_messages', 'modmail_snippets']) {
                const rows = await all(db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`, [table]);
                expect(rows).toHaveLength(1);
            }
        } finally {
            await close(db);
        }
    });

    test('staff mutations cannot cross guild boundaries', async () => {
        const db = new sqlite3.Database(':memory:');
        try {
            const runner = new MigrationRunner(db, { info() {}, warn() {}, error() {} });
            const migration = runner.getMigrations().find(item => item.version === '035_canonical_modmail_schema');
            await migration.up();
            await run(db, `
                INSERT INTO modmail_tickets (guild_id, user_id, channel_id, status)
                VALUES ('guild-a', 'user-a', 'channel-a', 'open')
            `);

            const modmail = new ModMail({ database: { db }, logger: { warn() {}, error() {}, info() {} } });
            await expect(modmail.getTicketByChannel('channel-a', 'guild-b')).resolves.toBeNull();
            await expect(modmail.closeTicket(1, 'staff-b', null, 'guild-b')).resolves.toBe(false);
            await expect(modmail.claimTicket(1, 'staff-b', 'guild-b')).resolves.toBe(false);

            const rows = await all(db, 'SELECT status, assigned_to FROM modmail_tickets WHERE id = 1');
            expect(rows).toEqual([{ status: 'open', assigned_to: null }]);
        } finally {
            await close(db);
        }
    });
});
