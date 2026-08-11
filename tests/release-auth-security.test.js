'use strict';

const { generateKeyPairSync } = require('node:crypto');
const jwt = require('jsonwebtoken');
const {
    createReleasePublisherAuth,
    GITHUB_ISSUER,
    OIDC_AUDIENCE,
} = require('../darklock/admin-v4/release-auth');

const nowMs = Date.parse('2026-07-15T12:00:00.000Z');
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = keys.publicKey.export({ format: 'jwk' });
publicJwk.kid = 'github-test-key';
publicJwk.use = 'sig';
publicJwk.alg = 'RS256';

const env = {
    RIDGELINE_RELEASE_GITHUB_REPOSITORY: 'darklock/ridgeline',
    RIDGELINE_RELEASE_GITHUB_WORKFLOW: 'release-ridgeline.yml',
    RIDGELINE_RELEASE_GITHUB_ENVIRONMENT: 'ridgeline-production',
    RIDGELINE_RELEASE_GITHUB_REFS: 'refs/heads/main,refs/tags/ridgeline-*',
};

const fetchImpl = async () => ({ ok: true, json: async () => ({ keys: [publicJwk] }) });

function claims(overrides = {}) {
    const ref = overrides.ref || 'refs/heads/main';
    return {
        iss: GITHUB_ISSUER,
        aud: OIDC_AUDIENCE,
        iat: Math.floor(nowMs / 1000) - 30,
        nbf: Math.floor(nowMs / 1000) - 30,
        exp: Math.floor(nowMs / 1000) + 300,
        repository: 'darklock/ridgeline',
        environment: 'ridgeline-production',
        ref,
        workflow_ref: `darklock/ridgeline/.github/workflows/release-ridgeline.yml@${ref}`,
        run_id: '12345',
        jti: 'authorization-12345',
        ...overrides,
    };
}

function token(payload = claims(), key = keys.privateKey) {
    return jwt.sign(payload, key, { algorithm: 'RS256', keyid: 'github-test-key' });
}

describe('Ridgeline release publisher authorization', () => {
    test('accepts a short-lived, correctly scoped GitHub OIDC identity', async () => {
        const auth = createReleasePublisherAuth({ env, fetchImpl, now: () => nowMs });
        await expect(auth.authenticate(token())).resolves.toMatchObject({
            method: 'github-oidc',
            repository: 'darklock/ridgeline',
            authorizationId: 'authorization-12345',
        });
    });

    test.each([
        ['repository', claims({ repository: 'darklock/other' })],
        ['environment', claims({ environment: 'development' })],
        ['ref', claims({
            ref: 'refs/heads/feature',
            workflow_ref: 'darklock/ridgeline/.github/workflows/release-ridgeline.yml@refs/heads/feature',
        })],
        ['workflow', claims({
            workflow_ref: 'darklock/ridgeline/.github/workflows/other.yml@refs/heads/main',
        })],
        ['audience', claims({ aud: 'other-audience' })],
        ['issuer', claims({ iss: 'https://example.invalid' })],
        ['expiry', claims({ exp: Math.floor(nowMs / 1000) - 60 })],
    ])('rejects OIDC scope mismatch: %s', async (_name, payload) => {
        const auth = createReleasePublisherAuth({ env, fetchImpl, now: () => nowMs });
        await expect(auth.authenticate(token(payload))).rejects.toBeTruthy();
    });

    test('accepts only an identified, unexpired fallback token', async () => {
        const fallbackEnv = {
            RIDGELINE_RELEASE_PUBLISH_TOKEN: 'test-token-value',
            RIDGELINE_RELEASE_PUBLISH_TOKEN_ID: 'temporary-token-1',
            RIDGELINE_RELEASE_PUBLISH_TOKEN_EXPIRES_AT: '2026-07-16T12:00:00.000Z',
        };
        const auth = createReleasePublisherAuth({ env: fallbackEnv, now: () => nowMs });

        await expect(auth.authenticate('test-token-value')).resolves.toMatchObject({
            method: 'scoped-token',
            authorizationId: 'temporary-token-1',
        });
        await expect(auth.authenticate('wrong-token')).rejects.toBeTruthy();

        const expired = createReleasePublisherAuth({
            env: {
                ...fallbackEnv,
                RIDGELINE_RELEASE_PUBLISH_TOKEN_EXPIRES_AT: '2026-07-15T11:59:59.000Z',
            },
            now: () => nowMs,
        });
        await expect(expired.authenticate('test-token-value')).rejects.toBeTruthy();
    });
});
