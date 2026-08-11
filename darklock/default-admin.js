/**
 * Darklock Admin - First-Run Admin Bootstrap
 *
 * Creates the initial admin account on first run.
 *
 * Credential sources (in order of precedence):
 *   1. RENDER_ADMIN_EMAIL / RENDER_ADMIN_PASSWORD (or ADMIN_USERNAME / ADMIN_PASSWORD)
 *      - ADMIN_PASSWORD may be plain text (hashed automatically) or a supported password hash
 *   2. A cryptographically random password delivered through a private,
 *      one-time local credential handoff file.
 *
 * No credentials are committed to source control.
 */

const crypto = require('crypto');
const db = require('./utils/database');
const { hashPassword } = require('./services/PasswordHasher');
const {
    getCredentialPath,
    readAndDeleteOneTimeAdminCredential,
    removePendingAdminCredential,
    writeOneTimeAdminCredential,
} = require('./services/OneTimeAdminCredentialStore');

const DEFAULT_ADMIN = {
    email: 'owner@darklock.net',
    username: 'owner',
    role: 'owner'
};

/**
 * Generate a strong random password (URL-safe, ~128 bits of entropy).
 */
function generateRandomPassword() {
    return crypto.randomBytes(24).toString('base64url');
}

/**
 * Generate a new Argon2id hash (for creating new credentials)
 * Run: node -e "require('./default-admin').generateHash('YourNewPassword123!')"
 */
async function generateHash(password) {
    return hashPassword(password);
}

/**
 * Initialize default admin accounts
 * Only creates if no admins exist in database
 * 
 * Checks environment variables first (RENDER_ADMIN_EMAIL, RENDER_ADMIN_PASSWORD)
 * Falls back to hardcoded defaults if not provided
 */
async function initializeDefaultAdmins() {
    try {
        // Check if any admins exist
        const existingAdmins = await db.get('SELECT COUNT(*) as count FROM admins');
        
        if (existingAdmins && existingAdmins.count > 0) {
            console.log('[Default Admin] Admins already exist, skipping default creation');
            return { created: false, message: 'Admins already exist' };
        }

        const now = new Date().toISOString();
        // Check for environment-provided admin credentials
        const envEmail = process.env.RENDER_ADMIN_EMAIL || process.env.ADMIN_USERNAME;
        const envPassword = process.env.RENDER_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD;

        let primaryEmail = DEFAULT_ADMIN.email;
        let primaryHash;
        let generatedPassword = null;

        if (envEmail && envPassword) {
            primaryEmail = envEmail;
            if (envPassword.startsWith('$argon2') || envPassword.startsWith('$2')) {
                primaryHash = envPassword;
                console.log('[Default Admin] Using environment-provided admin hash');
            } else {
                // Plain text password - hash it
                primaryHash = await hashPassword(envPassword);
                console.log('[Default Admin] Hashing environment-provided password');
            }
        } else {
            // No env credentials: generate a one-time random password.
            generatedPassword = generateRandomPassword();
            primaryHash = await hashPassword(generatedPassword);
            writeOneTimeAdminCredential({
                purpose: 'initial-admin-bootstrap',
                email: primaryEmail,
                password: generatedPassword,
            });
        }

        // Create primary admin
        const primaryId = crypto.randomUUID();
        try {
            await db.run(`
                INSERT INTO admins (id, email, username, password_hash, role, created_at, updated_at, active)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1)
            `, [
                primaryId,
                primaryEmail,
                DEFAULT_ADMIN.username || null,
                primaryHash,
                DEFAULT_ADMIN.role,
                now,
                now
            ]);
        } catch (error) {
            if (generatedPassword) removePendingAdminCredential();
            throw error;
        }
        console.log('[Default Admin] Created the initial owner account');

        if (generatedPassword) {
            generatedPassword = null;
            console.log(`[Default Admin] One-time credential pending at protected path: ${getCredentialPath()}`);
            console.log('[Default Admin] Retrieve it locally with: node darklock/default-admin.js credential');
        } else if (envPassword && !envPassword.startsWith('$2') && !envPassword.startsWith('$argon2')) {
            console.log('[Default Admin] Environment password was provided in plain text and has been hashed.');
            console.log('[Default Admin] Consider using a pre-hashed password in environment variables.');
        }

        return { created: true, adminCount: 1, credentialPending: !envPassword };
    } catch (err) {
        // If tables don't exist yet, that's OK - they'll be created later
        if (err.message.includes('no such table')) {
            console.log('[Default Admin] Tables not ready yet, will retry on next startup');
            return { created: false, message: 'Tables not ready' };
        }
        console.error('[Default Admin] Error:', err.message);
        throw err;
    }
}

/**
 * Reset an admin's password to a fresh random one (emergency recovery).
 * The credential is delivered through the protected one-time handoff.
 */
async function resetToDefault(email) {
    const newPassword = generateRandomPassword();
    const newHash = await hashPassword(newPassword);
    writeOneTimeAdminCredential({
        purpose: 'admin-password-recovery',
        email,
        password: newPassword,
    });

    try {
        const result = await db.run(`
            UPDATE admins
            SET password_hash = ?, auth_epoch = auth_epoch + 1, updated_at = ?
            WHERE email = ?
        `, [newHash, new Date().toISOString(), email]);
        if (result.changes !== 1) throw new Error('Admin account not found');
    } catch (error) {
        removePendingAdminCredential();
        throw error;
    }

    console.log(`[Default Admin] Password reset completed; one-time credential pending at: ${getCredentialPath()}`);
    return { updated: true, credentialPending: true };
}

module.exports = {
    DEFAULT_ADMIN,
    generateHash,
    initializeDefaultAdmins,
    resetToDefault
};

// If run directly: node default-admin.js [command]
if (require.main === module) {
    const command = process.argv[2];
    
    (async () => {
        await db.initialize();
        
        if (command === 'create') {
            await initializeDefaultAdmins();
        } else if (command === 'hash') {
            const password = process.argv[3];
            if (!password) {
                console.log('Usage: node default-admin.js hash <password>');
                process.exit(1);
            }
            console.log(await generateHash(password));
        } else if (command === 'reset') {
            const email = process.argv[3] || DEFAULT_ADMIN.email;
            await resetToDefault(email);
        } else if (command === 'credential') {
            if (!process.stdin.isTTY || !process.stdout.isTTY) {
                throw new Error('Credential retrieval requires an interactive local terminal');
            }
            const credential = readAndDeleteOneTimeAdminCredential();
            if (!credential) throw new Error('No pending admin credential');
            process.stdout.write(`Account: ${credential.email}\nPassword: ${credential.password}\n`);
        } else {
            console.log('Darklock Default Admin Utility');
            console.log('==============================');
            console.log('Commands:');
            console.log('  create        - Create the first-run admin account');
            console.log('  hash <pwd>    - Generate an Argon2id hash for a password');
            console.log('  reset [email] - Reset an admin password to a fresh random one');
            console.log('  credential    - Retrieve and delete a pending one-time credential');
        }
        
        process.exit(0);
    })().catch(err => {
        console.error('Error:', err);
        process.exit(1);
    });
}
