'use strict';

const fs = require('fs');
const path = require('path');

const authSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'routes', 'admin-auth.js'), 'utf8');
const serviceSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'services', 'RfidApprovalService.js'), 'utf8');
const signinSource = fs.readFileSync(path.join(__dirname, '..', 'darklock', 'public', 'js', 'signin.js'), 'utf8');
const db = require('../darklock/utils/database');
const RfidApprovalService = require('../darklock/services/RfidApprovalService');

describe('admin hardware authentication', () => {
    test('legacy RFID-only route is retired without an owner fallback', () => {
        expect(authSource).toContain("router.post('/signin/rfid', signinLimiter");
        expect(authSource).toContain("status(410)");
        expect(authSource).not.toContain('scanAdmin()');
        expect(authSource).not.toMatch(/admins\.find\([^\n]+role\s*===\s*['"]owner['"]/);
    });

    test('hardware challenge starts only after password verification and account binding', () => {
        const begin = authSource.slice(
            authSource.indexOf("router.post('/signin/rfid/begin'"),
            authSource.indexOf("router.post('/signin/rfid/complete'")
        );
        expect(begin).toContain('verifyAdminCredentials');
        expect(begin).toContain('admin.rfid_card_name');
        expect(begin).toContain('startAdminRfidChallenge(admin, req, res)');
        expect(authSource).toContain('adminUserId: admin.id');
        expect(authSource).toContain('expectedCardId: enrolledCard.id');
    });

    test('admin passwords use Argon2id and migrate legacy bcrypt hashes', () => {
        expect(authSource).toContain("require('../services/PasswordHasher')");
        expect(authSource).toContain('await hashPassword(password)');
        expect(authSource).toContain('passwordVerification.needsRehash');
        expect(authSource).not.toContain('await bcrypt.hash(');
        expect(authSource).not.toContain('await bcrypt.compare(');
    });

    test('completion consumes once and matches the approving card to the account', () => {
        const complete = authSource.slice(authSource.indexOf("router.post('/signin/rfid/complete'"));
        expect(complete).toContain('consumeAdminLoginChallenge');
        expect(complete).toContain('status.approvedCardLabel');
        expect(complete).toContain('safeStringEqual(admin.rfid_card_name');
        expect(complete.indexOf('safeStringEqual(admin.rfid_card_name')).toBeLessThan(
            complete.indexOf('consumeAdminLoginChallenge')
        );
    });

    test('browser receives only a challenge id while the bearer stays HttpOnly', () => {
        expect(authSource).toContain("'__Secure-darklock_admin_rfid'");
        expect(authSource).toContain("'darklock_admin_rfid'");
        expect(authSource).toContain('rfidFlowCookieName()');
        expect(authSource).toContain('httpOnly: true');
        expect(authSource).toContain("path: '/signin/rfid'");

        const begin = authSource.slice(
            authSource.indexOf("router.post('/signin/rfid/begin'"),
            authSource.indexOf("router.post('/signin/rfid/status'")
        );
        expect(begin).not.toContain('challengeToken: challenge.challengeToken');
        expect(signinSource).not.toContain('pendingChallenge.challengeToken');
        expect(signinSource).toContain("fetch('/signin/rfid/complete'");
    });

    test('password login starts the enrolled hardware factor instead of bypassing it', () => {
        const passwordSignin = authSource.slice(
            authSource.indexOf("router.post('/signin', signinLimiter"),
            authSource.indexOf("router.post('/signout'")
        );
        expect(passwordSignin).toContain('if (admin.rfid_card_name)');
        expect(passwordSignin).toContain('startAdminRfidChallenge(admin, req, res)');
        expect(passwordSignin).toContain('rfidRequired: true');
    });

    test('challenge bearer tokens are hashed and compared in constant time', () => {
        expect(serviceSource).toContain('challenge_token_hash');
        expect(serviceSource).toContain("challenge_token, challenge_token_hash");
        expect(serviceSource).toContain("'deprecated'");
        expect(serviceSource).toContain('crypto.timingSafeEqual');
        expect(serviceSource).not.toMatch(/\[id,\s*String\(purpose\),\s*adminUserId,\s*challengeToken,/);
    });

    test('challenge approval and consumption are atomic', () => {
        expect(serviceSource).toContain("status = 'consumed'");
        expect(serviceSource).toContain('result.changes !== 1');
        expect(serviceSource).toContain('approvalResult.changes !== 1');
        expect(serviceSource).toContain('approved_card_id = ?');
    });

    test('challenge TTL is bounded and unsupported purposes fail closed', async () => {
        expect(new RfidApprovalService({ ttlSeconds: -100 }).ttlSeconds).toBe(15);
        expect(new RfidApprovalService({ ttlSeconds: 999999 }).ttlSeconds).toBe(300);

        const service = new RfidApprovalService({ ttlSeconds: 60 });
        service._schemaReady = true;
        jest.spyOn(service, 'expirePendingChallenges').mockResolvedValue();
        await expect(service.createChallenge({ purpose: 'arbitrary-admin-action' }))
            .rejects.toThrow('Unsupported RFID challenge purpose');
    });

    test('status requires the bearer token before reading a challenge', async () => {
        const service = new RfidApprovalService();
        service._schemaReady = true;
        jest.spyOn(service, 'expirePendingChallenges').mockResolvedValue();
        const lookup = jest.spyOn(db, 'get').mockResolvedValue(null);

        await expect(service.getChallengeStatus({ challengeId: 'challenge-id' })).resolves.toBeNull();
        expect(lookup).not.toHaveBeenCalled();
    });

    test('approved challenges expire and cannot be consumed after their deadline', async () => {
        const service = new RfidApprovalService();
        service._schemaReady = true;
        const run = jest.spyOn(db, 'run').mockResolvedValue({ changes: 1 });
        await service.expirePendingChallenges();
        expect(run.mock.calls[0][0]).toContain("status IN ('pending', 'approved')");
        expect(run.mock.calls[0][0]).toContain('consumed_at IS NULL');

        jest.spyOn(service, 'getChallengeStatus').mockResolvedValue({
            id: 'challenge-id',
            purpose: 'admin-login',
            status: 'approved'
        });
        run.mockClear();
        run.mockResolvedValue({ changes: 0 });
        await expect(service.consumeAdminLoginChallenge({
            challengeId: 'challenge-id',
            challengeToken: 'expired-token'
        })).resolves.toBeNull();
        expect(run.mock.calls[0][0]).toContain('expires_at > ?');
        expect(run.mock.calls[0][0]).toContain('challenge_token_hash = ?');
    });

    test('baseline approval claim is conditional and single use', async () => {
        const service = new RfidApprovalService();
        service._schemaReady = true;
        jest.spyOn(service, 'getChallengeStatus').mockResolvedValue({
            id: 'challenge-id',
            purpose: 'baseline-generation',
            status: 'approved',
            approvedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString()
        });
        const run = jest.spyOn(db, 'run')
            .mockResolvedValueOnce({ changes: 1 })
            .mockResolvedValueOnce({ changes: 0 });

        await expect(service.consumeBaselineApproval({
            challengeId: 'challenge-id',
            challengeToken: 'valid-one-time-token-that-is-long-enough'
        })).resolves.toMatchObject({ challengeId: 'challenge-id' });
        await expect(service.consumeBaselineApproval({
            challengeId: 'challenge-id',
            challengeToken: 'valid-one-time-token-that-is-long-enough'
        })).resolves.toBeNull();
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[0][0]).toContain('consumed_at IS NULL');
        expect(run.mock.calls[0][0]).toContain('expires_at > ?');
        expect(run.mock.calls[0][0]).toContain('EXISTS');
    });
});
