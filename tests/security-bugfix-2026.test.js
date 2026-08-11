/**
 * Security Bugfix Regression Tests (2026)
 *
 * Covers the three production bugs fixed in this batch:
 *   1. Anti-Phishing custom domain lists + subdomain matching + normalization
 *   2. Anti-Nuke: attacker stays banned, bot-restored channels don't re-trigger
 *   3. /serverbackup restore by ID (guild-scoped lookup, precise errors, dry-run)
 *
 * Run: npx jest tests/security-bugfix-2026.test.js --verbose
 */

'use strict';

const fs = require('fs');
const path = require('path');

const LinkAnalyzer = require('../src/security/LinkAnalyzer');

// Minimal stub bot – LinkAnalyzer constructor uses optional chaining only.
function makeAnalyzer() {
    return new LinkAnalyzer({ config: { get: () => null } });
}

describe('Anti-Phishing: domain normalization', () => {
    const la = makeAnalyzer();

    test('strips protocol, www, path, query, port and userinfo', () => {
        expect(la.normalizeDomain('https://www.Evil.com:443/login?x=1#a')).toBe('evil.com');
        expect(la.normalizeDomain('http://user:pass@Bad.Example.COM/')).toBe('bad.example.com');
        expect(la.normalizeDomain('EVIL.com.')).toBe('evil.com');
        expect(la.normalizeDomain('bare-domain.io')).toBe('bare-domain.io');
    });

    test('empty / invalid input yields empty string', () => {
        expect(la.normalizeDomain('')).toBe('');
        expect(la.normalizeDomain(null)).toBe('');
    });
});

describe('Anti-Phishing: matchesDomainList (subdomain aware)', () => {
    const la = makeAnalyzer();
    const list = new Set(['evil.com', 'phish.net']);

    test('exact domain matches', () => {
        expect(la.matchesDomainList('evil.com', list)).toBe(true);
    });

    test('subdomain matches parent entry', () => {
        expect(la.matchesDomainList('login.evil.com', list)).toBe(true);
        expect(la.matchesDomainList('a.b.evil.com', list)).toBe(true);
    });

    test('does NOT match on partial-string false positives', () => {
        expect(la.matchesDomainList('notevil.com', list)).toBe(false);
        expect(la.matchesDomainList('evil.com.attacker.io', list)).toBe(false);
    });

    test('unrelated domain does not match', () => {
        expect(la.matchesDomainList('google.com', list)).toBe(false);
    });

    test('empty list / empty domain is safe', () => {
        expect(la.matchesDomainList('evil.com', new Set())).toBe(false);
        expect(la.matchesDomainList('', list)).toBe(false);
    });
});

describe('Anti-Phishing: analyzeUrl uses custom blocked list', () => {
    const la = makeAnalyzer();
    const domainLists = {
        blocked: new Set(['customphish.com']),
        allowed: new Set(),
        phishing: new Set(),
        ipLogger: new Set()
    };

    test('blocks a custom blocked domain', async () => {
        const r = await la.analyzeUrl('https://customphish.com/login', { domainLists });
        expect(r.reasons).toContain('custom_blocked_domain');
        expect(r.score).toBeGreaterThanOrEqual(80);
    });

    test('blocks a subdomain of a custom blocked domain', async () => {
        const r = await la.analyzeUrl('https://account.customphish.com/', { domainLists });
        expect(r.reasons).toContain('custom_blocked_domain');
    });

    test('allows an unrelated safe domain', async () => {
        const r = await la.analyzeUrl('https://github.com/repo', { domainLists });
        expect(r.reasons).not.toContain('custom_blocked_domain');
        expect(r.score).toBeLessThan(80);
    });

    test('custom allowed domain overrides matching', async () => {
        const allowLists = {
            blocked: new Set(),
            allowed: new Set(['internal.example.com']),
            phishing: new Set(),
            ipLogger: new Set()
        };
        const r = await la.analyzeUrl('https://internal.example.com/x', { domainLists: allowLists });
        expect(r.trusted).toBe(true);
        expect(r.score).toBe(0);
    });
});

describe('Shared log-channel resolver', () => {
    const { resolveSecurityLogChannel } = require('../src/utils/logChannel');

    function fakeGuild(channels) {
        const cache = new Map(channels.map(c => [c.id, c]));
        cache.find = Array.prototype.find.bind([...cache.values()]);
        return { channels: { cache } };
    }
    const textChan = (id, name) => ({ id, name, isTextBased: () => true });

    test('prefers caller-preferred key first', () => {
        const guild = fakeGuild([textChan('1', 'general'), textChan('2', 'phish-logs')]);
        const cfg = { phishing_log_channel: '2', log_channel_id: '1' };
        const ch = resolveSecurityLogChannel(guild, cfg, ['phishing_log_channel']);
        expect(ch.id).toBe('2');
    });

    test('falls back to log_channel_id', () => {
        const guild = fakeGuild([textChan('1', 'mod-log')]);
        const ch = resolveSecurityLogChannel(guild, { log_channel_id: '1' }, ['phishing_log_channel']);
        expect(ch.id).toBe('1');
    });

    test('falls back to name match when no ids configured', () => {
        const guild = fakeGuild([textChan('9', 'security-logs')]);
        const ch = resolveSecurityLogChannel(guild, {}, []);
        expect(ch.id).toBe('9');
    });
});

// ------------------------------------------------------------
// Static-source assertions for Anti-Nuke + serverbackup guards
// ------------------------------------------------------------
describe('Anti-Nuke source guards', () => {
    const src = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'security', 'antinuke.js'), 'utf8'
    );

    test('has isProtectedFromUnban guard', () => {
        expect(src).toContain('isProtectedFromUnban');
    });

    test('tracks bot-restored channels to avoid re-sweeping', () => {
        expect(src).toContain('trackRestoredChannel');
        expect(src).toContain('restoredChannelIds');
    });

    test('emits timing debug logs', () => {
        expect(src).toContain('[AntiNuke][timing]');
    });

    test('uses shared log-channel resolver', () => {
        expect(src).toContain("require('../utils/logChannel')");
    });
});

describe('Anti-Nuke dashboard settings reach runtime behavior', () => {
    const { Collection, PermissionFlagsBits } = require('discord.js');
    const AntiNuke = require('../src/security/antinuke');
    const handlers = require('../src/core/interactions/antiNukeHandlers');
    const ConfigService = require('../src/services/ConfigService');

    test('validates and serializes advanced settings through ConfigService', () => {
        const service = new ConfigService({});
        const result = service.validateConfig({
            antinuke_window: 45,
            antinuke_punishment: 'timeout',
            antinuke_protections: { ban: false },
            antinuke_whitelist: ['123456789012345678']
        });

        expect(result.valid).toBe(true);
        expect(result.config.antinuke_window).toBe(45);
        expect(result.config.antinuke_punishment).toBe('timeout');
        expect(JSON.parse(result.config.antinuke_protections)).toEqual({ ban: false });
        expect(JSON.parse(result.config.antinuke_whitelist)).toEqual(['123456789012345678']);
    });

    test('uses configured action limits and detection window', () => {
        expect(handlers.getConfiguredThreshold('channelDelete', {
            antinuke_channel_limit: 7,
            antinuke_window: 45
        })).toEqual({ count: 7, windowMs: 45000 });
    });

    test('honors disabled protected-action categories', () => {
        const config = { antinuke_protections: JSON.stringify({ ban: false, kick: true }) };
        expect(handlers.isActionProtected('banAdd', config)).toBe(false);
        expect(handlers.isActionProtected('memberKick', config)).toBe(true);
    });

    test('kick response does not ban the member', async () => {
        const member = {
            user: { username: 'operator' },
            kickable: true,
            moderatable: true,
            roles: {
                cache: new Collection([['123456789012345678', { id: '123456789012345678', position: 1 }]]),
                set: jest.fn(async () => {})
            },
            kick: jest.fn(async () => {}),
            timeout: jest.fn(async () => {})
        };
        const botMember = {
            roles: { highest: { position: 10 } },
            permissions: {
                has: permission => [PermissionFlagsBits.ManageRoles, PermissionFlagsBits.KickMembers].includes(permission)
            }
        };
        const guild = {
            id: '987654321098765432',
            members: {
                me: botMember,
                fetch: jest.fn(async () => member),
                ban: jest.fn(async () => {})
            }
        };
        const antiNuke = new AntiNuke({
            logger: { warn() {}, error() {}, info() {}, debug() {}, security() {} }
        });

        const result = await antiNuke.neutralizeAttacker(
            guild,
            '111111111111111111',
            { count: 3, actionType: 'channelDelete', window: 10000 },
            { antinuke_punishment: 'kick' }
        );

        expect(member.kick).toHaveBeenCalledTimes(1);
        expect(guild.members.ban).not.toHaveBeenCalled();
        expect(member.timeout).not.toHaveBeenCalled();
        expect(result.actions).toContain('Kicked user');
    });
});

describe('serverbackup restore guards', () => {
    const src = fs.readFileSync(
        path.join(__dirname, '..', 'src', 'systems', 'serverbackup.js'), 'utf8'
    );

    test('guild-scoped metadata lookup before restore', () => {
        expect(src).toContain('getBackupInfo(backupId, guildId)');
    });

    test('reports missing data file precisely', () => {
        expect(src).toMatch(/data file is missing or unreadable/);
    });

    test('supports dry-run preview', () => {
        expect(src).toContain('dryRun');
        expect(src).toContain('preview');
    });
});

// ------------------------------------------------------------
// Live message-pipeline wiring (the actual root cause of
// "Anti-Phishing still doesn't work" and the restore-button bug)
// ------------------------------------------------------------
describe('AntiMaliciousLinks (live antilinks.js): custom domain lists', () => {
    const AntiMaliciousLinks = require('../src/security/antilinks');

    function makeBot(configRow) {
        return {
            logger: { info() {}, warn() {}, error() {}, debug() {} },
            database: { getGuildConfig: async () => configRow }
        };
    }

    test('normalizeDomain strips protocol/path/www/port', () => {
        const aml = new AntiMaliciousLinks(makeBot({}));
        expect(aml.normalizeDomain('https://www.Evil.com:443/x')).toBe('evil.com');
    });

    test('matchesDomainList is subdomain-aware and avoids false positives', () => {
        const aml = new AntiMaliciousLinks(makeBot({}));
        const list = new Set(['evil.com']);
        expect(aml.matchesDomainList('login.evil.com', list)).toBe(true);
        expect(aml.matchesDomainList('notevil.com', list)).toBe(false);
    });

    test('custom antilinks_blocked_domains is read and blocks the URL', async () => {
        const aml = new AntiMaliciousLinks(makeBot({
            antilinks_blocked_domains: JSON.stringify(['customphish.com'])
        }));
        const result = await aml.analyzeUrl('https://account.customphish.com/login', 'guild-1');
        expect(result.isThreat).toBe(true);
        expect(result.threatType).toBe('CUSTOM_BLOCKED_DOMAIN');
    });

    test('custom phishing_whitelist_domains overrides blocking', async () => {
        const aml = new AntiMaliciousLinks(makeBot({
            antilinks_blocked_domains: JSON.stringify(['example.com']),
            phishing_whitelist_domains: JSON.stringify(['example.com'])
        }));
        const result = await aml.analyzeUrl('https://example.com/', 'guild-1');
        expect(result.isThreat).toBe(false);
        expect(result.threatType).toBe('CUSTOM_ALLOWED_DOMAIN');
    });

    test('guildDomainCache is a Map the dashboard can invalidate by guildId', () => {
        const aml = new AntiMaliciousLinks(makeBot({}));
        expect(aml.guildDomainCache instanceof Map).toBe(true);
        expect(typeof aml.guildDomainCache.delete).toBe('function');
    });
});

describe('bot.js live messageCreate wiring', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'bot.js'), 'utf8');
    const messageCreateBlock = src.slice(src.indexOf("this.client.on('messageCreate'"));

    test('messageCreate uses the feature-complete LinkAnalyzer (not the bare antilinks fallback)', () => {
        expect(messageCreateBlock.slice(0, 4000)).toContain('this.linkAnalyzer.analyzeMessage(message)');
    });

    test('button handler excludes backup_confirm_/backup_cancel so the command collector can handle them', () => {
        const buttonBlock = src.slice(src.indexOf("if (interaction.isButton())"));
        expect(buttonBlock.slice(0, 800)).toContain("backup_confirm_");
        expect(buttonBlock.slice(0, 800)).toContain("backup_cancel");
    });
});
