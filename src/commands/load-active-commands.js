'use strict';

const fs = require('fs');
const path = require('path');
const COMMAND_INFRASTRUCTURE_FILES = new Set([
    'legacy-migrations.js',
    'load-active-commands.js'
]);

function readDisabledCommands(configPath, logger) {
    const disabledCommands = new Set();

    try {
        if (!fs.existsSync(configPath)) return disabledCommands;

        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8') || '{}');
        for (const name of parsed.disabled || []) {
            disabledCommands.add(String(name).toLowerCase());
        }
        logger?.info?.(`   Loaded ${disabledCommands.size} disabled command(s) from config`);
    } catch (error) {
        logger?.warn?.('   Failed to read disabled-commands list:', error?.message || error);
    }

    return disabledCommands;
}

function registerCommand(bot, command, sourceLabel) {
    if (!command?.data || typeof command.execute !== 'function') return false;

    const commandName = command.data.name;
    if (bot.commands.has(commandName)) {
        const error = new Error(`Duplicate active command name: ${commandName}`);
        error.code = 'DUPLICATE_COMMAND';
        throw error;
    }

    const movedTo = bot.getLegacyCommandTarget(commandName);
    if (movedTo) {
        command.legacyAliasOf = movedTo;
        command.isLegacyStandalone = true;
    }

    Object.defineProperty(command, '_darklockSourceCategory', {
        configurable: true,
        enumerable: false,
        value: sourceLabel || 'unknown',
        writable: false
    });

    bot.commands.set(commandName, command);
    bot.logger?.info?.(`   Loaded ${commandName}${sourceLabel ? ` (${sourceLabel})` : ''}`);
    return true;
}

async function loadActiveCommands(bot, options = {}) {
    if (!bot?.commands || typeof bot.getLegacyCommandTarget !== 'function') {
        throw new TypeError('A command registry and legacy migration resolver are required');
    }

    const commandsPath = options.commandsPath || __dirname;
    const disabledConfigPath = options.disabledConfigPath
        || path.join(__dirname, '..', 'config', 'disabled-commands.json');
    const disabledCommands = readDisabledCommands(disabledConfigPath, bot.logger);

    bot.logger?.info?.('Loading commands...');
    if (!fs.existsSync(commandsPath)) {
        fs.mkdirSync(commandsPath, { recursive: true });
        return bot.commands;
    }

    const topLevelFiles = fs.readdirSync(commandsPath)
        .filter((file) => (
            file.endsWith('.js')
            && !file.includes('.old')
            && !COMMAND_INFRASTRUCTURE_FILES.has(file)
        ))
        .sort();

    for (const file of topLevelFiles) {
        try {
            const command = require(path.join(commandsPath, file));
            if (command.deprecated) {
                bot.logger?.warn?.(`   Deprecated: ${file} -> Use ${command.newCommand}`);
                continue;
            }

            const commandName = command?.data?.name;
            if (commandName && disabledCommands.has(String(commandName).toLowerCase())) {
                bot.logger?.info?.(`   Disabled by config: ${commandName} (${file})`);
                continue;
            }

            if (!command?.data || typeof command.execute !== 'function') {
                bot.logger?.warn?.(`   Invalid command structure: ${file}`);
                continue;
            }

            registerCommand(bot, command, 'top-level');
        } catch (error) {
            if (error?.code === 'DUPLICATE_COMMAND') throw error;
            bot.logger?.error?.(`   Failed to load ${file}:`, error);
        }
    }

    for (const folder of ['admin', 'moderation', 'security', 'utility']) {
        const folderPath = path.join(commandsPath, folder);
        if (!fs.existsSync(folderPath)) continue;

        const commandFiles = fs.readdirSync(folderPath)
            .filter((file) => file.endsWith('.js') && !file.includes('.old') && !file.includes('-old'))
            .sort();

        for (const file of commandFiles) {
            try {
                const command = require(path.join(folderPath, file));
                if (command.deprecated) continue;

                const commandName = command?.data?.name;
                if (commandName && disabledCommands.has(String(commandName).toLowerCase())) continue;

                if (!command?.data || typeof command.execute !== 'function') continue;
                registerCommand(bot, command, folder);
            } catch (error) {
                if (error?.code === 'DUPLICATE_COMMAND') throw error;
                bot.logger?.error?.(`   Failed to load ${folder}/${file}:`, error);
            }
        }
    }

    bot.logger?.info?.(`Loaded ${bot.commands.size} commands total`);
    return bot.commands;
}

module.exports = loadActiveCommands;
module.exports.readDisabledCommands = readDisabledCommands;
module.exports.registerCommand = registerCommand;
module.exports.COMMAND_INFRASTRUCTURE_FILES = COMMAND_INFRASTRUCTURE_FILES;
