'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const ServerBackupSystem = require('../src/systems/serverbackup');

const fsp = fs.promises;

function createDatabase(records, events = []) {
    return {
        get(sql, params, callback) {
            events.push('db:get');
            const [backupId, guildId] = params;
            const requiresGuild = /guild_id\s*=\s*\?/i.test(sql);
            const row = records.find((record) => (
                String(record.id) === String(backupId)
                && (!requiresGuild || String(record.guild_id) === String(guildId))
            ));
            callback(null, row || null);
        },
        run(sql, params, callback) {
            events.push('db:delete');
            const [backupId, guildId] = params;
            const index = records.findIndex((record) => (
                String(record.id) === String(backupId)
                && String(record.guild_id) === String(guildId)
            ));
            const changes = index >= 0 ? 1 : 0;
            if (index >= 0) records.splice(index, 1);
            callback.call({ changes }, null);
        }
    };
}

function createSystem(backupDir, records = [], events = []) {
    const system = Object.create(ServerBackupSystem.prototype);
    system.backupDir = backupDir;
    system.db = createDatabase(records, events);
    system.restoreInProgress = new Set();
    system.bot = {
        logger: {
            error: jest.fn(),
            warn: jest.fn()
        },
        client: {
            guilds: {
                fetch: jest.fn()
            }
        }
    };
    return system;
}

async function writeBackup(system, backupData) {
    const unsignedData = { ...backupData };
    delete unsignedData.checksum;
    const checksum = system.generateChecksum(JSON.stringify(unsignedData, null, 2));
    const storedData = { ...unsignedData, checksum };
    await fsp.writeFile(
        system.resolveBackupFilePath(storedData.id),
        JSON.stringify(storedData, null, 2),
        'utf8'
    );
    return { storedData, checksum };
}

describe('server backup file and ownership security', () => {
    let backupDir;

    beforeEach(async () => {
        backupDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'darklock-backup-security-'));
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await fsp.rm(backupDir, { recursive: true, force: true });
    });

    test('denies traversal and malformed backup IDs before database or file access', async () => {
        const events = [];
        const system = createSystem(backupDir, [], events);
        const readSpy = jest.spyOn(fsp, 'readFile');

        expect(() => system.resolveBackupFilePath('../outside')).toThrow('Invalid backup ID');
        expect(() => system.resolveBackupFilePath('backup/../../outside')).toThrow('Invalid backup ID');
        await expect(system.getBackupDataWithVerification('../outside', true, 'guild-a')).resolves.toBeNull();
        await expect(system.deleteBackup('..\\outside', 'guild-a')).resolves.toBe(false);

        expect(events).toEqual([]);
        expect(readSpy).not.toHaveBeenCalled();
    });

    test('denies a foreign guild before reading or deleting its backup file', async () => {
        const backupId = 'backup_1700000000000_foreign01';
        const records = [{ id: backupId, guild_id: 'guild-b', checksum: 'unused' }];
        const system = createSystem(backupDir, records);
        await fsp.writeFile(system.resolveBackupFilePath(backupId), '{}', 'utf8');

        const readSpy = jest.spyOn(fsp, 'readFile');
        const unlinkSpy = jest.spyOn(fsp, 'unlink');

        await expect(system.getBackupDataWithVerification(backupId, true, 'guild-a')).resolves.toBeNull();
        await expect(system.deleteBackup(backupId, 'guild-a')).resolves.toBe(false);

        expect(readSpy).not.toHaveBeenCalled();
        expect(unlinkSpy).not.toHaveBeenCalled();
        await expect(fsp.access(system.resolveBackupFilePath(backupId))).resolves.toBeUndefined();
    });

    test('authorized deletion proves ownership and deletes metadata before unlinking', async () => {
        const backupId = 'backup_1700000000000_owned0001';
        const events = [];
        const records = [{ id: backupId, guild_id: 'guild-a', checksum: 'unused' }];
        const system = createSystem(backupDir, records, events);
        await fsp.writeFile(system.resolveBackupFilePath(backupId), '{}', 'utf8');

        jest.spyOn(fsp, 'unlink').mockImplementation(async () => {
            events.push('unlink');
        });

        await expect(system.deleteBackup(backupId, 'guild-a')).resolves.toBe(true);
        expect(events).toEqual(['db:get', 'db:delete', 'unlink']);
        expect(records).toEqual([]);
    });

    test('corrupted backups fail integrity verification before restore mutations', async () => {
        const backupId = 'backup_1700000000000_corrupt01';
        const records = [];
        const system = createSystem(backupDir, records);
        const { storedData, checksum } = await writeBackup(system, {
            id: backupId,
            guildId: 'guild-a',
            guildName: 'Original name',
            createdAt: new Date(0).toISOString(),
            data: { roles: [], channels: { categories: [], channels: [] } }
        });
        records.push({ id: backupId, guild_id: 'guild-a', checksum });

        storedData.guildName = 'Tampered name';
        await fsp.writeFile(
            system.resolveBackupFilePath(backupId),
            JSON.stringify(storedData, null, 2),
            'utf8'
        );

        const result = await system.restoreBackup('guild-a', backupId, { dryRun: true });

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/integrity verification failed/i);
        expect(system.bot.client.guilds.fetch).not.toHaveBeenCalled();
    });

    test('restore fails closed when a legacy backup has no verifiable checksum', async () => {
        const backupId = 'backup_1700000000000_legacy001';
        const records = [{ id: backupId, guild_id: 'guild-a', checksum: null }];
        const system = createSystem(backupDir, records);
        await fsp.writeFile(system.resolveBackupFilePath(backupId), JSON.stringify({
            id: backupId,
            guildId: 'guild-a',
            data: {}
        }), 'utf8');

        const result = await system.restoreBackup('guild-a', backupId, { dryRun: true });

        expect(result.success).toBe(false);
        expect(result.error).toMatch(/integrity verification failed/i);
        await expect(system.getBackupData(backupId, 'guild-a')).resolves.toBeNull();
        expect(system.bot.client.guilds.fetch).not.toHaveBeenCalled();
    });
});
