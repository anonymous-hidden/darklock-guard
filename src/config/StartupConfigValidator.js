'use strict';

const PLACEHOLDER_PATTERNS = Object.freeze([
    /change[-_ ]?(?:me|this)/i,
    /your[-_ ]/i,
    /replace[-_ ]?(?:me|this|with)/i,
    /placeholder/i,
    /example/i,
    /secret123/i,
    /^password$/i,
    /^admin$/i,
    /^12345678$/
]);

const PROFILES = Object.freeze({
    bot: Object.freeze([
        Object.freeze({ name: 'DISCORD_TOKEN', minLength: 50, secret: true }),
        Object.freeze({ name: 'DISCORD_CLIENT_ID', pattern: /^\d{17,20}$/, format: 'must be a 17-20 digit Discord application ID' }),
        Object.freeze({ name: 'JWT_SECRET', minLength: 32, secret: true }),
        Object.freeze({ name: 'INTERNAL_API_KEY', minLength: 32, secret: true }),
        Object.freeze({ name: 'OAUTH_STATE_SECRET', minLength: 32, secret: true }),
        Object.freeze({ name: 'ADMIN_PASSWORD', minLength: 12, secret: true })
    ]),
    platform: Object.freeze([
        Object.freeze({ name: 'JWT_SECRET', minLength: 64, secret: true }),
        Object.freeze({ name: 'ADMIN_JWT_SECRET', minLength: 64, secret: true })
    ])
});

class StartupConfigurationError extends Error {
    constructor(profile, errors) {
        super(`Invalid ${profile} startup configuration: ${errors.map(item => `${item.name} ${item.reason}`).join('; ')}`);
        this.name = 'StartupConfigurationError';
        this.code = 'STARTUP_CONFIG_INVALID';
        this.profile = profile;
        this.errors = errors.map(item => Object.freeze({ ...item }));
    }
}

function validateRequirement(env, requirement) {
    const raw = env?.[requirement.name];
    if (typeof raw !== 'string' || raw.trim() === '') {
        return { name: requirement.name, reason: 'is required' };
    }
    const value = raw.trim();
    if (requirement.minLength && value.length < requirement.minLength) {
        return { name: requirement.name, reason: `must be at least ${requirement.minLength} characters` };
    }
    if (requirement.pattern && !requirement.pattern.test(value)) {
        return { name: requirement.name, reason: requirement.format || 'has an invalid format' };
    }
    if (requirement.secret) {
        if (PLACEHOLDER_PATTERNS.some(pattern => pattern.test(value))) {
            return { name: requirement.name, reason: 'contains a placeholder or weak value' };
        }
        if (new Set(value).size < 10) {
            return { name: requirement.name, reason: 'does not contain enough distinct characters' };
        }
    }
    return null;
}

function validateOptionalStripeConfiguration(env, errors) {
    const values = [env?.STRIPE_PUBLISHABLE_KEY, env?.STRIPE_SECRET_KEY, env?.STRIPE_WEBHOOK_SECRET];
    if (!values.some(value => typeof value === 'string' && value.trim())) return;

    const required = [
        { name: 'STRIPE_PUBLISHABLE_KEY', pattern: /^pk_(?:test|live)_[A-Za-z0-9]+$/, format: 'has an invalid Stripe publishable-key format' },
        { name: 'STRIPE_SECRET_KEY', minLength: 20, pattern: /^sk_(?:test|live)_[A-Za-z0-9]+$/, format: 'has an invalid Stripe secret-key format', secret: true },
        { name: 'STRIPE_WEBHOOK_SECRET', minLength: 20, pattern: /^whsec_[A-Za-z0-9]+$/, format: 'has an invalid Stripe webhook-secret format', secret: true }
    ];
    for (const requirement of required) {
        const error = validateRequirement(env, requirement);
        if (error) errors.push(error);
    }
}

function validateStartupConfig(env = process.env, options = {}) {
    const profile = String(options.profile || 'bot').toLowerCase();
    const requirements = PROFILES[profile];
    if (!requirements) {
        throw new StartupConfigurationError(profile, [{ name: 'profile', reason: 'is not recognized' }]);
    }

    const errors = requirements.map(requirement => validateRequirement(env, requirement)).filter(Boolean);
    if (profile === 'platform') {
        const jwtSecret = String(env?.JWT_SECRET || '').trim();
        const adminSecret = String(env?.ADMIN_JWT_SECRET || '').trim();
        if (jwtSecret && adminSecret && jwtSecret === adminSecret) {
            errors.push({ name: 'ADMIN_JWT_SECRET', reason: 'must differ from JWT_SECRET' });
        }
    }
    validateOptionalStripeConfiguration(env, errors);

    const result = Object.freeze({
        profile,
        valid: errors.length === 0,
        errors: Object.freeze(errors.map(item => Object.freeze({ ...item })))
    });
    if (!result.valid && options.throwOnError) throw new StartupConfigurationError(profile, result.errors);
    return result;
}

function assertStartupConfig(env = process.env, options = {}) {
    return validateStartupConfig(env, { ...options, throwOnError: true });
}

function assertRequiredValue(name, value, options = {}) {
    const requirement = {
        name,
        minLength: options.minLength,
        pattern: options.pattern,
        format: options.format,
        secret: options.secret !== false
    };
    const error = validateRequirement({ [name]: value }, requirement);
    if (error) throw new StartupConfigurationError('value', [error]);
    return String(value).trim();
}

module.exports = {
    PLACEHOLDER_PATTERNS,
    PROFILES,
    StartupConfigurationError,
    assertRequiredValue,
    assertStartupConfig,
    validateStartupConfig
};
