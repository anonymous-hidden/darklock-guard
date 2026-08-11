/**
 * Idempotent Database Migration Runner
 * Safe for production - runs on every startup, tracks applied migrations
 * Works with SQLite (default) and MySQL-compatible APIs
 */

const fs = require('fs');
const path = require('path');

class MigrationRunner {
    /**
     * @param {Object} db - Database adapter with run/get/all methods
     * @param {Object} logger - Logger instance (optional)
     */
    constructor(db, logger = console) {
        this.db = db;
        this.logger = logger;
        this.lockFile = path.join(process.cwd(), 'data', '.migration.lock');
    }

    // ═══════════════════════════════════════════════════════════════════
    // DATABASE ADAPTER HELPERS
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Execute a query (INSERT, UPDATE, CREATE, etc)
     */
    async execSQL(sql, params = []) {
        // Support different DB APIs
        if (typeof this.db.run === 'function') {
            return new Promise((resolve, reject) => {
                this.db.run(sql, params, function(err) {
                    if (err) reject(err);
                    else resolve({ changes: this.changes, lastID: this.lastID });
                });
            });
        }
        if (typeof this.db.execute === 'function') {
            return this.db.execute(sql, params);
        }
        if (typeof this.db.query === 'function') {
            return this.db.query(sql, params);
        }
        throw new Error('Unsupported database adapter');
    }

    /**
     * Get single row
     */
    async get(sql, params = []) {
        if (typeof this.db.get === 'function') {
            return new Promise((resolve, reject) => {
                this.db.get(sql, params, (err, row) => {
                    if (err) reject(err);
                    else resolve(row);
                });
            });
        }
        const rows = await this.all(sql, params);
        return rows[0];
    }

    /**
     * Get all rows
     */
    async all(sql, params = []) {
        if (typeof this.db.all === 'function') {
            return new Promise((resolve, reject) => {
                this.db.all(sql, params, (err, rows) => {
                    if (err) reject(err);
                    else resolve(rows || []);
                });
            });
        }
        if (typeof this.db.query === 'function') {
            const [rows] = await this.db.query(sql, params);
            return rows || [];
        }
        throw new Error('Unsupported database adapter');
    }

    // ═══════════════════════════════════════════════════════════════════
    // LOCK MANAGEMENT
    // ═══════════════════════════════════════════════════════════════════

    acquireLock() {
        const dataDir = path.dirname(this.lockFile);
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        if (fs.existsSync(this.lockFile)) {
            try {
                const lockData = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
                const lockAge = Date.now() - lockData.timestamp;

                // Stale lock (> 10 minutes)
                if (lockAge > 10 * 60 * 1000) {
                    this.logger.warn('⚠️ Removing stale migration lock');
                    fs.unlinkSync(this.lockFile);
                } else {
                    throw new Error(`Migration in progress (PID: ${lockData.pid}, Age: ${Math.round(lockAge/1000)}s)`);
                }
            } catch (e) {
                if (e.message.includes('Migration in progress')) throw e;
                // Corrupted lock file, remove it
                fs.unlinkSync(this.lockFile);
            }
        }

        fs.writeFileSync(this.lockFile, JSON.stringify({
            pid: process.pid,
            timestamp: Date.now(),
            hostname: require('os').hostname()
        }));
    }

    releaseLock() {
        try {
            if (fs.existsSync(this.lockFile)) {
                fs.unlinkSync(this.lockFile);
            }
        } catch (e) {
            this.logger.warn('Could not release migration lock:', e.message);
        }
    }

    // ═══════════════════════════════════════════════════════════════════
    // SCHEMA INTROSPECTION
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Check if table exists
     */
    async tableExists(tableName) {
        try {
            const result = await this.get(
                `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
                [tableName]
            );
            return !!result;
        } catch (e) {
            // MySQL fallback
            try {
                const [rows] = await this.db.query(`SHOW TABLES LIKE ?`, [tableName]);
                return rows && rows.length > 0;
            } catch {
                return false;
            }
        }
    }

    // SECURITY: Validate SQL identifiers to prevent injection
    // Only allows alphanumeric characters and underscores
    static validateIdentifier(name) {
        if (typeof name !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(name)) {
            throw new Error(`Invalid SQL identifier: ${name}`);
        }
        return name;
    }

    /**
     * Check if column exists in table
     */
    async columnExists(tableName, columnName) {
        MigrationRunner.validateIdentifier(tableName);
        MigrationRunner.validateIdentifier(columnName);
        try {
            // SQLite - PRAGMA doesn't support parameterized table names,
            // so we validate the identifier strictly above
            const columns = await this.all(`PRAGMA table_info("${tableName}")`);
            return columns.some(col => col.name === columnName);
        } catch (e) {
            // MySQL fallback
            try {
                const [rows] = await this.db.query(
                    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=? AND COLUMN_NAME=?`,
                    [tableName, columnName]
                );
                return rows && rows.length > 0;
            } catch {
                return false;
            }
        }
    }

    /**
     * Safely add column if not exists
     */
    async safeAddColumn(table, column, definition) {
        MigrationRunner.validateIdentifier(table);
        MigrationRunner.validateIdentifier(column);
        // Validate definition only allows safe SQL type keywords
        if (typeof definition !== 'string' || !/^[A-Z ]+(\([0-9,]+\))?( DEFAULT .+)?$/i.test(definition.trim())) {
            throw new Error(`Invalid column definition: ${definition}`);
        }

        if (await this.columnExists(table, column)) {
            return { added: false, reason: 'already_exists' };
        }

        await this.execSQL(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`);
        return { added: true };
    }

    /**
     * Safely create table if not exists
     */
    async safeCreateTable(tableName, createSQL) {
        if (await this.tableExists(tableName)) {
            return { created: false, reason: 'already_exists' };
        }

        await this.execSQL(createSQL);
        return { created: true };
    }

    // ═══════════════════════════════════════════════════════════════════
    // MIGRATION TRACKING
    // ═══════════════════════════════════════════════════════════════════

    async ensureMigrationTable() {
        await this.execSQL(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                version TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                batch INTEGER NOT NULL,
                applied_at TEXT DEFAULT CURRENT_TIMESTAMP,
                execution_time_ms INTEGER,
                status TEXT DEFAULT 'applied'
            )
        `);
    }

    async isApplied(version) {
        const row = await this.get(
            `SELECT id FROM schema_migrations WHERE version = ? AND status = 'applied'`,
            [version]
        );
        return !!row;
    }

    async recordMigration(version, name, batch, executionTime) {
        await this.execSQL(`
            INSERT INTO schema_migrations (version, name, batch, execution_time_ms, status)
            VALUES (?, ?, ?, ?, 'applied')
        `, [version, name, batch, executionTime]);
    }

    // ═══════════════════════════════════════════════════════════════════
    // MIGRATION DEFINITIONS
    // ═══════════════════════════════════════════════════════════════════

    getMigrations() {
        return [
            {
                version: '001_verified_at',
                name: 'Add verified_at columns',
                up: async () => {
                    await this.safeAddColumn('user_records', 'verified_at', 'DATETIME');
                    await this.safeAddColumn('user_records', 'verification_reason', 'TEXT');
                }
            },
            {
                version: '002_welcome_goodbye',
                name: 'Add welcome/goodbye columns',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'goodbye_enabled', 'INTEGER DEFAULT 0');
                    await this.safeAddColumn('guild_configs', 'goodbye_channel', 'TEXT');
                    await this.safeAddColumn('guild_configs', 'goodbye_message', 'TEXT');
                    await this.safeAddColumn('guild_configs', 'verified_welcome_channel_id', 'TEXT');
                    await this.safeAddColumn('guild_configs', 'verified_welcome_enabled', 'INTEGER DEFAULT 0');
                }
            },
            {
                version: '003_strikes',
                name: 'Create user_strikes table',
                up: async () => {
                    await this.safeCreateTable('user_strikes', `
                        CREATE TABLE user_strikes (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            moderator_id TEXT NOT NULL,
                            reason TEXT,
                            points INTEGER DEFAULT 1,
                            expires_at DATETIME,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    // Index for fast lookups
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_strikes_guild_user ON user_strikes(guild_id, user_id)`).catch(() => {});
                }
            },
            {
                version: '004_quarantine',
                name: 'Create quarantine table',
                up: async () => {
                    await this.safeCreateTable('quarantined_users', `
                        CREATE TABLE quarantined_users (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            reason TEXT,
                            quarantined_by TEXT,
                            original_roles TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            released_at DATETIME,
                            status TEXT DEFAULT 'active'
                        )
                    `);
                    await this.safeAddColumn('guild_configs', 'quarantine_role_id', 'TEXT');
                }
            },
            {
                version: '005_appeals',
                name: 'Create appeals table',
                up: async () => {
                    await this.safeCreateTable('appeals', `
                        CREATE TABLE appeals (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            action_type TEXT NOT NULL,
                            action_id TEXT,
                            reason TEXT,
                            status TEXT DEFAULT 'pending',
                            reviewed_by TEXT,
                            reviewed_at DATETIME,
                            notes TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                }
            },
            {
                version: '006_modmail',
                name: 'Create modmail tables',
                up: async () => {
                    await this.safeCreateTable('modmail_threads', `
                        CREATE TABLE modmail_threads (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            channel_id TEXT,
                            status TEXT DEFAULT 'open',
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            closed_at DATETIME,
                            closed_by TEXT
                        )
                    `);
                    await this.safeCreateTable('modmail_messages', `
                        CREATE TABLE modmail_messages (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            thread_id INTEGER NOT NULL,
                            author_id TEXT NOT NULL,
                            content TEXT,
                            is_staff INTEGER DEFAULT 0,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeAddColumn('guild_configs', 'modmail_enabled', 'INTEGER DEFAULT 0');
                    await this.safeAddColumn('guild_configs', 'modmail_category_id', 'TEXT');
                }
            },
            {
                version: '007_invite_tracking',
                name: 'Create invite tracking tables',
                up: async () => {
                    await this.safeCreateTable('invite_tracker_config', `
                        CREATE TABLE invite_tracker_config (
                            guild_id TEXT PRIMARY KEY,
                            enabled INTEGER DEFAULT 0,
                            log_channel_id TEXT,
                            track_leaves INTEGER DEFAULT 1,
                            reward_roles TEXT DEFAULT '[]',
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeCreateTable('invite_data', `
                        CREATE TABLE invite_data (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            invite_code TEXT NOT NULL,
                            inviter_id TEXT NOT NULL,
                            uses INTEGER DEFAULT 0,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            UNIQUE(guild_id, invite_code)
                        )
                    `);
                    await this.safeCreateTable('invite_joins', `
                        CREATE TABLE invite_joins (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            inviter_id TEXT,
                            invite_code TEXT,
                            joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            left_at DATETIME
                        )
                    `);
                }
            },
            {
                version: '008_scheduled_actions',
                name: 'Create scheduled actions table',
                up: async () => {
                    await this.safeCreateTable('scheduled_actions', `
                        CREATE TABLE scheduled_actions (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            action_type TEXT NOT NULL,
                            target_id TEXT,
                            data TEXT,
                            execute_at DATETIME NOT NULL,
                            executed INTEGER DEFAULT 0,
                            created_by TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_scheduled_execute ON scheduled_actions(execute_at, executed)`).catch(() => {});
                }
            },
            {
                version: '009_language',
                name: 'Add language columns',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'language', "TEXT DEFAULT 'en'");
                    await this.safeAddColumn('user_records', 'language', 'TEXT');
                }
            },
            {
                version: '011_word_filter',
                name: 'Create word filter table',
                up: async () => {
                    await this.safeCreateTable('word_filter_rules', `
                        CREATE TABLE word_filter_rules (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            pattern TEXT NOT NULL,
                            is_regex INTEGER DEFAULT 0,
                            action TEXT DEFAULT 'delete',
                            severity TEXT DEFAULT 'low',
                            enabled INTEGER DEFAULT 1,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeAddColumn('guild_configs', 'word_filter_enabled', 'INTEGER DEFAULT 0');
                }
            },
            {
                version: '012_reputation',
                name: 'Create reputation table',
                up: async () => {
                    await this.safeCreateTable('user_reputation', `
                        CREATE TABLE user_reputation (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            given_by TEXT NOT NULL,
                            amount INTEGER DEFAULT 1,
                            reason TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            UNIQUE(guild_id, user_id, given_by)
                        )
                    `);
                }
            },
            {
                version: '013_voice_sessions',
                name: 'Create voice sessions table',
                up: async () => {
                    await this.safeCreateTable('voice_sessions', `
                        CREATE TABLE voice_sessions (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            channel_id TEXT NOT NULL,
                            joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            left_at DATETIME,
                            duration_seconds INTEGER
                        )
                    `);
                    await this.safeAddColumn('guild_configs', 'voice_monitor_enabled', 'INTEGER DEFAULT 0');
                }
            },
            {
                version: '014_dashboard_audit',
                name: 'Create dashboard audit log table',
                up: async () => {
                    await this.safeCreateTable('dashboard_audit_logs', `
                        CREATE TABLE dashboard_audit_logs (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT,
                            user_id TEXT NOT NULL,
                            action TEXT NOT NULL,
                            target_type TEXT,
                            target_id TEXT,
                            details TEXT,
                            ip_address TEXT,
                            user_agent TEXT,
                            timestamp TEXT NOT NULL,
                            created_at TEXT DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_audit_guild ON dashboard_audit_logs(guild_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON dashboard_audit_logs(timestamp)`).catch(() => {});
                }
            },
            {
                version: '015_trust_score',
                name: 'Add trust score system columns',
                up: async () => {
                    // Add trust score columns to user_records
                    await this.safeAddColumn('user_records', 'spam_flags', 'INTEGER DEFAULT 0');
                    await this.safeAddColumn('user_records', 'recent_incidents', 'INTEGER DEFAULT 0');
                    await this.safeAddColumn('user_records', 'last_incident_at', 'DATETIME');
                    await this.safeAddColumn('user_records', 'trust_score_cached', 'INTEGER');
                    await this.safeAddColumn('user_records', 'trust_score_updated_at', 'DATETIME');

                    // Create user_verifications table
                    await this.safeCreateTable('user_verifications', `
                        CREATE TABLE user_verifications (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            verified INTEGER DEFAULT 0,
                            verified_at DATETIME,
                            verified_by TEXT,
                            verification_method TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            UNIQUE(guild_id, user_id)
                        )
                    `);

                    // Create warnings table
                    await this.safeCreateTable('warnings', `
                        CREATE TABLE warnings (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            moderator_id TEXT,
                            reason TEXT,
                            active INTEGER DEFAULT 1,
                            expires_at DATETIME,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);

                    // Create strikes table
                    await this.safeCreateTable('strikes', `
                        CREATE TABLE strikes (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            moderator_id TEXT,
                            reason TEXT,
                            severity INTEGER DEFAULT 1,
                            active INTEGER DEFAULT 1,
                            expires_at DATETIME,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);

                    // Create indexes
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_verifications_guild_user ON user_verifications(guild_id, user_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_warnings_guild_user ON warnings(guild_id, user_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_warnings_active ON warnings(active)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_strikes_guild_user ON strikes(guild_id, user_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_strikes_active ON strikes(active)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_user_records_trust ON user_records(guild_id, user_id, recent_incidents)`).catch(() => {});
                }
            },
            {
                version: '016_discord_user_2fa',
                name: 'Create discord_users_2fa table for OAuth 2FA',
                up: async () => {
                    await this.safeCreateTable('discord_users_2fa', `
                        CREATE TABLE discord_users_2fa (
                            discord_id TEXT PRIMARY KEY,
                            totp_secret TEXT,
                            totp_enabled INTEGER DEFAULT 0,
                            backup_codes TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            enabled_at DATETIME,
                            last_used DATETIME
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_discord_2fa_enabled ON discord_users_2fa(discord_id, totp_enabled)`).catch(() => {});
                }
            },
            {
                version: '017_dashboard_updates',
                name: 'Create dashboard_updates table for announcements',
                up: async () => {
                    await this.safeCreateTable('dashboard_updates', `
                        CREATE TABLE dashboard_updates (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            title TEXT NOT NULL,
                            content TEXT NOT NULL,
                            type TEXT DEFAULT 'info',
                            priority INTEGER DEFAULT 0,
                            author_id TEXT,
                            author_name TEXT,
                            published INTEGER DEFAULT 1,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_updates_published ON dashboard_updates(published, created_at)`).catch(() => {});
                }
            },
            {
                version: '018_verification_method_column',
                name: 'Ensure guild_configs.verification_method exists',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'verification_method', 'TEXT');
                }
            },
            {
                version: '019_user_sessions',
                name: 'Create user sessions table for session management',
                up: async () => {
                    await this.safeCreateTable('user_sessions', `
                        CREATE TABLE user_sessions (
                            id TEXT PRIMARY KEY,
                            user_id TEXT NOT NULL,
                            device TEXT,
                            browser TEXT,
                            os TEXT,
                            ip_address TEXT,
                            user_agent TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            last_active DATETIME DEFAULT CURRENT_TIMESTAMP,
                            expires_at DATETIME NOT NULL
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON user_sessions(user_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_sessions_expires ON user_sessions(expires_at)`).catch(() => {});
                }
            },
            {
                version: '020_verification_method_patch',
                name: 'Ensure guild_configs.verification_method column exists (patch)',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'verification_method', 'TEXT');
                }
            },
            {
                version: '021_user_privacy_fields',
                name: 'Add encrypted user account fields',
                up: async () => {
                    await this.safeAddColumn('user_records', 'display_name', 'TEXT');
                    await this.safeAddColumn('user_records', 'avatar', 'TEXT');
                    await this.safeAddColumn('user_records', 'username_encrypted', 'TEXT');
                    await this.safeAddColumn('user_records', 'username_hash', 'TEXT');
                    await this.safeAddColumn('user_records', 'display_name_encrypted', 'TEXT');
                    await this.safeAddColumn('user_records', 'display_name_hash', 'TEXT');
                    await this.safeAddColumn('user_records', 'discriminator_encrypted', 'TEXT');
                    await this.safeAddColumn('user_records', 'account_metadata_encrypted', 'TEXT');
                    await this.safeAddColumn('user_records', 'privacy_version', 'INTEGER DEFAULT 1');
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_user_records_username_hash ON user_records(username_hash)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_user_records_display_name_hash ON user_records(display_name_hash)`).catch(() => {});
                }
            },
            {
                version: '022_entitlement_system',
                name: 'Entitlement system: grant expiry, audit log, webhook idempotency, feature rollouts',
                up: async () => {
                    // Extend manual_plan_grants with reason + expiration (table is
                    // created by createTables() on fresh installs; older DBs lack columns)
                    await this.safeAddColumn('manual_plan_grants', 'reason', 'TEXT');
                    await this.safeAddColumn('manual_plan_grants', 'expires_at', 'INTEGER');

                    // Audit log for every entitlement mutation
                    await this.safeCreateTable('entitlement_audit_log', `
                        CREATE TABLE entitlement_audit_log (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            action TEXT NOT NULL,
                            scope TEXT,
                            target_id TEXT,
                            plan TEXT,
                            reason TEXT,
                            expires_at INTEGER,
                            actor TEXT,
                            details TEXT,
                            created_at INTEGER NOT NULL
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_entitlement_audit_target ON entitlement_audit_log(scope, target_id)`).catch(() => {});
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_entitlement_audit_created ON entitlement_audit_log(created_at)`).catch(() => {});

                    // Stripe webhook event log for idempotent processing
                    await this.safeCreateTable('stripe_webhook_events', `
                        CREATE TABLE stripe_webhook_events (
                            event_id TEXT PRIMARY KEY,
                            event_type TEXT,
                            processed_at INTEGER NOT NULL
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_stripe_webhook_processed ON stripe_webhook_events(processed_at)`).catch(() => {});

                    // Tiered feature rollout flags (Enterprise -> Pro -> Free)
                    await this.safeCreateTable('feature_rollouts', `
                        CREATE TABLE feature_rollouts (
                            feature_key TEXT PRIMARY KEY,
                            name TEXT,
                            description TEXT,
                            required_tier TEXT NOT NULL DEFAULT 'enterprise',
                            rollout_status TEXT NOT NULL DEFAULT 'beta',
                            area TEXT DEFAULT 'bot',
                            enabled INTEGER DEFAULT 1,
                            enterprise_available_at INTEGER,
                            pro_available_at INTEGER,
                            free_available_at INTEGER,
                            created_at INTEGER,
                            updated_at INTEGER
                        )
                    `);

                    // Pro server rebinding history (grace window / cooldown enforcement)
                    await this.safeCreateTable('pro_server_changes', `
                        CREATE TABLE pro_server_changes (
                            subscription_id TEXT PRIMARY KEY,
                            user_id TEXT,
                            previous_guild_id TEXT,
                            new_guild_id TEXT,
                            changed_at INTEGER
                        )
                    `);
                }
            },
            {
                version: '023_verification_rebuild',
                name: 'Unified verification settings, sessions, and audit history',
                up: async () => {
                    const configColumns = {
                        verification_staff_role_id: 'TEXT',
                        verification_staff_channel_id: 'TEXT',
                        verification_max_attempts: 'INTEGER DEFAULT 3',
                        verification_cooldown: 'INTEGER DEFAULT 30',
                        verification_timeout_minutes: 'INTEGER DEFAULT 0',
                        verification_timeout_action: "TEXT DEFAULT 'none'",
                        verification_deny_action: "TEXT DEFAULT 'none'",
                        verification_min_account_age_days: 'INTEGER DEFAULT 0',
                        verification_bot_action: "TEXT DEFAULT 'ignore'",
                        verification_bypass_roles: "TEXT DEFAULT '[]'",
                        verification_bypass_users: "TEXT DEFAULT '[]'",
                        verification_dm_instructions: 'INTEGER DEFAULT 1',
                        verification_dm_result: 'INTEGER DEFAULT 1',
                        verification_delete_response_after_success: 'INTEGER DEFAULT 0',
                        verification_embed_title: "TEXT DEFAULT 'Verify to enter'",
                        verification_embed_description: "TEXT DEFAULT 'Confirm that you are ready to follow the server rules.'",
                        verification_button_label: "TEXT DEFAULT 'Verify'",
                        verification_rules_text: "TEXT DEFAULT 'I have read and agree to follow the server rules.'",
                        verified_welcome_channel_id: 'TEXT',
                        verified_welcome_message: "TEXT DEFAULT 'You are verified. Welcome in.'"
                    };
                    for (const [column, definition] of Object.entries(configColumns)) {
                        await this.safeAddColumn('guild_configs', column, definition);
                    }

                    await this.safeCreateTable('verification_sessions', `
                        CREATE TABLE verification_sessions (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            method TEXT NOT NULL,
                            code_hash TEXT,
                            token TEXT UNIQUE,
                            status TEXT NOT NULL DEFAULT 'pending',
                            attempts INTEGER NOT NULL DEFAULT 0,
                            risk_score INTEGER NOT NULL DEFAULT 0,
                            expires_at DATETIME,
                            cooldown_until DATETIME,
                            challenge_sent_at DATETIME,
                            request_message_id TEXT,
                            request_channel_id TEXT,
                            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                            completed_at DATETIME,
                            completed_by TEXT
                        )
                    `);
                    const sessionColumns = {
                        code_hash: 'TEXT', token: 'TEXT', attempts: 'INTEGER DEFAULT 0',
                        risk_score: 'INTEGER DEFAULT 0', expires_at: 'DATETIME', cooldown_until: 'DATETIME',
                        challenge_sent_at: 'DATETIME', request_message_id: 'TEXT', request_channel_id: 'TEXT',
                        updated_at: 'DATETIME', completed_at: 'DATETIME', completed_by: 'TEXT'
                    };
                    for (const [column, definition] of Object.entries(sessionColumns)) {
                        await this.safeAddColumn('verification_sessions', column, definition);
                    }
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_verification_sessions_active ON verification_sessions(guild_id, user_id, status)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_verification_sessions_token ON verification_sessions(token)');

                    await this.safeCreateTable('verification_audit', `
                        CREATE TABLE verification_audit (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT,
                            method TEXT,
                            action TEXT NOT NULL,
                            status TEXT NOT NULL,
                            staff_id TEXT,
                            reason TEXT,
                            channel_id TEXT,
                            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_verification_audit_guild ON verification_audit(guild_id, created_at)');
                }
            },
            {
                version: '024_dashboard_access_levels',
                name: 'Persist scoped dashboard access permissions',
                up: async () => {
                    await this.safeCreateTable('dashboard_access', `
                        CREATE TABLE dashboard_access (
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            permission_level TEXT NOT NULL DEFAULT 'viewer',
                            granted_by TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            PRIMARY KEY (guild_id, user_id)
                        )
                    `);
                    await this.safeCreateTable('dashboard_role_access', `
                        CREATE TABLE dashboard_role_access (
                            guild_id TEXT NOT NULL,
                            role_id TEXT NOT NULL,
                            permission_level TEXT NOT NULL DEFAULT 'viewer',
                            granted_by TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            PRIMARY KEY (guild_id, role_id)
                        )
                    `);
                    await this.safeCreateTable('dashboard_access_codes', `
                        CREATE TABLE dashboard_access_codes (
                            code TEXT PRIMARY KEY,
                            guild_id TEXT NOT NULL,
                            permission_level TEXT NOT NULL DEFAULT 'viewer',
                            expires_at DATETIME NOT NULL,
                            created_by TEXT,
                            redeemed_by TEXT,
                            redeemed_at DATETIME,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);

                    await this.safeAddColumn('guild_configs', 'raid_join_threshold', 'INTEGER DEFAULT 10');
                    await this.safeAddColumn('guild_configs', 'raid_time_window', 'INTEGER DEFAULT 10');
                    await this.safeAddColumn('guild_configs', 'raid_action', "TEXT DEFAULT 'quarantine'");
                    await this.safeAddColumn('guild_configs', 'antispam_flood_messages', 'INTEGER DEFAULT 5');
                    await this.safeAddColumn('guild_configs', 'antispam_flood_seconds', 'INTEGER DEFAULT 10');
                    await this.safeAddColumn('dashboard_access', 'permission_level', "TEXT NOT NULL DEFAULT 'viewer'");
                    await this.safeAddColumn('dashboard_role_access', 'permission_level', "TEXT NOT NULL DEFAULT 'viewer'");
                    await this.safeAddColumn('dashboard_access_codes', 'permission_level', "TEXT NOT NULL DEFAULT 'viewer'");

                    await this.execSQL(`
                        UPDATE dashboard_access
                        SET permission_level = 'viewer'
                        WHERE permission_level IS NULL
                           OR permission_level NOT IN ('viewer', 'moderator', 'admin')
                    `);
                    await this.execSQL(`
                        UPDATE dashboard_role_access
                        SET permission_level = 'viewer'
                        WHERE permission_level IS NULL
                           OR permission_level NOT IN ('viewer', 'moderator', 'admin')
                    `);
                    await this.execSQL(`
                        UPDATE dashboard_access_codes
                        SET permission_level = 'viewer'
                        WHERE permission_level IS NULL
                           OR permission_level NOT IN ('viewer', 'moderator', 'admin')
                    `);
                }
            },
            {
                version: '025_dashboard_runtime_columns',
                name: 'Add runtime-backed dashboard configuration columns',
                up: async () => {
                    const columns = {
                        antiraid_enabled: 'BOOLEAN',
                        antispam_enabled: 'BOOLEAN',
                        antiphishing_enabled: 'BOOLEAN',
                        raid_lockdown_duration_ms: 'INTEGER DEFAULT 300000',
                        antispam_bypass_channels: "TEXT DEFAULT '[]'",
                        antispam_flood_mid: 'INTEGER DEFAULT 5',
                        antispam_flood_high: 'INTEGER DEFAULT 10',
                        antispam_duplicate_mid: 'INTEGER DEFAULT 3',
                        antispam_duplicate_high: 'INTEGER DEFAULT 5',
                        antispam_mention_threshold: 'INTEGER DEFAULT 5',
                        antispam_emoji_mid: 'INTEGER DEFAULT 10',
                        antispam_emoji_high: 'INTEGER DEFAULT 20',
                        antispam_link_threshold: 'INTEGER DEFAULT 3',
                        antispam_caps_ratio: 'REAL DEFAULT 70',
                        antispam_caps_min_letters: 'INTEGER DEFAULT 10',
                        welcome_embed_enabled: 'BOOLEAN DEFAULT 0',
                        welcome_ping_user: 'BOOLEAN DEFAULT 0',
                        welcome_delete_after: 'INTEGER DEFAULT 0',
                        autorole_delay_seconds: 'INTEGER DEFAULT 0',
                        autorole_bypass_bots: 'BOOLEAN DEFAULT 1',
                        reaction_roles_enabled: 'BOOLEAN DEFAULT 0',
                        verification_profile: "TEXT DEFAULT 'standard'",
                        verification_role: 'TEXT',
                        ticket_autoclose_hours: 'INTEGER DEFAULT 72'
                    };

                    for (const [column, definition] of Object.entries(columns)) {
                        await this.safeAddColumn('guild_configs', column, definition);
                    }

                    await this.execSQL(`UPDATE guild_configs SET antiraid_enabled = anti_raid_enabled WHERE antiraid_enabled IS NULL`);
                    await this.execSQL(`UPDATE guild_configs SET antispam_enabled = anti_spam_enabled WHERE antispam_enabled IS NULL`);
                    await this.execSQL(`UPDATE guild_configs SET antiphishing_enabled = anti_phishing_enabled WHERE antiphishing_enabled IS NULL`);
                    await this.execSQL(`UPDATE guild_configs SET reaction_roles_enabled = reactionroles_enabled WHERE reaction_roles_enabled IS NULL`);
                }
            },
            {
                version: '026_ticket_audit_guild_scope',
                name: 'Scope dashboard ticket notes and history to a guild',
                up: async () => {
                    await this.safeCreateTable('ticket_notes', `
                        CREATE TABLE ticket_notes (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            ticket_id TEXT NOT NULL,
                            staff_id TEXT NOT NULL,
                            staff_name TEXT NOT NULL,
                            note TEXT NOT NULL,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeCreateTable('ticket_history', `
                        CREATE TABLE ticket_history (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            ticket_id TEXT NOT NULL,
                            user TEXT NOT NULL,
                            action TEXT NOT NULL,
                            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);

                    // Migration 011 used channel/content/added_by_* names. Keep
                    // those columns intact while exposing the canonical dashboard
                    // schema and copying any existing note data across.
                    await this.safeAddColumn('ticket_notes', 'guild_id', 'TEXT');
                    await this.safeAddColumn('ticket_notes', 'ticket_id', 'TEXT');
                    await this.safeAddColumn('ticket_notes', 'staff_id', 'TEXT');
                    await this.safeAddColumn('ticket_notes', 'staff_name', 'TEXT');
                    await this.safeAddColumn('ticket_notes', 'note', 'TEXT');
                    await this.safeAddColumn('ticket_history', 'guild_id', 'TEXT');

                    if (await this.columnExists('ticket_notes', 'channel_id')) {
                        await this.execSQL(`
                            UPDATE ticket_notes
                            SET ticket_id = channel_id
                            WHERE ticket_id IS NULL OR ticket_id = ''
                        `);
                    }
                    if (await this.columnExists('ticket_notes', 'added_by_id')) {
                        await this.execSQL(`
                            UPDATE ticket_notes
                            SET staff_id = added_by_id
                            WHERE staff_id IS NULL OR staff_id = ''
                        `);
                    }
                    if (await this.columnExists('ticket_notes', 'added_by_tag')) {
                        await this.execSQL(`
                            UPDATE ticket_notes
                            SET staff_name = COALESCE(NULLIF(added_by_tag, ''), staff_id)
                            WHERE staff_name IS NULL OR staff_name = ''
                        `);
                    }
                    if (await this.columnExists('ticket_notes', 'content')) {
                        await this.execSQL(`
                            UPDATE ticket_notes
                            SET note = content
                            WHERE note IS NULL OR note = ''
                        `);
                    }

                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_ticket_notes_guild_ticket ON ticket_notes(guild_id, ticket_id)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_ticket_history_guild_ticket ON ticket_history(guild_id, ticket_id)');
                }
            },
            {
                version: '027_canonical_bot_settings',
                name: 'Backfill legacy dashboard settings into guild configuration',
                up: async () => {
                    const legacyColumns = {
                        log_channel_id: 'TEXT',
                        mod_role_id: 'TEXT',
                        admin_role_id: 'TEXT',
                        welcome_channel_id: 'TEXT',
                        welcome_message: 'TEXT',
                        ticket_category: 'TEXT'
                    };
                    for (const [column, definition] of Object.entries(legacyColumns)) {
                        await this.safeAddColumn('guild_settings', column, definition);
                    }

                    const canonicalColumns = {
                        log_channel_id: 'TEXT',
                        mod_role_id: 'TEXT',
                        admin_role_id: 'TEXT',
                        welcome_channel: 'TEXT',
                        welcome_message: 'TEXT',
                        ticket_category_id: 'TEXT'
                    };
                    for (const [column, definition] of Object.entries(canonicalColumns)) {
                        await this.safeAddColumn('guild_configs', column, definition);
                    }

                    await this.execSQL(`
                        UPDATE guild_configs
                        SET log_channel_id = COALESCE(log_channel_id, (
                                SELECT log_channel_id FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            )),
                            mod_role_id = COALESCE(mod_role_id, (
                                SELECT mod_role_id FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            )),
                            admin_role_id = COALESCE(admin_role_id, (
                                SELECT admin_role_id FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            )),
                            welcome_channel = COALESCE(welcome_channel, (
                                SELECT welcome_channel_id FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            )),
                            welcome_message = COALESCE(welcome_message, (
                                SELECT welcome_message FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            )),
                            ticket_category_id = COALESCE(ticket_category_id, (
                                SELECT ticket_category FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                            ))
                        WHERE EXISTS (
                            SELECT 1 FROM guild_settings WHERE guild_settings.guild_id = guild_configs.guild_id
                        )
                    `);
                }
            },
            {
                version: '028_normalize_phishing_actions',
                name: 'Normalize anti-phishing actions to runtime values',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'phishing_action', "TEXT DEFAULT 'delete'");
                    await this.execSQL(`
                        UPDATE guild_configs
                        SET phishing_action = CASE phishing_action
                            WHEN 'delete_warn' THEN 'warn'
                            WHEN 'delete_timeout' THEN 'timeout'
                            WHEN 'delete_kick' THEN 'kick'
                            WHEN 'delete_ban' THEN 'ban'
                            ELSE phishing_action
                        END
                        WHERE phishing_action IN ('delete_warn', 'delete_timeout', 'delete_kick', 'delete_ban')
                    `);
                }
            },
            {
                version: '029_ticket_open_limit',
                name: 'Persist the runtime ticket limit per member',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'ticket_max_open', 'INTEGER DEFAULT 1');
                    await this.execSQL(`
                        UPDATE guild_configs
                        SET ticket_max_open = 1
                        WHERE ticket_max_open IS NULL OR ticket_max_open < 1 OR ticket_max_open > 10
                    `);
                }
            },
            {
                version: '030_appeal_runtime_config',
                name: 'Bridge dashboard appeal settings to the appeal runtime',
                up: async () => {
                    const dashboardColumns = {
                        appeal_system_enabled: 'INTEGER DEFAULT 0',
                        appeal_review_channel: 'TEXT',
                        appeal_cooldown_hours: 'INTEGER DEFAULT 168',
                        appeal_auto_dm: 'INTEGER DEFAULT 1',
                        appeal_url: 'TEXT',
                        appeal_message_template: 'TEXT',
                        appeal_require_reason: 'INTEGER DEFAULT 1',
                        appeal_min_length: 'INTEGER DEFAULT 50'
                    };
                    for (const [column, definition] of Object.entries(dashboardColumns)) {
                        await this.safeAddColumn('guild_configs', column, definition);
                    }

                    await this.safeCreateTable('appeal_config', `
                        CREATE TABLE appeal_config (
                            guild_id TEXT PRIMARY KEY,
                            enabled INTEGER DEFAULT 0,
                            review_channel_id TEXT,
                            cooldown_hours INTEGER DEFAULT 168,
                            auto_dm_banned INTEGER DEFAULT 1,
                            appeal_url TEXT,
                            message_template TEXT,
                            require_reason INTEGER DEFAULT 1,
                            min_length INTEGER DEFAULT 50,
                            required_questions TEXT DEFAULT '[]',
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeAddColumn('appeal_config', 'message_template', 'TEXT');
                    await this.safeAddColumn('appeal_config', 'require_reason', 'INTEGER DEFAULT 1');
                    await this.safeAddColumn('appeal_config', 'min_length', 'INTEGER DEFAULT 50');
                    await this.safeAddColumn('appeal_config', 'updated_at', 'DATETIME');

                    await this.execSQL(`
                        INSERT INTO appeal_config (
                            guild_id, enabled, review_channel_id, cooldown_hours,
                            auto_dm_banned, appeal_url, message_template,
                            require_reason, min_length, updated_at
                        )
                        SELECT guild_id, appeal_system_enabled, appeal_review_channel,
                               appeal_cooldown_hours, appeal_auto_dm, appeal_url,
                               appeal_message_template, appeal_require_reason,
                               appeal_min_length, CURRENT_TIMESTAMP
                        FROM guild_configs
                        WHERE appeal_system_enabled IS NOT NULL
                        ON CONFLICT(guild_id) DO UPDATE SET
                            enabled = excluded.enabled,
                            review_channel_id = excluded.review_channel_id,
                            cooldown_hours = excluded.cooldown_hours,
                            auto_dm_banned = excluded.auto_dm_banned,
                            appeal_url = excluded.appeal_url,
                            message_template = excluded.message_template,
                            require_reason = excluded.require_reason,
                            min_length = excluded.min_length,
                            updated_at = CURRENT_TIMESTAMP
                    `);
                }
            },
            {
                version: '031_role_automation_runtime',
                name: 'Create and backfill autorole and reaction-role runtime storage',
                up: async () => {
                    const configColumns = {
                        autorole_enabled: 'INTEGER DEFAULT 0',
                        autorole_delay_seconds: 'INTEGER DEFAULT 0',
                        autorole_bypass_bots: 'INTEGER DEFAULT 1',
                        autoroles: "TEXT DEFAULT '[]'",
                        reaction_roles_enabled: 'INTEGER DEFAULT 0',
                        reaction_channel: 'TEXT',
                        reaction_title: 'TEXT',
                        reaction_desc: 'TEXT',
                        reaction_roles: "TEXT DEFAULT '[]'"
                    };
                    for (const [column, definition] of Object.entries(configColumns)) {
                        await this.safeAddColumn('guild_configs', column, definition);
                    }

                    await this.safeCreateTable('autoroles', `
                        CREATE TABLE autoroles (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            role_id TEXT NOT NULL,
                            UNIQUE(guild_id, role_id)
                        )
                    `);
                    await this.safeCreateTable('reaction_role_panels', `
                        CREATE TABLE reaction_role_panels (
                            panel_id TEXT PRIMARY KEY,
                            guild_id TEXT NOT NULL,
                            type TEXT NOT NULL DEFAULT 'reaction',
                            title TEXT NOT NULL,
                            description TEXT,
                            mode TEXT NOT NULL DEFAULT 'multiple',
                            channel_id TEXT NOT NULL,
                            message_id TEXT,
                            created_by TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            deployed_at DATETIME
                        )
                    `);
                    await this.safeCreateTable('reaction_role_mappings', `
                        CREATE TABLE reaction_role_mappings (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            panel_id TEXT NOT NULL,
                            role_id TEXT NOT NULL,
                            emoji TEXT NOT NULL,
                            description TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            UNIQUE(panel_id, role_id),
                            UNIQUE(panel_id, emoji),
                            FOREIGN KEY (panel_id) REFERENCES reaction_role_panels(panel_id) ON DELETE CASCADE
                        )
                    `);
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_autoroles_guild ON autoroles(guild_id)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_reaction_panels_guild ON reaction_role_panels(guild_id)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_reaction_mappings_panel ON reaction_role_mappings(panel_id)');

                    const legacyRows = await this.all(`
                        SELECT guild_id, autoroles, reaction_roles_enabled, reaction_channel,
                               reaction_title, reaction_desc, reaction_roles
                        FROM guild_configs
                    `);
                    for (const row of legacyRows) {
                        let autoRoleIds = [];
                        let reactionMappings = [];
                        try { autoRoleIds = JSON.parse(row.autoroles || '[]'); } catch {}
                        try { reactionMappings = JSON.parse(row.reaction_roles || '[]'); } catch {}

                        if (Array.isArray(autoRoleIds)) {
                            for (const roleId of [...new Set(autoRoleIds.map(String))]) {
                                if (/^\d{17,20}$/.test(roleId)) {
                                    await this.execSQL(
                                        'INSERT OR IGNORE INTO autoroles (guild_id, role_id) VALUES (?, ?)',
                                        [row.guild_id, roleId]
                                    );
                                }
                            }
                        }

                        if (!row.reaction_channel || !Array.isArray(reactionMappings) || reactionMappings.length === 0) continue;
                        const panelId = `dash${row.guild_id}`;
                        await this.execSQL(`
                            INSERT OR IGNORE INTO reaction_role_panels (
                                panel_id, guild_id, type, title, description, mode, channel_id, created_by
                            ) VALUES (?, ?, 'reaction', ?, ?, 'multiple', ?, 'dashboard-migration')
                        `, [
                            panelId,
                            row.guild_id,
                            String(row.reaction_title || 'Self Roles').slice(0, 100),
                            String(row.reaction_desc || 'React to choose your roles.').slice(0, 1000),
                            String(row.reaction_channel)
                        ]);
                        for (const mapping of reactionMappings.slice(0, 20)) {
                            const roleId = String(mapping?.role || mapping?.role_id || '');
                            const emoji = String(mapping?.emoji || '').trim().slice(0, 100);
                            if (!/^\d{17,20}$/.test(roleId) || !emoji) continue;
                            await this.execSQL(`
                                INSERT OR IGNORE INTO reaction_role_mappings (panel_id, role_id, emoji, description)
                                VALUES (?, ?, ?, ?)
                            `, [panelId, roleId, emoji, String(mapping?.description || '').slice(0, 100)]);
                        }
                    }

                    await this.execSQL(`
                        UPDATE guild_configs
                        SET reaction_roles_enabled = 1
                        WHERE guild_id IN (SELECT DISTINCT guild_id FROM reaction_role_panels)
                    `);
                }
            },
            {
                version: '032_entitlement_lifecycle',
                name: 'Harden entitlement provenance and retryable Stripe webhook processing',
                up: async () => {
                    await this.safeCreateTable('stripe_subscriptions', `
                        CREATE TABLE stripe_subscriptions (
                            subscription_id TEXT PRIMARY KEY,
                            customer_id TEXT NOT NULL,
                            customer_email TEXT,
                            guild_id TEXT,
                            user_id TEXT,
                            status TEXT NOT NULL DEFAULT 'inactive',
                            plan_type TEXT,
                            current_period_start INTEGER,
                            current_period_end INTEGER,
                            cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
                            last_event_created INTEGER NOT NULL DEFAULT 0,
                            created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeAddColumn('stripe_subscriptions', 'cancel_at_period_end', 'INTEGER NOT NULL DEFAULT 0');
                    await this.safeAddColumn('stripe_subscriptions', 'last_event_created', 'INTEGER NOT NULL DEFAULT 0');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_stripe_subscriptions_user ON stripe_subscriptions(user_id, status)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_stripe_subscriptions_guild ON stripe_subscriptions(guild_id, status)');

                    await this.safeAddColumn('guild_subscriptions', 'source_type', "TEXT NOT NULL DEFAULT 'stripe'");
                    await this.safeAddColumn('guild_subscriptions', 'source_id', 'TEXT');
                    await this.safeAddColumn('guild_subscriptions', 'source_user_id', 'TEXT');
                    await this.execSQL(`
                        UPDATE guild_subscriptions
                        SET source_type = 'legacy_enterprise_projection'
                        WHERE plan = 'enterprise'
                          AND source_type = 'stripe'
                    `);

                    await this.safeAddColumn('stripe_webhook_events', 'event_created', 'INTEGER NOT NULL DEFAULT 0');
                    await this.safeAddColumn('stripe_webhook_events', 'status', "TEXT NOT NULL DEFAULT 'succeeded'");
                    await this.safeAddColumn('stripe_webhook_events', 'attempt_count', 'INTEGER NOT NULL DEFAULT 1');
                    await this.safeAddColumn('stripe_webhook_events', 'received_at', 'INTEGER NOT NULL DEFAULT 0');
                    await this.safeAddColumn('stripe_webhook_events', 'updated_at', 'INTEGER NOT NULL DEFAULT 0');
                    await this.safeAddColumn('stripe_webhook_events', 'lease_expires_at', 'INTEGER');
                    await this.safeAddColumn('stripe_webhook_events', 'last_error_code', 'TEXT');
                    await this.execSQL(`
                        UPDATE stripe_webhook_events
                        SET status = 'succeeded',
                            attempt_count = CASE WHEN attempt_count < 1 THEN 1 ELSE attempt_count END,
                            received_at = CASE WHEN received_at = 0 THEN processed_at ELSE received_at END,
                            updated_at = CASE WHEN updated_at = 0 THEN processed_at ELSE updated_at END
                        WHERE status IS NULL OR status = '' OR status = 'succeeded'
                    `);
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_stripe_webhook_status_lease ON stripe_webhook_events(status, lease_expires_at)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_stripe_webhook_processed ON stripe_webhook_events(processed_at)');
                }
            },
            {
                version: '033_optional_statistics_preference',
                name: 'Add per-guild optional statistics preference',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'optional_stats_disabled', 'INTEGER NOT NULL DEFAULT 0');
                }
            },
            {
                version: '034_moderation_escalation_config',
                name: 'Add moderation escalation configuration',
                up: async () => {
                    await this.safeAddColumn('guild_configs', 'protected_roles', "TEXT NOT NULL DEFAULT '[]'");
                    await this.safeAddColumn('guild_configs', 'escalation_warn_to_timeout', 'INTEGER NOT NULL DEFAULT 3');
                    await this.safeAddColumn('guild_configs', 'escalation_timeout_to_kick', 'INTEGER NOT NULL DEFAULT 2');
                    await this.safeAddColumn('guild_configs', 'escalation_kick_to_ban', 'INTEGER NOT NULL DEFAULT 1');
                    await this.safeAddColumn('guild_configs', 'offense_decay_days', 'INTEGER NOT NULL DEFAULT 30');
                }
            },
            {
                version: '035_canonical_modmail_schema',
                name: 'Create the canonical ModMail schema',
                up: async () => {
                    const messagesExist = await this.tableExists('modmail_messages');
                    const canonicalMessages = messagesExist && await this.columnExists('modmail_messages', 'ticket_id');
                    if (messagesExist && !canonicalMessages) {
                        if (await this.tableExists('modmail_messages_legacy_006')) {
                            throw new Error('Cannot preserve legacy ModMail messages: modmail_messages_legacy_006 already exists');
                        }
                        await this.execSQL('ALTER TABLE modmail_messages RENAME TO modmail_messages_legacy_006');
                    }

                    await this.safeCreateTable('modmail_config', `
                        CREATE TABLE modmail_config (
                            guild_id TEXT PRIMARY KEY,
                            enabled INTEGER DEFAULT 0,
                            category_id TEXT,
                            log_channel_id TEXT,
                            staff_role_id TEXT,
                            greeting_message TEXT,
                            anonymous_staff INTEGER DEFAULT 0,
                            close_confirmation INTEGER DEFAULT 1,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeCreateTable('modmail_tickets', `
                        CREATE TABLE modmail_tickets (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            user_id TEXT NOT NULL,
                            thread_id TEXT,
                            channel_id TEXT,
                            status TEXT DEFAULT 'open',
                            category TEXT,
                            priority TEXT DEFAULT 'normal',
                            assigned_to TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            closed_at DATETIME,
                            closed_by TEXT,
                            close_reason TEXT
                        )
                    `);
                    await this.safeCreateTable('modmail_messages', `
                        CREATE TABLE modmail_messages (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            ticket_id INTEGER NOT NULL,
                            sender_id TEXT NOT NULL,
                            sender_type TEXT NOT NULL,
                            content TEXT,
                            attachments TEXT,
                            sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            FOREIGN KEY (ticket_id) REFERENCES modmail_tickets(id)
                        )
                    `);
                    await this.safeCreateTable('modmail_snippets', `
                        CREATE TABLE modmail_snippets (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            guild_id TEXT NOT NULL,
                            name TEXT NOT NULL,
                            content TEXT NOT NULL,
                            created_by TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            UNIQUE(guild_id, name)
                        )
                    `);
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_modmail_tickets_guild ON modmail_tickets(guild_id)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_modmail_tickets_user ON modmail_tickets(user_id)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_modmail_tickets_status ON modmail_tickets(status)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_modmail_messages_ticket ON modmail_messages(ticket_id)');
                }
            },
            {
                version: '036_guild_scoped_help_tickets',
                name: 'Create and index the guild-scoped help ticket schema',
                up: async () => {
                    await this.safeCreateTable('help_tickets', `
                        CREATE TABLE help_tickets (
                            id TEXT PRIMARY KEY,
                            ticket_id TEXT UNIQUE NOT NULL,
                            user_id TEXT NOT NULL,
                            guild_id TEXT NOT NULL,
                            category TEXT NOT NULL,
                            subject TEXT NOT NULL,
                            description TEXT NOT NULL,
                            status TEXT NOT NULL DEFAULT 'open',
                            priority TEXT NOT NULL DEFAULT 'normal',
                            assigned_to TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            resolved_at DATETIME,
                            response TEXT
                        )
                    `);
                    await this.safeCreateTable('help_ticket_messages', `
                        CREATE TABLE help_ticket_messages (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            ticket_id TEXT NOT NULL,
                            message_id TEXT,
                            user_id TEXT NOT NULL,
                            content TEXT NOT NULL,
                            is_admin INTEGER NOT NULL DEFAULT 0,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            FOREIGN KEY(ticket_id) REFERENCES help_tickets(ticket_id) ON DELETE CASCADE
                        )
                    `);
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_help_tickets_guild_status ON help_tickets(guild_id, status, created_at)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_help_tickets_guild_category ON help_tickets(guild_id, category, created_at)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_help_tickets_guild_user ON help_tickets(guild_id, user_id, created_at)');
                    await this.execSQL('CREATE INDEX IF NOT EXISTS idx_help_ticket_messages_ticket ON help_ticket_messages(ticket_id, created_at)');
                }
            },
            {
                version: '037_global_announcement_delivery',
                name: 'Create durable global announcement delivery records',
                up: async () => {
                    await this.safeCreateTable('global_announcements', `
                        CREATE TABLE global_announcements (
                            id TEXT PRIMARY KEY,
                            title TEXT NOT NULL,
                            content TEXT NOT NULL,
                            category TEXT NOT NULL DEFAULT 'update',
                            priority TEXT NOT NULL DEFAULT 'normal',
                            version TEXT,
                            published_by TEXT,
                            published_at TEXT NOT NULL,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
                        )
                    `);
                    await this.safeCreateTable('global_announcement_deliveries', `
                        CREATE TABLE global_announcement_deliveries (
                            id INTEGER PRIMARY KEY AUTOINCREMENT,
                            announcement_id TEXT NOT NULL,
                            guild_id TEXT NOT NULL,
                            channel_id TEXT,
                            status TEXT NOT NULL DEFAULT 'queued',
                            attempt_count INTEGER NOT NULL DEFAULT 0,
                            next_attempt_at INTEGER NOT NULL DEFAULT 0,
                            lease_expires_at INTEGER,
                            message_id TEXT,
                            last_error TEXT,
                            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                            delivered_at DATETIME,
                            UNIQUE(announcement_id, guild_id),
                            FOREIGN KEY (announcement_id) REFERENCES global_announcements(id) ON DELETE CASCADE
                        )
                    `);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_global_announcement_delivery_ready
                        ON global_announcement_deliveries(status, next_attempt_at, created_at)`);
                    await this.execSQL(`CREATE INDEX IF NOT EXISTS idx_global_announcement_delivery_guild
                        ON global_announcement_deliveries(guild_id, status, created_at)`);
                }
            }
        ];
    }

    // ═══════════════════════════════════════════════════════════════════
    // MAIN RUNNER
    // ═══════════════════════════════════════════════════════════════════

    /**
     * Run all pending migrations
     * Safe to call on every startup
     */
    async run() {
        let lockAcquired = false;

        try {
            this.acquireLock();
            lockAcquired = true;

            await this.ensureMigrationTable();

            const migrations = this.getMigrations();
            const batch = Date.now();
            let applied = 0;
            let skipped = 0;

            for (const migration of migrations) {
                if (await this.isApplied(migration.version)) {
                    skipped++;
                    continue;
                }

                const startTime = Date.now();
                this.logger.info(`🔄 Running migration: ${migration.name}`);

                try {
                    await migration.up();
                    const executionTime = Date.now() - startTime;
                    await this.recordMigration(migration.version, migration.name, batch, executionTime);
                    this.logger.info(`   ✅ Completed in ${executionTime}ms`);
                    applied++;
                } catch (err) {
                    this.logger.error(`   ❌ Failed: ${err.message}`);
                    throw err;
                }
            }

            if (applied === 0) {
                this.logger.info('✅ Database schema is up to date');
            } else {
                this.logger.info(`✅ Applied ${applied} migration(s), skipped ${skipped}`);
            }

            return { success: true, applied, skipped };

        } finally {
            if (lockAcquired) {
                this.releaseLock();
            }
        }
    }

    /**
     * Get current migration status
     */
    async status() {
        await this.ensureMigrationTable();

        const applied = await this.all(
            `SELECT version, name, applied_at, execution_time_ms FROM schema_migrations WHERE status='applied' ORDER BY applied_at`
        );

        const allMigrations = this.getMigrations();
        const appliedVersions = new Set(applied.map(m => m.version));
        const pending = allMigrations.filter(m => !appliedVersions.has(m.version));

        return {
            applied: applied.length,
            pending: pending.length,
            appliedMigrations: applied,
            pendingMigrations: pending.map(m => ({ version: m.version, name: m.name }))
        };
    }
}

module.exports = MigrationRunner;
