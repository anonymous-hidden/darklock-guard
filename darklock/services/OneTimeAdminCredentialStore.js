'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_CREDENTIAL_BYTES = 4096;
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;
const PURPOSES = new Set(['initial-admin-bootstrap', 'admin-password-recovery']);

function getCredentialPath() {
    if (process.env.ADMIN_BOOTSTRAP_CREDENTIAL_PATH) {
        return path.resolve(process.env.ADMIN_BOOTSTRAP_CREDENTIAL_PATH);
    }

    const dataRoot = process.env.DARKLOCK_RUNTIME_DIR
        ? path.resolve(process.env.DARKLOCK_RUNTIME_DIR)
        : path.resolve(process.env.DATA_PATH || './data', 'runtime');
    return path.join(dataRoot, 'admin-one-time-credential.json');
}

function validateCredential(value, { stored = false } = {}) {
    const now = Date.now();
    const purpose = String(value?.purpose || '');
    const email = String(value?.email || '').trim();
    const password = String(value?.password || '');
    const createdAt = stored ? String(value?.createdAt || '') : new Date(now).toISOString();
    const expiresAt = stored
        ? String(value?.expiresAt || '')
        : new Date(now + MAX_LIFETIME_MS).toISOString();
    const createdTime = Date.parse(createdAt);
    const expiryTime = Date.parse(expiresAt);

    if (!PURPOSES.has(purpose)) throw new Error('Unsupported admin credential purpose');
    if (!email || email.length > 254 || /[\u0000-\u001f\u007f]/.test(email)) {
        throw new Error('Invalid admin credential account identifier');
    }
    if (password.length < 20 || password.length > 512) {
        throw new Error('Invalid admin credential secret');
    }
    if (!Number.isFinite(createdTime) || !Number.isFinite(expiryTime)
        || expiryTime <= createdTime || expiryTime - createdTime > MAX_LIFETIME_MS
        || (stored && expiryTime <= now)) {
        throw new Error('Admin credential handoff is expired or invalid');
    }

    return { purpose, email, password, createdAt, expiresAt };
}

function ensurePrivateDirectory(credentialPath) {
    const directory = path.dirname(credentialPath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('Admin credential directory is not trusted');
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
        throw new Error('Admin credential directory has an unexpected owner');
    }
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
    return directory;
}

function publishWithoutOverwrite(temporaryPath, credentialPath) {
    try {
        fs.linkSync(temporaryPath, credentialPath);
    } catch (error) {
        if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error?.code)) throw error;
        fs.copyFileSync(temporaryPath, credentialPath, fs.constants.COPYFILE_EXCL);
    }
    fs.rmSync(temporaryPath, { force: true });
}

function writeOneTimeAdminCredential(value) {
    const credential = validateCredential(value);
    const credentialPath = getCredentialPath();
    const directory = ensurePrivateDirectory(credentialPath);
    const payload = `${JSON.stringify(credential)}\n`;
    const temporaryPath = path.join(
        directory,
        `.admin-credential-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`
    );
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let descriptor;

    try {
        if (fs.existsSync(credentialPath)) {
            throw new Error('A pending admin credential must be retrieved before creating another');
        }
        descriptor = fs.openSync(
            temporaryPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow,
            0o600
        );
        fs.writeFileSync(descriptor, payload, { encoding: 'utf8' });
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;

        publishWithoutOverwrite(temporaryPath, credentialPath);
        if (process.platform !== 'win32') fs.chmodSync(credentialPath, 0o600);
        return credentialPath;
    } catch (error) {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        fs.rmSync(temporaryPath, { force: true });
        throw error;
    }
}

function readAndDeleteOneTimeAdminCredential() {
    const credentialPath = getCredentialPath();
    const noFollow = fs.constants.O_NOFOLLOW || 0;
    let descriptor;

    try {
        const linkStat = fs.lstatSync(credentialPath);
        if (!linkStat.isFile() || linkStat.isSymbolicLink()) {
            throw new Error('Admin credential handoff is not a regular file');
        }

        descriptor = fs.openSync(credentialPath, fs.constants.O_RDONLY | noFollow);
        const stat = fs.fstatSync(descriptor);
        if (!stat.isFile() || stat.size < 2 || stat.size > MAX_CREDENTIAL_BYTES) {
            throw new Error('Admin credential handoff has an invalid size');
        }
        if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
            throw new Error('Admin credential handoff permissions are too broad');
        }
        if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
            throw new Error('Admin credential handoff has an unexpected owner');
        }

        return validateCredential(JSON.parse(fs.readFileSync(descriptor, 'utf8')), { stored: true });
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
        fs.rmSync(credentialPath, { force: true });
    }
}

function removePendingAdminCredential() {
    fs.rmSync(getCredentialPath(), { force: true });
}

module.exports = {
    getCredentialPath,
    readAndDeleteOneTimeAdminCredential,
    removePendingAdminCredential,
    validateCredential,
    writeOneTimeAdminCredential,
};
