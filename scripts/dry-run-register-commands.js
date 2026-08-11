#!/usr/bin/env node
/*
 * Dry-run slash command registration audit.
 *
 * Default behavior:
 * - Never writes to Discord.
 * - Loads command inventory with bot-equivalent loader rules.
 * - Builds REST payload and validates duplicate names / JSON conversion.
 *
 * Optional live guild test:
 *   node scripts/dry-run-register-commands.js --live-test-guild
 * Requires DISCORD_TOKEN, TEST_GUILD_ID, and CLIENT_ID (or DISCORD_CLIENT_ID).
 */

'use strict';

process.env.SKIP_ENV_VALIDATION = process.env.SKIP_ENV_VALIDATION || '1';

const fs = require('fs');
const path = require('path');
const { Collection, REST, Routes, ApplicationCommandOptionType } = require('discord.js');

const rootDir = path.join(__dirname, '..');
const commandsRoot = path.join(rootDir, 'src', 'commands');
const disabledConfigPath = path.join(rootDir, 'src', 'config', 'disabled-commands.json');
const LEGACY_FOLDERS = ['admin', 'moderation', 'security', 'utility'];

function parseArgs(argv) {
    const flags = new Set(argv.slice(2));
    return {
        liveTestGuild: flags.has('--live-test-guild'),
        pretty: !flags.has('--compact')
    };
}

function readDisabledCommands() {
    const result = {
        disabled: [],
        disabledSet: new Set(),
        readError: null
    };

    try {
        if (!fs.existsSync(disabledConfigPath)) return result;
        const parsed = JSON.parse(fs.readFileSync(disabledConfigPath, 'utf8') || '{}');
        result.disabled = (parsed.disabled || []).map((item) => String(item).toLowerCase());
        result.disabledSet = new Set(result.disabled);
    } catch (error) {
        result.readError = error.message;
    }

    return result;
}

function listCommandFiles() {
    const topLevelFiles = [];
    const legacyFiles = [];
    const infrastructureFiles = new Set(['legacy-migrations.js', 'load-active-commands.js']);

    if (fs.existsSync(commandsRoot)) {
        for (const file of fs.readdirSync(commandsRoot)) {
            const full = path.join(commandsRoot, file);
            const isFile = fs.statSync(full).isFile();
            if (!isFile) continue;
            if (!file.endsWith('.js') || file.includes('.old')) continue;
            if (infrastructureFiles.has(file)) continue;
            topLevelFiles.push(full);
        }
    }

    for (const folder of LEGACY_FOLDERS) {
        const dir = path.join(commandsRoot, folder);
        if (!fs.existsSync(dir)) continue;

        for (const file of fs.readdirSync(dir)) {
            const full = path.join(dir, file);
            const isFile = fs.statSync(full).isFile();
            if (!isFile) continue;
            if (!file.endsWith('.js') || file.includes('.old') || file.includes('-old')) continue;
            legacyFiles.push(full);
        }
    }

    return { topLevelFiles, legacyFiles };
}

function getCategoryFromFile(filePath) {
    const rel = path.relative(rootDir, filePath).split(path.sep).join('/');
    const parts = rel.split('/');
    const idx = parts.indexOf('commands');

    if (idx === -1) return 'unknown';
    if (parts.length <= idx + 2) return 'root';

    const maybeCategory = parts[idx + 1];
    return LEGACY_FOLDERS.includes(maybeCategory) ? maybeCategory : 'root';
}

function extractSubcommandInfo(command) {
    const result = {
        subcommands: [],
        subcommandGroups: []
    };

    if (!command || !command.data || typeof command.data.toJSON !== 'function') {
        return result;
    }

    try {
        const json = command.data.toJSON();
        for (const opt of (json.options || [])) {
            if (opt.type === ApplicationCommandOptionType.Subcommand) {
                result.subcommands.push(opt.name);
            }
            if (opt.type === ApplicationCommandOptionType.SubcommandGroup) {
                result.subcommandGroups.push({
                    name: opt.name,
                    subcommands: (opt.options || []).map((child) => child.name)
                });
            }
        }
    } catch (_) {
        // Keep empty subcommand details if JSON conversion fails.
    }

    return result;
}

function normalizeCommandType(typeValue) {
    // 1 = ChatInput, 2 = User context menu, 3 = Message context menu
    const type = Number(typeValue || 1);
    if (type === 1) return { type, typeName: 'chat_input', isSlash: true };
    if (type === 2) return { type, typeName: 'user_context', isSlash: false };
    if (type === 3) return { type, typeName: 'message_context', isSlash: false };
    return { type, typeName: `unknown_${type}`, isSlash: false };
}

function validateRequiredOptionOrder(payload) {
    const errors = [];

    function visit(options, pathLabel) {
        let optionalSeen = false;

        for (const [index, option] of (options || []).entries()) {
            const optionType = Number(option?.type);
            const isCommandContainer = (
                optionType === ApplicationCommandOptionType.Subcommand ||
                optionType === ApplicationCommandOptionType.SubcommandGroup
            );

            if (!isCommandContainer) {
                if (option?.required === true && optionalSeen) {
                    errors.push(
                        `${pathLabel}.options[${index}] (${option.name}) is required but follows an optional option`
                    );
                }
                if (option?.required !== true) optionalSeen = true;
            }

            visit(option?.options, `${pathLabel}.${option?.name || index}`);
        }
    }

    visit(payload?.options, payload?.name || 'command');
    return errors;
}

function findSourceByIdentity(targetCommand, loadedEntries) {
    for (const entry of loadedEntries) {
        if (entry.command === targetCommand) {
            return entry.file;
        }
    }
    return null;
}

function relativePath(absPath) {
    return path.relative(rootDir, absPath).split(path.sep).join('/');
}

function dedupeByFile(rows) {
    const seen = new Set();
    const out = [];
    for (const row of rows) {
        if (seen.has(row.file)) continue;
        seen.add(row.file);
        out.push(row);
    }
    return out;
}

function collectInventory(disabledSet) {
    const { topLevelFiles, legacyFiles } = listCommandFiles();

    const inventoryRows = [];
    const loadedEntries = [];
    const loadedByName = new Map();
    const duplicateSkips = [];

    function processFile(filePath, phase) {
        const rel = relativePath(filePath);
        const category = getCategoryFromFile(filePath);

        let command;
        let loadError = null;
        try {
            delete require.cache[require.resolve(filePath)];
            command = require(filePath);
        } catch (error) {
            loadError = error.message;
        }

        const commandName = command?.data?.name || null;
        const deprecated = !!command?.deprecated;
        const disabled = !!(commandName && disabledSet.has(String(commandName).toLowerCase()));
        const hasExecute = typeof command?.execute === 'function';
        const hasData = !!command?.data;
        const missingExecute = !!(hasData && !hasExecute);

        let jsonValid = false;
        let jsonError = null;
        let jsonPayload = null;
        let commandType = 1;
        let commandTypeName = 'chat_input';
        let isSlash = true;
        let defaultMemberPermissions = null;

        if (hasData && typeof command.data.toJSON === 'function') {
            try {
                jsonPayload = command.data.toJSON();
                jsonValid = true;
                const typeInfo = normalizeCommandType(jsonPayload.type);
                commandType = typeInfo.type;
                commandTypeName = typeInfo.typeName;
                isSlash = typeInfo.isSlash;
                defaultMemberPermissions = jsonPayload.default_member_permissions || null;
            } catch (error) {
                jsonValid = false;
                jsonError = error.message;
            }
        }

        let wouldRegister = false;
        let skipReason = null;

        if (loadError) {
            skipReason = `load_error:${loadError}`;
        } else if (deprecated) {
            skipReason = 'deprecated';
        } else if (disabled) {
            skipReason = 'disabled';
        } else if (!hasData || !hasExecute) {
            skipReason = 'invalid_structure';
        } else if (loadedByName.has(commandName)) {
            skipReason = 'duplicate_name';
            duplicateSkips.push({
                name: commandName,
                winner: relativePath(loadedByName.get(commandName).file),
                skipped: rel,
                phase
            });
        } else {
            loadedByName.set(commandName, { file: filePath, command });
            loadedEntries.push({ name: commandName, file: filePath, command, phase });
            wouldRegister = true;
        }

        const subInfo = extractSubcommandInfo(command);

        inventoryRows.push({
            file: rel,
            category,
            phase,
            commandName,
            deprecated,
            disabled,
            wouldRegister,
            skipReason,
            hasExecute,
            missingExecute,
            jsonValid,
            jsonError,
            commandType,
            commandTypeName,
            isSlash,
            defaultMemberPermissions,
            subcommands: subInfo.subcommands,
            subcommandGroups: subInfo.subcommandGroups,
            sourceFile: wouldRegister ? rel : null,
            newCommand: command?.newCommand || null,
            loadError
        });

        if (jsonPayload && typeof jsonPayload.name === 'string' && jsonPayload.name !== commandName) {
            inventoryRows[inventoryRows.length - 1].nameMismatch = {
                fromBuilder: commandName,
                fromJSON: jsonPayload.name
            };
        }
    }

    for (const filePath of topLevelFiles) {
        processFile(filePath, 'top-level');
    }
    for (const filePath of legacyFiles) {
        processFile(filePath, 'legacy');
    }

    return {
        inventoryRows: dedupeByFile(inventoryRows),
        loadedEntries,
        duplicateSkips
    };
}

async function loadViaBot() {
    const loadActiveCommands = require(path.join(rootDir, 'src', 'commands', 'load-active-commands'));
    const legacyCommandMigrations = require(path.join(rootDir, 'src', 'commands', 'legacy-migrations'));
    // Exercise the production loader without importing or constructing the
    // bot process. Registration audits must not initialize SMTP, hardware,
    // process handlers, or runtime security services.
    const bot = {
        commands: new Collection(),
        legacyCommandMigrations: { ...legacyCommandMigrations },
        getLegacyCommandTarget(commandName) {
            return this.legacyCommandMigrations[String(commandName || '').toLowerCase()] || null;
        },
        logger: {
            info() {},
            warn() {},
            error() {},
            debug() {}
        }
    };

    await loadActiveCommands(bot);

    const loadedCommands = [...bot.commands.values()];
    const names = [...bot.commands.keys()];

    const payload = [];
    const payloadErrors = [];
    for (const cmd of loadedCommands) {
        try {
            const json = cmd.data.toJSON();
            payload.push(json);
            for (const error of validateRequiredOptionOrder(json)) {
                payloadErrors.push({ name: json?.name || cmd?.data?.name || null, error });
            }
        } catch (error) {
            payloadErrors.push({ name: cmd?.data?.name || null, error: error.message });
        }
    }

    const payloadNameCounts = payload.reduce((acc, item) => {
        const key = String(item?.name || '');
        acc[key] = (acc[key] || 0) + 1;
        return acc;
    }, {});

    const duplicatePayloadNames = Object.entries(payloadNameCounts)
        .filter(([, count]) => count > 1)
        .map(([name, count]) => ({ name, count }));

    const slashPayload = payload.filter((item) => Number(item?.type || 1) === 1);
    const slashNameCounts = slashPayload.reduce((acc, item) => {
        const key = String(item?.name || '');
        acc[key] = (acc[key] || 0) + 1;
        return acc;
    }, {});

    const duplicateSlashNames = Object.entries(slashNameCounts)
        .filter(([, count]) => count > 1)
        .map(([name, count]) => ({ name, count }));

    return {
        bot,
        names,
        payload,
        slashPayload,
        payloadErrors,
        duplicatePayloadNames,
        duplicateSlashNames
    };
}

function buildFinalRegisteredInventory(loadedNames, inventoryRows) {
    const rowsByName = new Map();
    for (const row of inventoryRows) {
        if (!row.wouldRegister || !row.commandName) continue;
        rowsByName.set(row.commandName, row);
    }

    return loadedNames.map((name) => {
        const row = rowsByName.get(name);
        if (!row) {
            return {
                commandName: name,
                sourceFile: null,
                category: 'unknown',
                commandType: 1,
                commandTypeName: 'chat_input',
                isSlash: true,
                defaultMemberPermissions: null,
                deprecated: false,
            disabled: false,
            wouldRegister: true,
            legacyAliasOf: null,
            subcommands: [],
                subcommandGroups: []
            };
        }

        return {
            commandName: row.commandName,
            sourceFile: row.file,
            category: row.category,
            commandType: row.commandType,
            commandTypeName: row.commandTypeName,
            isSlash: row.isSlash,
            defaultMemberPermissions: row.defaultMemberPermissions,
            deprecated: row.deprecated,
            disabled: row.disabled,
            wouldRegister: row.wouldRegister,
            legacyAliasOf: null,
            subcommands: row.subcommands,
            subcommandGroups: row.subcommandGroups
        };
    });
}

function validateLegacyAliases(inventory) {
    const byName = new Map(inventory.map((command) => [command.commandName, command]));

    return inventory
        .filter((command) => command.legacyAliasOf)
        .map((command) => {
            const parts = String(command.legacyAliasOf).replace(/^\//, '').trim().split(/\s+/);
            const target = byName.get(parts[0]);
            let targetExists = !!target;

            if (targetExists && parts[1]) {
                targetExists = target.subcommands.includes(parts[1])
                    || target.subcommandGroups.some((group) => group.name === parts[1]);
            }

            return {
                commandName: command.commandName,
                replacement: command.legacyAliasOf,
                targetExists
            };
        });
}

function summarizeChecks({
    loadedNames,
    inventoryRows,
    duplicatePayloadNames,
    duplicateSlashNames,
    disabledSet,
    payloadErrors
}) {
    const loadedSet = new Set(loadedNames);

    const requiredInactive = ['serversetup', 'invites', 'ticket-manage', 'voicemonitor'];
    const inactiveChecks = requiredInactive.map((name) => ({
        name,
        registered: loadedSet.has(name)
    }));

    const rolesRoot = inventoryRows.find((row) => row.file === 'src/commands/roles.js');
    const duplicateRootRolesRegistered = loadedSet.has('reactionroles') && !!rolesRoot?.wouldRegister;

    const requiredActive = [
        'setup',
        'invite',
        'ticket',
        'autorole',
        'reactionroles',
        'selfrole',
        'help',
        'security',
        'automod'
    ];

    const activeChecks = requiredActive.map((name) => ({
        name,
        registered: loadedSet.has(name)
    }));

    const moderationCommands = ['mod', 'ban', 'kick', 'timeout', 'warn', 'strike', 'purge', 'lock', 'unlock', 'unban', 'cases'];
    const utilityCommands = ['ping', 'serverinfo', 'userinfo', 'poll', 'analytics', 'status', 'rank', 'leaderboard', 'announce'];

    const missingModeration = moderationCommands.filter((name) => !loadedSet.has(name));
    const missingUtility = utilityCommands.filter((name) => !loadedSet.has(name));

    const disabledFoundRegistered = [...disabledSet].filter((name) => loadedSet.has(name));

    return {
        duplicatePayloadNames,
        duplicateSlashNames,
        payloadErrors,
        inactiveChecks,
        duplicateRootRolesRegistered,
        activeChecks,
        missingModeration,
        missingUtility,
        disabledFoundRegistered
    };
}

async function maybeRunLiveGuildTest({ liveTestGuild, payload }) {
    if (!liveTestGuild) {
        return { attempted: false, success: false, message: 'Skipped (dry-run mode)' };
    }

    const token = process.env.DISCORD_TOKEN;
    const guildId = process.env.TEST_GUILD_ID;
    const clientId = process.env.CLIENT_ID || process.env.DISCORD_CLIENT_ID;

    if (!token || !guildId || !clientId) {
        return {
            attempted: false,
            success: false,
            message: 'Missing DISCORD_TOKEN, TEST_GUILD_ID, or CLIENT_ID/DISCORD_CLIENT_ID'
        };
    }

    try {
        const rest = new REST({ version: '10' }).setToken(token);
        await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body: payload });
        return {
            attempted: true,
            success: true,
            message: `Registered ${payload.length} command(s) to test guild ${guildId}`
        };
    } catch (error) {
        return {
            attempted: true,
            success: false,
            message: error.message
        };
    }
}

async function run() {
    const args = parseArgs(process.argv);
    const disabledInfo = readDisabledCommands();

    const { inventoryRows, loadedEntries, duplicateSkips } = collectInventory(disabledInfo.disabledSet);
    const botLoad = await loadViaBot();

    const finalRegisteredInventory = buildFinalRegisteredInventory(botLoad.names, inventoryRows).map((item) => {
        const loadedCommand = botLoad.bot.commands.get(item.commandName);
        const sourceAbs = findSourceByIdentity(loadedCommand, loadedEntries);
        if (loadedCommand?.data && typeof loadedCommand.data.toJSON === 'function') {
            try {
                const typeInfo = normalizeCommandType(loadedCommand.data.toJSON().type);
                item.commandType = typeInfo.type;
                item.commandTypeName = typeInfo.typeName;
                item.isSlash = typeInfo.isSlash;
                item.defaultMemberPermissions = loadedCommand.data.toJSON().default_member_permissions || null;
            } catch (_) {
                // Keep previously derived type metadata.
            }
        }
        if (sourceAbs) {
            item.sourceFile = relativePath(sourceAbs);
            item.category = getCategoryFromFile(sourceAbs);
        }
        item.legacyAliasOf = loadedCommand?.legacyAliasOf || null;
        return item;
    });

    const legacyAliases = validateLegacyAliases(finalRegisteredInventory);

    const checks = summarizeChecks({
        loadedNames: botLoad.names,
        inventoryRows,
        duplicatePayloadNames: botLoad.duplicatePayloadNames,
        duplicateSlashNames: botLoad.duplicateSlashNames,
        disabledSet: disabledInfo.disabledSet,
        payloadErrors: botLoad.payloadErrors
    });

    const finalRegisteredSlashInventory = finalRegisteredInventory.filter((row) => row.isSlash !== false);

    const liveResult = await maybeRunLiveGuildTest({ liveTestGuild: args.liveTestGuild, payload: botLoad.payload });

    const report = {
        generatedAt: new Date().toISOString(),
        mode: args.liveTestGuild ? 'live-test-guild' : 'dry-run',
        disabledConfig: {
            file: relativePath(disabledConfigPath),
            disabled: disabledInfo.disabled,
            readError: disabledInfo.readError
        },
        counts: {
            discoveredFiles: inventoryRows.length,
            finalRegistered: finalRegisteredInventory.length,
            finalRegisteredSlash: finalRegisteredSlashInventory.length,
            payloadCount: botLoad.payload.length,
            slashPayloadCount: botLoad.slashPayload.length,
            duplicateSkips: duplicateSkips.length,
            missingExecuteCandidates: inventoryRows.filter((row) => row.missingExecute).length,
            invalidJsonCandidates: inventoryRows.filter((row) => !row.jsonValid && row.hasExecute && !row.loadError).length
        },
        duplicateCheck: {
            loaderDuplicatesSkipped: duplicateSkips,
            payloadDuplicates: checks.duplicatePayloadNames,
            hasDuplicatePayloadNames: checks.duplicatePayloadNames.length > 0,
            slashPayloadDuplicates: checks.duplicateSlashNames,
            hasDuplicateSlashNames: checks.duplicateSlashNames.length > 0
        },
        legacyAliases,
        disabledDeprecatedVerification: {
            requiredInactive: checks.inactiveChecks,
            duplicateRootRolesRegistered: checks.duplicateRootRolesRegistered,
            disabledCommandsFoundRegistered: checks.disabledFoundRegistered
        },
        activeVerification: {
            requiredActive: checks.activeChecks,
            missingModeration: checks.missingModeration,
            missingUtility: checks.missingUtility
        },
        finalRegisteredInventory,
        finalRegisteredSlashInventory,
        fullInventory: inventoryRows,
        payloadErrors: checks.payloadErrors,
        liveTest: liveResult
    };

    const text = args.pretty ? JSON.stringify(report, null, 2) : JSON.stringify(report);
    console.log(text);

    const hasHardFailures = (
        checks.duplicateSlashNames.length > 0 ||
        checks.payloadErrors.length > 0 ||
        checks.disabledFoundRegistered.length > 0 ||
        checks.inactiveChecks.some((c) => c.registered) ||
        checks.activeChecks.some((c) => !c.registered)
        || legacyAliases.some((alias) => !alias.targetExists)
    );

    process.exit(hasHardFailures ? 2 : 0);
}

run().catch((error) => {
    console.error(JSON.stringify({
        error: error.message,
        stack: error.stack
    }, null, 2));
    process.exit(1);
});
