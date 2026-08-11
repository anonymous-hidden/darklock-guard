'use strict';

const crypto = require('crypto');
const { validateStartupConfig } = require('../config/StartupConfigValidator');

class EnvValidator {
    constructor(env = process.env) {
        this.env = env;
        this.errors = [];
        this.warnings = [];
    }

    validate() {
        const result = validateStartupConfig(this.env, { profile: 'bot' });
        this.errors = result.errors.map(item => `${item.name} ${item.reason}`);
        this.warnings = [];

        const optionalIntegrations = [
            ['OPENAI_API_KEY', 'AI responses'],
            ['VIRUSTOTAL_API_KEY', 'VirusTotal link scanning'],
            ['URLVOID_API_KEY', 'URLVoid reputation checks'],
            ['SAFE_BROWSING_API_KEY', 'Google Safe Browsing checks']
        ];
        for (const [key, feature] of optionalIntegrations) {
            if (!this.env[key]) this.warnings.push(`${key} is not configured; ${feature} will remain disabled`);
        }
        if (!this.env.AUDIT_ENCRYPTION_KEY) {
            this.warnings.push('AUDIT_ENCRYPTION_KEY is not configured; encrypted forensic payload storage is disabled');
        }

        const dbPath = this.env.DB_PATH || './data/';
        const dbName = this.env.DB_NAME || 'security_bot.db';
        if (dbPath.includes('..') || dbName.includes('..')) this.errors.push('Database path contains traversal segments');

        const port = this.env.PORT || this.env.WEB_PORT;
        if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
            this.errors.push('PORT must be an integer between 1 and 65535');
        }

        return { isValid: this.errors.length === 0, errors: [...this.errors], warnings: [...this.warnings] };
    }

    sanitize() {
        for (const name of [
            'DISCORD_TOKEN', 'BOT_TOKEN', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET',
            'JWT_SECRET', 'ADMIN_JWT_SECRET', 'INTERNAL_API_KEY', 'OAUTH_STATE_SECRET',
            'ADMIN_PASSWORD'
        ]) {
            if (typeof this.env[name] === 'string') this.env[name] = this.env[name].trim();
        }
    }

    static generateSecret(length = 32) {
        return crypto.randomBytes(length).toString('base64url');
    }

    printReport() {
        if (this.errors.length) {
            console.error('[Startup] Configuration errors:');
            for (const error of this.errors) console.error(`  - ${error}`);
        }
        if (this.warnings.length) {
            console.warn('[Startup] Optional configuration warnings:');
            for (const warning of this.warnings) console.warn(`  - ${warning}`);
        }
        if (!this.errors.length) console.log('[Startup] Required security configuration validated.');
        return this.errors.length === 0;
    }
}

module.exports = EnvValidator;
