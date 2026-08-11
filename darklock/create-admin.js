#!/usr/bin/env node
/**
 * Darklock Admin CLI - Create Admin Account
 *
 * Usage:
 *   node create-admin.js <email> [role]
 *
 * The password is read without terminal echo. Non-interactive automation may
 * provide ADMIN_CREATE_PASSWORD; it is removed from this process immediately.
 */

const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const db = require('./utils/database');
const { createAdmin, initializeAdminTables, PASSWORD_HASH_ALGORITHM } = require('./routes/admin-auth');

const VALID_ROLES = Object.freeze([
    'owner',
    'coowner',
    'admin',
    'mod',
    'helper',
    'bug_tester',
    'pr'
]);

function readHiddenSecret(promptText) {
    if (!process.stdin.isTTY || !process.stdout.isTTY || typeof process.stdin.setRawMode !== 'function') {
        return Promise.reject(new Error(
            'A secure interactive terminal is required. For automation, set ADMIN_CREATE_PASSWORD.'
        ));
    }

    return new Promise((resolve, reject) => {
        let secret = '';
        const wasRaw = Boolean(process.stdin.isRaw);

        const cleanup = () => {
            process.stdin.off('data', onData);
            process.stdin.setRawMode(wasRaw);
            process.stdin.pause();
        };

        const finish = () => {
            cleanup();
            process.stdout.write('\n');
            resolve(secret);
        };

        const cancel = () => {
            cleanup();
            process.stdout.write('\n');
            reject(new Error('Password entry cancelled'));
        };

        const onData = (chunk) => {
            for (const character of chunk.toString('utf8')) {
                if (character === '\u0003') {
                    cancel();
                    return;
                }

                if (character === '\r' || character === '\n') {
                    finish();
                    return;
                }

                if (character === '\u007f' || character === '\b') {
                    secret = secret.slice(0, -1);
                    continue;
                }

                if (character >= ' ' && secret.length < 1024) {
                    secret += character;
                }
            }
        };

        process.stdout.write(promptText);
        process.stdin.setEncoding('utf8');
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', onData);
    });
}

async function readAdminPassword() {
    const injectedPassword = process.env.ADMIN_CREATE_PASSWORD;
    delete process.env.ADMIN_CREATE_PASSWORD;

    if (injectedPassword !== undefined) {
        return injectedPassword;
    }

    const password = await readHiddenSecret('Password: ');
    const confirmation = await readHiddenSecret('Confirm password: ');

    if (password !== confirmation) {
        throw new Error('Passwords do not match');
    }

    return password;
}

function printHelp() {
    console.log(`
Darklock Admin CLI - Create Admin Account

Usage:
  node create-admin.js <email> [role]

Arguments:
  email  - Admin email address (required)
  role   - owner|coowner|admin|mod|helper|bug_tester|pr (default: admin)

Security:
  - Password is entered through a hidden prompt
  - Non-interactive use may set ADMIN_CREATE_PASSWORD
  - Password is hashed with ${PASSWORD_HASH_ALGORITHM}
`);
}

async function main() {
    const args = process.argv.slice(2);

    if (args.includes('--help') || args.includes('-h')) {
        printHelp();
        return;
    }

    const [email, role = 'admin', ...unexpected] = args;

    if (!email || unexpected.length > 0) {
        throw new Error('Usage: node create-admin.js <email> [role]');
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        throw new Error('Invalid email format');
    }

    if (!VALID_ROLES.includes(role)) {
        throw new Error(`Role must be one of: ${VALID_ROLES.join(', ')}`);
    }

    const password = await readAdminPassword();
    if (typeof password !== 'string' || password.length < 12 || password.length > 1024) {
        throw new Error('Password must be between 12 and 1024 characters');
    }

    await db.initialize();
    await initializeAdminTables();

    const admin = await createAdmin(email, password, role);
    console.log(`Admin account created successfully (role: ${admin.role}, id: ${admin.id}).`);
}

if (require.main === module) {
    main().catch((error) => {
        const message = error?.message?.includes('UNIQUE constraint failed') ||
            error?.message?.includes('already exists')
            ? 'An admin with this email already exists'
            : error?.message || 'Admin account creation failed';
        console.error(`Error: ${message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    VALID_ROLES,
    readHiddenSecret,
    readAdminPassword,
    main
};
