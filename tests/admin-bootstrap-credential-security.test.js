'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'darklock-admin-credential-'));
process.env.DARKLOCK_RUNTIME_DIR = tempDir;

const store = require('../darklock/services/OneTimeAdminCredentialStore');

const bootstrapSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'default-admin.js'),
    'utf8'
);
const createAdminCliSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'create-admin.js'),
    'utf8'
);
const adminAuthSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'routes', 'admin-auth.js'),
    'utf8'
);

describe('one-time admin credential handoff', () => {
    afterEach(() => {
        store.removePendingAdminCredential();
    });

    afterAll(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
        delete process.env.DARKLOCK_RUNTIME_DIR;
    });

    test('writes a private credential and consumes it exactly once', () => {
        const password = crypto.randomBytes(24).toString('base64url');
        const credentialPath = store.writeOneTimeAdminCredential({
            purpose: 'initial-admin-bootstrap',
            email: 'owner@example.invalid',
            password,
        });

        expect(fs.existsSync(credentialPath)).toBe(true);
        if (process.platform !== 'win32') {
            expect(fs.statSync(credentialPath).mode & 0o077).toBe(0);
        }

        expect(store.readAndDeleteOneTimeAdminCredential()).toMatchObject({
            purpose: 'initial-admin-bootstrap',
            email: 'owner@example.invalid',
            password,
        });
        expect(fs.existsSync(credentialPath)).toBe(false);
        expect(store.readAndDeleteOneTimeAdminCredential()).toBeNull();
    });

    test('never overwrites a pending credential', () => {
        const first = {
            purpose: 'initial-admin-bootstrap',
            email: 'owner@example.invalid',
            password: crypto.randomBytes(24).toString('base64url'),
        };
        store.writeOneTimeAdminCredential(first);

        expect(() => store.writeOneTimeAdminCredential({
            ...first,
            purpose: 'admin-password-recovery',
            password: crypto.randomBytes(24).toString('base64url'),
        })).toThrow(/pending admin credential/i);
        expect(store.readAndDeleteOneTimeAdminCredential()).toMatchObject(first);
    });

    test('startup and reset paths do not print account identifiers or generated passwords', () => {
        const initializeStart = bootstrapSource.indexOf('async function initializeDefaultAdmins');
        const initializeEnd = bootstrapSource.indexOf('async function resetToDefault', initializeStart);
        const initializeSource = bootstrapSource.slice(initializeStart, initializeEnd);
        const resetEnd = bootstrapSource.indexOf('module.exports', initializeEnd);
        const resetSource = bootstrapSource.slice(initializeEnd, resetEnd);

        expect(initializeSource).not.toMatch(/console\.(?:log|warn|error)\([^\n]*(?:primaryEmail|generatedPassword)/);
        expect(resetSource).not.toMatch(/console\.(?:log|warn|error)\([^\n]*(?:email|newPassword)/);
        expect(initializeSource).toContain('writeOneTimeAdminCredential({');
        expect(resetSource).toContain('writeOneTimeAdminCredential({');
        expect(bootstrapSource).toContain('Credential retrieval requires an interactive local terminal');
    });

    test('manual admin creation never accepts a password through command arguments', () => {
        expect(createAdminCliSource).toContain('function readHiddenSecret(promptText)');
        expect(createAdminCliSource).toContain("process.stdin.setRawMode(true)");
        expect(createAdminCliSource).toContain('delete process.env.ADMIN_CREATE_PASSWORD');
        expect(createAdminCliSource).toContain("const [email, role = 'admin', ...unexpected] = args");
        expect(createAdminCliSource).toContain('node create-admin.js <email> [role]');
        expect(createAdminCliSource).not.toContain('<email> <password>');
        expect(createAdminCliSource).not.toMatch(/const \[email,\s*password/);
    });

    test('canonical admin creation preserves a single owner invariant without logging email', () => {
        const createStart = adminAuthSource.indexOf('async function createAdmin');
        const createEnd = adminAuthSource.indexOf('async function getAdminByEmail', createStart);
        const createSource = adminAuthSource.slice(createStart, createEnd);

        expect(createSource).toContain("SELECT id FROM admins WHERE role = 'owner' LIMIT 1");
        expect(createSource).toContain('The owner role already exists');
        expect(createSource).not.toMatch(/console\.(?:log|warn|error)\([^\n]*email/);
    });

    test('obsolete admin bootstrap is quarantined and documented', () => {
        const repositoryRoot = path.join(__dirname, '..');
        const activePath = path.join(repositoryRoot, 'scripts', 'admin', 'create-render-admin.js');
        const quarantinedPath = path.join(
            repositoryRoot,
            '_quarantine',
            'scripts',
            'admin',
            'create-render-admin.js'
        );
        const removedDocumentation = fs.readFileSync(
            path.join(repositoryRoot, 'docs', 'REMOVED.md'),
            'utf8'
        );

        expect(fs.existsSync(activePath)).toBe(false);
        expect(fs.existsSync(quarantinedPath)).toBe(true);
        expect(removedDocumentation).toContain('scripts/admin/create-render-admin.js');
    });
});
