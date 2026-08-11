const axios = require('axios');
const { URL } = require('url');
const net = require('net');
const TTLCache = require('../utils/TTLCache');
const { getRuntimeGuildConfig } = require('../services/runtime-guild-config');

class LinkAnalyzer {
    constructor(bot) {
        this.bot = bot;
        this.analysisCache = new TTLCache(60 * 60 * 1000); // 1 hour cache for URL analyses
        this.expandCache = new TTLCache(60 * 60 * 1000); // 1 hour cache for shortener expansions
        this.safeBrowsingCache = new TTLCache(60 * 60 * 1000); // 1 hour cache for Safe Browsing matches

        const safeBrowsingCfg = bot?.config?.get ? bot.config.get('integrations.safeBrowsing') : null;
        this.safeBrowsingApiKey = process.env.SAFE_BROWSING_API_KEY || safeBrowsingCfg?.apiKey || null;
        this.safeBrowsingDefaultEnabled = Boolean(safeBrowsingCfg?.enabled && this.safeBrowsingApiKey);

        this.shortenerDomains = new Set([
            'bit.ly', 'tinyurl.com', 'short.link', 'ow.ly', 'is.gd',
            't.co', 'goo.gl', 'buff.ly', 'adf.ly', 'cutt.ly',
            'tiny.cc', 'rb.gy', 'linktr.ee', 'bitly.com', 'bl.ink',
            'short.io', 'u.to', 'tr.im'
        ]);

        this.ipLoggerDomains = new Set([
            'grabify.link', 'iplogger.org', 'iplogger.com', 'iplogger.ru',
            '2no.co', 'yip.su', 'cutt.us', 'blasze.tk', 'blasze.com',
            'ps3cfw.com', 'bmwforum.co', 'leancoding.co', 'quickmessage.us',
            'spottyfly.com', 'xn--spotfy-4ve.com', 'spötify.com'
        ]);

        this.phishingDomains = new Set([
            'discörd.com', 'discord-giveaway.com', 'discord-nitro.com', 'steamcommnunity.com',
            'steamscommunity.com', 'steamcommuity.com', 'githbub.com', 'paypa1.com',
            'paypal-secure.com', 'minecrafts-servers.com', 'freenitro.com', 'nitrodiscord.com'
        ]);

        this.lookalikeTargets = [
            'discord.com', 'discord.gg', 'discordapp.com',
            'steamcommunity.com', 'github.com', 'paypal.com'
        ];

        this.confusableMap = new Map(Object.entries({
            'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x',
            'і': 'i', 'ј': 'j', 'ѕ': 's', 'һ': 'h', 'ԁ': 'd', 'ԍ': 'g', 'ԛ': 'q',
            '０': '0', '１': '1', '２': '2', '３': '3', '４': '4',
            '５': '5', '６': '6', '７': '7', '８': '8', '９': '9'
        }));

        // Trusted domains that skip analysis entirely
        this.trustedDomains = new Set([
            'discord.com', 'discordapp.com', 'discord.gg', 'discord.media', 'cdn.discordapp.com',
            'youtube.com', 'youtu.be', 'google.com', 'github.com', 'githubusercontent.com',
            'twitter.com', 'x.com', 'reddit.com', 'wikipedia.org', 'imgur.com',
            'twitch.tv', 'spotify.com', 'open.spotify.com', 'tenor.com', 'giphy.com',
            'steamcommunity.com', 'steampowered.com', 'microsoft.com', 'apple.com'
        ]);

        // Database-loaded domains cache
        this.dbPhishingDomainsLoaded = false;
        this.lastDbLoad = null;
        this.dbLoadInterval = 60 * 60 * 1000; // Reload every hour
    }

    /**
     * Initialize LinkAnalyzer - loads phishing domains from database
     */
    async initialize() {
        try {
            this.loadPresetDomains();
            await this.loadPhishingDomainsFromDB();

            // Set up periodic refresh
            setInterval(async () => {
                try {
                    await this.loadPhishingDomainsFromDB();
                } catch (error) {
                    this.bot.logger.error('[LinkAnalyzer] Periodic domain refresh failed:', error);
                }
            }, this.dbLoadInterval);

            this.bot.logger.info(`[LinkAnalyzer] Initialized with ${this.phishingDomains.size} phishing domains`);
        } catch (error) {
            this.bot.logger.error('[LinkAnalyzer] Initialization failed:', error);
        }
    }

    /**
     * Load the local, maintainable preset list of known-bad domains.
     * File: data/security/bad-domains-presets.json (categorized, easy to update).
     * NOTE: this list is intentionally NOT exhaustive — it augments, and is
     * augmented by, the malicious_links DB table and per-guild custom lists.
     */
    loadPresetDomains() {
        try {
            const path = require('path');
            const fs = require('fs');
            const presetPath = path.join(process.cwd(), 'data', 'security', 'bad-domains-presets.json');
            if (!fs.existsSync(presetPath)) return;

            const raw = fs.readFileSync(presetPath, 'utf8');
            const presets = JSON.parse(raw);
            const categories = presets?.categories || {};
            let added = 0;

            for (const [name, cat] of Object.entries(categories)) {
                if (!cat || cat.enabled === false || !Array.isArray(cat.domains)) continue;
                for (const entry of cat.domains) {
                    const domain = this.normalizeDomain(String(entry || ''));
                    if (!domain) continue;
                    if (cat.target === 'shortener') {
                        this.ipLoggerDomains.add(domain);
                    } else {
                        this.phishingDomains.add(domain);
                    }
                    added++;
                }
            }

            this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Loaded ${added} preset known-bad domains`);
        } catch (error) {
            this.bot.logger?.warn && this.bot.logger.warn(`[LinkAnalyzer] Failed to load preset domains: ${error.message}`);
        }
    }

    /**
     * Load phishing domains from the malicious_links database table
     */
    async loadPhishingDomainsFromDB() {
        console.log('[LinkAnalyzer] 🔍 loadPhishingDomainsFromDB() START');
        console.log('[LinkAnalyzer] bot exists:', !!this.bot);
        console.log('[LinkAnalyzer] bot.database exists:', !!this.bot?.database);
        console.log('[LinkAnalyzer] bot.database.all type:', typeof this.bot?.database?.all);

        try {
            console.log('[LinkAnalyzer] Executing SQL query...');

            const domains = await this.bot.database.all(`
                SELECT url
                FROM malicious_links
                WHERE threat_type = 'PHISHING'
                  AND whitelisted = 0
            `);

            console.log(`[LinkAnalyzer] Query returned ${domains ? domains.length : '??'} rows`);

            if (domains && domains.length > 0) {
                // Add database domains to existing hardcoded ones
                let addedCount = 0;
                domains.forEach(row => {
                    if (row.url) {
                        if (!this.phishingDomains.has(row.url.toLowerCase())) {
                            this.phishingDomains.add(row.url.toLowerCase());
                            addedCount++;
                        }
                    }
                });

                this.dbPhishingDomainsLoaded = true;
                this.lastDbLoad = new Date();

                console.log(`[LinkAnalyzer] ✅ Added ${addedCount} new domains, total now: ${this.phishingDomains.size}`);
                this.bot.logger.info(`[LinkAnalyzer] Loaded ${addedCount} NEW phishing domains from database (total: ${this.phishingDomains.size})`);
            } else {
                console.log('[LinkAnalyzer] ⚠️  No domains returned from database!');
            }
        } catch (error) {
            console.error('[LinkAnalyzer] ❌ ERROR loading domains:', error);
            this.bot.logger.error('[LinkAnalyzer] Failed to load phishing domains from database:', error);
            // Continue with hardcoded domains if database fails
        }
    }

    extractUrls(text = '') {
        const urlRegex = /(https?:\/\/[^\s]+)/gi;
        return text.match(urlRegex) || [];
    }

    normalizeDomain(hostname = '') {
        let domain = String(hostname || '').trim().toLowerCase();
        if (!domain) return '';
        // Strip protocol/scheme if a full URL or list entry was provided
        domain = domain.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
        // Strip everything after the authority (path, query, hash)
        domain = domain.split('/')[0].split('?')[0].split('#')[0];
        // Strip userinfo (user:pass@host) and port
        if (domain.includes('@')) domain = domain.split('@').pop();
        domain = domain.split(':')[0];
        // Strip trailing dot (fully-qualified domains) and leading www.
        domain = domain.replace(/\.+$/, '');
        if (domain.startsWith('www.')) domain = domain.slice(4);
        return domain;
    }

    /**
     * Match a domain against a Set of listed domains, honoring subdomains.
     * `evil.com` in the list matches `evil.com` and `sub.evil.com`,
     * but NOT `notevil.com` (partial string) — avoids false positives.
     */
    matchesDomainList(domain, list) {
        if (!domain || !list || list.size === 0) return false;
        if (list.has(domain)) return true;
        for (const entry of list) {
            if (!entry) continue;
            if (domain === entry) return true;
            if (domain.endsWith(`.${entry}`)) return true;
        }
        return false;
    }

    async analyzeMessage(message) {
        const guildId = message.guildId;
        if (!guildId) return { dominated: false, score: 0, urls: [] };

        const config = await getRuntimeGuildConfig(this.bot, guildId);
        const enabled = value => value === true || value === 1 || value === '1' || value === 'true';
        const linksEnabled = enabled(config.anti_links_enabled) || enabled(config.antilinks_enabled);
        // Custom domain lists are configured on the Anti-Phishing dashboard page, so
        // honour them whenever Anti-Phishing is enabled even if anti-links is off.
        const phishingEnabled = enabled(config.anti_phishing_enabled) || enabled(config.antiphishing_enabled);
        const featureEnabled = linksEnabled || phishingEnabled;
        if (!featureEnabled) {
            return { dominated: false, score: 0, urls: [], disabled: true };
        }

        // Check for bypass roles
        if (message.member && config.antilinks_bypass_roles) {
            const bypassRoles = (config.antilinks_bypass_roles || '').split(',').map(r => r.trim()).filter(Boolean);
            if (bypassRoles.some(roleId => message.member.roles.cache.has(roleId))) {
                return { dominated: false, score: 0, urls: [], bypassed: 'role' };
            }
        }

        // Check for bypass channels
        if (config.antilinks_bypass_channels) {
            const bypassChannels = (config.antilinks_bypass_channels || '').split(',').map(c => c.trim()).filter(Boolean);
            if (bypassChannels.includes(message.channelId)) {
                return { dominated: false, score: 0, urls: [], bypassed: 'channel' };
            }
        }

        // The Anti-Phishing page owns this allowlist. It is intentionally
        // separate from Anti-Links bypasses, so a trusted channel can still
        // use other moderation protections while skipping phishing scans.
        const phishingAllowedChannels = this.parseIdList(config.phishing_ignored_channels);
        if (phishingAllowedChannels.has(String(message.channelId)) ||
            (message.channel?.parentId && phishingAllowedChannels.has(String(message.channel.parentId)))) {
            return { dominated: false, score: 0, urls: [], bypassed: 'phishing_channel' };
        }

        const safeBrowsing = this.resolveSafeBrowsingConfig(config);

        const domainLists = this.resolveDomainLists(config);
        const phishingPolicy = {
            blockShorteners: phishingEnabled && enabled(config.phishing_block_shorteners),
            blockIpLinks: phishingEnabled && enabled(config.phishing_block_ip_links)
        };

        const urls = this.extractUrls(message.content || '');
        if (urls.length === 0) return { dominated: false, score: 0, urls: [] };

        this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Analyzing ${urls.length} URL(s): ${urls.join(', ')}`);
        this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Database has ${this.phishingDomains.size} phishing domains loaded`);

        const analyses = [];
        let maxScore = 0;
        for (const rawUrl of urls) {
            const result = await this.analyzeUrl(rawUrl, { safeBrowsing, domainLists, phishingPolicy });
            analyses.push(result);
            maxScore = Math.max(maxScore, result.score || 0);
        }

        const response = await this.applyResponse(message, analyses, maxScore, {
            ...config,
            __phishingEnabled: phishingEnabled
        });
        return { dominated: response.dominated, score: maxScore, urls: analyses };
    }

    async analyzeUrl(rawUrl, options = {}) {
        if (!rawUrl) return { url: rawUrl, score: 0, reasons: [] };

        const cacheKey = this.buildCacheKey(rawUrl, options);
        const cached = this.analysisCache.get(cacheKey);
        if (cached) {
            return { ...cached, cached: true };
        }

        let urlObj;
        try {
            urlObj = new URL(rawUrl);
        } catch (_) {
            return { url: rawUrl, score: 0, reasons: ['invalid_url'] };
        }

        let domain = this.normalizeDomain(urlObj.hostname);
        let path = urlObj.pathname || '/';
        let redirectCount = 0;
        let finalUrl = rawUrl;
        const reasons = [];
        let score = 0;
        let safeBrowsing = null;
        const policy = options.phishingPolicy || {};

        // Shortener handling
        if (this.shortenerDomains.has(domain)) {
            if (policy.blockShorteners) {
                score += 90;
                reasons.push('blocked_shortener');
            }
            const expansion = await this.expandShortUrl(rawUrl);
            redirectCount = expansion.redirects;
            if (expansion.url) {
                finalUrl = expansion.url;
                try {
                    urlObj = new URL(finalUrl);
                    domain = this.normalizeDomain(urlObj.hostname);
                    path = urlObj.pathname || '/';
                } catch (_) {
                    // Keep original parse if expansion fails silently
                }
            } else {
                score += 40; // Shortener could not be expanded
                reasons.push('shortener_unresolved');
            }
        }

        if (policy.blockIpLinks && net.isIP(domain) > 0) {
            score += 90;
            reasons.push('blocked_ip_link');
        }

        // Allow/block lists (per-guild overrides)
        const allowedDomains = options.domainLists?.allowed || new Set();
        const explicitlyAllowed = this.matchesDomainList(domain, allowedDomains);
        const builtInTrusted = this.matchesDomainList(domain, this.trustedDomains);
        const policyBlocked = reasons.includes('blocked_shortener') || reasons.includes('blocked_ip_link');
        if (explicitlyAllowed || (builtInTrusted && !policyBlocked)) {
            const reason = explicitlyAllowed ? 'custom_allowed_domain' : 'trusted_domain';
            const safeResult = { url: rawUrl, finalUrl, domain, score: 0, reasons: [reason], trusted: true };
            this.analysisCache.set(cacheKey, safeResult, 60 * 60 * 1000);
            return safeResult;
        }

        if (this.matchesDomainList(domain, options.domainLists?.blocked)) {
            score += 90;
            reasons.push('custom_blocked_domain');
        }

        if (this.matchesDomainList(domain, options.domainLists?.phishing)) {
            score += 85;
            reasons.push('custom_phishing_domain');
        }

        if (this.matchesDomainList(domain, options.domainLists?.ipLogger)) {
            score += 90;
            reasons.push('custom_ip_logger');
        }

        // Known IP logger
        if (this.matchesDomainList(domain, this.ipLoggerDomains)) {
            score += 90;
            reasons.push('ip_logger');
        }

        // Known phishing domain
        if (this.matchesDomainList(domain, this.phishingDomains)) {
            score += 85;
            reasons.push('phishing_domain');
            this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] ⚠️  PHISHING DOMAIN DETECTED: ${domain} (score: 85)`);
        }

        // Unicode spoofing
        const spoof = this.detectUnicodeSpoof(domain);
        if (spoof.spoofed) {
            score += 70;
            reasons.push('unicode_spoof');
        }

        // Lookalike domains
        const lookalike = this.detectLookalike(domain);
        if (lookalike.detected) {
            score += 65;
            reasons.push('lookalike_domain');
        }

        // Suspicious paths / payloads
        if (this.isSuspiciousPath(path, urlObj.search)) {
            score += 50;
            reasons.push('suspicious_path');
        }

        // Multiple redirects
        if (redirectCount >= 3) {
            score += 30;
            reasons.push('redirect_chain');
        }

        // Optional Safe Browsing check (opt-in, cached)
        if (options.safeBrowsing?.enabled && options.safeBrowsing.apiKey && finalUrl) {
            safeBrowsing = await this.checkSafeBrowsing(finalUrl, options.safeBrowsing.apiKey);
            if (safeBrowsing.flagged) {
                score = Math.max(score, 95);
                reasons.push('safe_browsing_match');
            }
        }

        score = Math.min(score, 100);

        const result = {
            url: rawUrl,
            finalUrl,
            domain,
            score,
            reasons,
            redirectCount,
            spoof,
            lookalike,
            safeBrowsing
        };

        this.analysisCache.set(cacheKey, result, 60 * 60 * 1000);
        return result;
    }

    async expandShortUrl(url) {
        const cached = this.expandCache.get(url);
        if (cached) return cached;

        try {
            const response = await axios.head(url, {
                timeout: 5000,
                maxRedirects: 5,
                validateStatus: (status) => status >= 200 && status < 400
            });
            const finalUrl = response.request?.res?.responseUrl || url;
            const redirects = response.request?._redirectable?._redirectCount || 0;
            const payload = { url: finalUrl, redirects };
            this.expandCache.set(url, payload, 60 * 60 * 1000);
            return payload;
        } catch (_) {
            const fallback = { url: null, redirects: 0 };
            this.expandCache.set(url, fallback, 60 * 60 * 1000);
            return fallback;
        }
    }

    detectUnicodeSpoof(domain) {
        let spoofed = false;
        let normalized = domain;
        for (const [char, replacement] of this.confusableMap.entries()) {
            if (domain.includes(char)) {
                spoofed = true;
                normalized = normalized.split(char).join(replacement);
            }
        }
        return { spoofed, normalized };
    }

    detectLookalike(domain) {
        const patterns = [/d[i1]sc[o0]rd/, /payp[a4]l/, /gith[uü]b/, /stea[mrn]/];
        if (patterns.some((p) => p.test(domain))) {
            return { detected: true, target: 'known_brand' };
        }

        for (const target of this.lookalikeTargets) {
            if (domain === target) continue;
            const distance = this.levenshtein(domain, target);
            if (distance <= 2) {
                return { detected: true, target };
            }
        }
        return { detected: false };
    }

    isSuspiciousPath(path, query = '') {
        const lowerPath = (path || '').toLowerCase();
        const lowerQuery = (query || '').toLowerCase();
        if (lowerPath.includes('/api/webhooks')) return true;
        if (/\.(exe|scr|bat|cmd|ps1)$/i.test(lowerPath)) return true;
        if (lowerQuery.includes('token') || lowerQuery.includes('auth')) return true;
        return false;
    }

    levenshtein(a, b) {
        const matrix = Array.from({ length: b.length + 1 }, () => []);
        for (let i = 0; i <= b.length; i++) matrix[i][0] = i;
        for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
        for (let i = 1; i <= b.length; i++) {
            for (let j = 1; j <= a.length; j++) {
                const cost = b.charAt(i - 1) === a.charAt(j - 1) ? 0 : 1;
                matrix[i][j] = Math.min(
                    matrix[i - 1][j] + 1,
                    matrix[i][j - 1] + 1,
                    matrix[i - 1][j - 1] + cost
                );
            }
        }
        return matrix[b.length][a.length];
    }

    buildCacheKey(rawUrl, options = {}) {
        const sbFlag = options.safeBrowsing?.enabled ? 'sb1' : 'sb0';
        const domainsKey = options.domainLists?.fingerprint || 'dom0';
        const shortenerFlag = options.phishingPolicy?.blockShorteners ? 'sh1' : 'sh0';
        const ipFlag = options.phishingPolicy?.blockIpLinks ? 'ip1' : 'ip0';
        return `${rawUrl}|${sbFlag}|${domainsKey}|${shortenerFlag}|${ipFlag}`;
    }

    resolveDomainLists(config = {}) {
        // Merge every column the dashboard / commands may write to. The
        // Anti-Phishing dashboard saves custom lists to `phishing_whitelist_domains`
        // and `phishing_blacklist_domains`, while legacy anti-links settings use the
        // `antilinks_*` columns. Read BOTH so dashboard changes actually take effect.
        const mergeSets = (...sets) => {
            const out = new Set();
            for (const set of sets) {
                if (!set) continue;
                for (const value of set) out.add(value);
            }
            return out;
        };

        const allowed = mergeSets(
            this.parseDomainList(config.antilinks_allowed_domains),
            this.parseDomainList(config.phishing_whitelist_domains)
        );
        const blocked = mergeSets(
            this.parseDomainList(config.antilinks_blocked_domains),
            this.parseDomainList(config.phishing_blacklist_domains)
        );
        const phishing = mergeSets(
            this.parseDomainList(config.antilinks_phishing_domains),
            this.parseDomainList(config.phishing_domains)
        );
        const ipLogger = this.parseDomainList(config.antilinks_iplogger_domains);

        const hasCustom = allowed.size > 0 || blocked.size > 0 || phishing.size > 0 || ipLogger.size > 0;
        const fingerprint = hasCustom
            ? [
                [...allowed].sort().join(','),
                [...blocked].sort().join(','),
                [...phishing].sort().join(','),
                [...ipLogger].sort().join(',')
            ].join('|')
            : '';

        return { allowed, blocked, phishing, ipLogger, hasCustom, fingerprint };
    }

    parseDomainList(rawValue) {
        if (!rawValue) return new Set();

        let arr = [];
        if (typeof rawValue === 'string') {
            const trimmed = rawValue.trim();
            if (trimmed.startsWith('[')) {
                try {
                    const parsed = JSON.parse(trimmed);
                    if (Array.isArray(parsed)) {
                        arr = parsed;
                    }
                } catch (_) {
                    arr = trimmed.split(',');
                }
            } else {
                arr = trimmed.split(',');
            }
        } else if (Array.isArray(rawValue)) {
            arr = rawValue;
        }

        return new Set(arr.map((d) => this.normalizeDomain(String(d || '')).trim()).filter(Boolean));
    }

    resolveSafeBrowsingConfig(config = {}) {
        const guildFlag = config.safe_browsing_enabled;
        const guildExplicitDisable = guildFlag === 0 || guildFlag === false || guildFlag === '0';
        const guildExplicitEnable = guildFlag === 1 || guildFlag === true || guildFlag === '1';

        const apiKey = config.safe_browsing_api_key || this.safeBrowsingApiKey;
        const enabled = !!apiKey && (guildExplicitEnable || (!guildExplicitDisable && this.safeBrowsingDefaultEnabled));

        return { enabled, apiKey };
    }

    async checkSafeBrowsing(url, apiKey) {
        const cacheKey = `${apiKey}:${url}`;
        const cached = this.safeBrowsingCache.get(cacheKey);
        if (cached) {
            return cached;
        }

        const body = {
            client: { clientId: 'discord-security-bot', clientVersion: '1.0.0' },
            threatInfo: {
                threatTypes: ['MALWARE', 'SOCIAL_ENGINEERING', 'UNWANTED_SOFTWARE', 'POTENTIALLY_HARMFUL_APPLICATION'],
                platformTypes: ['ANY_PLATFORM'],
                threatEntryTypes: ['URL'],
                threatEntries: [{ url }]
            }
        };

        try {
            const { data } = await axios.post(
                `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${apiKey}`,
                body,
                { timeout: 5000 }
            );

            const matches = Array.isArray(data?.matches) ? data.matches : [];
            const result = { flagged: matches.length > 0, matches };
            const ttl = result.flagged ? 60 * 60 * 1000 : 15 * 60 * 1000;
            this.safeBrowsingCache.set(cacheKey, result, ttl);
            return result;
        } catch (err) {
            const fallback = { flagged: false, matches: [], error: true };
            this.safeBrowsingCache.set(cacheKey, fallback, 5 * 60 * 1000);
            this.bot.logger?.warn && this.bot.logger.warn(`LinkAnalyzer: Safe Browsing lookup failed: ${err?.message || err}`);
            return fallback;
        }
    }

    async applyResponse(message, analyses, maxScore, config) {
        this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Max score: ${maxScore} - Determining action...`);

        const guildId = message.guildId;
        const userId = message.author.id;
        let dominated = false;

        if (maxScore < 30) {
            this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Score below 30, no action`);
            return { dominated: false };
        }

        // 30-50: log only
        if (maxScore < 50) {
            this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Score 30-50: Logging only`);
            await this.logIncident(message, analyses, maxScore, 'LOG');
            return { dominated: false };
        }

        if (config.__phishingEnabled) {
            return this.applyConfiguredPhishingResponse(message, analyses, maxScore, config);
        }

        // 50-70: delete + warn + notify
        if (maxScore < 70) {
            this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Score 50-70: Delete + Warn`);
            await this.deleteMessageSafe(message);
            await this.warnUser(message);
            await this.logIncident(message, analyses, maxScore, 'WARN');
            await this.notifyModerators(message, analyses, maxScore, 'WARN', config);
            dominated = true;
            return { dominated };
        }

        // 70+: delete + timeout + notify
        this.bot.logger?.info && this.bot.logger.info(`[LinkAnalyzer] Score 70+: Delete + Timeout`);
        await this.deleteMessageSafe(message);
        await this.warnUser(message);
        if (config.auto_action_enabled && message.member?.moderatable) {
            const durationMs = 30 * 60 * 1000;
            try {
                await message.member.timeout(durationMs, 'LinkAnalyzer: high-risk link');
            } catch (err) {
                this.bot.logger?.warn && this.bot.logger.warn(`LinkAnalyzer timeout failed: ${err?.message || err}`);
            }
        }
        await this.logIncident(message, analyses, maxScore, 'TIMEOUT');
        await this.notifyModerators(message, analyses, maxScore, 'TIMEOUT', config);

        // Emit to dashboard
        if (this.bot.eventEmitter) {
            await this.bot.eventEmitter.emitSecurityEvent(guildId, 'link_threat_detected', {
                executorId: userId,
                targetId: message.id,
                targetType: 'message',
                score: maxScore,
                action: 'TIMEOUT',
                urls: analyses.map(a => ({ url: a.url, score: a.score, reasons: a.reasons }))
            }).catch(() => {});
        }

        dominated = true;
        return { dominated };
    }

    parseIdList(rawValue) {
        try {
            const values = Array.isArray(rawValue)
                ? rawValue
                : JSON.parse(String(rawValue || '[]'));
            return new Set(Array.isArray(values) ? values.map(value => String(value)) : []);
        } catch {
            return new Set();
        }
    }

    async applyConfiguredPhishingResponse(message, analyses, score, config) {
        const legacyActions = {
            delete_warn: 'warn',
            delete_timeout: 'timeout',
            delete_kick: 'kick',
            delete_ban: 'ban'
        };
        const requested = String(config.phishing_action || 'delete').toLowerCase();
        let action = legacyActions[requested] || requested;
        if (!['delete', 'warn', 'timeout', 'kick', 'ban'].includes(action)) action = 'delete';

        const autoActionEnabled = config.auto_action_enabled !== false && config.auto_action_enabled !== 0;
        if (!autoActionEnabled && ['timeout', 'kick', 'ban'].includes(action)) action = 'delete';

        await this.deleteMessageSafe(message);
        if (action === 'warn') {
            await this.warnUser(message);
        } else if (action === 'timeout' && message.member?.moderatable) {
            await message.member.timeout(24 * 60 * 60 * 1000, 'DarkLock: phishing link').catch(error => {
                this.bot.logger?.warn?.(`LinkAnalyzer timeout failed: ${error.message || error}`);
            });
        } else if (action === 'kick' && message.member?.kickable) {
            await message.member.kick('DarkLock: phishing link').catch(error => {
                this.bot.logger?.warn?.(`LinkAnalyzer kick failed: ${error.message || error}`);
            });
        } else if (action === 'ban' && message.member?.bannable) {
            await message.member.ban({ reason: 'DarkLock: phishing link', deleteMessageSeconds: 86400 }).catch(error => {
                this.bot.logger?.warn?.(`LinkAnalyzer ban failed: ${error.message || error}`);
            });
        }

        await this.logIncident(message, analyses, score, action.toUpperCase());
        await this.notifyModerators(message, analyses, score, action.toUpperCase(), config);
        return { dominated: true };
    }

    async deleteMessageSafe(message) {
        try {
            this.bot.discordLogger?.markMessageRemoval(message, {
                event: 'link_filter_message_deleted',
                title: 'Unsafe Link Removed',
                module: 'Link Analyzer'
            });
            await message.delete();
        } catch (err) {
            this.bot.logger?.warn && this.bot.logger.warn(`LinkAnalyzer: failed to delete message ${message.id}: ${err?.message || err}`);
        }
    }

    async warnUser(message) {
        try {
            await message.channel.send({
                content: `${message.author}, your link was removed because it looks unsafe.`
            });
        } catch (err) {
            this.bot.logger?.debug && this.bot.logger.debug(`LinkAnalyzer: failed to warn user: ${err?.message || err}`);
        }
    }

    async logIncident(message, analyses, maxScore, action) {
        try {
            await this.bot.database.logSecurityIncident(
                message.guildId,
                'MALICIOUS_LINK',
                maxScore >= 70 ? 'CRITICAL' : 'HIGH',
                {
                    userId: message.author.id,
                    channelId: message.channelId,
                    score: maxScore,
                    action,
                    reason: this.describeReasons(analyses),
                    affected: analyses?.[0]?.domain || this.extractDomain(analyses?.[0]?.url),
                    module: 'Link Analyzer',
                    urls: analyses
                }
            );
        } catch (err) {
            this.bot.logger?.warn && this.bot.logger.warn(`LinkAnalyzer: failed to log incident: ${err?.message || err}`);
        }
    }

    async notifyModerators(message, analyses, maxScore, action, config) {
        try {
            // logIncident already routed the event through DiscordLogger.
            if (this.bot.discordLogger) return;
            // Use the new security notifications system if available
            if (this.bot.securityNotifications) {
                const topAnalysis = analyses?.[0] || {};
                const threatType = maxScore >= 70 ? 'phishing' : 'blocked';
                await this.bot.securityNotifications.sendLinkNotification(message.guild, {
                    user: message.author,
                    userId: message.author.id,
                    channelId: message.channelId,
                    link: topAnalysis.finalUrl || topAnalysis.url,
                    threatType,
                    action,
                    domain: topAnalysis.domain || this.extractDomain(topAnalysis.url)
                });
                return;
            }

            // Fallback: original notification (no buttons)
            const { resolveSecurityLogChannel } = require('../utils/logChannel');
            const logChannel = resolveSecurityLogChannel(message.guild, config || {}, ['phishing_log_channel']);
            if (!logChannel) return;

            const top = analyses?.find((a) => (a.score || 0) > 0) || analyses?.[0] || {};
            const reasonCategory = this.describeReasons(analyses);
            const blockedUrls = analyses
                .filter((a) => (a.score || 0) > 0)
                .map((a) => a.finalUrl || a.url)
                .slice(0, 5);

            const embed = {
                title: '🚫 Suspicious Link Detected',
                color: maxScore >= 70 ? 0xff0000 : 0xffa500,
                fields: [
                    { name: 'User', value: `${message.author} (${message.author.id})`, inline: true },
                    { name: 'Channel', value: `<#${message.channelId}>`, inline: true },
                    { name: 'Action', value: String(action || 'none'), inline: true },
                    { name: 'Domain', value: (top.domain || this.extractDomain(top.url) || 'unknown').substring(0, 200), inline: true },
                    { name: 'Score', value: `${maxScore}`, inline: true },
                    { name: 'Reason', value: reasonCategory.substring(0, 256) || 'suspicious_link', inline: true },
                    { name: 'Blocked URL(s)', value: (blockedUrls.join('\n') || (top.finalUrl || top.url || 'n/a')).substring(0, 1000) },
                    { name: 'Message ID', value: `\`${message.id}\``, inline: true }
                ],
                timestamp: new Date().toISOString()
            };

            await logChannel.send({ embeds: [embed] });
        } catch (err) {
            this.bot.logger?.debug && this.bot.logger.debug(`LinkAnalyzer: notify failed: ${err?.message || err}`);
        }
    }

    /**
     * Turn raw analysis reason codes into a short human-readable category label.
     */
    describeReasons(analyses = []) {
        const labels = {
            custom_blocked_domain: 'Custom blocklist',
            custom_phishing_domain: 'Custom phishing list',
            custom_ip_logger: 'Custom IP logger list',
            ip_logger: 'IP logger',
            phishing_domain: 'Known bad/preset domain',
            unicode_spoof: 'Unicode spoofing',
            lookalike_domain: 'Lookalike domain',
            suspicious_path: 'Suspicious path/payload',
            shortener_unresolved: 'Suspicious shortener',
            redirect_chain: 'Redirect chain',
            safe_browsing_match: 'Safe Browsing match'
        };
        const seen = new Set();
        for (const a of analyses || []) {
            for (const r of a.reasons || []) {
                if (labels[r]) seen.add(labels[r]);
            }
        }
        return [...seen].join(', ');
    }

    extractDomain(url) {
        try {
            return new URL(url).hostname;
        } catch {
            return url?.split('/')[2] || 'unknown';
        }
    }
}

module.exports = LinkAnalyzer;
