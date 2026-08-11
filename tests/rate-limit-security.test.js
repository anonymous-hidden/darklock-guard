'use strict';

const { EventEmitter } = require('events');
const {
    MAX_RATE_LIMIT_ENTRIES,
    checkRateLimit,
    getRateLimitStoreSizeForTest,
    rateLimitConfigs,
    rateLimitMiddleware,
    recordAttempt,
    resetRateLimitsForTest
} = require('../darklock/utils/security');

function createResponse() {
    const response = new EventEmitter();
    response.headers = {};
    response.statusCode = 200;
    response.body = null;
    response.setHeader = jest.fn((name, value) => {
        response.headers[name] = value;
    });
    response.status = jest.fn((statusCode) => {
        response.statusCode = statusCode;
        return response;
    });
    response.json = jest.fn((body) => {
        response.body = body;
        return response;
    });
    return response;
}

describe('shared security rate limiter', () => {
    beforeEach(() => {
        resetRateLimitsForTest();
        jest.restoreAllMocks();
    });

    afterAll(() => {
        delete rateLimitConfigs.testProgressive;
        resetRateLimitsForTest();
    });

    test('defines and enforces the profile update policy', () => {
        expect(rateLimitConfigs.profileUpdate).toBeDefined();

        for (let attempt = 0; attempt < rateLimitConfigs.profileUpdate.maxAttempts; attempt += 1) {
            expect(recordAttempt('198.51.100.7', 'profileUpdate', false)).toBe(true);
        }

        const result = checkRateLimit('198.51.100.7', 'profileUpdate');
        expect(result.configured).toBe(true);
        expect(result.allowed).toBe(false);
        expect(result.retryAfter).toBeGreaterThan(0);
    });

    test('fails closed when middleware references an unknown policy', () => {
        jest.spyOn(console, 'error').mockImplementation(() => {});
        const request = { ip: '203.0.113.8', connection: {} };
        const response = createResponse();
        const next = jest.fn();

        rateLimitMiddleware('missingPolicy')(request, response, next);

        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(503);
        expect(response.body).toEqual({
            success: false,
            error: 'Security policy is temporarily unavailable.'
        });
    });

    test('progressively increases lockout duration and resets after success', () => {
        let now = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => now);
        rateLimitConfigs.testProgressive = {
            windowMs: 100,
            maxAttempts: 2,
            blockDuration: 1000,
            maxBlockDuration: 8000,
            strikeResetMs: 100_000
        };

        recordAttempt('192.0.2.4', 'testProgressive', false);
        recordAttempt('192.0.2.4', 'testProgressive', false);
        expect(checkRateLimit('192.0.2.4', 'testProgressive').retryAfter).toBe(1);

        now += 1001;
        recordAttempt('192.0.2.4', 'testProgressive', false);
        recordAttempt('192.0.2.4', 'testProgressive', false);
        expect(checkRateLimit('192.0.2.4', 'testProgressive').retryAfter).toBe(2);

        expect(recordAttempt('192.0.2.4', 'testProgressive', true)).toBe(true);
        expect(checkRateLimit('192.0.2.4', 'testProgressive')).toMatchObject({
            allowed: true,
            remaining: 2
        });
    });

    test('records unhandled client failures when a route finishes', () => {
        rateLimitConfigs.testProgressive = {
            windowMs: 1000,
            maxAttempts: 1,
            blockDuration: 1000,
            maxBlockDuration: 8000,
            strikeResetMs: 100_000
        };
        const request = { ip: '192.0.2.9', connection: {} };
        const response = createResponse();
        const next = jest.fn();

        rateLimitMiddleware('testProgressive')(request, response, next);
        response.statusCode = 401;
        response.emit('finish');

        expect(next).toHaveBeenCalledTimes(1);
        expect(checkRateLimit('192.0.2.9', 'testProgressive').allowed).toBe(false);
    });

    test('keeps attacker-controlled identifiers within the memory bound', () => {
        for (let index = 0; index < MAX_RATE_LIMIT_ENTRIES + 25; index += 1) {
            recordAttempt(`203.0.113.${index}`, 'login', false);
        }

        expect(getRateLimitStoreSizeForTest()).toBeLessThanOrEqual(MAX_RATE_LIMIT_ENTRIES);
    });
});
