'use strict';

const TicketSystem = require('../src/utils/TicketSystem');

const GUILD_ID = '123456789012345678';
const TICKET_ID = '42';
const STAFF_ID = '223456789012345678';

function createSystem() {
    const ticket = {
        id: 42,
        ticket_id: TICKET_ID,
        guild_id: GUILD_ID,
        channel_id: '323456789012345678'
    };
    const database = {
        get: jest.fn().mockResolvedValue(ticket),
        run: jest.fn().mockResolvedValue({ changes: 1 })
    };
    const guild = { id: GUILD_ID, channels: { cache: new Map() } };
    const bot = {
        database,
        client: { guilds: { cache: new Map([[GUILD_ID, guild]]) } },
        logger: { error: jest.fn() }
    };
    const system = new TicketSystem(bot);
    system.getConfig = jest.fn().mockResolvedValue({});
    system.logAction = jest.fn().mockResolvedValue(undefined);
    system.emitWebsite = jest.fn().mockResolvedValue(undefined);
    return { system, database };
}

describe('TicketSystem dashboard guild isolation', () => {
    test('fails closed when a dashboard helper omits guild context', async () => {
        const { system, database } = createSystem();

        await expect(system.claimFromDashboard(TICKET_ID, STAFF_ID)).resolves.toEqual({
            ok: false,
            error: 'Guild context is required'
        });
        expect(database.get).not.toHaveBeenCalled();
        expect(database.run).not.toHaveBeenCalled();
    });

    test('scopes ticket lookup and claim update to the authorized guild', async () => {
        const { system, database } = createSystem();

        await expect(system.claimFromDashboard(TICKET_ID, STAFF_ID, GUILD_ID)).resolves.toEqual({ ok: true });
        expect(database.get).toHaveBeenCalledWith(
            expect.stringContaining('guild_id = ?'),
            [GUILD_ID, TICKET_ID, TICKET_ID]
        );
        expect(database.run).toHaveBeenCalledWith(
            expect.stringContaining('WHERE guild_id = ? AND id = ?'),
            [STAFF_ID, GUILD_ID, 42]
        );
    });
});
