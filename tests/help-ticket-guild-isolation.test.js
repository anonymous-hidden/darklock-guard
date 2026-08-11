'use strict';

const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const MigrationRunner = require('../src/database/MigrationRunner');
const HelpTicketSystem = require('../src/utils/HelpTicketSystem');

function run(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function callback(error) {
            if (error) reject(error);
            else resolve({ changes: this.changes, id: this.lastID });
        });
    });
}

function get(db, sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (error, row) => error ? reject(error) : resolve(row || null));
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

describe('guild-scoped help tickets', () => {
    test('dashboard routes require guild-admin authorization', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'), 'utf8');
        expect(source).toMatch(/get\('\/api\/help-tickets', this\._requireGuildAccess\(\{ adminOnly: true, readOnly: true \}\)/);
        expect(source).toMatch(/post\('\/api\/help-tickets\/:ticketId\/status', this\._requireGuildAccess\(\{ adminOnly: true \}\)/);
        expect(source).toMatch(/delete\('\/api\/help-tickets\/:ticketId', this\._requireGuildAccess\(\{ ownerOnly: true \}\)/);
    });

    test('migration 026 upgrades legacy ticket notes without losing data', async () => {
        const db = new sqlite3.Database(':memory:');
        try {
            await run(db, `
                CREATE TABLE ticket_notes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    channel_id TEXT NOT NULL,
                    guild_id TEXT NOT NULL,
                    content TEXT NOT NULL,
                    added_by_id TEXT NOT NULL,
                    added_by_tag TEXT,
                    created_at TEXT NOT NULL DEFAULT (datetime('now'))
                )
            `);
            await run(db, `
                CREATE TABLE ticket_history (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    guild_id TEXT NOT NULL,
                    ticket_id TEXT NOT NULL,
                    user TEXT NOT NULL,
                    action TEXT NOT NULL,
                    timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await run(db, `
                INSERT INTO ticket_notes (
                    channel_id, guild_id, content, added_by_id, added_by_tag
                ) VALUES (?, ?, ?, ?, ?)
            `, ['ticket-123', 'guild-456', 'Legacy note', 'staff-789', 'Staff User']);

            const runner = new MigrationRunner(db, { info() {}, warn() {}, error() {} });
            const migration = runner.getMigrations().find(item => item.version === '026_ticket_audit_guild_scope');
            expect(migration).toBeDefined();

            await migration.up();
            await migration.up();

            const columns = await all(db, 'PRAGMA table_info("ticket_notes")');
            expect(columns.map(column => column.name)).toEqual(expect.arrayContaining([
                'guild_id',
                'ticket_id',
                'staff_id',
                'staff_name',
                'note'
            ]));
            await expect(get(db, `
                SELECT guild_id, ticket_id, staff_id, staff_name, note
                FROM ticket_notes
                WHERE id = 1
            `)).resolves.toEqual({
                guild_id: 'guild-456',
                ticket_id: 'ticket-123',
                staff_id: 'staff-789',
                staff_name: 'Staff User',
                note: 'Legacy note'
            });
            const indexes = await all(db, "SELECT name FROM sqlite_master WHERE type = 'index'");
            expect(indexes.map(row => row.name)).toContain('idx_ticket_notes_guild_ticket');
        } finally {
            await close(db);
        }
    });

    test('migration 036 owns the help-ticket schema and indexes', async () => {
        const db = new sqlite3.Database(':memory:');
        try {
            const runner = new MigrationRunner(db, { info() {}, warn() {}, error() {} });
            const migration = runner.getMigrations().find(item => item.version === '036_guild_scoped_help_tickets');
            expect(migration).toBeDefined();
            await migration.up();
            const tables = await all(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'help_ticket%'");
            expect(tables.map(row => row.name)).toEqual(expect.arrayContaining(['help_tickets', 'help_ticket_messages']));
            const indexes = await all(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_help_ticket%'");
            expect(indexes.map(row => row.name)).toEqual(expect.arrayContaining([
                'idx_help_tickets_guild_status',
                'idx_help_tickets_guild_category',
                'idx_help_tickets_guild_user',
                'idx_help_ticket_messages_ticket'
            ]));
        } finally {
            await close(db);
        }
    });

    test('reads and mutations cannot cross guild boundaries', async () => {
        const db = new sqlite3.Database(':memory:');
        const database = {
            run: (sql, params) => run(db, sql, params),
            get: (sql, params) => get(db, sql, params),
            all: (sql, params) => all(db, sql, params)
        };
        try {
            const runner = new MigrationRunner(db, { info() {}, warn() {}, error() {} });
            await runner.getMigrations().find(item => item.version === '036_guild_scoped_help_tickets').up();
            const service = new HelpTicketSystem(database, { info() {}, warn() {}, error() {} });
            await service.initialize();

            const guildA = '11111111111111111';
            const guildB = '22222222222222222';
            const userA = '33333333333333333';
            const created = await service.createTicket(
                userA,
                guildA,
                'security_help',
                'Security question',
                'Please help review this security setting.'
            );
            expect(created?.ticketId).toMatch(/^HELP-/);

            await expect(service.getTicket(guildB, created.ticketId)).resolves.toBeNull();
            await expect(service.getAllTickets(guildB)).resolves.toEqual([]);
            await expect(service.updateTicketStatus(guildB, created.ticketId, 'closed')).resolves.toBe(false);
            await expect(service.addTicketMessage(guildB, created.ticketId, userA, 'Cross-guild reply', true)).resolves.toBe(false);
            await expect(service.deleteTicket(guildB, created.ticketId)).resolves.toBe(false);

            const ticket = await service.getTicket(guildA, created.ticketId);
            expect(ticket).toEqual(expect.objectContaining({ guild_id: guildA, status: 'open' }));
            await expect(service.addTicketMessage(guildA, created.ticketId, userA, 'Scoped reply', true)).resolves.toBe(true);
            await expect(service.getTicketMessages(guildB, created.ticketId)).resolves.toEqual([]);
            await expect(service.getTicketMessages(guildA, created.ticketId)).resolves.toHaveLength(1);
        } finally {
            await close(db);
        }
    });
});
