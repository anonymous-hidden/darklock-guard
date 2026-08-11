#!/usr/bin/env node
'use strict';

process.env.SKIP_ENV_VALIDATION = process.env.SKIP_ENV_VALIDATION || '1';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { PermissionsBitField } = require('discord.js');
const {
    COMMAND_PLAN_REQUIREMENTS,
    SUBCOMMAND_PLAN_REQUIREMENTS
} = require('../src/services/plan-catalog');

const root = path.join(__dirname, '..');
const outputPath = path.join(root, 'docs', 'DARKLOCK_COMMAND_INVENTORY.md');

function escapeCell(value) {
    return String(value ?? '')
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, '<br>');
}

function readAudit() {
    const result = spawnSync(
        process.execPath,
        [path.join(root, 'scripts', 'dry-run-register-commands.js'), '--compact'],
        {
            cwd: root,
            encoding: 'utf8',
            env: { ...process.env, SKIP_ENV_VALIDATION: '1' }
        }
    );
    const jsonLine = result.stdout.split(/\r?\n/).find((line) => line.startsWith('{"generatedAt"'));
    if (result.status !== 0 || !jsonLine) {
        throw new Error(result.stderr || result.stdout || 'Command registration audit failed');
    }
    return JSON.parse(jsonLine);
}

function permissionLabel(raw) {
    if (!raw) return 'Everyone (command may enforce additional checks)';
    try {
        const names = new PermissionsBitField(BigInt(raw)).toArray();
        return names.length ? names.join(', ') : `Bitfield ${raw}`;
    } catch (_) {
        return `Bitfield ${raw}`;
    }
}

function subcommandLabel(item) {
    const entries = [...(item.subcommands || [])];
    for (const group of (item.subcommandGroups || [])) {
        for (const subcommand of group.subcommands || []) {
            entries.push(`${group.name} ${subcommand}`);
        }
    }
    return entries.length ? entries.map((entry) => `\`${entry}\``).join('<br>') : 'None';
}

function planLabel(commandName) {
    const whole = COMMAND_PLAN_REQUIREMENTS[commandName];
    const partial = SUBCOMMAND_PLAN_REQUIREMENTS[commandName];
    if (whole) return whole.charAt(0).toUpperCase() + whole.slice(1);
    if (!partial) return 'Free';
    return Object.entries(partial)
        .map(([name, tier]) => `\`${name}\`: ${tier}`)
        .join('<br>');
}

function sourceSignals(sourceFile) {
    const absolute = path.join(root, sourceFile);
    const source = fs.readFileSync(absolute, 'utf8');
    const interactions = [];
    if (/setCustomId\s*\(/.test(source)) interactions.push('buttons/selects');
    if (/ModalBuilder|showModal\s*\(/.test(source)) interactions.push('modal');
    if (/autocomplete\s*\(/.test(source)) interactions.push('autocomplete');

    const storage = [];
    if (/configService|ConfigService/.test(source)) storage.push('ConfigService');
    if (/database\.(?:get|all|run)|\.database\.(?:get|all|run)/.test(source)) storage.push('SQLite');
    if (!storage.length) storage.push('No direct write detected');

    const hierarchy = /\.manageable|\.moderatable|\.bannable|\.kickable|roles\.highest|\.position\s*[<>]=?/.test(source)
        ? 'Explicit target/hierarchy checks'
        : 'Discord default or command-specific checks';
    const logging = /discordLogger|logger\.|logModeration|logSecurity|logAction/.test(source)
        ? 'Explicit plus central command audit'
        : 'Central command audit';

    return {
        hierarchy,
        interactions: interactions.join(', ') || 'None',
        logging,
        storage: storage.join(', ')
    };
}

function main() {
    const audit = readAudit();
    const rows = audit.finalRegisteredInventory.map((item) => {
        const signals = sourceSignals(item.sourceFile);
        const state = item.legacyAliasOf
            ? `Compatibility alias for \`${item.legacyAliasOf}\``
            : 'Canonical active command';
        return [
            item.isSlash ? `/${item.commandName}` : item.commandName,
            item.sourceFile,
            item.category,
            subcommandLabel(item),
            permissionLabel(item.defaultMemberPermissions),
            signals.hierarchy,
            planLabel(item.commandName),
            signals.storage,
            signals.interactions,
            signals.logging,
            state
        ].map(escapeCell);
    });

    const lines = [
        '# DarkLock Command Inventory',
        '',
        `Generated: ${new Date().toISOString()}`,
        '',
        'This inventory is generated from the same dry-run payload used by command registration tests. It does not contact Discord or register commands.',
        '',
        `- Discovered command files: ${audit.counts.discoveredFiles}`,
        `- Final registered commands: ${audit.counts.finalRegistered}`,
        `- Slash commands: ${audit.counts.finalRegisteredSlash}`,
        `- Payload errors: ${audit.payloadErrors.length}`,
        `- Duplicate payload names: ${audit.duplicateCheck.payloadDuplicates.length}`,
        `- Live registration attempted: ${audit.liveTest.attempted ? 'yes' : 'no'}`,
        '',
        '| Command | Source | Loader category | Subcommands/groups | Discord permission | Hierarchy | Plan | Storage/config | Interactions | Logging | State |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        ...rows.map((row) => `| ${row.join(' | ')} |`),
        '',
        '## Verification Notes',
        '',
        '- Every row passed JSON serialization and duplicate-name checks in `scripts/dry-run-register-commands.js`.',
        '- Permission and hierarchy signals are conservative source inspection, not a substitute for the live staging checklist.',
        '- All active commands pass through the central feature, entitlement, custom-permission, analytics, and command-audit dispatcher before execution.',
        '- Compatibility aliases remain registered for one migration window and display a deprecation notice; `/help` omits them in favor of canonical commands.',
        '- Run `node scripts/generate-command-inventory.js` after command registration changes.'
    ];

    fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
    process.stdout.write(`Wrote ${path.relative(root, outputPath)} (${rows.length} commands)\n`);
}

main();
