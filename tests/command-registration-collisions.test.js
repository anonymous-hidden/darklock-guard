'use strict';

process.env.SKIP_ENV_VALIDATION = '1';

const path = require('path');
const { spawnSync } = require('child_process');

function runRegistrationAudit() {
    const result = spawnSync(
        process.execPath,
        [path.join(__dirname, '..', 'scripts', 'dry-run-register-commands.js'), '--compact'],
        {
            cwd: path.join(__dirname, '..'),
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

    return {
        status: result.status,
        report: JSON.parse(reportLine),
        processOutput: `${result.stdout}\n${result.stderr}`
    };
}

describe('command registration collision regressions', () => {
    let audit;

    beforeAll(() => {
        audit = runRegistrationAudit();
    });

    test('active command definitions have one source owner per Discord command name', () => {
        expect(audit.report.duplicateCheck.loaderDuplicatesSkipped).toEqual([]);
    });

    test('the production loader emits a serializable payload with unique command identities', () => {
        expect(audit.status).toBe(0);
        expect(audit.report.payloadErrors).toEqual([]);
        expect(audit.report.duplicateCheck.payloadDuplicates).toEqual([]);
        expect(audit.report.duplicateCheck.slashPayloadDuplicates).toEqual([]);
        expect(audit.report.counts.payloadCount).toBe(audit.report.counts.finalRegistered);
        expect(audit.processOutput).not.toMatch(/SMTP initialized|tamper protection active|email service initialized/i);
    });

    test('the canonical setup command owns migrated groups and working compatibility entry points', () => {
        const setup = audit.report.finalRegisteredInventory.find((command) => command.commandName === 'setup');
        const groups = new Map((setup?.subcommandGroups || []).map((group) => [group.name, group.subcommands]));

        expect(setup?.sourceFile).toBe('src/commands/setup.js');
        expect(setup?.subcommands).toEqual(expect.arrayContaining(['start', 'language', 'roles']));
        expect(groups.get('wizard')).toEqual(expect.arrayContaining(['start', 'restart', 'cancel', 'status']));
        expect(groups.get('onboarding')).toEqual(expect.arrayContaining(['enable', 'disable', 'status', 'channel']));
        expect(groups.get('permissions')).toEqual(expect.arrayContaining(['set-group', 'set-command', 'list', 'clear']));
    });

    test('one-release command aliases point to registered canonical commands and retain permission gates', () => {
        const expectedAliases = ['ban', 'kick', 'lock', 'purge', 'slowmode', 'timeout', 'unban', 'unlock', 'warn'];
        const aliases = audit.report.legacyAliases;

        expect(aliases.map((alias) => alias.commandName).sort()).toEqual(expectedAliases);
        expect(aliases.every((alias) => alias.targetExists)).toBe(true);

        const inventory = new Map(
            audit.report.finalRegisteredInventory.map((command) => [command.commandName, command])
        );
        expect(inventory.get('mod')?.defaultMemberPermissions).toBeNull();
        for (const alias of expectedAliases) {
            expect(inventory.get(alias)?.defaultMemberPermissions).toBeTruthy();
        }
    });
});
