'use strict';

const bcrypt = require('bcrypt');
const {
    ARGON2_OPTIONS,
    MAX_PASSWORD_BYTES,
    hashPassword,
    resetPasswordHasherForTest,
    verifyPassword
} = require('../darklock/services/PasswordHasher');

const TEST_PEPPER = Buffer.alloc(32, 0x5a).toString('base64');

describe('password hasher', () => {
    beforeEach(() => {
        resetPasswordHasherForTest();
        process.env.DARKLOCK_PASSWORD_PEPPER_B64 = TEST_PEPPER;
        delete process.env.JWT_SECRET;
        delete process.env.ADMIN_JWT_SECRET;
        delete process.env.PASSKEY_ENCRYPTION_KEY;
        delete process.env.DARKLOCK_DATA_MASTER_KEY_B64;
    });

    afterAll(() => {
        resetPasswordHasherForTest();
        delete process.env.DARKLOCK_PASSWORD_PEPPER_B64;
    });

    test('creates and verifies an Argon2id password hash', async () => {
        const encoded = await hashPassword('correct horse battery staple');

        expect(encoded).toMatch(/^\$argon2id\$/);
        expect(encoded).not.toContain('correct horse battery staple');
        await expect(verifyPassword('correct horse battery staple', encoded)).resolves.toEqual({
            valid: true,
            needsRehash: false
        });
        await expect(verifyPassword('wrong password', encoded)).resolves.toEqual({
            valid: false,
            needsRehash: false
        });
    });

    test('marks a valid legacy bcrypt hash for migration', async () => {
        const legacyHash = await bcrypt.hash('legacy password', 4);

        await expect(verifyPassword('legacy password', legacyHash)).resolves.toEqual({
            valid: true,
            needsRehash: true
        });
    });

    test('requires a dedicated correctly sized pepper', async () => {
        delete process.env.DARKLOCK_PASSWORD_PEPPER_B64;
        await expect(hashPassword('password')).rejects.toThrow(/DARKLOCK_PASSWORD_PEPPER_B64/);

        process.env.DARKLOCK_PASSWORD_PEPPER_B64 = 'not-a-key';
        await expect(hashPassword('password')).rejects.toThrow(/32-byte key/);

        process.env.DARKLOCK_PASSWORD_PEPPER_B64 = TEST_PEPPER;
        process.env.JWT_SECRET = TEST_PEPPER;
        await expect(hashPassword('password')).rejects.toThrow(/dedicated key/);
    });

    test('uses the approved Argon2id cost floor', () => {
        expect(ARGON2_OPTIONS).toMatchObject({
            memoryCost: 65536,
            timeCost: 3,
            parallelism: 1,
            hashLength: 32
        });
    });

    test('rejects oversized password work before running the KDF', async () => {
        const oversized = 'a'.repeat(MAX_PASSWORD_BYTES + 1);
        await expect(hashPassword(oversized)).rejects.toThrow(/no larger than/);
        await expect(verifyPassword(oversized, '$argon2id$invalid')).resolves.toEqual({
            valid: false,
            needsRehash: false
        });
    });
});
