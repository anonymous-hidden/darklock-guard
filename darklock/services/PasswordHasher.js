'use strict';

const argon2 = require('argon2');
const bcrypt = require('bcrypt');
const crypto = require('crypto');

const PEPPER_BYTES = 32;
const MAX_PASSWORD_BYTES = 1024;
const ARGON2_OPTIONS = Object.freeze({
    type: argon2.argon2id,
    memoryCost: 64 * 1024,
    timeCost: 3,
    parallelism: 1,
    hashLength: 32
});

let cachedPepper = null;

function parseBase64Key(value, name) {
    const source = String(value || '').trim();
    if (!source || !/^[A-Za-z0-9+/]+={0,2}$/.test(source)) {
        throw new Error(`${name} must be a base64-encoded ${PEPPER_BYTES}-byte key`);
    }

    const key = Buffer.from(source, 'base64');
    const canonical = key.toString('base64').replace(/=+$/, '');
    if (key.length !== PEPPER_BYTES || canonical !== source.replace(/=+$/, '')) {
        key.fill(0);
        throw new Error(`${name} must be a base64-encoded ${PEPPER_BYTES}-byte key`);
    }

    return key;
}

function getPasswordPepper() {
    if (cachedPepper) return cachedPepper;

    const pepper = parseBase64Key(
        process.env.DARKLOCK_PASSWORD_PEPPER_B64,
        'DARKLOCK_PASSWORD_PEPPER_B64'
    );

    const forbiddenKeys = [
        process.env.JWT_SECRET,
        process.env.ADMIN_JWT_SECRET,
        process.env.PASSKEY_ENCRYPTION_KEY,
        process.env.DARKLOCK_DATA_MASTER_KEY_B64
    ].filter(Boolean);

    const pepperComparison = crypto
        .createHash('sha256')
        .update(process.env.DARKLOCK_PASSWORD_PEPPER_B64, 'utf8')
        .digest();
    for (const source of forbiddenKeys) {
        const comparison = crypto.createHash('sha256').update(String(source), 'utf8').digest();
        if (crypto.timingSafeEqual(comparison, pepperComparison)) {
            pepper.fill(0);
            throw new Error('DARKLOCK_PASSWORD_PEPPER_B64 must be a dedicated key');
        }
    }

    cachedPepper = pepper;
    return cachedPepper;
}

async function hashPassword(password) {
    if (typeof password !== 'string' || password.length === 0 || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES) {
        throw new TypeError(`Password must be a non-empty string no larger than ${MAX_PASSWORD_BYTES} bytes`);
    }

    return argon2.hash(password, {
        ...ARGON2_OPTIONS,
        secret: getPasswordPepper()
    });
}

async function verifyPassword(password, encodedHash) {
    if (
        typeof password !== 'string'
        || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD_BYTES
        || typeof encodedHash !== 'string'
    ) {
        return { valid: false, needsRehash: false };
    }

    try {
        if (encodedHash.startsWith('$argon2id$')) {
            const valid = await argon2.verify(encodedHash, password, {
                secret: getPasswordPepper()
            });
            return {
                valid,
                needsRehash: valid && argon2.needsRehash(encodedHash, ARGON2_OPTIONS)
            };
        }

        if (/^\$2[aby]\$/.test(encodedHash)) {
            const valid = await bcrypt.compare(password, encodedHash);
            return { valid, needsRehash: valid };
        }
    } catch {
        return { valid: false, needsRehash: false };
    }

    return { valid: false, needsRehash: false };
}

function resetPasswordHasherForTest() {
    if (cachedPepper) cachedPepper.fill(0);
    cachedPepper = null;
}

module.exports = {
    ARGON2_OPTIONS,
    MAX_PASSWORD_BYTES,
    hashPassword,
    verifyPassword,
    resetPasswordHasherForTest
};
