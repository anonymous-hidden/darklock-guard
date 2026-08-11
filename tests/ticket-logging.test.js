'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EnhancedTicketManager = require('../src/utils/EnhancedTicketManager');

test('enhanced ticket creation routes the real event through DiscordLogger', async () => {
    const calls = [];
    const bot = {
        discordLogger: {
            async logTicket(guild, data) {
                calls.push({ guild, data });
                return true;
            }
        }
    };
    const manager = new EnhancedTicketManager(bot);
    const guild = { id: '123456789012345678' };

    const sent = await manager.logTicketAction(guild, 'created', {
        ticketId: 42,
        user: { id: '223456789012345678' },
        channel: { id: '323456789012345678' },
        category: 'Account Help',
        priority: 'high'
    });

    assert.equal(sent, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].guild, guild);
    assert.equal(calls[0].data.event, 'ticket_created');
    assert.equal(calls[0].data.ticketId, 42);
    assert.match(calls[0].data.details, /Account Help/);
    assert.match(calls[0].data.details, /high/);
});
