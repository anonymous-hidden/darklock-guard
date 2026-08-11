/**
 * ConfigService - Typed, versioned configuration with validation and live sync
 * Single source of truth for guild configuration
 */

const EventEmitter = require('events');
const crypto = require('crypto');
const { resolveGuildEntitlement, applyEntitlementMask, enforceTierLimits } = require('./tier-enforcement');

class ConfigService extends EventEmitter {
    constructor(bot) {
        super();
        this.bot = bot;
        this.cache = new Map(); // guildId -> { config, version, lastUpdated }
        this.cacheTTL = 5 * 60 * 1000; // 5 minutes
        this.lastKnownGood = new Map(); // guildId -> config (fallback)
        
        // Schema for validation
        this.schema = {
            // Security settings
            anti_spam_enabled: { type: 'boolean', default: false },
            anti_raid_enabled: { type: 'boolean', default: false },
            raid_join_threshold: { type: 'number', min: 2, max: 100, default: 10 },
            raid_time_window: { type: 'number', min: 1, max: 300, default: 10 },
            raid_action: { type: 'string', enum: ['alert_only', 'verify', 'quarantine', 'kick', 'ban', 'lockdown'], default: 'quarantine' },
            antinuke_enabled: { type: 'boolean', default: false },
            antinuke_role_limit: { type: 'number', min: 1, max: 50, default: 3 },
            antinuke_channel_limit: { type: 'number', min: 1, max: 50, default: 3 },
            antinuke_ban_limit: { type: 'number', min: 1, max: 50, default: 3 },
            antinuke_window: { type: 'number', min: 5, max: 120, default: 10 },
            antinuke_punishment: { type: 'string', enum: ['kick', 'ban', 'remove_roles', 'timeout'], default: 'kick' },
            antinuke_protections: { type: 'json_object', default: {} },
            antinuke_whitelist: { type: 'json_array', default: [] },
            anti_phishing_enabled: { type: 'boolean', default: false },
            anti_links_enabled: { type: 'boolean', default: false },
            auto_mod_enabled: { type: 'boolean', default: false },
            antispam_flood_messages: { type: 'number', min: 2, max: 100, default: 5 },
            antispam_flood_seconds: { type: 'number', min: 1, max: 300, default: 10 },
            antilinks_allowed_domains: { type: 'json_array', default: [] },
            antilinks_blocked_domains: { type: 'json_array', default: [] },
            safe_browsing_enabled: { type: 'boolean', default: false },
            phishing_action: { type: 'string', enum: ['delete', 'warn', 'timeout', 'kick', 'ban'], default: 'delete' },
            phishing_log_all: { type: 'boolean', default: true },
            phishing_dm_user: { type: 'boolean', default: true },
            phishing_sensitivity: { type: 'string', enum: ['low', 'medium', 'high'], default: 'medium' },
            phishing_block_shorteners: { type: 'boolean', default: false },
            phishing_block_ip_links: { type: 'boolean', default: false },
            phishing_blacklist_domains: { type: 'json_array', default: [] },
            phishing_whitelist_domains: { type: 'json_array', default: [] },
            phishing_ignored_channels: { type: 'json_array', default: [] },
            emoji_spam_enabled: { type: 'boolean', default: false },
            emoji_spam_max: { type: 'number', min: 3, max: 100, default: 10 },
            sticker_spam_max: { type: 'number', min: 1, max: 10, default: 5 },
            emoji_spam_action: { type: 'string', enum: ['log', 'delete', 'warn', 'delete_warn', 'timeout', 'kick', 'ban'], default: 'delete' },
            
            // Verification settings
            verification_enabled: { type: 'boolean', default: false },
            verification_method: { type: 'string', enum: ['button', 'code', 'staff', 'rules', 'web'], default: 'button' },
            unverified_role_id: { type: 'snowflake', default: null },
            verified_role_id: { type: 'snowflake', default: null },
            verification_channel_id: { type: 'snowflake', default: null },
            verification_timeout_minutes: { type: 'number', min: 0, max: 10080, default: 0 },
            verification_min_account_age_days: { type: 'number', min: 0, max: 3650, default: 0 },
            verification_staff_role_id: { type: 'snowflake', default: null },
            verification_staff_channel_id: { type: 'snowflake', default: null },
            verification_max_attempts: { type: 'number', min: 1, max: 10, default: 3 },
            verification_cooldown: { type: 'number', min: 0, max: 3600, default: 30 },
            verification_timeout_action: { type: 'string', enum: ['none', 'kick', 'timeout'], default: 'none' },
            verification_deny_action: { type: 'string', enum: ['none', 'kick', 'timeout'], default: 'none' },
            verification_bot_action: { type: 'string', enum: ['ignore', 'require'], default: 'ignore' },
            verification_bypass_roles: { type: 'json_array', default: [] },
            verification_bypass_users: { type: 'json_array', default: [] },
            verification_dm_instructions: { type: 'boolean', default: true },
            verification_dm_result: { type: 'boolean', default: true },
            verification_delete_response_after_success: { type: 'boolean', default: false },
            verification_embed_title: { type: 'string', maxLength: 256, default: 'Verify to enter' },
            verification_embed_description: { type: 'string', maxLength: 4000, default: 'Confirm that you are ready to follow the server rules.' },
            verification_button_label: { type: 'string', maxLength: 80, default: 'Verify' },
            verification_rules_text: { type: 'string', maxLength: 1500, default: 'I have read and agree to follow the server rules.' },
            verified_welcome_channel_id: { type: 'snowflake', default: null },
            verified_welcome_message: { type: 'string', maxLength: 2000, default: "You're verified. Welcome in." },
            
            // Welcome settings
            welcome_enabled: { type: 'boolean', default: false },
            welcome_channel: { type: 'snowflake', default: null },
            welcome_message: { type: 'string', maxLength: 2000, default: 'Welcome {user} to {server}!' },
            welcome_embed_enabled: { type: 'boolean', default: false },
            welcome_ping_user: { type: 'boolean', default: false },
            welcome_delete_after: { type: 'number', min: 0, max: 86400, default: 0 },
            goodbye_enabled: { type: 'boolean', default: false },
            goodbye_channel: { type: 'snowflake', default: null },
            goodbye_message: { type: 'string', maxLength: 2000, default: 'Goodbye {user}!' },
            
            // Moderation settings
            log_channel_id: { type: 'snowflake', default: null },
            mod_log_channel: { type: 'snowflake', default: null },
            alert_channel: { type: 'snowflake', default: null },
            mod_role_id: { type: 'snowflake', default: null },
            admin_role_id: { type: 'snowflake', default: null },
            notification_settings: { type: 'json_object', default: {} },
            mute_role_id: { type: 'snowflake', default: null },
            protected_roles: { type: 'json_array', default: [] },
            dm_on_warn: { type: 'boolean', default: true },
            dm_on_kick: { type: 'boolean', default: true },
            dm_on_ban: { type: 'boolean', default: true },
            max_warnings: { type: 'number', min: 1, max: 20, default: 3 },
            warning_action: { type: 'string', enum: ['timeout', 'kick', 'ban', 'none'], default: 'timeout' },
            
            // Escalation settings
            escalation_warn_to_timeout: { type: 'number', min: 1, max: 20, default: 3 },
            escalation_timeout_to_kick: { type: 'number', min: 1, max: 10, default: 2 },
            escalation_kick_to_ban: { type: 'number', min: 1, max: 5, default: 1 },
            offense_decay_days: { type: 'number', min: 1, max: 365, default: 30 },
            
            // Tickets
            tickets_enabled: { type: 'boolean', default: false },
            ticket_category_id: { type: 'snowflake', default: null },
            ticket_channel_id: { type: 'snowflake', default: null },
            ticket_staff_role: { type: 'snowflake', default: null },
            ticket_manage_role: { type: 'snowflake', default: null },
            ticket_log_channel: { type: 'snowflake', default: null },
            ticket_welcome_message: { type: 'string', maxLength: 2000, default: 'Thank you for creating a ticket!' },
            ticket_categories: { type: 'json_array', default: [] },
            ticket_max_open: { type: 'number', min: 1, max: 10, default: 1 },
            ticket_autoclose_hours: { type: 'number', min: 1, max: 720, default: 72 },

            // Role automation
            autorole_enabled: { type: 'boolean', default: false },
            autorole_delay_seconds: { type: 'number', min: 0, max: 300, default: 0 },
            autorole_bypass_bots: { type: 'boolean', default: true },
            reactionroles_enabled: { type: 'boolean', default: false },
            reaction_roles_enabled: { type: 'boolean', default: false },

            // Optional per-guild activity statistics. Required moderation and
            // security records are governed by their own retention policies.
            optional_stats_disabled: { type: 'boolean', default: false },
            
            // AI features
            ai_enabled: { type: 'boolean', default: false }
        };
    }

    /**
     * Validate a single value against schema
     */
    isWritableConfigKey(key) {
        const normalizedKey = String(key || '');
        const database = this.bot?.database;
        if (typeof database?.isValidConfigColumn === 'function') {
            return database.isValidConfigColumn(normalizedKey);
        }

        const allowlist = database?.constructor?.VALID_CONFIG_COLUMNS;
        if (allowlist instanceof Set) return allowlist.has(normalizedKey);

        // Schema-only validation is useful before the database is initialized,
        // but update() still fails closed unless a database is available.
        return Object.prototype.hasOwnProperty.call(this.schema, normalizedKey);
    }

    validateUnschematizedValue(key, value) {
        if (value === undefined) return { valid: false, error: `${key} cannot be undefined` };
        if (value === null || typeof value === 'boolean') return { valid: true, value };
        if (typeof value === 'number') {
            return Number.isFinite(value)
                ? { valid: true, value }
                : { valid: false, error: `${key} must be a finite number` };
        }
        if (typeof value === 'string') {
            return value.length <= 65535
                ? { valid: true, value }
                : { valid: false, error: `${key} exceeds the maximum stored length` };
        }
        if (Array.isArray(value) || (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype)) {
            const serialized = JSON.stringify(value);
            return serialized.length <= 65535
                ? { valid: true, value: serialized }
                : { valid: false, error: `${key} exceeds the maximum stored length` };
        }
        return { valid: false, error: `${key} has an unsupported value type` };
    }

    validateValue(key, value) {
        if (!this.isWritableConfigKey(key)) {
            return { valid: false, error: `${key} is not a supported configuration setting` };
        }

        const rule = this.schema[key];
        if (!rule) return this.validateUnschematizedValue(key, value);
        
        // Handle null/undefined
        if (value === null || value === undefined) {
            return { valid: true, value: rule.default };
        }

        switch (rule.type) {
            case 'boolean':
                if (typeof value === 'boolean') return { valid: true, value };
                if (value === 1 || value === '1' || value === 'true') return { valid: true, value: true };
                if (value === 0 || value === '0' || value === 'false') return { valid: true, value: false };
                return { valid: false, error: `${key} must be boolean` };

            case 'number':
                const num = Number(value);
                if (isNaN(num)) return { valid: false, error: `${key} must be a number` };
                if (rule.min !== undefined && num < rule.min) return { valid: false, error: `${key} must be >= ${rule.min}` };
                if (rule.max !== undefined && num > rule.max) return { valid: false, error: `${key} must be <= ${rule.max}` };
                return { valid: true, value: num };

            case 'string':
                const str = String(value);
                if (rule.maxLength && str.length > rule.maxLength) return { valid: false, error: `${key} exceeds max length ${rule.maxLength}` };
                if (rule.enum && !rule.enum.includes(str)) return { valid: false, error: `${key} must be one of: ${rule.enum.join(', ')}` };
                return { valid: true, value: str };

            case 'snowflake':
                if (!value) return { valid: true, value: null };
                const snowflake = String(value);
                if (!/^\d{17,20}$/.test(snowflake)) return { valid: false, error: `${key} must be a valid Discord ID` };
                return { valid: true, value: snowflake };

            case 'json_array':
                if (Array.isArray(value)) return { valid: true, value: JSON.stringify(value) };
                if (typeof value === 'string') {
                    try {
                        const parsed = JSON.parse(value);
                        if (Array.isArray(parsed)) return { valid: true, value: JSON.stringify(parsed) };
                    } catch {}
                }
                return { valid: false, error: `${key} must be a JSON array` };

            case 'json_object':
                if (value && typeof value === 'object' && !Array.isArray(value)) {
                    return { valid: true, value: JSON.stringify(value) };
                }
                if (typeof value === 'string') {
                    try {
                        const parsed = JSON.parse(value);
                        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                            return { valid: true, value: JSON.stringify(parsed) };
                        }
                    } catch {}
                }
                return { valid: false, error: `${key} must be a JSON object` };

            default:
                return { valid: true, value };
        }
    }

    /**
     * Validate entire config object
     */
    validateConfig(config) {
        const errors = [];
        const validated = {};

        for (const [key, value] of Object.entries(config)) {
            const result = this.validateValue(key, value);
            if (!result.valid) {
                errors.push(result.error);
            } else {
                validated[key] = result.value;
            }
        }

        return { valid: errors.length === 0, errors, config: validated };
    }

    /**
     * Generate config version hash
     */
    generateVersion(config) {
        const str = JSON.stringify(config);
        return crypto.createHash('sha256').update(str).digest('hex').slice(0, 8);
    }

    normalizeComparableValue(key, value) {
        if (value === null || value === undefined) return value;
        const rule = this.schema[key];
        if (!rule) return value;

        if (rule.type === 'boolean') {
            return value === true || value === 1 || value === '1' || value === 'true';
        }
        if (rule.type === 'number') return Number(value);
        if (rule.type === 'snowflake' || rule.type === 'string') return String(value);
        if (rule.type === 'json_array' || rule.type === 'json_object') {
            try {
                return typeof value === 'string' ? JSON.parse(value) : value;
            } catch {
                return value;
            }
        }
        return value;
    }

    valuesEqual(key, left, right) {
        return JSON.stringify(this.normalizeComparableValue(key, left)) ===
            JSON.stringify(this.normalizeComparableValue(key, right));
    }

    /**
     * Get guild config with caching
     */
    async get(guildId, forceRefresh = false) {
        const cached = this.cache.get(guildId);
        
        if (!forceRefresh && cached && Date.now() - cached.lastUpdated < this.cacheTTL) {
            return cached.config;
        }

        try {
            const config = await this.bot.database?.getGuildConfig(guildId);
            if (config) {
                const version = this.generateVersion(config);
                this.cache.set(guildId, { config, version, lastUpdated: Date.now() });
                this.lastKnownGood.set(guildId, config);
                return config;
            }
        } catch (err) {
            this.bot.logger?.warn(`[ConfigService] Failed to fetch config for ${guildId}: ${err.message}`);
        }

        // Fallback to last known good
        return this.lastKnownGood.get(guildId) || {};
    }

    /**
     * Update guild config with validation and live sync
     */
    async update(guildId, updates, userId = 'System') {
        const database = this.bot?.database;
        if (!database || typeof database.updateGuildConfig !== 'function' || typeof database.getGuildConfig !== 'function') {
            return { success: false, errors: ['Configuration database is unavailable'] };
        }

        // Validate updates
        const validation = this.validateConfig(updates);
        if (!validation.valid) {
            return { success: false, errors: validation.errors };
        }

        // Enforce tier limits — strip out features the guild's plan doesn't allow
        const tierResult = await enforceTierLimits(this.bot, guildId, validation.config);
        if (tierResult.blocked.length > 0) {
            this.bot.logger?.warn(
                `[ConfigService] Tier-blocked keys for ${guildId}: ${tierResult.blocked.join(', ')} (tier: ${tierResult.tier})`
            );
        }
        // Only write the allowed keys
        const allowedUpdates = tierResult.allowed;
        if (Object.keys(allowedUpdates).length === 0) {
            return {
                success: false,
                errors: [`All settings blocked by tier (${tierResult.tier}). Upgrade to ${tierResult.requiredTier} to modify these settings.`],
                blocked: tierResult.blocked,
                requiredTier: tierResult.requiredTier
            };
        }

        // Get current config for diff
        const current = await this.get(guildId);
        const oldVersion = this.generateVersion(current);

        try {
            // Atomic update in database
            const writeResult = await database.updateGuildConfig(guildId, allowedUpdates);
            if (writeResult?.rejectedKeys?.length) {
                return {
                    success: false,
                    errors: [`Unsupported settings: ${writeResult.rejectedKeys.join(', ')}`],
                    rejected: writeResult.rejectedKeys
                };
            }
            if (!writeResult || Number(writeResult.changes) < 1) {
                return { success: false, errors: ['Configuration was not persisted'] };
            }

            const newConfig = writeResult.config || await database.getGuildConfig(guildId);
            if (!newConfig || typeof newConfig !== 'object') {
                return { success: false, errors: ['Configuration could not be verified after saving'] };
            }

            const mismatchedKeys = Object.entries(allowedUpdates)
                .filter(([key, expected]) => !this.valuesEqual(key, newConfig[key], expected))
                .map(([key]) => key);
            if (mismatchedKeys.length > 0) {
                this.invalidate(guildId);
                return {
                    success: false,
                    errors: [`Configuration verification failed for: ${mismatchedKeys.join(', ')}`]
                };
            }

            const newVersion = this.generateVersion(newConfig);
            this.cache.set(guildId, { config: newConfig, version: newVersion, lastUpdated: Date.now() });
            this.lastKnownGood.set(guildId, newConfig);
            const mutationId = crypto.randomUUID();
            const persistedChanges = {};

            // Emit change events for each modified key
            for (const key of Object.keys(allowedUpdates)) {
                const oldValue = current[key];
                const newValue = newConfig[key];
                if (!this.valuesEqual(key, oldValue, newValue)) {
                    persistedChanges[key] = newValue;
                    // Save to history
                    await this.saveHistory(guildId, userId, key, oldValue, newValue);
                    
                    // Emit live update event
                    this.emit('configChanged', {
                        guildId,
                        userId,
                        key,
                        oldValue,
                        newValue,
                        oldVersion,
                        newVersion,
                        mutationId,
                        historyRecorded: true
                    });
                    
                    // Notify bot's setting change listeners
                    if (typeof this.bot.emitSettingChange === 'function') {
                        await Promise.resolve(this.bot.emitSettingChange(
                            guildId,
                            userId,
                            key,
                            newValue,
                            oldValue,
                            'config_service',
                            { mutationId, historyRecorded: true }
                        ));
                    }
                }
            }

            // Broadcast to dashboard
            if (Object.keys(persistedChanges).length > 0) {
                this.broadcastUpdate(guildId, persistedChanges, newVersion);
            }

            const result = {
                success: true,
                version: newVersion,
                config: newConfig,
                changedKeys: Object.keys(persistedChanges),
                mutationId
            };
            if (tierResult.blocked.length > 0) {
                result.blocked = tierResult.blocked;
                result.requiredTier = tierResult.requiredTier;
            }
            return result;
        } catch (err) {
            this.bot.logger?.error(`[ConfigService] Update failed for ${guildId}: ${err.message}`);
            return { success: false, errors: [err.message] };
        }
    }

    /**
     * Atomic toggle for boolean settings
     */
    async toggle(guildId, key, userId = 'System') {
        const current = await this.get(guildId);
        const rule = this.schema[key];
        
        if (!rule || rule.type !== 'boolean') {
            return { success: false, errors: [`${key} is not a toggleable setting`] };
        }

        const newValue = !current[key];
        return this.update(guildId, { [key]: newValue }, userId);
    }

    /**
     * Save config change to history
     */
    async saveHistory(guildId, userId, key, oldValue, newValue) {
        try {
            if (/(token|secret|password|credential|api[_-]?key|authorization|cookie|notification_settings|webhook.*(?:url|token|secret))/i.test(String(key))) {
                return;
            }
            await this.bot.database?.run(
                `INSERT INTO settings_history (guild_id, user_id, setting_key, old_value, new_value, timestamp)
                 VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
                [guildId, userId, key, JSON.stringify(oldValue), JSON.stringify(newValue)]
            );
        } catch (err) {
            this.bot.logger?.warn(`[ConfigService] Failed to save history: ${err.message}`);
        }
    }

    /**
     * Rollback to previous config version
     */
    async rollback(guildId, key, userId = 'System') {
        try {
            const history = await this.bot.database?.get(
                `SELECT old_value FROM settings_history 
                 WHERE guild_id = ? AND setting_key = ? 
                 ORDER BY timestamp DESC LIMIT 1`,
                [guildId, key]
            );

            if (!history) {
                return { success: false, errors: ['No history found for this setting'] };
            }

            const oldValue = JSON.parse(history.old_value);
            return this.update(guildId, { [key]: oldValue }, userId);
        } catch (err) {
            return { success: false, errors: [err.message] };
        }
    }

    /**
     * Broadcast config update to dashboard via WebSocket
     */
    broadcastUpdate(guildId, config, version) {
        try {
            if (this.bot.dashboard && typeof this.bot.dashboard.broadcastToGuild === 'function') {
                this.bot.dashboard.broadcastToGuild(guildId, {
                    type: 'CONFIG_UPDATE',
                    config,
                    version,
                    timestamp: Date.now()
                });
            }
        } catch {}
    }

    /**
     * Resolve the effective config for a guild: raw config masked by tier limits.
     * This is what the bot runtime should use — pro/enterprise features are zeroed
     * out if the guild doesn't have the required subscription.
     * 
     * @param {string} guildId
     * @param {boolean} forceRefresh - bypass cache
     * @returns {Promise<Object>} tier-masked config
     */
    async resolveEffective(guildId, forceRefresh = false) {
        const raw = await this.get(guildId, forceRefresh);
        const entitlement = await resolveGuildEntitlement(this.bot, guildId);
        return applyEntitlementMask(raw, entitlement);
    }

    /**
     * Invalidate cache for guild
     */
    invalidate(guildId) {
        this.cache.delete(guildId);
    }

    /**
     * Get default config with all schema defaults
     */
    getDefaults() {
        const defaults = {};
        for (const [key, rule] of Object.entries(this.schema)) {
            defaults[key] = rule.default;
        }
        return defaults;
    }

    /**
     * Initialize config for new guild
     */
    async initializeGuild(guildId) {
        const existing = await this.get(guildId);
        if (!existing || Object.keys(existing).length === 0) {
            const defaults = this.getDefaults();
            await this.bot.database?.run(
                `INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)`,
                [guildId]
            );
            return defaults;
        }
        return existing;
    }

    /**
     * Initialize service (optional cache warmup)
     */
    async initialize() {
        try {
            const guilds = this.bot.client?.guilds?.cache;
            if (!guilds || guilds.size === 0) return;

            for (const guild of guilds.values()) {
                await this.initializeGuild(guild.id);
            }
        } catch (err) {
            this.bot.logger?.warn && this.bot.logger.warn(`[ConfigService] Initialize warning: ${err.message}`);
        }
    }
}

module.exports = ConfigService;
