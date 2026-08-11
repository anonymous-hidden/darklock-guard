'use strict';

const Database = require('../src/database/database');
const MigrationRunner = require('../src/database/MigrationRunner');

describe('database migration startup policy', () => {
    let originalRun;
    let errorSpy;

    beforeEach(() => {
        originalRun = MigrationRunner.prototype.run;
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        MigrationRunner.prototype.run = originalRun;
        errorSpy.mockRestore();
    });

    test('fails closed when a tracked migration cannot be applied', async () => {
        MigrationRunner.prototype.run = jest.fn().mockRejectedValue(new Error('schema write failed'));
        const database = new Database();
        database.db = {};

        await expect(database.runVersionedMigrations()).rejects.toThrow('schema write failed');
        expect(errorSpy).toHaveBeenCalledWith(
            expect.stringMatching(/startup is blocked/),
            'schema write failed'
        );
    });

    test('returns normally when the tracked migration set succeeds', async () => {
        MigrationRunner.prototype.run = jest.fn().mockResolvedValue({ applied: 0, skipped: 34 });
        const database = new Database();
        database.db = {};

        await expect(database.runVersionedMigrations()).resolves.toBeUndefined();
    });
});
