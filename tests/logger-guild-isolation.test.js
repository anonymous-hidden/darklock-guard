'use strict';

const fs = require('fs');
const path = require('path');
const Logger = require('../src/utils/logger');

const GUILD_ID = '123456789012345678';

describe('logger guild isolation', () => {
    test('broadcasts structured logs only through the selected guild channel', () => {
        const logger = Object.create(Logger.prototype);
        logger.dashboard = { broadcastToGuild: jest.fn() };

        logger._broadcastLog({
            type: 'dashboard',
            guildId: GUILD_ID,
            adminTag: 'owner@example.com',
            details: { token: 'private-token' }
        });

        expect(logger.dashboard.broadcastToGuild).toHaveBeenCalledTimes(1);
        const [guildId, payload] = logger.dashboard.broadcastToGuild.mock.calls[0];
        expect(guildId).toBe(GUILD_ID);
        expect(payload.type).toBe('log');
        expect(payload.data.guildId).toBe(GUILD_ID);
        expect(JSON.stringify(payload)).not.toContain('private-token');
    });

    test('does not send unscoped internal logs to guild dashboard clients', () => {
        const logger = Object.create(Logger.prototype);
        logger.dashboard = { broadcastToGuild: jest.fn() };

        logger._broadcastLog({ type: 'internal', message: 'process detail' });

        expect(logger.dashboard.broadcastToGuild).not.toHaveBeenCalled();
    });

    test('generic console output is not replicated into every guild buffer', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'bot.js'), 'utf8');

        expect(source).not.toContain('broadcastAllGuilds');
        expect(source).not.toMatch(/console\.(log|info|warn|error)\s*=\s*\(\.\.\.args\)/);
    });
});
