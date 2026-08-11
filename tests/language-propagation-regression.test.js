'use strict';

process.env.SKIP_ENV_VALIDATION = '1';

const path = require('path');
const { spawnSync } = require('child_process');
const { PermissionFlagsBits } = require('discord.js');
const sqlite3 = require('sqlite3');

const LanguageSystem = require('../src/systems/language');

function loadActiveSetupCommand() {
    const rootDir = path.join(__dirname, '..');
    const result = spawnSync(
        process.execPath,
        [path.join(rootDir, 'scripts', 'dry-run-register-commands.js'), '--compact'],
        {
            cwd: rootDir,
            encoding: 'utf8',
            env: { ...process.env, SKIP_ENV_VALIDATION: '1' }
        }
    );
    const reportLine = result.stdout
        .split(/\r?\n/)
        .find((line) => line.startsWith('{"generatedAt"'));

    if (!reportLine) {
        throw new Error(`Registration audit did not emit JSON: ${result.stderr || result.stdout}`);
    }

    const report = JSON.parse(reportLine);
    const setup = report.finalRegisteredInventory.find((command) => command.commandName === 'setup');
    if (!setup?.sourceFile) throw new Error('The production loader did not register /setup');

    return require(path.join(rootDir, setup.sourceFile));
}

function createLanguageDatabase() {
    const languages = new Map();

    return {
        languages,
        run(sql, params, callback) {
            if (/INSERT INTO guild_language/i.test(sql)) {
                languages.set(params[0], params[1]);
            }
            callback?.(null);
        },
        get(sql, params, callback) {
            if (/SELECT language FROM guild_language/i.test(sql)) {
                const language = languages.get(params[0]);
                callback(null, language ? { language } : undefined);
                return;
            }
            callback(null, undefined);
        },
        all(_sql, _params, callback) {
            callback(null, [...languages].map(([guild_id, language]) => ({ guild_id, language })));
        }
    };
}

describe('guild language propagation regressions', () => {
    test('initialization backfills the authoritative table from legacy guild settings', async () => {
        const db = new sqlite3.Database(':memory:');
        const run = (sql, params = []) => new Promise((resolve, reject) => {
            db.run(sql, params, (error) => error ? reject(error) : resolve());
        });
        const close = () => new Promise((resolve, reject) => {
            db.close((error) => error ? reject(error) : resolve());
        });

        try {
            await run(`
                CREATE TABLE guild_configs (
                    guild_id TEXT PRIMARY KEY,
                    language TEXT,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )
            `);
            await run('INSERT INTO guild_configs (guild_id, language) VALUES (?, ?)', ['guild-legacy', 'ES']);

            const languageSystem = new LanguageSystem({
                database: { db },
                logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
            });
            await languageSystem.initialize();

            await expect(languageSystem.getLanguage('guild-legacy')).resolves.toBe('es');
        } finally {
            await close();
        }
    });

    test('the authoritative language system persists, caches, and broadcasts one guild change', async () => {
        const db = createLanguageDatabase();
        const bot = {
            database: { db },
            emitSettingChange: jest.fn(() => undefined),
            dashboard: { broadcastToGuild: jest.fn() },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
        };
        const languageSystem = new LanguageSystem(bot);

        const result = await languageSystem.setLanguage('guild-1', 'es', 'user-1');

        expect(result).toEqual({ success: true, language: 'es' });
        expect(db.languages.get('guild-1')).toBe('es');
        expect(languageSystem.getLanguageSync('guild-1')).toBe('es');
        expect(bot.emitSettingChange).toHaveBeenCalledWith(
            'guild-1',
            'user-1',
            'guild_language',
            'es',
            null,
            'configuration'
        );
        expect(bot.dashboard.broadcastToGuild).toHaveBeenCalledWith('guild-1', expect.objectContaining({
            type: 'dashboard_setting_update',
            setting: 'guild_language',
            after: 'es'
        }));

        const reloaded = new LanguageSystem({
            database: { db },
            logger: bot.logger
        });
        await expect(reloaded.getLanguage('guild-1')).resolves.toBe('es');
    });

    test('initialization reconciles conflicting and damaged compatibility rows', async () => {
        const db = new sqlite3.Database(':memory:');
        const run = (sql, params = []) => new Promise((resolve, reject) => {
            db.run(sql, params, (error) => error ? reject(error) : resolve());
        });
        const get = (sql, params = []) => new Promise((resolve, reject) => {
            db.get(sql, params, (error, row) => error ? reject(error) : resolve(row));
        });
        const close = () => new Promise((resolve, reject) => {
            db.close((error) => error ? reject(error) : resolve());
        });

        try {
            await run(`CREATE TABLE guild_configs (
                guild_id TEXT PRIMARY KEY,
                language TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await run(`CREATE TABLE guild_language (
                guild_id TEXT PRIMARY KEY,
                language TEXT,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`);
            await run('INSERT INTO guild_configs (guild_id, language) VALUES (?, ?)', ['guild-conflict', 'es']);
            await run('INSERT INTO guild_language (guild_id, language) VALUES (?, ?)', ['guild-conflict', 'fr']);
            await run('INSERT INTO guild_configs (guild_id, language) VALUES (?, ?)', ['guild-recover', 'de']);
            await run('INSERT INTO guild_language (guild_id, language) VALUES (?, ?)', ['guild-recover', 'invalid']);

            const languageSystem = new LanguageSystem({
                database: { db },
                logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
            });
            await languageSystem.initialize();

            await expect(languageSystem.getLanguage('guild-conflict')).resolves.toBe('fr');
            await expect(languageSystem.getLanguage('guild-recover')).resolves.toBe('de');
            await expect(get(
                'SELECT language FROM guild_configs WHERE guild_id = ?',
                ['guild-conflict']
            )).resolves.toEqual({ language: 'fr' });
            await expect(get(
                'SELECT language FROM guild_configs WHERE guild_id = ?',
                ['guild-recover']
            )).resolves.toEqual({ language: 'de' });
        } finally {
            await close();
        }
    });

    test('the active setup language action delegates to the authoritative language system', async () => {
        const setup = loadActiveSetupCommand();
        const setLanguage = jest.fn().mockResolvedValue({ success: true, language: 'es' });
        const interaction = {
            member: { permissions: { has: jest.fn(() => true) } },
            options: {
                getSubcommand: jest.fn(() => 'language'),
                getSubcommandGroup: jest.fn(() => false),
                getString: jest.fn((name) => name === 'lang' ? 'es' : null)
            },
            guild: { id: 'guild-1' },
            guildId: 'guild-1',
            user: { id: 'user-1' },
            reply: jest.fn().mockResolvedValue(undefined),
            followUp: jest.fn().mockResolvedValue(undefined),
            editReply: jest.fn().mockResolvedValue(undefined),
            replied: false,
            deferred: false
        };
        const bot = {
            languageSystem: { setLanguage },
            database: {
                get: jest.fn().mockResolvedValue({ guild_id: 'guild-1' }),
                run: jest.fn().mockResolvedValue(undefined)
            },
            logger: { error: jest.fn() }
        };

        await setup.execute(interaction, bot);

        expect(interaction.member.permissions.has).toHaveBeenCalledWith(PermissionFlagsBits.Administrator);
        expect(setLanguage).toHaveBeenCalled();
        expect(setLanguage.mock.calls[0].slice(0, 2)).toEqual(['guild-1', 'es']);
    });

    test('the active setup language choices exactly match supported language codes', async () => {
        const setup = loadActiveSetupCommand();
        const setupJson = setup.data.toJSON();
        const languageSubcommand = setupJson.options.find((option) => option.name === 'language');
        const languageOption = languageSubcommand?.options?.find((option) => option.name === 'lang');
        const advertised = (languageOption?.choices || []).map((choice) => choice.value).sort();
        const languageSystem = new LanguageSystem({ database: { db: null } });
        const supported = [...languageSystem.supportedLanguages].sort();

        expect(advertised).toEqual(supported);
        expect(setupJson.default_member_permissions).toBe(String(PermissionFlagsBits.Administrator));
        for (const aliasName of ['start', 'language', 'roles']) {
            const alias = setupJson.options.find((option) => option.name === aliasName);
            expect(alias?.description).toMatch(/^Compatibility alias:/);
        }
    });

    test('the setup roles compatibility option disables auto-assignment when requested', async () => {
        const setup = loadActiveSetupCommand();
        const role = { id: 'role-1', toString: () => '<@&role-1>' };
        const interaction = {
            options: {
                getRole: jest.fn(() => role),
                getBoolean: jest.fn(() => false)
            },
            guild: { id: 'guild-1' },
            reply: jest.fn().mockResolvedValue(undefined)
        };
        const bot = {
            database: {
                run: jest.fn().mockResolvedValue({ changes: 1 })
            }
        };

        await setup.handleRoles(interaction, bot);

        expect(bot.database.run).toHaveBeenCalledWith(
            expect.stringContaining('DELETE FROM autoroles'),
            ['guild-1', 'role-1']
        );
    });

    test('language commands distinguish persistence failures from invalid choices', async () => {
        const setup = loadActiveSetupCommand();
        const languageCommand = require('../src/commands/admin/language');
        const languageSystem = {
            supportedLanguages: ['en', 'es'],
            setLanguage: jest.fn().mockResolvedValue({ success: false, error: 'Database error' }),
            createTranslator: jest.fn().mockResolvedValue((key) => key)
        };
        const setupInteraction = {
            options: { getString: jest.fn(() => 'es') },
            guild: { id: 'guild-1' },
            user: { id: 'user-1' },
            reply: jest.fn().mockResolvedValue(undefined)
        };
        const languageInteraction = {
            options: { getString: jest.fn(() => 'es') },
            guildId: 'guild-1',
            user: { id: 'user-1' },
            reply: jest.fn().mockResolvedValue(undefined)
        };

        await setup.handleLanguage(setupInteraction, { languageSystem });
        await languageCommand.handleSet(languageInteraction, languageSystem);

        expect(setupInteraction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('errors.operationFailed')
        }));
        expect(languageInteraction.reply).toHaveBeenCalledWith(expect.objectContaining({
            content: expect.stringContaining('errors.operationFailed')
        }));
        expect(setupInteraction.reply.mock.calls[0][0].content).not.toContain('language.invalid');
        expect(languageInteraction.reply.mock.calls[0][0].content).not.toContain('language.invalid');
    });
});
