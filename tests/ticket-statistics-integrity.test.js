'use strict';

const fs = require('fs');
const path = require('path');
const TicketManager = require('../src/utils/ticket-manager');

describe('TicketManager statistics', () => {
    test('returns only guild-scoped values observed from storage', async () => {
        const database = {
            get: jest.fn().mockResolvedValue({
                active: 3,
                total: 11,
                closed_today: 2,
                avg_response_minutes: 14.6
            })
        };
        const manager = new TicketManager({ database });

        await expect(manager.getTicketStats('guild-1')).resolves.toEqual({
            available: true,
            active: 3,
            total: 11,
            closed_today: 2,
            avg_response_time: '15m'
        });
        expect(database.get).toHaveBeenCalledWith(
            expect.stringContaining('WHERE guild_id = ?'),
            ['guild-1']
        );
    });

    test('keeps an absent average explicitly unavailable', async () => {
        const manager = new TicketManager({
            database: {
                get: jest.fn().mockResolvedValue({
                    active: 0,
                    total: 0,
                    closed_today: 0,
                    avg_response_minutes: null
                })
            }
        });

        const result = await manager.getTicketStats('guild-1');
        expect(result).toMatchObject({ available: true, avg_response_time: null });
    });

    test('reports unavailable storage without fabricated fallback values', async () => {
        const manager = new TicketManager({ database: null });

        await expect(manager.getTicketStats('guild-1')).resolves.toEqual({
            available: false,
            active: null,
            total: null,
            closed_today: null,
            avg_response_time: null
        });
    });

    test('the active dashboard endpoint keeps a missing response average unavailable', () => {
        const source = fs.readFileSync(
            path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
            'utf8'
        );
        const start = source.lastIndexOf('    async getTicketStats(req, res)');
        const end = source.indexOf('    // Helper function to format time ago', start);
        const method = source.slice(start, end);

        expect(start).toBeGreaterThan(-1);
        expect(method).toContain('WHERE guild_id = ?');
        expect(method).toContain('avgResponseRaw?.avg_minutes == null');
        expect(method).toContain(': null;');
        expect(method).not.toContain('Math.random');
        expect(method).not.toContain('avg_minutes || 0');
    });
});
