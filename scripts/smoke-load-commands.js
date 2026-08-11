#!/usr/bin/env node
'use strict';

process.env.SKIP_ENV_VALIDATION = process.env.SKIP_ENV_VALIDATION || '1';

const path = require('path');
const { spawnSync } = require('child_process');

const auditScript = path.join(__dirname, 'dry-run-register-commands.js');
const result = spawnSync(process.execPath, [auditScript, '--compact'], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    env: process.env
});

const reportLine = String(result.stdout || '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('{"generatedAt"'));

if (!reportLine) {
    process.stderr.write(result.stderr || result.stdout || 'Command audit produced no report.\n');
    process.exit(result.status || 1);
}

const report = JSON.parse(reportLine);
const summary = {
    discoveredFiles: report.counts.discoveredFiles,
    registeredCommands: report.counts.finalRegistered,
    slashCommands: report.counts.finalRegisteredSlash,
    duplicateOwners: report.duplicateCheck.loaderDuplicatesSkipped,
    duplicatePayloads: report.duplicateCheck.payloadDuplicates,
    payloadErrors: report.payloadErrors,
    missingRequiredCommands: report.activeVerification.requiredActive.filter((item) => !item.registered),
    unexpectedlyActiveCommands: report.disabledDeprecatedVerification.requiredInactive.filter((item) => item.registered)
};

console.log(JSON.stringify(summary, null, 2));
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.status || 0);
