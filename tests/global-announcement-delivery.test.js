'use strict';

const fs = require('fs');
const path = require('path');
const {
    GlobalAnnouncementService,
    deliveryPreference,
    normalizeAnnouncement,
    retryDelay
} = require('../src/services/GlobalAnnouncementService');

const ANNOUNCEMENT_ID = 'announcement_12345678';
const CHANNEL_ID = '223456789012345678';

function guild(id) {
    return { id, channels: { cache: new Map() } };
}

describe('global announcement delivery contract', () => {
    test('normalizes security publications as critical and rejects invalid identifiers', () => {
        expect(normalizeAnnouncement({
            id: ANNOUNCEMENT_ID,
            title: 'Security update',
            content: 'Install the verified update.',
            category: 'security'
        })).toMatchObject({ priority: 'critical', category: 'security' });
        expect(() => normalizeAnnouncement({ id: '../bad', title: 'Bad', content: 'Bad' })).toThrow(/identifier/i);
    });

    test('resolves explicit guild delivery preferences without guessing a channel', () => {
        expect(deliveryPreference(JSON.stringify({
            global_announcement_channel_id: CHANNEL_ID,
            global_announcement_mode: 'critical'
        }))).toEqual({ mode: 'critical', channelId: CHANNEL_ID });
        expect(deliveryPreference('{}')).toEqual({ mode: 'all', channelId: null });
        expect(deliveryPreference('{bad json')).toEqual({ mode: 'all', channelId: null });
    });

    test('seeds one delivery decision per cached guild with opt-out and mute states', async () => {
        const guilds = [guild('111111111111111111'), guild('222222222222222222'), guild('333333333333333333')];
        const configs = new Map([
            [guilds[0].id, JSON.stringify({ global_announcement_channel_id: CHANNEL_ID, global_announcement_mode: 'all' })],
            [guilds[1].id, JSON.stringify({ global_announcement_channel_id: CHANNEL_ID, global_announcement_mode: 'critical' })],
            [guilds[2].id, JSON.stringify({ global_announcement_channel_id: CHANNEL_ID, global_announcement_mode: 'off' })]
        ]);
        const deliveryWrites = [];
        const database = {
            get: jest.fn(async (_sql, [guildId]) => ({ notification_settings: configs.get(guildId) })),
            run: jest.fn(async (sql, params) => {
                if (/INSERT INTO global_announcement_deliveries/.test(sql)) deliveryWrites.push(params);
                return { changes: 1 };
            })
        };
        const bot = {
            database,
            client: { guilds: { cache: new Map(guilds.map(item => [item.id, item])) } },
            logger: { info: jest.fn(), warn: jest.fn() }
        };
        const service = new GlobalAnnouncementService(bot, { database, outboxDatabase: {} });

        const result = await service.seedDeliveries({
            id: ANNOUNCEMENT_ID,
            title: 'Routine update',
            content: 'A normal platform update.',
            category: 'update'
        });

        expect(result).toEqual({ queued: 1, skipped: 2, total: 3 });
        expect(deliveryWrites).toHaveLength(3);
        expect(deliveryWrites.map(params => [params[1], params[3], params[5]])).toEqual([
            [guilds[0].id, 'queued', null],
            [guilds[1].id, 'skipped', 'non_critical_muted'],
            [guilds[2].id, 'skipped', 'server_opted_out']
        ]);
    });

    test('delivery uses the configured channel, suppresses mentions, and records a real message', async () => {
        const send = jest.fn().mockResolvedValue({ id: '998877665544332211' });
        const permissions = { has: jest.fn().mockReturnValue(true) };
        const channel = {
            isTextBased: () => true,
            isSendable: () => true,
            permissionsFor: () => permissions,
            send
        };
        const targetGuild = {
            id: '111111111111111111',
            members: { me: {} },
            channels: { cache: new Map([[CHANNEL_ID, channel]]) }
        };
        const bot = {
            database: {},
            client: { guilds: { cache: new Map([[targetGuild.id, targetGuild]]) } },
            logger: { info: jest.fn(), warn: jest.fn() }
        };
        const service = new GlobalAnnouncementService(bot, { database: {}, outboxDatabase: {} });

        const message = await service.deliverToGuild({
            guild_id: targetGuild.id,
            channel_id: CHANNEL_ID,
            title: 'Security notice',
            content: '@everyone review the verified notice',
            priority: 'critical',
            category: 'security',
            published_at: new Date().toISOString()
        });

        expect(message.id).toBe('998877665544332211');
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { parse: [] } }));
    });

    test('uses bounded exponential retry delays', () => {
        expect(retryDelay(1)).toBe(15000);
        expect(retryDelay(2)).toBe(30000);
        expect(retryDelay(20)).toBe(15 * 60 * 1000);
    });

    test('does not consume the durable outbox before the Discord client is ready', async () => {
        const database = { all: jest.fn(), run: jest.fn() };
        const service = new GlobalAnnouncementService({
            database,
            client: { isReady: () => false },
            logger: { info: jest.fn(), warn: jest.fn() }
        }, { database, outboxDatabase: database });
        service.stopped = false;
        service.ingestOutbox = jest.fn();
        service.processDeliveries = jest.fn();

        await expect(service.tick()).resolves.toEqual({ waitingForDiscord: true });
        expect(service.ingestOutbox).not.toHaveBeenCalled();
        expect(service.processDeliveries).not.toHaveBeenCalled();
    });

    test('cancels queued and retry deliveries when a publication is withdrawn', async () => {
        const database = { run: jest.fn().mockResolvedValue({ changes: 2 }) };
        const service = new GlobalAnnouncementService({ database }, { database, outboxDatabase: {} });

        await expect(service.cancelPending(ANNOUNCEMENT_ID)).resolves.toEqual({ canceled: 2 });
        expect(database.run).toHaveBeenCalledWith(
            expect.stringContaining("status IN ('queued', 'retry')"),
            [ANNOUNCEMENT_ID]
        );
        await expect(service.cancelPending('../bad')).rejects.toThrow(/identifier/i);
    });

    test('schemas and admin routes preserve a durable outbox and only queue publications', () => {
        const schema = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'admin-v4', 'db', 'schema.js'), 'utf8');
        const routes = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'admin-v4', 'routes.js'), 'utf8');
        const migrations = fs.readFileSync(path.join(__dirname, '..', 'src', 'database', 'MigrationRunner.js'), 'utf8');

        expect(schema).toContain('platform_announcement_outbox');
        expect(routes).toContain('queueGlobalAnnouncement(announcement, req.admin.id)');
        expect(routes).toContain('queueGlobalAnnouncement(updated, req.admin.id)');
        expect(routes).toContain('cancelGlobalAnnouncement(updated.id)');
        expect(routes).toContain('getGlobalDistributionSummaries');
        expect(migrations).toContain('037_global_announcement_delivery');
        expect(migrations).toContain('UNIQUE(announcement_id, guild_id)');
    });
});
