'use strict';

const {
    StartupConfigurationError,
    assertRequiredValue,
    assertStartupConfig,
    validateStartupConfig
} = require('../src/config/StartupConfigValidator');

const strong = prefix => `${prefix}_${'Ab3$xyZ9'.repeat(10)}`;

function validBotEnvironment() {
    return {
        DISCORD_TOKEN: strong('discord'),
        DISCORD_CLIENT_ID: '123456789012345678',
        JWT_SECRET: strong('jwt'),
        INTERNAL_API_KEY: strong('internal'),
        OAUTH_STATE_SECRET: strong('oauth'),
        ADMIN_PASSWORD: strong('password-value')
    };
}

describe('startup security configuration', () => {
    test('accepts complete bot configuration without returning secret values', () => {
        const env = validBotEnvironment();
        const result = validateStartupConfig(env, { profile: 'bot' });
        expect(result).toEqual({ profile: 'bot', valid: true, errors: [] });
        expect(JSON.stringify(result)).not.toContain(env.JWT_SECRET);
    });

    test('fails clearly on missing, weak, placeholder, and malformed mandatory values', () => {
        const env = validBotEnvironment();
        delete env.INTERNAL_API_KEY;
        env.JWT_SECRET = 'change_me';
        env.DISCORD_CLIENT_ID = 'not-a-discord-id';
        const result = validateStartupConfig(env, { profile: 'bot' });
        expect(result.valid).toBe(false);
        expect(result.errors).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: 'INTERNAL_API_KEY' }),
            expect.objectContaining({ name: 'JWT_SECRET' }),
            expect.objectContaining({ name: 'DISCORD_CLIENT_ID' })
        ]));
        expect(JSON.stringify(result)).not.toContain('change_me');
    });

    test('requires separate platform signing secrets', () => {
        const reused = strong('shared');
        expect(() => assertStartupConfig({ JWT_SECRET: reused, ADMIN_JWT_SECRET: reused }, { profile: 'platform' }))
            .toThrow(StartupConfigurationError);

        const result = assertStartupConfig({
            JWT_SECRET: strong('user'),
            ADMIN_JWT_SECRET: strong('admin')
        }, { profile: 'platform' });
        expect(result.valid).toBe(true);
    });

    test('requires a complete Stripe trust configuration when any Stripe key is present', () => {
        const env = { ...validBotEnvironment(), STRIPE_SECRET_KEY: `sk_test_${'Ab12'.repeat(10)}` };
        const result = validateStartupConfig(env, { profile: 'bot' });
        expect(result.valid).toBe(false);
        expect(result.errors.map(item => item.name)).toEqual(expect.arrayContaining([
            'STRIPE_PUBLISHABLE_KEY',
            'STRIPE_WEBHOOK_SECRET'
        ]));
    });

    test('single-value validation throws without including the submitted value', () => {
        let error;
        try {
            assertRequiredValue('TEST_SECRET', 'raw-secret', { minLength: 32 });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(StartupConfigurationError);
        expect(error.message).not.toContain('raw-secret');
    });
});
