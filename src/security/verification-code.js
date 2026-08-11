'use strict';

const crypto = require('crypto');

const ALPHANUMERIC_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function boundedLength(value, fallback) {
    const length = Number(value);
    if (!Number.isSafeInteger(length) || length < 1 || length > 128) return fallback;
    return length;
}

function generateAlphanumericCode(length = 6) {
    const size = boundedLength(length, 6);
    return Array.from(
        { length: size },
        () => ALPHANUMERIC_ALPHABET[crypto.randomInt(0, ALPHANUMERIC_ALPHABET.length)]
    ).join('');
}

function generateNumericCode(length = 6) {
    const size = boundedLength(length, 6);
    const first = String(crypto.randomInt(1, 10));
    if (size === 1) return first;
    const remainder = Array.from(
        { length: size - 1 },
        () => String(crypto.randomInt(0, 10))
    ).join('');
    return first + remainder;
}

module.exports = {
    ALPHANUMERIC_ALPHABET,
    generateAlphanumericCode,
    generateNumericCode
};
