'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PATHS } = require('./constants');

const MAX_CREDENTIAL_BYTES = 4096;
const MAX_FUTURE_MS = 6 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

function validateCredential(value) {
    const challengeId = String(value?.challengeId || '');
    const challengeToken = String(value?.challengeToken || '');
    const expiresAt = String(value?.expiresAt || '');
    const expiry = Date.parse(expiresAt);

    if (!ID_PATTERN.test(challengeId) || !TOKEN_PATTERN.test(challengeToken)) {
        throw new Error('Invalid RFID baseline approval credential');
    }
    if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + MAX_FUTURE_MS) {
        throw new Error('RFID baseline approval credential is expired or invalid');
    }

    return { challengeId, challengeToken, expiresAt };
}

function ensurePrivateDirectory() {
    const directory = path.dirname(PATHS.baselineApprovalCredential);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('RFID baseline approval directory is not trusted');
    }
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
    return directory;
}

function writeBaselineApprovalCredential(value) {
    const credential = validateCredential(value);
    const directory = ensurePrivateDirectory();
    const payload = `${JSON.stringify(credential)}\n`;
    const temporaryPath = path.join(
        directory,
        `.rfid-approval-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`
    );
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let descriptor;

    try {
        descriptor = fs.openSync(
            temporaryPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
            0o600
        );
        fs.writeFileSync(descriptor, payload, { encoding: 'utf8' });
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;

        fs.rmSync(PATHS.baselineApprovalCredential, { force: true });
        fs.renameSync(temporaryPath, PATHS.baselineApprovalCredential);
        if (process.platform !== 'win32') fs.chmodSync(PATHS.baselineApprovalCredential, 0o600);
    } catch (error) {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        fs.rmSync(temporaryPath, { force: true });
        throw error;
    }
}

function readAndDeleteBaselineApprovalCredential() {
    const credentialPath = PATHS.baselineApprovalCredential;
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let descriptor;

    try {
        const linkStat = fs.lstatSync(credentialPath);
        if (!linkStat.isFile() || linkStat.isSymbolicLink()) {
            throw new Error('RFID baseline approval credential is not a regular file');
        }

        descriptor = fs.openSync(credentialPath, fs.constants.O_RDONLY | noFollow);
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size < 2 || stat.size > MAX_CREDENTIAL_BYTES) {
            throw new Error('RFID baseline approval credential has an invalid size');
        }
        if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
            throw new Error('RFID baseline approval credential permissions are too broad');
        }
        if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
            throw new Error('RFID baseline approval credential has an unexpected owner');
        }

        const raw = fs.readFileSync(descriptor, 'utf8');
        return validateCredential(JSON.parse(raw));
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        fs.rmSync(credentialPath, { force: true });
    }
}

module.exports = {
    readAndDeleteBaselineApprovalCredential,
    validateCredential,
    writeBaselineApprovalCredential,
};
