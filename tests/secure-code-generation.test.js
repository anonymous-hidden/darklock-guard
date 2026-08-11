'use strict';

const fs = require('fs');
const path = require('path');
const {
    generateAlphanumericCode,
    generateNumericCode
} = require('../src/security/verification-code');

const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'dashboard', 'dashboard.js'),
    'utf8'
);
const platformSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'server.js'),
    'utf8'
);

function methodSource(name, nextName) {
    const start = source.indexOf(`    ${name}()`);
    const end = source.indexOf(`    ${nextName}`, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return source.slice(start, end);
}

describe('dashboard access code generation', () => {
    test('uses separate generators for Pro and guild access codes', () => {
        expect(source).toContain('this.generateProCodeValue()');
        expect(source).toContain('this.generateAccessCodeValue()');
        expect(source).not.toMatch(/generateUniqueCode\s*\(/);
    });

    test('generates Pro codes with a cryptographically secure RNG', () => {
        const method = methodSource('generateProCodeValue', 'async getCurrentUser');

        expect(method).toContain('crypto.randomInt');
        expect(method).toContain('PRO-${suffix}');
        expect(method).not.toContain('Math.random');
    });

    test('generates dashboard access codes with a cryptographically secure RNG', () => {
        const method = methodSource('generateAccessCodeValue', 'async redeemAccessCode');

        expect(method).toContain('crypto.randomInt');
        expect(method).toContain("segments.join('-')");
        expect(method).not.toContain('Math.random');
    });

    test('produces fixed-length verification challenges from the shared secure generator', () => {
        for (let index = 0; index < 100; index += 1) {
            expect(generateAlphanumericCode(6)).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
            expect(generateNumericCode(6)).toMatch(/^[1-9][0-9]{5}$/);
        }
    });

    test('all reachable verification code paths avoid Math.random', () => {
        const files = [
            'src/core/events/interactionCreate.js',
            'src/events/interactionHandler.js',
            'src/security/userverification.js',
            'src/security/verificationActions.js',
            'src/services/VerificationService.js'
        ];

        files.forEach((relativePath) => {
            const fileSource = fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
            expect(fileSource).not.toContain('Math.random');
        });
        expect(platformSource).toContain('generateAlphanumericCode(6)');
        expect(platformSource).not.toMatch(/captchaCode[\s\S]{0,180}Math\.random/);
    });
});
