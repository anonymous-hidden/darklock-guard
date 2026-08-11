'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const GITHUB_ISSUER = 'https://token.actions.githubusercontent.com';
const GITHUB_JWKS_URL = 'https://token.actions.githubusercontent.com/.well-known/jwks';
const OIDC_AUDIENCE = 'ridgeline-release-publisher';
const JWKS_CACHE_MS = 10 * 60 * 1000;

class ReleaseAuthError extends Error {
  constructor(status, code) {
    super(code);
    this.name = 'ReleaseAuthError';
    this.status = status;
    this.code = code;
  }
}

function matchesAllowedRef(ref, patterns) {
  return patterns.some(pattern => pattern.endsWith('*') ? ref.startsWith(pattern.slice(0, -1)) : ref === pattern);
}

function createReleasePublisherAuth({ env = process.env, fetchImpl = global.fetch, now = Date.now } = {}) {
  let jwksCache = { expiresAt: 0, keys: [] };

  async function getGitHubKey(kid) {
    if (!kid) throw new ReleaseAuthError(401, 'oidc_missing_key_id');
    if (jwksCache.expiresAt <= now()) {
      const response = await fetchImpl(GITHUB_JWKS_URL, {
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new ReleaseAuthError(503, 'oidc_jwks_unavailable');
      const body = await response.json();
      if (!Array.isArray(body?.keys)) throw new ReleaseAuthError(503, 'oidc_jwks_invalid');
      jwksCache = { expiresAt: now() + JWKS_CACHE_MS, keys: body.keys };
    }
    const jwk = jwksCache.keys.find(candidate => candidate.kid === kid && candidate.kty === 'RSA');
    if (!jwk) throw new ReleaseAuthError(401, 'oidc_unknown_key');
    return crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' });
  }

  async function authenticateOidc(token) {
    const repository = env.RIDGELINE_RELEASE_GITHUB_REPOSITORY || '';
    const workflow = env.RIDGELINE_RELEASE_GITHUB_WORKFLOW || 'release-ridgeline.yml';
    const environment = env.RIDGELINE_RELEASE_GITHUB_ENVIRONMENT || 'ridgeline-production';
    const allowedRefs = String(env.RIDGELINE_RELEASE_GITHUB_REFS || '').split(',').map(value => value.trim()).filter(Boolean);
    if (!repository || allowedRefs.length === 0) throw new ReleaseAuthError(503, 'oidc_not_configured');

    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || decoded.header?.alg !== 'RS256' || typeof decoded.header?.kid !== 'string') {
      throw new ReleaseAuthError(401, 'oidc_header_invalid');
    }
    const key = await getGitHubKey(decoded.header.kid);
    let claims;
    try {
      claims = jwt.verify(token, key, {
        algorithms: ['RS256'],
        issuer: GITHUB_ISSUER,
        audience: OIDC_AUDIENCE,
        clockTimestamp: Math.floor(now() / 1000),
        clockTolerance: 15,
        maxAge: '10m',
      });
    } catch {
      throw new ReleaseAuthError(401, 'oidc_signature_or_claims_invalid');
    }

    if (claims.repository !== repository || claims.environment !== environment
      || typeof claims.ref !== 'string' || !matchesAllowedRef(claims.ref, allowedRefs)) {
      throw new ReleaseAuthError(403, 'oidc_scope_invalid');
    }
    const expectedWorkflowRef = `${repository}/.github/workflows/${workflow}@${claims.ref}`;
    if (claims.workflow_ref !== expectedWorkflowRef) throw new ReleaseAuthError(403, 'oidc_workflow_invalid');

    return {
      method: 'github-oidc',
      actor: `github-oidc:${repository}:${String(claims.run_id || 'unknown')}`,
      authorizationId: String(claims.jti || claims.run_id || 'github-oidc'),
      expiresAt: new Date(Number(claims.exp) * 1000).toISOString(),
      repository,
      ref: claims.ref,
      workflowRef: claims.workflow_ref,
      environment,
    };
  }

  function authenticateFallbackToken(token) {
    const expected = env.RIDGELINE_RELEASE_PUBLISH_TOKEN || '';
    const tokenId = env.RIDGELINE_RELEASE_PUBLISH_TOKEN_ID || '';
    const expiresAt = Date.parse(env.RIDGELINE_RELEASE_PUBLISH_TOKEN_EXPIRES_AT || '');
    if (!expected || !tokenId || !Number.isFinite(expiresAt)) {
      throw new ReleaseAuthError(503, 'release_token_not_configured');
    }
    if (expiresAt <= now()) throw new ReleaseAuthError(401, 'release_token_expired');
    const suppliedBytes = Buffer.from(token);
    const expectedBytes = Buffer.from(expected);
    if (suppliedBytes.length !== expectedBytes.length || !crypto.timingSafeEqual(suppliedBytes, expectedBytes)) {
      throw new ReleaseAuthError(401, 'release_token_invalid');
    }
    return {
      method: 'scoped-token',
      actor: `ridgeline-release-token:${tokenId}`,
      authorizationId: tokenId,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async function authenticate(token) {
    if (!token) throw new ReleaseAuthError(401, 'release_authorization_missing');
    if (token.split('.').length === 3) return authenticateOidc(token);
    return authenticateFallbackToken(token);
  }

  async function middleware(req, res, next) {
    const token = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '');
    try {
      req.releasePublisher = await authenticate(token);
      next();
    } catch (error) {
      const failure = error instanceof ReleaseAuthError ? error : new ReleaseAuthError(503, 'release_auth_unavailable');
      console.warn('[Ridgeline release auth] Rejected publication authorization:', failure.code);
      res.status(failure.status).json({ success: false, error: 'Unauthorized release publication' });
    }
  }

  return { authenticate, middleware };
}

module.exports = { createReleasePublisherAuth, ReleaseAuthError, GITHUB_ISSUER, OIDC_AUDIENCE };
