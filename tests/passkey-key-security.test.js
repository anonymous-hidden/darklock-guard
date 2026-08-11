'use strict';

const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'routes', 'auth.js'), 'utf8');

describe('passkey encryption key isolation', () => {
    test('does not fall back to the JWT signing secret', () => {
        const helperStart = source.indexOf('function getPasskeyEncryptionKey()');
        const helperEnd = source.indexOf('\nfunction encryptPasskeyField', helperStart);
        const helper = source.slice(helperStart, helperEnd);

        expect(helper).toContain("process.env.PASSKEY_ENCRYPTION_KEY");
        expect(helper).not.toMatch(/PASSKEY_ENCRYPTION_KEY\s*\|\|\s*getJwtSecret/);
        expect(helper).toContain("PASSKEY_ENCRYPTION_KEY is required");
    });

    test('requires a dedicated 32-byte key and rejects JWT reuse', () => {
        expect(source).toContain('PASSKEY_KEY_BYTES = 32');
        expect(source).toContain('key.length !== PASSKEY_KEY_BYTES');
        expect(source).toContain('crypto.timingSafeEqual(jwtKeyHash, passkeySourceHash)');
        expect(source).toContain('must not reuse JWT_SECRET');
    });

    test('uses authenticated encryption for stored passkey fields', () => {
        expect(source).toContain("createCipheriv('aes-256-gcm'");
        expect(source).toContain('cipher.getAuthTag()');
        expect(source).toContain('decipher.setAuthTag(tag)');
    });
});
