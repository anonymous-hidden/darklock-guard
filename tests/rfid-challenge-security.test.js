'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../darklock/utils/database');
const { PATHS } = require('../file-protection/agent/constants');
const {
    readAndDeleteBaselineApprovalCredential,
    writeBaselineApprovalCredential,
} = require('../file-protection/agent/rfid-challenge-store');
const RfidApprovalService = require('../darklock/services/RfidApprovalService');

const serviceSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'services', 'RfidApprovalService.js'), 'utf8');
const generatorSource = fs.readFileSync(path.join(__dirname, '..', 'file-protection', 'agent', 'baseline-generator.js'), 'utf8');
const requestSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'pico', 'request-baseline-approval.js'), 'utf8');
const firmwareSource = fs.readFileSync(path.join(__dirname, '..', 'hardware', 'pico2w', 'rfid-hub', 'main.py'), 'utf8');

describe('RFID challenge security', () => {
    let temporaryDirectory;
    let originalCredentialPath;

    beforeEach(() => {
        temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'darklock-rfid-'));
        originalCredentialPath = PATHS.baselineApprovalCredential;
        PATHS.baselineApprovalCredential = path.join(temporaryDirectory, 'runtime', 'approval.json');
    });

    afterEach(() => {
        PATHS.baselineApprovalCredential = originalCredentialPath;
        fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    });

    test('baseline bearer is handed off through a one-time private runtime file', () => {
        const credential = {
            challengeId: 'challenge_12345678',
            challengeToken: 'abcdefghijklmnopqrstuvwxyz_ABCDEFGHIJKLMNOPQRSTUVWXYZ-1234567890',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
        };

        writeBaselineApprovalCredential(credential);
        expect(fs.existsSync(PATHS.baselineApprovalCredential)).toBe(true);
        expect(readAndDeleteBaselineApprovalCredential()).toEqual(credential);
        expect(fs.existsSync(PATHS.baselineApprovalCredential)).toBe(false);
        expect(readAndDeleteBaselineApprovalCredential()).toBeNull();
    });

    test('baseline generation consumes the credential before hashing and never logs the bearer', () => {
        expect(generatorSource.indexOf('ensureBaselineApproval')).toBeLessThan(generatorSource.indexOf('generateHashes(files)'));
        expect(requestSource).toContain('writeBaselineApprovalCredential');
        expect(requestSource).not.toMatch(/console\.(?:log|info|warn|error)\([^\n]*challengeToken/);
    });

    test('scan approval is bound to the exact challenge, device, card, and nonce', async () => {
        const service = new RfidApprovalService({ secret: 'test-rfid-hash-secret' });
        service._schemaReady = true;
        jest.spyOn(service, 'expirePendingChallenges').mockResolvedValue();
        jest.spyOn(service, 'updateDeviceStatus').mockResolvedValue();
        jest.spyOn(service, '_logEvent').mockResolvedValue();

        const nonce = 'device-nonce-for-this-exact-operation';
        const cardHash = service.hashUid('DEADBEEF');
        const lookup = jest.spyOn(db, 'get')
            .mockResolvedValueOnce({
                id: 'card-id',
                label: 'Owner card',
                uid_hash: cardHash,
                enabled: 1,
                allowed_purposes_json: JSON.stringify(['admin-login']),
            })
            .mockResolvedValueOnce({
                id: 'challenge-id',
                purpose: 'admin-login',
                admin_user_id: 'admin-id',
                status: 'pending',
                expires_at: new Date(Date.now() + 60_000).toISOString(),
                device_nonce_hash: crypto.createHash('sha256').update(nonce).digest('hex'),
                metadata_json: JSON.stringify({ expectedCardId: 'card-id', expectedDeviceId: 'pico2w-rfid-01' }),
            });
        jest.spyOn(db, 'run').mockResolvedValue({ changes: 1 });

        const result = await service.handleScanEvent({
            deviceId: 'pico2w-rfid-01',
            uid: 'DEADBEEF',
            challengeId: 'challenge-id',
            nonce,
        });

        expect(result.accepted).toBe(true);
        expect(lookup.mock.calls[1][0]).toContain('WHERE id = ?');
        expect(lookup.mock.calls[1][1][0]).toBe('challenge-id');
    });

    test('challenge state is atomic and firmware emits only the armed operation binding', () => {
        expect(serviceSource).toContain('CREATE TRIGGER IF NOT EXISTS trg_rfid_baseline_approved');
        expect(serviceSource).toContain('CREATE TRIGGER IF NOT EXISTS trg_rfid_baseline_consumed');
        expect(serviceSource).toContain('AND EXISTS (');
        expect(serviceSource).not.toContain("SET status = 'superseded'");
        expect(firmwareSource).toContain('self.pending_challenge_id');
        expect(firmwareSource).toContain('"challengeId": challenge_id or ""');
    });
});
