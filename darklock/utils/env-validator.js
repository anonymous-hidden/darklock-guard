'use strict';

const {
    assertRequiredValue,
    assertStartupConfig
} = require('../../src/config/StartupConfigValidator');

function requireEnv(name, minLength = 64) {
    return assertRequiredValue(name, process.env[name], { minLength, secret: true });
}

function requireDifferentSecrets(secret1Name, secret1Value, secret2Name, secret2Value) {
    if (secret1Value === secret2Value) {
        const error = new Error(`${secret2Name} must differ from ${secret1Name}`);
        error.code = 'STARTUP_CONFIG_SECRET_REUSE';
        throw error;
    }
}

let jwtSecret = null;
let adminJwtSecret = null;

function getJwtSecret() {
    if (!jwtSecret) jwtSecret = requireEnv('JWT_SECRET', 64);
    return jwtSecret;
}

function getAdminJwtSecret() {
    if (!adminJwtSecret) {
        adminJwtSecret = requireEnv('ADMIN_JWT_SECRET', 64);
        requireDifferentSecrets('JWT_SECRET', getJwtSecret(), 'ADMIN_JWT_SECRET', adminJwtSecret);
    }
    return adminJwtSecret;
}

function validateAllSecrets() {
    assertStartupConfig(process.env, { profile: 'platform' });
    return { jwtSecret: getJwtSecret(), adminJwtSecret: getAdminJwtSecret() };
}

module.exports = {
    getAdminJwtSecret,
    getJwtSecret,
    requireDifferentSecrets,
    requireEnv,
    validateAllSecrets
};
