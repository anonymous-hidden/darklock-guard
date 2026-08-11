'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../darklock/utils/database');

const authSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'routes', 'auth.js'),
    'utf8'
);
const databaseSource = fs.readFileSync(
    path.join(__dirname, '..', 'darklock', 'utils', 'database.js'),
    'utf8'
);

describe('passkey ceremony security', () => {
    test('persists ceremonies instead of relying on process-local state', () => {
        expect(databaseSource).toContain('CREATE TABLE IF NOT EXISTS passkey_ceremonies');
        expect(authSource).toContain('await db.createPasskeyCeremony({');
        expect(authSource).toContain('return db.consumePasskeyCeremony({');
        expect(authSource).not.toContain('const passkeyCeremonies = new Map()');
    });

    test('binds the ceremony bearer to an HttpOnly strict cookie', () => {
        const start = authSource.indexOf('function setPasskeyFlowCookie');
        const end = authSource.indexOf('\nfunction clearPasskeyFlowCookie', start);
        const helper = authSource.slice(start, end);

        expect(helper).toContain('httpOnly: true');
        expect(helper).toContain("sameSite: 'strict'");
        expect(helper).toContain("path: PASSKEY_FLOW_PATH");
        expect(helper).toContain("secure: process.env.NODE_ENV === 'production'");
        expect(authSource).toContain('hashPasskeyFlowToken(browserToken)');
        expect(authSource).not.toMatch(/res\.json\([\s\S]{0,300}browserToken/);
    });

    test('binds registration to the authenticated user and session JTI', () => {
        expect(authSource).toContain('sessionJti: auth.decoded.jti');
        expect(authSource).toContain("await consumePasskeyCeremony(req, res, ceremonyId, 'registration', {");
        expect(databaseSource).toContain('AND (? IS NULL OR user_id = ?)');
        expect(databaseSource).toContain('AND (? IS NULL OR session_jti = ?)');
    });

    test('registration requires recent primary auth and rotates the revoked session', () => {
        expect(authSource).toContain('PASSKEY_REGISTRATION_AUTH_MAX_AGE_SECONDS');
        expect(authSource).toContain('if (!hasRecentPrimaryAuthentication(auth.decoded))');
        expect(authSource).toContain('await rotateAuthenticatedSession(req, res, auth.user, auth.decoded)');

        const rotateStart = authSource.indexOf('async function rotateAuthenticatedSession');
        const rotateEnd = authSource.indexOf('// ============================================================================', rotateStart);
        const rotateSource = authSource.slice(rotateStart, rotateEnd);
        expect(rotateSource).toContain('await createSessionRecord(user.id, jti, req)');
        expect(rotateSource).toContain('setAuthCookie(res, req, token)');
    });

    test('does not enumerate accounts through login option responses', () => {
        const start = authSource.indexOf("router.post('/passkeys/login/options'");
        const end = authSource.indexOf("router.post('/passkeys/login/verify'", start);
        const route = authSource.slice(start, end);

        expect(route).toContain('getDecoyCredentialId(identifier)');
        expect(route).not.toContain('No account found');
        expect(route).not.toContain('No passkeys are registered');
        expect(route).not.toContain('No valid passkeys');
        expect(route).not.toContain('res.status(404)');
    });

    test('fails closed when production RP configuration is missing', () => {
        expect(authSource).toContain("throw new Error('PASSKEY_RP_ID is required in production')");
        expect(authSource).toContain("throw new Error('PASSKEY_ORIGIN is required in production')");
        expect(authSource).toContain("parsed.protocol !== 'https:'");
    });

    test('atomic consumption rejects already-used, expired, or incorrectly bound ceremonies', async () => {
        const run = jest.spyOn(db, 'run').mockResolvedValue({ changes: 0 });
        const get = jest.spyOn(db, 'get').mockResolvedValue(null);

        const result = await db.consumePasskeyCeremony({
            id: 'ceremony-id',
            type: 'registration',
            browserTokenHash: 'token-hash',
            userId: 'user-id',
            sessionJti: 'session-jti'
        });

        expect(result).toBeNull();
        expect(get).not.toHaveBeenCalled();
        const [sql, params] = run.mock.calls[0];
        expect(sql).toContain('consumed_at IS NULL');
        expect(sql).toContain('expires_at > ?');
        expect(sql).toContain('browser_token_hash = ?');
        expect(params).toContain('user-id');
        expect(params).toContain('session-jti');
    });

    test('returns a ceremony only after a successful one-row claim', async () => {
        jest.spyOn(db, 'run').mockResolvedValue({ changes: 1 });
        jest.spyOn(db, 'get').mockResolvedValue({
            id: 'ceremony-id',
            expectedOrigin: '["https://darklock.net","https://platform.darklock.net"]'
        });

        const result = await db.consumePasskeyCeremony({
            id: 'ceremony-id',
            type: 'authentication',
            browserTokenHash: 'token-hash'
        });

        expect(result.expectedOrigin).toEqual([
            'https://darklock.net',
            'https://platform.darklock.net'
        ]);
    });
});
