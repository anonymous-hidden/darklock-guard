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
