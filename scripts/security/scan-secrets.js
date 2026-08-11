#!/usr/bin/env node
'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const SELF_TEST_PATHS = new Set([
    'scripts/security/scan-secrets.js',
    'tests/secret-scan.test.js',
]);
const SKIPPED_PREFIXES = [
    '.git/',
    '_quarantine/',
    'node_modules/',
    'coverage/',
    'dist/',
    'build/',
    'release/',
    'data/',
    'logs/',
    '.localappdata/',
    '.npm-cache/',
    '.node-gyp/',
];

const RULES = [
    { id: 'PRIVATE_KEY', pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
    { id: 'AWS_ACCESS_KEY', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
    { id: 'GITHUB_TOKEN', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g },
    { id: 'SLACK_TOKEN', pattern: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g },
    { id: 'STRIPE_LIVE_KEY', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/g },
    { id: 'GOOGLE_API_KEY', pattern: /\bAIza[A-Za-z0-9_-]{30,}\b/g },
    { id: 'DISCORD_TOKEN', pattern: /\b(?:mfa\.[A-Za-z0-9_-]{40,}|[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{25,})\b/g },
    { id: 'BASIC_AUTH_URL', pattern: /\bhttps?:\/\/[^\s/:@]+:[^\s/@]+@[^\s]+/gi },
    { id: 'SSHPASS', pattern: /\bsshpass\s+(?:-p|--password)\s+[^\s]+/gi },
];

const SECRET_NAME = '(?:password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|webhook[_-]?secret)';
const QUOTED_ASSIGNMENT_PATTERN = new RegExp(`\\b${SECRET_NAME}\\b\\s*(?::|=)\\s*(["'\\x60])([^"'\\x60\\r\\n]{8,})\\1`, 'gi');
const CONFIG_ASSIGNMENT_PATTERN = new RegExp(`^\\s*(?:[-*]\\s*)?(?:export\\s+)?${SECRET_NAME}\\s*(?::|=)\\s*([^\\s#;,]{8,})`, 'gim');
const CONFIG_LIKE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]+\.(?:env|sh|ps1|ya?ml|ini|toml|md|txt|conf|service))$/i;

const SAFE_VALUE_PATTERNS = [
    /^['"]?(?:|null|undefined|false|true)['"]?$/i,
    /process\.env/i,
    /\$\{[^}]+\}/,
    /^['"]?<[^>]+>['"]?$/,
    /^['"]?(?:your[_-]|change[_-]?me|replace[_-]?me|example|sample|dummy|placeholder|redacted|not[_-]?set|test(?:ing)?|dev(?:elopment)?|local(?:host)?|x{3,}|\*{3,})/i,
    /^['"]?[A-Z][A-Z0-9_]*['"]?$/,
];

function normalizeRelativePath(value) {
    return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function isSkippedPath(relativePath) {
    const normalized = normalizeRelativePath(relativePath);
    return SELF_TEST_PATHS.has(normalized) ||
        SKIPPED_PREFIXES.some(prefix => normalized.startsWith(prefix)) ||
        /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|tar|7z|exe|dll|so|dylib|woff2?|ttf|mp3|mp4|db|sqlite3?)$/i.test(normalized);
}

function isSafePlaceholder(rawValue) {
    const value = String(rawValue || '').trim().replace(/[),}\]]+$/, '');
    return SAFE_VALUE_PATTERNS.some(pattern => pattern.test(value));
}

function lineNumberAt(content, offset) {
    let line = 1;
    for (let index = 0; index < offset; index += 1) {
        if (content.charCodeAt(index) === 10) line += 1;
    }
    return line;
}

function scanContent(content, relativePath = 'unknown') {
    if (typeof content !== 'string') throw new TypeError('content must be a string');
    const findings = [];
    const seen = new Set();

    const add = (rule, index) => {
        const line = lineNumberAt(content, index);
        const key = `${rule}:${line}`;
        if (seen.has(key)) return;
        seen.add(key);
        findings.push({ file: normalizeRelativePath(relativePath), line, rule });
    };

    for (const rule of RULES) {
        rule.pattern.lastIndex = 0;
        for (const match of content.matchAll(rule.pattern)) add(rule.id, match.index);
    }

    QUOTED_ASSIGNMENT_PATTERN.lastIndex = 0;
    for (const match of content.matchAll(QUOTED_ASSIGNMENT_PATTERN)) {
        if (!isSafePlaceholder(match[2])) add('SECRET_ASSIGNMENT', match.index);
    }

    if (CONFIG_LIKE_PATH.test(normalizeRelativePath(relativePath))) {
        CONFIG_ASSIGNMENT_PATTERN.lastIndex = 0;
        for (const match of content.matchAll(CONFIG_ASSIGNMENT_PATTERN)) {
            if (!isSafePlaceholder(match[1])) add('SECRET_ASSIGNMENT', match.index);
        }
    }

    return findings.sort((left, right) => left.line - right.line || left.rule.localeCompare(right.rule));
}

function listTrackedFiles(rootDir) {
    const result = spawnSync('git', ['ls-files', '-z'], {
        cwd: rootDir,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error('Could not enumerate tracked files');
    return result.stdout.split('\0').filter(Boolean);
}

function readTextFile(absolutePath) {
    const stat = fs.statSync(absolutePath);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const buffer = fs.readFileSync(absolutePath);
    if (buffer.includes(0)) return null;
    return buffer.toString('utf8');
}

function scanRepository(rootDir) {
    const findings = [];
    for (const trackedPath of listTrackedFiles(rootDir)) {
        const relativePath = normalizeRelativePath(trackedPath);
        if (isSkippedPath(relativePath)) continue;
        const absolutePath = path.resolve(rootDir, relativePath);
        if (!absolutePath.startsWith(`${path.resolve(rootDir)}${path.sep}`) || !fs.existsSync(absolutePath)) continue;
        const content = readTextFile(absolutePath);
        if (content === null) continue;
        findings.push(...scanContent(content, relativePath));
    }
    return findings;
}

function run() {
    const rootArgIndex = process.argv.indexOf('--root');
    const rootDir = rootArgIndex >= 0 ? path.resolve(process.argv[rootArgIndex + 1] || '') : process.cwd();
    const findings = scanRepository(rootDir);

    if (findings.length === 0) {
        process.stdout.write('Secret scan passed. No likely tracked credentials found.\n');
        return;
    }

    process.stderr.write(`Secret scan failed with ${findings.length} likely credential location(s). Values are redacted.\n`);
    for (const finding of findings) {
        process.stderr.write(`${finding.file}:${finding.line} [${finding.rule}] Potential tracked secret\n`);
    }
    process.exitCode = 1;
}

if (require.main === module) run();

module.exports = {
    isSafePlaceholder,
    isSkippedPath,
    scanContent,
    scanRepository,
};
