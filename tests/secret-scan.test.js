'use strict';

const scanner = require('../scripts/security/scan-secrets');

describe('tracked secret scanner', () => {

    test('detects assignments without returning the value', () => {
        const findings = scanner.scanContent('password = "real-looking-value-123"', 'config.js');
        expect(findings).toEqual([{ file: 'config.js', line: 1, rule: 'SECRET_ASSIGNMENT' }]);
        expect(JSON.stringify(findings)).not.toContain('real-looking-value-123');
    });

    test('allows environment references and documented placeholders', () => {
        const content = [
            'token = process.env.DISCORD_TOKEN',
            'password: CHANGE_ME',
            'client_secret = <oauth-client-secret>',
            'api_key = "YOUR_API_KEY"',
        ].join('\n');
        expect(scanner.scanContent(content, '.env.example')).toEqual([]);
    });

    test('detects private keys and live provider token formats', () => {
        const content = [
            '-----BEGIN ' + 'PRIVATE KEY-----',
            'ghp_' + 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN',
            'sk_' + 'live_' + '1234567890abcdefghijklmnop',
        ].join('\n');
        expect(scanner.scanContent(content, 'leak.txt').map(item => item.rule)).toEqual([
            'PRIVATE_KEY',
            'GITHUB_TOKEN',
            'STRIPE_LIVE_KEY',
        ]);
    });

    test('detects credentials embedded in URLs and sshpass commands', () => {
        const content = 'https://admin:secret-value@example.com\nsshpass -p secret-value ssh host';
        expect(scanner.scanContent(content, 'deploy.md').map(item => item.rule)).toEqual([
            'BASIC_AUTH_URL',
            'SSHPASS',
        ]);
    });

    test('skips quarantine, runtime data, dependencies, and binary assets', () => {
        for (const value of [
            '_quarantine/old.js',
            'data/security_bot.db',
            'node_modules/pkg/index.js',
            'dist/app.js',
            'images/logo.png',
        ]) {
            expect(scanner.isSkippedPath(value)).toBe(true);
        }
        expect(scanner.isSkippedPath('src/bot.js')).toBe(false);
    });
});
