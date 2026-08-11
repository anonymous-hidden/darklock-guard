const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const MigrationRunner = require('./MigrationRunner');
const UserPrivacy = require('../utils/UserPrivacy');

class Database {
    constructor() {
        this.db = null;
        this.dbPath = path.join(process.env.DB_PATH || './data/', process.env.DB_NAME || 'security_bot.db');
        
        // Config caching system
        this.configCache = new Map();
        this.cacheExpiry = new Map();
        this.cacheTTL = 5 * 60 * 1000; // 5 minutes default TTL
        this.userPrivacy = new UserPrivacy();
    }

    async initialize() {
        // Ensure data directory exists
        const dataDir = path.dirname(this.dbPath);
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        // Check if this is a fresh database
        const isFreshDb = !fs.existsSync(this.dbPath);
        if (isFreshDb) {
            console.log('⚠️  Starting with fresh database. Consider setting up a persistent volume to prevent data loss.');
        }

        return new Promise((resolve, reject) => {
            this.db = new sqlite3.Database(this.dbPath, async (err) => {
                if (err) {
                    reject(err);
                } else {
                    console.log('📊 Connected to SQLite database at:', this.dbPath);
                    // SECURITY FIX: Enable WAL mode for concurrent read/write safety
                    await new Promise((r, j) => this.db.run('PRAGMA journal_mode=WAL', e => e ? j(e) : r()));
                    // SECURITY FIX: Set busy timeout to avoid SQLITE_BUSY under load
                    await new Promise((r, j) => this.db.run('PRAGMA busy_timeout=5000', e => e ? j(e) : r()));
                    // SECURITY FIX: Enforce foreign key constraints
                    await new Promise((r, j) => this.db.run('PRAGMA foreign_keys=ON', e => e ? j(e) : r()));
                    console.log('🔒 Database PRAGMAs set: WAL mode, busy_timeout=5000, foreign_keys=ON');
                    await this.createTables();
                    // Run versioned migrations (tracked in schema_migrations table)
                    await this.runVersionedMigrations();
                    // Run legacy ad-hoc migrations for backwards compatibility
                    await this.runMigrations();
                    // Verify data integrity
                    await this.verifyDataIntegrity();
                    resolve();
                }
            });
        });
    }

    /**
     * Run the versioned MigrationRunner (tracked, idempotent, safe)
     * This is the preferred migration system going forward.
     */
    async runVersionedMigrations() {
        try {
            const runner = new MigrationRunner(this.db);
            const result = await runner.run();
            if (result.applied > 0) {
                console.log(`✅ Versioned migrations: ${result.applied} applied, ${result.skipped} skipped`);
            }
        } catch (err) {
            console.error('Versioned migration failed; database startup is blocked:', err.message);
            throw err;
        }
    }

    async verifyDataIntegrity() {
        try {
            const subCount = await this.get('SELECT COUNT(*) as count FROM guild_subscriptions');
            const configCount = await this.get('SELECT COUNT(*) as count FROM guild_configs');
            console.log(`✅ Database integrity check: ${subCount?.count || 0} subscriptions, ${configCount?.count || 0} configs`);
        } catch (e) {
            console.warn('⚠️  Could not verify data integrity:', e.message);
        }
    }

    // Allow the bot to attach itself so DB can emit setting change events
    attachBot(bot) {
        this.bot = bot;
    }

    async runMigrations() {
        try {
            console.log('🔄 Running database migrations...');
            
            // Migration 1: Add subject, description, last_message_at to tickets table
            try {
                await this.run(`ALTER TABLE tickets ADD COLUMN subject TEXT`);
                console.log('✅ Added subject column to tickets');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE tickets ADD COLUMN description TEXT`);
                console.log('✅ Added description column to tickets');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE tickets ADD COLUMN last_message_at DATETIME`);
                console.log('✅ Added last_message_at column to tickets');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 2: Add subject, description, last_message_at to active_tickets table
            try {
                await this.run(`ALTER TABLE active_tickets ADD COLUMN subject TEXT`);
                console.log('✅ Added subject column to active_tickets');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE active_tickets ADD COLUMN description TEXT`);
                console.log('✅ Added description column to active_tickets');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE active_tickets ADD COLUMN last_message_at DATETIME`);
                console.log('✅ Added last_message_at column to active_tickets');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 3: Add bot settings columns to guild_settings table
            try {
                await this.run(`ALTER TABLE guild_settings ADD COLUMN mod_role_id TEXT`);
                console.log('✅ Added mod_role_id column to guild_settings');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_settings ADD COLUMN admin_role_id TEXT`);
                console.log('✅ Added admin_role_id column to guild_settings');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_settings ADD COLUMN ticket_category TEXT`);
                console.log('✅ Added ticket_category column to guild_settings');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_settings ADD COLUMN ticket_panel_channel TEXT`);
                console.log('✅ Added ticket_panel_channel column to guild_settings');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_settings ADD COLUMN ticket_transcript_channel TEXT`);
                console.log('✅ Added ticket_transcript_channel column to guild_settings');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 4: Add anti-nuke columns to guild_configs
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_enabled BOOLEAN DEFAULT 0`);
                console.log('✅ Added antinuke_enabled column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_role_limit INTEGER DEFAULT 3`);
                console.log('✅ Added antinuke_role_limit column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_channel_limit INTEGER DEFAULT 3`);
                console.log('✅ Added antinuke_channel_limit column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_ban_limit INTEGER DEFAULT 5`);
                console.log('✅ Added antinuke_ban_limit column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 5: Add goodbye system columns
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN goodbye_enabled BOOLEAN DEFAULT 0`);
                console.log('✅ Added goodbye_enabled column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN goodbye_channel TEXT`);
                console.log('✅ Added goodbye_channel column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN goodbye_message TEXT DEFAULT 'Goodbye {user}, thanks for being part of {server}!'`);
                console.log('✅ Added goodbye_message column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 6: Add action column to mod_actions for dashboard compatibility
            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN action TEXT`);
                console.log('✅ Added action column to mod_actions');
                // Populate action column from action_type for existing records
                await this.run(`UPDATE mod_actions SET action = action_type WHERE action IS NULL`);
                console.log('✅ Populated action column from action_type');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 7: Add ai_enabled column to guild_configs
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ai_enabled BOOLEAN DEFAULT 1`);
                console.log('✅ Added ai_enabled column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 8: Add target_tag to mod_actions
            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN target_tag TEXT`);
                console.log('✅ Added target_tag column to mod_actions');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 9: Add ticket_staff_role to guild_configs
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_staff_role TEXT`);
                console.log('✅ Added ticket_staff_role column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 10: Add details column to security_logs
            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN details TEXT`);
                console.log('✅ Added details column to security_logs');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 11: Add moderator_tag to mod_actions if not exists
            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN moderator_tag TEXT`);
                console.log('✅ Added moderator_tag column to mod_actions');
            } catch (e) {
                // Column already exists
            }
            
            // Migration 12: Add ticket_channel_id and ticket_category_id for channel-based tickets
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_channel_id TEXT`);
                console.log('✅ Added ticket_channel_id column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_category_id TEXT`);
                console.log('✅ Added ticket_category_id column to guild_configs');
            } catch (e) {
                // Column already exists
            }
            
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_manage_role TEXT`);
                console.log('✅ Added ticket_manage_role column to guild_configs');
            } catch (e) {
                // Column already exists
            }

            // Migration 13: Add ticket_log_channel for ticket notifications
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_log_channel TEXT`);
                console.log('✅ Added ticket_log_channel column to guild_configs');
            } catch (e) {
                // Column already exists
            }

            // Migration 14: Add ticket_id and assigned_to columns to active_tickets
            try {
                await this.run(`ALTER TABLE active_tickets ADD COLUMN ticket_id TEXT`);
                console.log('✅ Added ticket_id column to active_tickets');
            } catch (e) {
                // Column already exists
            }

            try {
                await this.run(`ALTER TABLE active_tickets ADD COLUMN assigned_to TEXT`);
                console.log('✅ Added assigned_to column to active_tickets');
            } catch (e) {
                // Column already exists
            }

            // Migration 16: Add shared access tables for dashboard authorization
            try {
                await this.run(`
                    CREATE TABLE IF NOT EXISTS dashboard_access (
                        guild_id TEXT NOT NULL,
                        user_id TEXT NOT NULL,
                        permission_level TEXT NOT NULL DEFAULT 'viewer',
                        granted_by TEXT,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        PRIMARY KEY (guild_id, user_id)
                    )
                `);
                console.log('✅ Created dashboard_access table');
            } catch (e) {
                // Table already exists
            }

            try {
                await this.run(`
                    CREATE TABLE IF NOT EXISTS dashboard_role_access (
                        guild_id TEXT NOT NULL,
                        role_id TEXT NOT NULL,
                        permission_level TEXT NOT NULL DEFAULT 'viewer',
                        granted_by TEXT,
                        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        PRIMARY KEY (guild_id, role_id)
                    )
                `);
                console.log('✅ Created dashboard_role_access table');
            } catch (e) {
                // Table already exists
            }

            try {
                await this.run(`
                    CREATE TABLE IF NOT EXISTS dashboard_access_codes (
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
                console.log('✅ Created dashboard_access_codes table');
            } catch (e) {
                // Table already exists
            }

            for (const table of ['dashboard_access', 'dashboard_role_access', 'dashboard_access_codes']) {
                try {
                    await this.run(`ALTER TABLE ${table} ADD COLUMN permission_level TEXT NOT NULL DEFAULT 'viewer'`);
                } catch (e) {
                    // Existing installations may already have the versioned migration.
                }
            }

            // Migration 15: Add ticket_id column to tickets and ticket_transcripts for consistency
            try {
                await this.run(`ALTER TABLE tickets ADD COLUMN ticket_id TEXT`);
                console.log('✅ Added ticket_id column to tickets');
            } catch (e) {
                // Column already exists
            }

            try {
                await this.run(`ALTER TABLE ticket_transcripts ADD COLUMN ticket_id TEXT`);
                console.log('✅ Added ticket_id column to ticket_transcripts');
            } catch (e) {
                // Column already exists
            }

            // Migration 16: Add comprehensive audit logging columns
            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN action TEXT`);
                console.log('✅ Added action column to security_logs');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN target_id TEXT`);
                console.log('✅ Added target_id column to security_logs');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN before_data TEXT`);
                console.log('✅ Added before_data column to security_logs');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN after_data TEXT`);
                console.log('✅ Added after_data column to security_logs');
            } catch (e) {}

            // Migration 17: Add verification system enhancements
            try {
                await this.run(`ALTER TABLE verification_queue ADD COLUMN risk_score INTEGER DEFAULT 50`);
                console.log('✅ Added risk_score to verification_queue');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE verification_queue ADD COLUMN device_fingerprint TEXT`);
                console.log('✅ Added device_fingerprint to verification_queue');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE verification_queue ADD COLUMN ip_hash TEXT`);
                console.log('✅ Added ip_hash to verification_queue');
            } catch (e) {}

            // Migration: Ensure verification columns exist on guild_configs
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_method TEXT`);
                console.log('✅ Added verification_method to guild_configs');
            } catch (e) {
                // Column may already exist
            }
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN unverified_role_id TEXT`);
                console.log('✅ Added unverified_role_id to guild_configs');
            } catch (e) {
                // Column may already exist
            }
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN verified_role_id TEXT`);
                console.log('✅ Added verified_role_id to guild_configs');
            } catch (e) {
                // Column may already exist
            }
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN mod_log_channel TEXT`);
                console.log('✅ Added mod_log_channel to guild_configs');
            } catch (e) {
                // Column may already exist
            }
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_channel_id TEXT`);
                console.log('✅ Added verification_channel_id to guild_configs');
            } catch (e) {
                // Column may already exist
            }

            // Migration 18: Add user_records risk and behavior tracking
            try {
                await this.run(`ALTER TABLE user_records ADD COLUMN risk_score INTEGER DEFAULT 50`);
                console.log('✅ Added risk_score to user_records');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE user_records ADD COLUMN behavior_score INTEGER DEFAULT 50`);
                console.log('✅ Added behavior_score to user_records');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE user_records ADD COLUMN pattern_flags TEXT DEFAULT '[]'`);
                console.log('✅ Added pattern_flags to user_records');
            } catch (e) {}

            // Migration 19: Add staff security enhancements
            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN requires_2fa INTEGER DEFAULT 0`);
                console.log('✅ Added requires_2fa to mod_actions');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN confirmed INTEGER DEFAULT 0`);
                console.log('✅ Added confirmed to mod_actions');
            } catch (e) {}

            try {
                await this.run(`ALTER TABLE mod_actions ADD COLUMN device_fingerprint TEXT`);
                console.log('✅ Added device_fingerprint to mod_actions');
            } catch (e) {}
            
            // Migration 20: Ensure user_records has avatar_url column
            try {
                await this.run(`ALTER TABLE user_records ADD COLUMN avatar_url TEXT`);
                console.log('✅ Added avatar_url to user_records');
            } catch (e) {
                // Column may already exist
            }
            
            // Migration 21: Ensure security_logs has event_type column
            try {
                await this.run(`ALTER TABLE security_logs ADD COLUMN event_type TEXT`);
                console.log('✅ Added event_type to security_logs');
            } catch (e) {
                // Column may already exist
            }
            
            // Migration XX: Ensure verification-related guild config columns exist
            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_timeout_minutes INTEGER DEFAULT 0`);
                console.log('✅ Added verification_timeout_minutes to guild_configs');
            } catch (e) {
                // Column may already exist
            }

            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN captcha_mode TEXT DEFAULT 'code'`);
                console.log("✅ Added captcha_mode to guild_configs");
            } catch (e) {
                // Column may already exist
            }

            try {
                await this.run(`ALTER TABLE guild_configs ADD COLUMN verified_welcome_message TEXT DEFAULT 'Welcome {user} to {server}!'`);
                console.log('✅ Ensured verified_welcome_message exists in guild_configs');
            } catch (e) {
                // Column may already exist
            }

            // Verification system columns for enterprise module
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_profile TEXT DEFAULT 'standard'`); console.log('✅ Added verification_profile'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN enable_queue INTEGER DEFAULT 1`); console.log('✅ Added enable_queue'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN enable_ai_scan INTEGER DEFAULT 0`); console.log('✅ Added enable_ai_scan'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN enable_dashboard_buttons INTEGER DEFAULT 1`); console.log('✅ Added enable_dashboard_buttons'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN enable_staff_dm INTEGER DEFAULT 1`); console.log('✅ Added enable_staff_dm'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_language TEXT DEFAULT 'en'`); console.log('✅ Added verification_language'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN auto_kick_on_timeout INTEGER DEFAULT 0`); console.log('✅ Added auto_kick_on_timeout'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_min_account_age_days INTEGER DEFAULT 0`); console.log('✅ Added verification_min_account_age_days'); } catch (e) {}
            
            // Advanced Verification Settings (Dashboard Settings Tab)
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_dm_message TEXT`); console.log('✅ Added verification_dm_message'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_expiration INTEGER DEFAULT 10`); console.log('✅ Added verification_expiration'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_max_attempts INTEGER DEFAULT 3`); console.log('✅ Added verification_max_attempts'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_cooldown INTEGER DEFAULT 30`); console.log('✅ Added verification_cooldown'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_fail_action TEXT DEFAULT 'nothing'`); console.log('✅ Added verification_fail_action'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_require_captcha INTEGER DEFAULT 0`); console.log('✅ Added verification_require_captcha'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN verification_log_attempts INTEGER DEFAULT 0`); console.log('✅ Added verification_log_attempts'); } catch (e) {}
            
            // Advanced Settings - Anti-Raid
            // Safe default: 'quarantine' (member-scoped, reversible). Never default
            // to kick/ban/lockdown for new servers.
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN raid_action TEXT DEFAULT 'quarantine'`); console.log('✅ Added raid_action'); } catch (e) {}
            // One-time normalization: only fix missing/empty values, never overwrite
            // a server's explicitly saved raid_action choice.
            try { await this.run(`UPDATE guild_configs SET raid_action = 'quarantine' WHERE raid_action IS NULL OR TRIM(raid_action) = ''`); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN raid_timeout_minutes INTEGER DEFAULT 10`); console.log('✅ Added raid_timeout_minutes'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN raid_dm_notify INTEGER DEFAULT 1`); console.log('✅ Added raid_dm_notify'); } catch (e) {}
            
            // Advanced Settings - Anti-Spam
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN spam_timeout_seconds INTEGER DEFAULT 30`); console.log('✅ Added spam_timeout_seconds'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN spam_delete_messages INTEGER DEFAULT 1`); console.log('✅ Added spam_delete_messages'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN spam_mute_duration INTEGER DEFAULT 300`); console.log('✅ Added spam_mute_duration'); } catch (e) {}
            
            // Advanced Settings - Anti-Phishing
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_check_links INTEGER DEFAULT 1`); console.log('✅ Added phishing_check_links'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_delete_messages INTEGER DEFAULT 1`); console.log('✅ Added phishing_delete_messages'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_ban_user INTEGER DEFAULT 0`); console.log('✅ Added phishing_ban_user'); } catch (e) {}
            
            // Advanced Settings - Anti-Nuke
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_auto_ban INTEGER DEFAULT 1`); console.log('✅ Added antinuke_auto_ban'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN antinuke_reverse_actions INTEGER DEFAULT 1`); console.log('✅ Added antinuke_reverse_actions'); } catch (e) {}
            
            // Advanced Settings - Welcome
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN welcome_embed_enabled INTEGER DEFAULT 1`); console.log('✅ Added welcome_embed_enabled'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN welcome_ping_user INTEGER DEFAULT 0`); console.log('✅ Added welcome_ping_user'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN welcome_delete_after INTEGER DEFAULT 0`); console.log('✅ Added welcome_delete_after'); } catch (e) {}
            
            // Advanced Settings - Tickets
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_max_open INTEGER DEFAULT 3`); console.log('✅ Added ticket_max_open'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_transcript_enabled INTEGER DEFAULT 1`); console.log('✅ Added ticket_transcript_enabled'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_rating_enabled INTEGER DEFAULT 1`); console.log('✅ Added ticket_rating_enabled'); } catch (e) {}
            
            // Advanced Settings - Auto-Mod
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN automod_toxicity_threshold REAL DEFAULT 0.8`); console.log('✅ Added automod_toxicity_threshold'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN automod_caps_percentage INTEGER DEFAULT 70`); console.log('✅ Added automod_caps_percentage'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN automod_emoji_limit INTEGER DEFAULT 10`); console.log('✅ Added automod_emoji_limit'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN automod_mention_limit INTEGER DEFAULT 5`); console.log('✅ Added automod_mention_limit'); } catch (e) {}
            
            // Advanced Settings - Auto-Role
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN autorole_delay_seconds INTEGER DEFAULT 5`); console.log('✅ Added autorole_delay_seconds'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN autorole_remove_on_leave INTEGER DEFAULT 1`); console.log('✅ Added autorole_remove_on_leave'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN autorole_bypass_bots INTEGER DEFAULT 1`); console.log('✅ Added autorole_bypass_bots'); } catch (e) {}
            
            // XP/Leveling System Settings
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_enabled BOOLEAN DEFAULT 0`); console.log('✅ Added xp_enabled'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_message INTEGER DEFAULT 20`); console.log('✅ Added xp_message'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_voice INTEGER DEFAULT 10`); console.log('✅ Added xp_voice'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_cooldown INTEGER DEFAULT 60`); console.log('✅ Added xp_cooldown'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_channel TEXT`); console.log('✅ Added xp_levelup_channel'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_message TEXT DEFAULT 'Congratulations {user}! You''ve reached **Level {level}**!'`); console.log('✅ Added xp_levelup_message'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_embed_color TEXT DEFAULT '#00ff41'`); console.log('✅ Added xp_levelup_embed_color'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_title TEXT DEFAULT '🎉 Level Up!'`); console.log('✅ Added xp_levelup_title'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_show_xp BOOLEAN DEFAULT 1`); console.log('✅ Added xp_levelup_show_xp'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN xp_levelup_show_messages BOOLEAN DEFAULT 1`); console.log('✅ Added xp_levelup_show_messages'); } catch (e) {}
            
            // Migration (Notes system): add notes column to verification_records
            try { await this.run(`ALTER TABLE verification_records ADD COLUMN notes TEXT`); console.log('✅ Added notes column to verification_records'); } catch (e) { /* already exists */ }

                // Customization flags
                try { await this.run(`ALTER TABLE guild_configs ADD COLUMN custom_verification_message TEXT`); console.log('✅ Added custom_verification_message'); } catch (e) {}
                try { await this.run(`ALTER TABLE guild_configs ADD COLUMN ticket_theme TEXT`); console.log('✅ Added ticket_theme'); } catch (e) {}
                try { await this.run(`ALTER TABLE guild_configs ADD COLUMN dashboard_theme TEXT`); console.log('✅ Added dashboard_theme'); } catch (e) {}
                try { await this.run(`ALTER TABLE guild_configs ADD COLUMN ai_personality TEXT`); console.log('✅ Added ai_personality'); } catch (e) {}
                try { await this.run(`ALTER TABLE guild_configs ADD COLUMN workflow_rules TEXT DEFAULT '{}'`); console.log('✅ Added workflow_rules'); } catch (e) {}

            // Activation codes table
            try {
                await this.run(`CREATE TABLE IF NOT EXISTS activation_codes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    email TEXT NOT NULL,
                    code TEXT NOT NULL,
                    used INTEGER DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    used_at DATETIME,
                    paypal_order_id TEXT
                )`);
                console.log('✅ Ensured activation_codes table exists');
            } catch (e) {}

            // Users table (minimal for Pro gating)
            try {
                await this.run(`CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    email TEXT,
                    is_pro INTEGER DEFAULT 0,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
                )`);
                console.log('✅ Ensured users table exists');
            } catch (e) {}

            // Pro codes table for pro plan unlock codes
            try {
                await this.run(`CREATE TABLE IF NOT EXISTS pro_codes (
                    code TEXT PRIMARY KEY,
                    created_by TEXT NOT NULL,
                    duration_days INTEGER DEFAULT 30,
                    max_uses INTEGER DEFAULT 1,
                    current_uses INTEGER DEFAULT 0,
                    description TEXT,
                    expires_at DATETIME,
                    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    last_used_at DATETIME,
                    status TEXT DEFAULT 'active'
                )`);
                console.log('✅ Ensured pro_codes table exists');
            } catch (e) {}

            // Pro redemptions tracking table
            try {
                await this.run(`CREATE TABLE IF NOT EXISTS pro_redemptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    code TEXT NOT NULL,
                    user_id TEXT NOT NULL,
                    guild_id TEXT,
                    redeemed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY(code) REFERENCES pro_codes(code)
                )`);
                console.log('✅ Ensured pro_redemptions table exists');
            } catch (e) {}

            // Migration: relax NOT NULL on pro_redemptions.guild_id without losing data
            try {
                const columns = await this.all(`PRAGMA table_info(pro_redemptions)`);
                const guildCol = (columns || []).find(c => c.name === 'guild_id');
                if (guildCol && guildCol.notnull === 1) {
                    console.log('⚙️  Migrating pro_redemptions.guild_id to allow NULL...');
                    await this.run('BEGIN TRANSACTION');
                    await this.run(`CREATE TABLE IF NOT EXISTS pro_redemptions_new (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        code TEXT NOT NULL,
                        user_id TEXT NOT NULL,
                        guild_id TEXT,
                        redeemed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                        FOREIGN KEY(code) REFERENCES pro_codes(code)
                    )`);
                    await this.run(`INSERT INTO pro_redemptions_new (id, code, user_id, guild_id, redeemed_at)
                                     SELECT id, code, user_id, guild_id, redeemed_at FROM pro_redemptions`);
                    await this.run(`DROP TABLE pro_redemptions`);
                    await this.run(`ALTER TABLE pro_redemptions_new RENAME TO pro_redemptions`);
                    await this.run('COMMIT');
                    console.log('✅ Migrated pro_redemptions.guild_id to be nullable');
                }
            } catch (e) {
                await this.run('ROLLBACK').catch(() => {});
                console.warn('⚠️  Migration skipped: unable to relax pro_redemptions.guild_id constraint', e.message || e);
            }

            // Add pro plan columns to guild_configs if needed
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN pro_enabled INTEGER DEFAULT 0`); console.log('✅ Added pro_enabled'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN pro_expires_at DATETIME`); console.log('✅ Added pro_expires_at'); } catch (e) {}

            // Migration 22: Anti-Phishing advanced settings columns
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_action TEXT DEFAULT 'delete'`); console.log('✅ Added phishing_action'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_log_all INTEGER DEFAULT 1`); console.log('✅ Added phishing_log_all'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_dm_user INTEGER DEFAULT 1`); console.log('✅ Added phishing_dm_user'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_sensitivity TEXT DEFAULT 'medium'`); console.log('✅ Added phishing_sensitivity'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_block_shorteners INTEGER DEFAULT 0`); console.log('✅ Added phishing_block_shorteners'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_block_ip_links INTEGER DEFAULT 0`); console.log('✅ Added phishing_block_ip_links'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_blacklist_domains TEXT DEFAULT '[]'`); console.log('✅ Added phishing_blacklist_domains'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_whitelist_domains TEXT DEFAULT '[]'`); console.log('✅ Added phishing_whitelist_domains'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN phishing_ignored_channels TEXT DEFAULT '[]'`); console.log('✅ Added phishing_ignored_channels'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN antilinks_phishing_domains TEXT DEFAULT '[]'`); console.log('✅ Added antilinks_phishing_domains'); } catch (e) {}
            try { await this.run(`ALTER TABLE guild_configs ADD COLUMN antilinks_iplogger_domains TEXT DEFAULT '[]'`); console.log('✅ Added antilinks_iplogger_domains'); } catch (e) {}

            // Migration 23: Ensure all core guild_configs columns exist
            // These are in CREATE TABLE but missing from DBs created before they were added
            const coreColumns = [
                // Welcome/Goodbye
                { name: 'welcome_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'welcome_channel', def: "TEXT" },
                { name: 'welcome_channel_id', def: "TEXT" },
                { name: 'welcome_message', def: "TEXT DEFAULT 'Welcome {user} to {server}!'" },
                { name: 'goodbye_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'goodbye_channel', def: "TEXT" },
                { name: 'goodbye_channel_id', def: "TEXT" },
                { name: 'goodbye_message', def: "TEXT DEFAULT 'Goodbye {user}, thanks for being part of {server}!'" },
                // Tickets
                { name: 'tickets_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'ticket_category', def: "TEXT" },
                { name: 'ticket_panel_channel', def: "TEXT" },
                { name: 'ticket_transcript_channel', def: "TEXT" },
                { name: 'ticket_support_roles', def: "TEXT DEFAULT '[]'" },
                { name: 'ticket_welcome_message', def: "TEXT DEFAULT 'Thank you for creating a ticket!'" },
                { name: 'ticket_categories', def: "TEXT DEFAULT '[\"General Support\",\"Technical Issue\",\"Billing\",\"Report User\",\"Other\"]'" },
                { name: 'ticket_autoclose', def: "BOOLEAN DEFAULT 0" },
                { name: 'ticket_autoclose_hours', def: "INTEGER DEFAULT 48" },
                // Moderation
                { name: 'mod_log_channel', def: "TEXT" },
                { name: 'mute_role_id', def: "TEXT" },
                { name: 'auto_mod_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'dm_on_warn', def: "BOOLEAN DEFAULT 1" },
                { name: 'dm_on_kick', def: "BOOLEAN DEFAULT 1" },
                { name: 'dm_on_ban', def: "BOOLEAN DEFAULT 1" },
                { name: 'max_warnings', def: "INTEGER DEFAULT 3" },
                { name: 'warning_action', def: "TEXT DEFAULT 'timeout'" },
                { name: 'warning_expiry_days', def: "INTEGER DEFAULT 30" },
                { name: 'account_age_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'min_account_age', def: "INTEGER DEFAULT 7" },
                { name: 'autorole_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'reactionroles_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'verification_role', def: "TEXT" },
                // Spam
                { name: 'spam_action', def: "TEXT DEFAULT 'timeout'" },
                { name: 'spam_timeout_duration', def: "INTEGER DEFAULT 5" },
                { name: 'spam_mute_duration', def: "INTEGER DEFAULT 300" },
                // Word filter
                { name: 'word_filter_enabled', def: "BOOLEAN DEFAULT 0" },
                { name: 'banned_words', def: "TEXT DEFAULT '[]'" },
                { name: 'banned_phrases', def: "TEXT DEFAULT '[]'" },
                { name: 'word_filter_action', def: "TEXT DEFAULT 'delete'" },
                { name: 'word_filter_mode', def: "TEXT DEFAULT 'exact'" },
                { name: 'word_filter_whitelist_channels', def: "TEXT DEFAULT '[]'" },
                { name: 'word_filter_whitelist_roles', def: "TEXT DEFAULT '[]'" },
                { name: 'word_filter_custom_message', def: "TEXT" },
                { name: 'log_filtered_messages', def: "BOOLEAN DEFAULT 1" },
                { name: 'filter_display_names', def: "BOOLEAN DEFAULT 0" },
            ];
            for (const col of coreColumns) {
                try {
                    await this.run(`ALTER TABLE guild_configs ADD COLUMN ${col.name} ${col.def}`);
                    console.log(`✅ Added missing column: ${col.name}`);
                } catch (e) {
                    // Column already exists — fine
                }
            }

            // Migration 24: Create security_events table (used by dashboard event tracking)
            try {
                await this.run(`CREATE TABLE IF NOT EXISTS security_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    guild_id TEXT NOT NULL,
                    event_type TEXT NOT NULL,
                    event_action TEXT,
                    executor_id TEXT,
                    target_id TEXT,
                    details TEXT,
                    timestamp TEXT DEFAULT (datetime('now')),
                    created_at TEXT DEFAULT (datetime('now'))
                )`);
                console.log('✅ security_events table ensured');
            } catch (e) {
                console.error('⚠️ security_events table creation failed:', e.message);
            }

            // Migration 25: Add missing notification/logging columns to guild_configs
            const notifColumns = [
                ['alert_channel', 'TEXT'],
                ['notification_settings', 'TEXT'],
                ['join_leave_channel', 'TEXT'],
                ['message_log_channel', 'TEXT'],
                ['server_changes_channel', 'TEXT'],
                ['automod_log_channel', 'TEXT']
            ];
            for (const [col, type] of notifColumns) {
                try {
                    await this.run(`ALTER TABLE guild_configs ADD COLUMN ${col} ${type}`);
                    console.log(`✅ Added ${col} to guild_configs`);
                } catch (e) { /* column already exists */ }
            }

            // Migration 26: Multi-Server Moderation Enterprise expansion.
            // Additive columns for existing MSM tables (safe on populated DBs).
            const msmNetworkCols = [
                ['description', 'TEXT'],
                ['status', "TEXT DEFAULT 'active'"],          // active | paused | disabled
                ['default_action_mode', "TEXT DEFAULT 'review'"] // log | review | auto
            ];
            for (const [col, type] of msmNetworkCols) {
                try { await this.run(`ALTER TABLE msm_networks ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
            }
            const msmMemberCols = [
                ['enabled', 'INTEGER DEFAULT 1'],
                ['sync_unbans', 'INTEGER DEFAULT 0'],
                ['accept_watchlist', 'INTEGER DEFAULT 1'],
                ['staff_only_review', 'INTEGER DEFAULT 0'],
                ['min_severity', 'INTEGER DEFAULT 1'],
                ['paused_in', 'INTEGER DEFAULT 0'],           // pause incoming synced actions
                ['paused_out', 'INTEGER DEFAULT 0'],          // pause outgoing propagation
                ['announce_mode', "TEXT DEFAULT 'review'"],   // off | review | auto
                ['announce_min_urgency', "TEXT DEFAULT 'normal'"], // normal | urgent
                ['announce_channel_id', 'TEXT']
            ];
            for (const [col, type] of msmMemberCols) {
                try { await this.run(`ALTER TABLE msm_network_members ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
            }
            const msmActionCols = [
                ['severity', 'INTEGER DEFAULT 1'],
                ['evidence', 'TEXT'],
                ['suggested_action', 'TEXT']
            ];
            for (const [col, type] of msmActionCols) {
                try { await this.run(`ALTER TABLE msm_synced_actions ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
            }

            console.log('✅ Database migrations complete');
        } catch (error) {
            console.error('⚠️ Migration error:', error);
        }
    }

    async createTables() {
        const tables = [
            // Guild configurations
            `CREATE TABLE IF NOT EXISTS guild_configs (
                guild_id TEXT PRIMARY KEY,
                anti_raid_enabled BOOLEAN DEFAULT 1,
                anti_spam_enabled BOOLEAN DEFAULT 1,
                anti_links_enabled BOOLEAN DEFAULT 1,
                anti_phishing_enabled BOOLEAN DEFAULT 1,
                verification_enabled BOOLEAN DEFAULT 0,
                welcome_enabled BOOLEAN DEFAULT 0,
                verification_channel_id TEXT,
                logs_channel_id TEXT,
                unverified_role_id TEXT,
                verified_role_id TEXT,
                verified_welcome_channel_id TEXT,
                verified_welcome_message TEXT,
                verification_method TEXT,
                manual_approval_enabled BOOLEAN DEFAULT 1,
                auto_kick_unverified INTEGER DEFAULT 0,
                antinuke_enabled BOOLEAN DEFAULT 0,
                antinuke_role_limit INTEGER DEFAULT 3,
                antinuke_channel_limit INTEGER DEFAULT 3,
                antinuke_ban_limit INTEGER DEFAULT 5,
                log_channel_id TEXT,
                mod_role_id TEXT,
                admin_role_id TEXT,
                mute_role_id TEXT,
                raid_threshold INTEGER DEFAULT 10,
                spam_threshold INTEGER DEFAULT 5,
                account_age_hours INTEGER DEFAULT 24,
                account_age_enabled BOOLEAN DEFAULT 0,
                min_account_age INTEGER DEFAULT 7,
                verification_level INTEGER DEFAULT 1,
                alert_channel TEXT,
                antiraid_enabled BOOLEAN DEFAULT 1,
                antispam_enabled BOOLEAN DEFAULT 1,
                antiphishing_enabled BOOLEAN DEFAULT 1,
                tickets_enabled BOOLEAN DEFAULT 0,
                ticket_category TEXT,
                ticket_panel_channel TEXT,
                ticket_transcript_channel TEXT,
                ticket_support_roles TEXT DEFAULT '[]',
                ticket_welcome_message TEXT DEFAULT 'Thank you for creating a ticket!',
                ticket_categories TEXT DEFAULT '["General Support","Technical Issue","Billing","Report User","Other"]',
                ticket_autoclose BOOLEAN DEFAULT 0,
                ticket_autoclose_hours INTEGER DEFAULT 48,
                mod_log_channel TEXT,
                auto_mod_enabled BOOLEAN DEFAULT 0,
                dm_on_warn BOOLEAN DEFAULT 1,
                dm_on_kick BOOLEAN DEFAULT 1,
                dm_on_ban BOOLEAN DEFAULT 1,
                max_warnings INTEGER DEFAULT 3,
                warning_action TEXT DEFAULT 'timeout',
                autorole_enabled BOOLEAN DEFAULT 0,
                reactionroles_enabled BOOLEAN DEFAULT 0,
                welcome_channel TEXT,
                welcome_message TEXT DEFAULT 'Welcome {user} to {server}!',
                verification_role TEXT,
                mod_perm_tickets BOOLEAN DEFAULT 0,
                mod_perm_analytics BOOLEAN DEFAULT 0,
                mod_perm_security BOOLEAN DEFAULT 0,
                mod_perm_overview BOOLEAN DEFAULT 0,
                mod_perm_customize BOOLEAN DEFAULT 0,
                admin_perm_tickets BOOLEAN DEFAULT 1,
                admin_perm_analytics BOOLEAN DEFAULT 1,
                admin_perm_security BOOLEAN DEFAULT 1,
                admin_perm_overview BOOLEAN DEFAULT 1,
                admin_perm_customize BOOLEAN DEFAULT 1,
                optional_stats_disabled BOOLEAN DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Guild subscription and billing state
            `CREATE TABLE IF NOT EXISTS guild_subscriptions (
                guild_id TEXT PRIMARY KEY,
                plan TEXT NOT NULL DEFAULT 'free',
                status TEXT NOT NULL DEFAULT 'inactive',
                current_period_end INTEGER,
                stripe_customer_id TEXT,
                stripe_subscription_id TEXT,
                source_type TEXT NOT NULL DEFAULT 'stripe',
                source_id TEXT,
                source_user_id TEXT
            )`,

            // Canonical provider subscription ledger. Guild subscriptions are a
            // rebuildable Pro projection; Enterprise coverage is derived from
            // the owning user's current management relationship.
            `CREATE TABLE IF NOT EXISTS stripe_subscriptions (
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
            )`,

            // Manual (admin-granted) plan entitlements keyed by Discord identity.
            // scope='user' -> target_id is a Discord user id (covers all their servers, Enterprise-style)
            // scope='guild' -> target_id is a Discord guild id (per-server)
            `CREATE TABLE IF NOT EXISTS manual_plan_grants (
                scope TEXT NOT NULL,
                target_id TEXT NOT NULL,
                plan TEXT NOT NULL DEFAULT 'free',
                granted_by TEXT,
                created_at INTEGER,
                updated_at INTEGER,
                reason TEXT,
                expires_at INTEGER,
                PRIMARY KEY (scope, target_id)
            )`,

            // Audit trail for entitlement mutations (manual grant / revoke / expire)
            `CREATE TABLE IF NOT EXISTS entitlement_audit_log (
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
            )`,

            // Stripe webhook inbox. Failed and abandoned processing leases are
            // retryable; succeeded events are terminal and idempotent.
            `CREATE TABLE IF NOT EXISTS stripe_webhook_events (
                event_id TEXT PRIMARY KEY,
                event_type TEXT NOT NULL,
                event_created INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL DEFAULT 'processing',
                attempt_count INTEGER NOT NULL DEFAULT 1,
                received_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                lease_expires_at INTEGER,
                processed_at INTEGER NOT NULL DEFAULT 0,
                last_error_code TEXT
            )`,

            // Tiered feature rollout windows (Enterprise -> Pro -> Free)
            `CREATE TABLE IF NOT EXISTS feature_rollouts (
                feature_key TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                description TEXT,
                required_tier TEXT NOT NULL DEFAULT 'enterprise',
                rollout_status TEXT NOT NULL DEFAULT 'beta',
                area TEXT NOT NULL DEFAULT 'bot',
                enabled INTEGER NOT NULL DEFAULT 1,
                enterprise_available_at INTEGER,
                pro_available_at INTEGER,
                free_available_at INTEGER,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            )`,

            // Pro plan server-selection change tracking (cooldown enforcement)
            `CREATE TABLE IF NOT EXISTS pro_server_changes (
                subscription_id TEXT PRIMARY KEY,
                user_id TEXT,
                previous_guild_id TEXT,
                new_guild_id TEXT,
                changed_at INTEGER NOT NULL
            )`,

            // Security incidents
            `CREATE TABLE IF NOT EXISTS security_incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                incident_type TEXT NOT NULL,
                severity TEXT NOT NULL,
                user_id TEXT,
                channel_id TEXT,
                description TEXT,
                data TEXT,
                resolved BOOLEAN DEFAULT 0,
                resolved_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                resolved_at DATETIME
            )`,

            // User records and behavior tracking
            `CREATE TABLE IF NOT EXISTS user_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT,
                display_name TEXT,
                discriminator TEXT,
                username_encrypted TEXT,
                username_hash TEXT,
                display_name_encrypted TEXT,
                display_name_hash TEXT,
                discriminator_encrypted TEXT,
                account_metadata_encrypted TEXT,
                privacy_version INTEGER DEFAULT 1,
                avatar_url TEXT,
                join_date DATETIME,
                account_created DATETIME,
                verification_status TEXT DEFAULT 'unverified',
                trust_score INTEGER DEFAULT 50,
                warning_count INTEGER DEFAULT 0,
                last_activity DATETIME,
                flags TEXT,
                notes TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            // Message logs
            `CREATE TABLE IF NOT EXISTS message_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                content TEXT,
                attachments TEXT,
                embeds TEXT,
                deleted BOOLEAN DEFAULT 0,
                edited BOOLEAN DEFAULT 0,
                flagged BOOLEAN DEFAULT 0,
                flag_reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                deleted_at DATETIME,
                edited_at DATETIME
            )`,

            // Moderation actions
            `CREATE TABLE IF NOT EXISTS mod_actions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                target_user_id TEXT NOT NULL,
                moderator_id TEXT,
                reason TEXT,
                duration INTEGER,
                active BOOLEAN DEFAULT 1,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Raid detection data
            `CREATE TABLE IF NOT EXISTS raid_detection (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                detected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                user_count INTEGER,
                time_window INTEGER,
                pattern_type TEXT,
                handled BOOLEAN DEFAULT 0,
                lockdown_activated BOOLEAN DEFAULT 0,
                user_ids TEXT
            )`,

            // SECURITY FIX: Permission snapshot storage for safe lockdown/unlock
            `CREATE TABLE IF NOT EXISTS lockdown_snapshots (
                guild_id TEXT PRIMARY KEY,
                snapshot_data TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Spam detection
            `CREATE TABLE IF NOT EXISTS spam_detection (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                spam_type TEXT NOT NULL,
                message_count INTEGER,
                time_window INTEGER,
                content_sample TEXT,
                handled BOOLEAN DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Malicious links
            `CREATE TABLE IF NOT EXISTS malicious_links (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                url TEXT UNIQUE,
                threat_type TEXT,
                severity INTEGER,
                source TEXT,
                verified BOOLEAN DEFAULT 0,
                whitelisted BOOLEAN DEFAULT 0,
                last_checked DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Role changes audit
            `CREATE TABLE IF NOT EXISTS role_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                role_name TEXT,
                change_type TEXT NOT NULL,
                permissions_before TEXT,
                permissions_after TEXT,
                changed_by TEXT,
                dangerous_permission BOOLEAN DEFAULT 0,
                approved BOOLEAN DEFAULT 0,
                approved_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Channel protection
            `CREATE TABLE IF NOT EXISTS channel_audit (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                channel_name TEXT,
                action_type TEXT NOT NULL,
                permissions_before TEXT,
                permissions_after TEXT,
                changed_by TEXT,
                restored BOOLEAN DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Server backups
            `CREATE TABLE IF NOT EXISTS server_backups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                backup_type TEXT NOT NULL,
                backup_data TEXT,
                file_path TEXT,
                size_bytes INTEGER,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            // Enhanced Security Tables
            `CREATE TABLE IF NOT EXISTS guild_security (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                settings TEXT NOT NULL,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id)
            )`,
            
            `CREATE TABLE IF NOT EXISTS security_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                incident_type TEXT,
                user_id TEXT,
                channel_id TEXT,
                description TEXT NOT NULL,
                severity TEXT DEFAULT 'medium',
                action_taken TEXT,
                evidence TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            // Settings history for rollback and auditing
            `CREATE TABLE IF NOT EXISTS settings_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT,
                user_id TEXT,
                setting_key TEXT,
                old_value TEXT,
                new_value TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            // Analytics Tables
            `CREATE TABLE IF NOT EXISTS message_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_count INTEGER DEFAULT 0,
                character_count INTEGER DEFAULT 0,
                hour_of_day INTEGER NOT NULL,
                date DATE NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id, channel_id, date, hour_of_day)
            )`,
            
            `CREATE TABLE IF NOT EXISTS command_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                command_name TEXT NOT NULL,
                success INTEGER DEFAULT 1,
                response_time INTEGER DEFAULT 0,
                date DATE NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS join_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                account_age_days INTEGER NOT NULL,
                invite_code TEXT,
                date DATE NOT NULL,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS leave_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                stay_duration_hours INTEGER NOT NULL,
                date DATE NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS reaction_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                emoji TEXT NOT NULL,
                reaction_type TEXT NOT NULL,
                date DATE NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS voice_analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                action TEXT NOT NULL,
                date DATE NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS bot_metrics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                memory_used_mb INTEGER NOT NULL,
                memory_total_mb INTEGER NOT NULL,
                cpu_usage REAL NOT NULL,
                uptime_seconds INTEGER NOT NULL,
                guild_count INTEGER NOT NULL,
                user_count INTEGER NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            // Enhanced Ticket System
            `CREATE TABLE IF NOT EXISTS ticket_categories (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT,
                emoji TEXT DEFAULT '🎫',
                staff_role_id TEXT,
                priority TEXT DEFAULT 'medium',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, name)
            )`,
            
            `CREATE TABLE IF NOT EXISTS ticket_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ticket_id INTEGER NOT NULL,
                message_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT NOT NULL,
                avatar_url TEXT,
                content TEXT NOT NULL,
                attachments TEXT,
                embeds TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(ticket_id) REFERENCES active_tickets(id)
            )`,
            
            // Settings and Configuration
            `CREATE TABLE IF NOT EXISTS guild_settings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL UNIQUE,
                prefix TEXT DEFAULT '!',
                language TEXT DEFAULT 'en',
                timezone TEXT DEFAULT 'UTC',
                welcome_enabled INTEGER DEFAULT 0,
                welcome_channel_id TEXT,
                welcome_message TEXT,
                leave_enabled INTEGER DEFAULT 0,
                leave_channel_id TEXT,
                leave_message TEXT,
                automod_enabled INTEGER DEFAULT 1,
                logging_enabled INTEGER DEFAULT 1,
                log_channel_id TEXT,
                settings_json TEXT DEFAULT '{}',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,
            
            `CREATE TABLE IF NOT EXISTS user_preferences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                guild_id TEXT NOT NULL,
                dm_notifications INTEGER DEFAULT 1,
                language TEXT DEFAULT 'en',
                timezone TEXT,
                preferences_json TEXT DEFAULT '{}',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(user_id, guild_id)
            )`,
            
            // Setup and Onboarding
            `CREATE TABLE IF NOT EXISTS setup_progress (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                step_name TEXT NOT NULL,
                completed INTEGER DEFAULT 0,
                data_json TEXT,
                completed_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, step_name)
            )`,
            
            `CREATE TABLE IF NOT EXISTS setup_wizard (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL UNIQUE,
                current_step INTEGER DEFAULT 0,
                total_steps INTEGER DEFAULT 6,
                started_by TEXT NOT NULL,
                started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                completed_at DATETIME,
                configuration TEXT DEFAULT '{}'
            )`,

            // Verification system
            `CREATE TABLE IF NOT EXISTS verification_queue (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                verification_type TEXT,
                verification_data TEXT,
                status TEXT DEFAULT 'pending',
                attempts INTEGER DEFAULT 0,
                expires_at DATETIME,
                completed_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS verification_records (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                status TEXT NOT NULL,
                risk_score INTEGER,
                profile_used TEXT,
                method TEXT,
                actor_id TEXT,
                source TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            // Blocklists and allowlists
            `CREATE TABLE IF NOT EXISTS lists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT,
                list_type TEXT NOT NULL,
                item_type TEXT NOT NULL,
                value TEXT NOT NULL,
                reason TEXT,
                added_by TEXT,
                global BOOLEAN DEFAULT 0,
                active BOOLEAN DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, list_type, item_type, value)
            )`,

            // Dashboard sessions
            `CREATE TABLE IF NOT EXISTS command_permissions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                scope TEXT NOT NULL,
                name TEXT NOT NULL,
                role_ids TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, scope, name)
            )`,
            `CREATE TABLE IF NOT EXISTS dashboard_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                guild_id TEXT,
                token TEXT UNIQUE,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Analytics and metrics
            `CREATE TABLE IF NOT EXISTS analytics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                metric_type TEXT NOT NULL,
                metric_value INTEGER,
                date DATE,
                hour INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, metric_type, date, hour)
            )`,

            // Ticket system tables
            `CREATE TABLE IF NOT EXISTS ticket_config (
                guild_id TEXT PRIMARY KEY,
                category_id TEXT NOT NULL,
                staff_role_id TEXT NOT NULL,
                panel_channel_id TEXT NOT NULL,
                auto_close_hours INTEGER DEFAULT 24,
                max_tickets_per_user INTEGER DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS active_tickets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT UNIQUE NOT NULL,
                user_id TEXT NOT NULL,
                staff_id TEXT,
                status TEXT DEFAULT 'open',
                priority TEXT DEFAULT 'medium',
                category TEXT DEFAULT 'general',
                subject TEXT,
                description TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                claimed_at DATETIME,
                closed_at DATETIME,
                last_message_at DATETIME
            )`,

            `CREATE TABLE IF NOT EXISTS ticket_transcripts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                channel_name TEXT NOT NULL,
                user_id TEXT,
                closer_id TEXT NOT NULL,
                transcript TEXT,
                message_count INTEGER DEFAULT 0,
                closed_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // NEW TABLES FOR ENHANCED FEATURES
            `CREATE TABLE IF NOT EXISTS mod_notes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                moderator_id TEXT NOT NULL,
                note TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS moderation_cases (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                moderator_id TEXT NOT NULL,
                action TEXT NOT NULL,
                reason TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS tickets (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                status TEXT DEFAULT 'open',
                priority TEXT DEFAULT 'normal',
                tag TEXT,
                subject TEXT,
                description TEXT,
                assigned_to TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                closed_at DATETIME,
                last_message_at DATETIME
            )`,

            `CREATE TABLE IF NOT EXISTS autoroles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                UNIQUE(guild_id, role_id)
            )`,

            `CREATE TABLE IF NOT EXISTS reaction_roles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS reaction_role_options (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                reaction_role_id INTEGER NOT NULL,
                role_id TEXT NOT NULL,
                emoji TEXT NOT NULL,
                FOREIGN KEY (reaction_role_id) REFERENCES reaction_roles(id)
            )`,

            `CREATE TABLE IF NOT EXISTS reaction_role_panels (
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
            )`,

            `CREATE TABLE IF NOT EXISTS reaction_role_mappings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                panel_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                emoji TEXT NOT NULL,
                description TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(panel_id, role_id),
                UNIQUE(panel_id, emoji),
                FOREIGN KEY (panel_id) REFERENCES reaction_role_panels(panel_id) ON DELETE CASCADE
            )`,

            `CREATE TABLE IF NOT EXISTS polls (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                question TEXT NOT NULL,
                options TEXT NOT NULL,
                creator_id TEXT NOT NULL,
                ends_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS server_backups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                backup_data TEXT NOT NULL,
                created_by TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS antinuke_whitelist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                UNIQUE(guild_id, user_id)
            )`,

            `CREATE TABLE IF NOT EXISTS antinuke_incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                incident_id TEXT UNIQUE,
                guild_id TEXT NOT NULL,
                attacker_id TEXT,
                violation_type TEXT,
                violation_count INTEGER DEFAULT 0,
                restore_source TEXT,
                backup_id TEXT,
                backup_age_hours REAL,
                items_restored TEXT,
                items_skipped TEXT,
                actions_performed TEXT,
                warnings TEXT,
                detected_at DATETIME,
                completed_at DATETIME,
                response_time_ms INTEGER,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS quarantined_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                content TEXT NOT NULL,
                threats TEXT NOT NULL,
                status TEXT DEFAULT 'pending',
                reviewed_by TEXT,
                reviewed_at DATETIME,
                action TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS scan_history (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                scanned_messages INTEGER DEFAULT 0,
                scanned_channels INTEGER DEFAULT 0,
                threats_found INTEGER DEFAULT 0,
                duration INTEGER DEFAULT 0,
                scan_date DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS auto_delete_settings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL UNIQUE,
                auto_delete_threats BOOLEAN DEFAULT 0,
                auto_delete_spam BOOLEAN DEFAULT 0,
                auto_delete_phishing BOOLEAN DEFAULT 1,
                auto_delete_malicious_links BOOLEAN DEFAULT 1,
                auto_delete_toxicity BOOLEAN DEFAULT 0,
                notify_on_delete BOOLEAN DEFAULT 1,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS server_setups (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                template TEXT NOT NULL,
                setup_by TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS bug_reports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                severity TEXT NOT NULL,
                category TEXT NOT NULL,
                description TEXT NOT NULL,
                expected_behavior TEXT,
                actual_behavior TEXT,
                discord_server TEXT,
                contact TEXT,
                status TEXT DEFAULT 'open',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                resolved_at DATETIME,
                resolved_by TEXT
            )`,

            `CREATE TABLE IF NOT EXISTS admin_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT NOT NULL,
                discord_id TEXT,
                role TEXT DEFAULT 'admin',
                active BOOLEAN DEFAULT 1,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                last_login DATETIME,
                login_attempts INTEGER DEFAULT 0,
                locked_until DATETIME
            )`,
            
            // Coin system with atomic operations
            `CREATE TABLE IF NOT EXISTS coins (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                balance INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,
            
            `CREATE TABLE IF NOT EXISTS coin_transactions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                from_user_id TEXT NOT NULL,
                to_user_id TEXT,
                amount INTEGER NOT NULL,
                transaction_type TEXT NOT NULL,
                reason TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS self_roles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                emoji TEXT,
                description TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, role_id)
            )`,

            `CREATE TABLE IF NOT EXISTS reaction_role_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                title TEXT,
                description TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(message_id)
            )`,

            `CREATE TABLE IF NOT EXISTS user_levels (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                xp INTEGER DEFAULT 0,
                level INTEGER DEFAULT 0,
                total_messages INTEGER DEFAULT 0,
                last_xp_gain DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            `CREATE TABLE IF NOT EXISTS user_economy (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                balance INTEGER DEFAULT 0,
                bank INTEGER DEFAULT 0,
                last_daily DATETIME,
                last_work DATETIME,
                total_earned INTEGER DEFAULT 0,
                total_spent INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            // AI Assistant Conversation History
            `CREATE TABLE IF NOT EXISTS ai_conversations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                messages TEXT NOT NULL, -- Stored as JSON array [{role, content, timestamp}]
                last_interaction DATETIME DEFAULT CURRENT_TIMESTAMP,
                total_messages INTEGER DEFAULT 0,
                token_estimate INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, channel_id, user_id)
            )`,

            // AI Assistant Knowledge Base (per guild)
            `CREATE TABLE IF NOT EXISTS ai_knowledge (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                tags TEXT, -- comma separated tags
                added_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // AI Settings (per guild)
            `CREATE TABLE IF NOT EXISTS ai_settings (
                guild_id TEXT PRIMARY KEY,
                enabled BOOLEAN DEFAULT 0,
                system_prompt TEXT DEFAULT 'You are an AI assistant for this Discord server.',
                model TEXT DEFAULT 'gpt-4o-mini',
                embedding_model TEXT DEFAULT 'text-embedding-3-small',
                rate_messages_per_minute INTEGER DEFAULT 5,
                rate_tokens_per_day INTEGER DEFAULT 50000,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // AI Knowledge Embeddings
            `CREATE TABLE IF NOT EXISTS ai_embeddings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                knowledge_id INTEGER NOT NULL,
                guild_id TEXT NOT NULL,
                embedding TEXT NOT NULL, -- JSON array of floats
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(knowledge_id) REFERENCES ai_knowledge(id)
            )`,

            // AI Token Usage Logs
            `CREATE TABLE IF NOT EXISTS ai_token_usage (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                input_tokens INTEGER DEFAULT 0,
                output_tokens INTEGER DEFAULT 0,
                total_tokens INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Comprehensive Action Logs (for all bot actions with undo capability)
            `CREATE TABLE IF NOT EXISTS action_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                action_category TEXT NOT NULL,
                target_user_id TEXT,
                target_username TEXT,
                moderator_id TEXT NOT NULL,
                moderator_username TEXT,
                reason TEXT,
                duration TEXT,
                channel_id TEXT,
                details TEXT,
                can_undo INTEGER DEFAULT 0,
                undone INTEGER DEFAULT 0,
                undone_by TEXT,
                undone_at DATETIME,
                undo_reason TEXT,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Persistent dashboard console log (survives restarts, visible cross-device)
            `CREATE TABLE IF NOT EXISTS console_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                entry TEXT NOT NULL,
                created_at INTEGER NOT NULL
            )`,

            // Command Logs for Dashboard
            `CREATE TABLE IF NOT EXISTS command_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT NOT NULL,
                command_name TEXT NOT NULL,
                executed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                success INTEGER DEFAULT 1,
                error_message TEXT
            )`,
            
            // Settings Changes for Dashboard
            `CREATE TABLE IF NOT EXISTS settings_changes (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action_id TEXT NOT NULL,
                guild_id TEXT NOT NULL,
                guild_name TEXT,
                category TEXT NOT NULL,
                setting_name TEXT NOT NULL,
                old_value TEXT,
                new_value TEXT,
                changed_by_id TEXT NOT NULL,
                changed_by_name TEXT NOT NULL,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                extra_data TEXT
            )`,

            // ============================================
            // ADVANCED SECURITY FEATURES
            // ============================================

            // Comprehensive Audit Log System (Forensics)
            `CREATE TABLE IF NOT EXISTS audit_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                event_category TEXT NOT NULL,
                executor_id TEXT,
                executor_tag TEXT,
                target_type TEXT,
                target_id TEXT,
                target_name TEXT,
                changes TEXT,
                reason TEXT,
                before_state TEXT,
                after_state TEXT,
                can_replay INTEGER DEFAULT 0,
                replayed INTEGER DEFAULT 0,
                ip_hash TEXT,
                device_fingerprint TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // XP Multiplier Events System
            `CREATE TABLE IF NOT EXISTS xp_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                event_name TEXT NOT NULL,
                multiplier REAL DEFAULT 2.0,
                start_time DATETIME NOT NULL,
                end_time DATETIME NOT NULL,
                created_by TEXT NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                is_active INTEGER DEFAULT 1,
                description TEXT
            )`,

            // Seasonal Leaderboard System
            `CREATE TABLE IF NOT EXISTS xp_seasons (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                season_name TEXT NOT NULL,
                start_date DATETIME NOT NULL,
                end_date DATETIME NOT NULL,
                status TEXT DEFAULT 'active',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, season_name)
            )`,

            `CREATE TABLE IF NOT EXISTS xp_season_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                season_id INTEGER NOT NULL,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                username TEXT,
                xp INTEGER DEFAULT 0,
                level INTEGER DEFAULT 0,
                rank INTEGER,
                reward_type TEXT,
                reward_value TEXT,
                claim_status INTEGER DEFAULT 0,
                claimed_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(season_id) REFERENCES xp_seasons(id)
            )`,

            // Account Risk Scoring System
            `CREATE TABLE IF NOT EXISTS user_risk_scores (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                account_age_days INTEGER,
                has_avatar INTEGER DEFAULT 0,
                mutual_servers INTEGER DEFAULT 0,
                join_velocity_score INTEGER DEFAULT 0,
                ip_cluster_score INTEGER DEFAULT 0,
                total_risk_score INTEGER DEFAULT 50,
                risk_level TEXT DEFAULT 'medium',
                verification_required INTEGER DEFAULT 0,
                flagged INTEGER DEFAULT 0,
                flag_reasons TEXT,
                last_calculated DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            // Whitelist System
            `CREATE TABLE IF NOT EXISTS whitelists (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                whitelist_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                target_name TEXT,
                added_by TEXT NOT NULL,
                reason TEXT,
                bypass_antispam INTEGER DEFAULT 1,
                bypass_antinuke INTEGER DEFAULT 1,
                bypass_antiraid INTEGER DEFAULT 1,
                bypass_verification INTEGER DEFAULT 1,
                active INTEGER DEFAULT 1,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, whitelist_type, target_id)
            )`,

            // AI Behavior Analysis
            `CREATE TABLE IF NOT EXISTS behavior_analysis (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                analysis_type TEXT NOT NULL,
                content_sample TEXT,
                threat_score REAL DEFAULT 0,
                threat_categories TEXT,
                confidence REAL DEFAULT 0,
                action_taken TEXT,
                false_positive INTEGER DEFAULT 0,
                reviewed INTEGER DEFAULT 0,
                reviewed_by TEXT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Staff Security (2FA & Session Management)
            `CREATE TABLE IF NOT EXISTS staff_sessions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                session_token TEXT UNIQUE NOT NULL,
                device_fingerprint TEXT,
                ip_hash TEXT,
                requires_2fa INTEGER DEFAULT 0,
                twofa_verified INTEGER DEFAULT 0,
                last_activity DATETIME DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS staff_2fa (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                enabled INTEGER DEFAULT 0,
                secret TEXT,
                backup_codes TEXT,
                last_used DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            `CREATE TABLE IF NOT EXISTS destructive_action_confirmations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                action_details TEXT,
                confirmation_code TEXT NOT NULL,
                confirmed INTEGER DEFAULT 0,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Post-Incident Recovery System
            `CREATE TABLE IF NOT EXISTS server_snapshots (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                snapshot_type TEXT DEFAULT 'auto',
                channels TEXT,
                roles TEXT,
                permissions TEXT,
                members TEXT,
                settings TEXT,
                created_by TEXT,
                auto_created INTEGER DEFAULT 1,
                can_restore INTEGER DEFAULT 1,
                restored INTEGER DEFAULT 0,
                restored_at DATETIME,
                restored_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS recovery_actions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                incident_id INTEGER,
                recovery_type TEXT NOT NULL,
                items_restored INTEGER DEFAULT 0,
                total_items INTEGER DEFAULT 0,
                status TEXT DEFAULT 'pending',
                started_by TEXT NOT NULL,
                started_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                completed_at DATETIME,
                errors TEXT,
                FOREIGN KEY(incident_id) REFERENCES security_incidents(id)
            )`,

            // Advanced Link Analysis
            `CREATE TABLE IF NOT EXISTS link_analysis (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT,
                url TEXT NOT NULL,
                original_url TEXT,
                expanded_url TEXT,
                redirect_chain TEXT,
                domain TEXT,
                is_spoofed INTEGER DEFAULT 0,
                is_lookalike INTEGER DEFAULT 0,
                is_ip_logger INTEGER DEFAULT 0,
                is_token_grabber INTEGER DEFAULT 0,
                is_shortener INTEGER DEFAULT 0,
                threat_score REAL DEFAULT 0,
                threat_types TEXT,
                whitelisted INTEGER DEFAULT 0,
                blacklisted INTEGER DEFAULT 0,
                last_checked DATETIME DEFAULT CURRENT_TIMESTAMP,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(url)
            )`,

            // Raid Prediction System
            `CREATE TABLE IF NOT EXISTS raid_predictions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                prediction_type TEXT NOT NULL,
                confidence REAL DEFAULT 0,
                indicators TEXT,
                user_count INTEGER DEFAULT 0,
                join_velocity REAL DEFAULT 0,
                region_cluster TEXT,
                invite_sources TEXT,
                predicted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                actual_raid INTEGER DEFAULT 0,
                prevented INTEGER DEFAULT 0,
                lockdown_activated INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Global Threat Network
            `CREATE TABLE IF NOT EXISTS global_threats (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                threat_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                target_tag TEXT,
                evidence TEXT,
                severity TEXT DEFAULT 'medium',
                verified INTEGER DEFAULT 0,
                verified_by TEXT,
                guild_count INTEGER DEFAULT 1,
                reported_guilds TEXT,
                first_reported DATETIME DEFAULT CURRENT_TIMESTAMP,
                last_reported DATETIME DEFAULT CURRENT_TIMESTAMP,
                active INTEGER DEFAULT 1,
                UNIQUE(threat_type, target_id)
            )`,

            `CREATE TABLE IF NOT EXISTS global_threat_reports (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                reporter_id TEXT NOT NULL,
                threat_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                evidence TEXT,
                notes TEXT,
                auto_reported INTEGER DEFAULT 0,
                verified INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Multi-Layer Security Configuration
            `CREATE TABLE IF NOT EXISTS security_layers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                layer_name TEXT NOT NULL,
                layer_order INTEGER NOT NULL,
                enabled INTEGER DEFAULT 1,
                config TEXT,
                last_triggered DATETIME,
                trigger_count INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, layer_name)
            )`,

            // Beast Mode (Incident Response)
            `CREATE TABLE IF NOT EXISTS beast_mode_activations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                activated_by TEXT NOT NULL,
                trigger_type TEXT NOT NULL,
                trigger_details TEXT,
                lockdown_channels INTEGER DEFAULT 0,
                freeze_permissions INTEGER DEFAULT 0,
                require_2fa INTEGER DEFAULT 0,
                auto_deactivate INTEGER DEFAULT 1,
                deactivate_after INTEGER DEFAULT 3600,
                activated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                deactivated_at DATETIME,
                deactivated_by TEXT
            )`,

            // User Safety & Wellbeing
            `CREATE TABLE IF NOT EXISTS safety_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                message_id TEXT,
                alert_type TEXT NOT NULL,
                content_sample TEXT,
                confidence REAL DEFAULT 0,
                intervention_sent INTEGER DEFAULT 0,
                intervention_type TEXT,
                moderator_notified INTEGER DEFAULT 0,
                false_positive INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS toxicity_scores (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                message_count INTEGER DEFAULT 0,
                toxic_count INTEGER DEFAULT 0,
                toxicity_score REAL DEFAULT 0,
                categories TEXT,
                last_toxic_message DATETIME,
                warnings_sent INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, user_id)
            )`,

            // Enhanced Server Analytics
            `CREATE TABLE IF NOT EXISTS raid_charts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                date DATE NOT NULL,
                hour INTEGER NOT NULL,
                join_count INTEGER DEFAULT 0,
                raid_detected INTEGER DEFAULT 0,
                accounts_blocked INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, date, hour)
            )`,

            `CREATE TABLE IF NOT EXISTS spam_heatmap (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                channel_id TEXT NOT NULL,
                date DATE NOT NULL,
                hour INTEGER NOT NULL,
                spam_count INTEGER DEFAULT 0,
                unique_spammers INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, channel_id, date, hour)
            )`,

            `CREATE TABLE IF NOT EXISTS staff_performance (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                staff_id TEXT NOT NULL,
                date DATE NOT NULL,
                actions_taken INTEGER DEFAULT 0,
                warnings_issued INTEGER DEFAULT 0,
                kicks_issued INTEGER DEFAULT 0,
                bans_issued INTEGER DEFAULT 0,
                tickets_resolved INTEGER DEFAULT 0,
                avg_response_time INTEGER DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id, staff_id, date)
            )`,

            // Server Hardening Scanner
            `CREATE TABLE IF NOT EXISTS hardening_scans (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                scan_type TEXT DEFAULT 'full',
                dangerous_perms_found INTEGER DEFAULT 0,
                vulnerable_roles INTEGER DEFAULT 0,
                exposed_channels INTEGER DEFAULT 0,
                risky_bots INTEGER DEFAULT 0,
                security_score INTEGER DEFAULT 100,
                recommendations TEXT,
                scanned_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            `CREATE TABLE IF NOT EXISTS hardening_issues (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                scan_id INTEGER NOT NULL,
                issue_type TEXT NOT NULL,
                severity TEXT NOT NULL,
                target_type TEXT NOT NULL,
                target_id TEXT NOT NULL,
                target_name TEXT,
                description TEXT,
                recommendation TEXT,
                resolved INTEGER DEFAULT 0,
                resolved_at DATETIME,
                resolved_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(scan_id) REFERENCES hardening_scans(id)
            )`,

            // Enhanced Captcha System
            `CREATE TABLE IF NOT EXISTS captcha_challenges (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                guild_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                challenge_type TEXT NOT NULL,
                challenge_data TEXT,
                answer_hash TEXT,
                attempts INTEGER DEFAULT 0,
                max_attempts INTEGER DEFAULT 3,
                completed INTEGER DEFAULT 0,
                failed INTEGER DEFAULT 0,
                adaptive_difficulty INTEGER DEFAULT 1,
                expires_at DATETIME NOT NULL,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // ═══════════════════════════════════════════════════════════════
            // MULTI-SERVER MODERATION (Enterprise) — linked moderation networks
            // Security model: a guild belongs to at most ONE network. Every
            // linked server must explicitly approve (double opt-in). Cross-server
            // enforcement defaults to MANUAL review for safety.
            // ═══════════════════════════════════════════════════════════════

            // A moderation network. Hierarchy: one main (top) guild + members.
            `CREATE TABLE IF NOT EXISTS msm_networks (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                main_guild_id TEXT NOT NULL,
                owner_user_id TEXT NOT NULL,
                disabled INTEGER DEFAULT 0,
                disabled_reason TEXT,
                created_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(main_guild_id)
            )`,

            // Guilds that belong to a network, plus their per-server sync settings.
            // UNIQUE(guild_id) enforces the "one network per guild" invariant.
            `CREATE TABLE IF NOT EXISTS msm_network_members (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                guild_id TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'member',
                status TEXT NOT NULL DEFAULT 'active',
                sync_bans INTEGER DEFAULT 1,
                sync_kicks INTEGER DEFAULT 0,
                sync_timeouts INTEGER DEFAULT 0,
                sync_warns INTEGER DEFAULT 0,
                enforcement_mode TEXT NOT NULL DEFAULT 'manual',
                added_by TEXT,
                joined_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(guild_id)
            )`,

            // Pending link invitations. The double opt-in join flow lives here.
            // token is embedded in the DM button customId and must match on click.
            `CREATE TABLE IF NOT EXISTS msm_link_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                source_guild_id TEXT NOT NULL,
                target_guild_id TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending',
                token TEXT NOT NULL,
                requested_by TEXT,
                responded_by TEXT,
                dm_channel_id TEXT,
                message_id TEXT,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                responded_at DATETIME,
                UNIQUE(token)
            )`,

            // Every cross-server action, whether applied, failed, skipped, or
            // held for manual review (status = 'awaiting_review' == review queue).
            `CREATE TABLE IF NOT EXISTS msm_synced_actions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                origin_guild_id TEXT NOT NULL,
                target_guild_id TEXT NOT NULL,
                action_type TEXT NOT NULL,
                target_user_id TEXT NOT NULL,
                target_user_tag TEXT,
                moderator_id TEXT,
                reason TEXT,
                status TEXT NOT NULL DEFAULT 'pending',
                failure_reason TEXT,
                review_required INTEGER DEFAULT 0,
                reviewed_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                processed_at DATETIME
            )`,

            // Users exempt from cross-server enforcement. guild_id = '*' means
            // network-wide; otherwise the exemption applies to a single guild.
            `CREATE TABLE IF NOT EXISTS msm_exempt_users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                guild_id TEXT NOT NULL DEFAULT '*',
                user_id TEXT NOT NULL,
                reason TEXT,
                added_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(network_id, guild_id, user_id)
            )`,

            // Roles exempt from cross-server enforcement (guild-specific).
            `CREATE TABLE IF NOT EXISTS msm_exempt_roles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                guild_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                reason TEXT,
                added_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                UNIQUE(network_id, guild_id, role_id)
            )`,

            // Dedicated, append-only audit trail for all network-level events.
            `CREATE TABLE IF NOT EXISTS msm_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER,
                guild_id TEXT,
                event_type TEXT NOT NULL,
                actor_id TEXT,
                actor_tag TEXT,
                target_guild_id TEXT,
                target_user_id TEXT,
                details TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Network announcements published by the main server. Each joined
            // server decides (via announce_mode) whether to auto-post, review,
            // or ignore. Delivery per guild is tracked in msm_announcement_deliveries.
            `CREATE TABLE IF NOT EXISTS msm_announcements (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                origin_guild_id TEXT NOT NULL,
                type TEXT NOT NULL DEFAULT 'network_update',
                urgency TEXT NOT NULL DEFAULT 'normal',
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                created_by TEXT,
                created_by_tag TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )`,

            // Per-guild delivery state for a network announcement. Status:
            // 'pending_review' | 'posted' | 'denied' | 'failed' | 'skipped'.
            `CREATE TABLE IF NOT EXISTS msm_announcement_deliveries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                announcement_id INTEGER NOT NULL,
                network_id INTEGER NOT NULL,
                target_guild_id TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'pending_review',
                channel_id TEXT,
                message_id TEXT,
                failure_reason TEXT,
                reviewed_by TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                processed_at DATETIME,
                UNIQUE(announcement_id, target_guild_id)
            )`,

            // Shared cross-server watchlist. A flagged user is surfaced (with
            // context) to linked servers. It is NEVER treated as automatic guilt;
            // action_mode controls how member servers may react.
            `CREATE TABLE IF NOT EXISTS msm_watchlist (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                network_id INTEGER NOT NULL,
                user_id TEXT NOT NULL,
                source_guild_id TEXT NOT NULL,
                reason TEXT,
                severity INTEGER NOT NULL DEFAULT 1,
                evidence TEXT,
                action_mode TEXT NOT NULL DEFAULT 'alert',
                status TEXT NOT NULL DEFAULT 'active',
                added_by TEXT,
                added_by_tag TEXT,
                expires_at DATETIME,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                removed_by TEXT,
                removed_at DATETIME,
                UNIQUE(network_id, user_id, source_guild_id)
            )`,

        ];

        for (const tableSQL of tables) {
            await this.run(tableSQL);
        }

        // Create indexes for better performance
        const indexes = [
            'CREATE INDEX IF NOT EXISTS idx_incidents_guild ON security_incidents(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_incidents_type ON security_incidents(incident_type)',
            'CREATE INDEX IF NOT EXISTS idx_user_records_guild_user ON user_records(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_message_logs_guild_channel ON message_logs(guild_id, channel_id)',
            'CREATE INDEX IF NOT EXISTS idx_mod_actions_guild ON mod_actions(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_analytics_guild_date ON analytics(guild_id, date)',
            'CREATE INDEX IF NOT EXISTS idx_active_tickets_guild ON active_tickets(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_active_tickets_user ON active_tickets(user_id)',
            'CREATE INDEX IF NOT EXISTS idx_active_tickets_status ON active_tickets(status)',
            'CREATE INDEX IF NOT EXISTS idx_ticket_transcripts_guild ON ticket_transcripts(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_action_logs_guild ON action_logs(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_action_logs_category ON action_logs(action_category)',
            'CREATE INDEX IF NOT EXISTS idx_action_logs_can_undo ON action_logs(can_undo, undone)',
            'CREATE INDEX IF NOT EXISTS idx_console_logs_guild_time ON console_logs(guild_id, created_at)',
            // Advanced security indexes
            'CREATE INDEX IF NOT EXISTS idx_audit_logs_guild_event ON audit_logs(guild_id, event_type)',
            'CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp)',
            'CREATE INDEX IF NOT EXISTS idx_user_risk_scores_guild_user ON user_risk_scores(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_user_risk_scores_risk_level ON user_risk_scores(risk_level)',
            'CREATE INDEX IF NOT EXISTS idx_whitelists_guild_type ON whitelists(guild_id, whitelist_type)',
            'CREATE INDEX IF NOT EXISTS idx_behavior_analysis_guild_user ON behavior_analysis(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_behavior_analysis_type ON behavior_analysis(analysis_type)',
            'CREATE INDEX IF NOT EXISTS idx_staff_sessions_user ON staff_sessions(user_id, guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_staff_sessions_token ON staff_sessions(session_token)',
            'CREATE INDEX IF NOT EXISTS idx_server_snapshots_guild ON server_snapshots(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_server_snapshots_restored ON server_snapshots(restored)',
            'CREATE INDEX IF NOT EXISTS idx_link_analysis_url ON link_analysis(url)',
            'CREATE INDEX IF NOT EXISTS idx_link_analysis_domain ON link_analysis(domain)',
            'CREATE INDEX IF NOT EXISTS idx_raid_predictions_guild ON raid_predictions(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_raid_predictions_actual ON raid_predictions(actual_raid)',
            'CREATE INDEX IF NOT EXISTS idx_global_threats_type_target ON global_threats(threat_type, target_id)',
            'CREATE INDEX IF NOT EXISTS idx_global_threats_active ON global_threats(active)',
            'CREATE INDEX IF NOT EXISTS idx_security_layers_guild ON security_layers(guild_id, layer_order)',
            'CREATE INDEX IF NOT EXISTS idx_beast_mode_guild ON beast_mode_activations(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_safety_alerts_guild_user ON safety_alerts(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_safety_alerts_type ON safety_alerts(alert_type)',
            'CREATE INDEX IF NOT EXISTS idx_toxicity_scores_guild_user ON toxicity_scores(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_raid_charts_guild_date ON raid_charts(guild_id, date)',
            'CREATE INDEX IF NOT EXISTS idx_spam_heatmap_guild_date ON spam_heatmap(guild_id, channel_id, date)',
            'CREATE INDEX IF NOT EXISTS idx_staff_performance_guild_staff ON staff_performance(guild_id, staff_id)',
            'CREATE INDEX IF NOT EXISTS idx_hardening_scans_guild ON hardening_scans(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_hardening_issues_scan ON hardening_issues(scan_id)',
            'CREATE INDEX IF NOT EXISTS idx_captcha_challenges_guild_user ON captcha_challenges(guild_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_guild_subscriptions_customer ON guild_subscriptions(stripe_customer_id)',
            'CREATE INDEX IF NOT EXISTS idx_guild_subscriptions_subscription ON guild_subscriptions(stripe_subscription_id)',
            // Multi-server moderation indexes
            'CREATE INDEX IF NOT EXISTS idx_msm_members_network ON msm_network_members(network_id)',
            'CREATE INDEX IF NOT EXISTS idx_msm_members_guild ON msm_network_members(guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_msm_requests_target ON msm_link_requests(target_guild_id, status)',
            'CREATE INDEX IF NOT EXISTS idx_msm_requests_token ON msm_link_requests(token)',
            'CREATE INDEX IF NOT EXISTS idx_msm_actions_network ON msm_synced_actions(network_id, status)',
            'CREATE INDEX IF NOT EXISTS idx_msm_actions_target ON msm_synced_actions(target_guild_id, status)',
            'CREATE INDEX IF NOT EXISTS idx_msm_exempt_users ON msm_exempt_users(network_id, user_id)',
            'CREATE INDEX IF NOT EXISTS idx_msm_exempt_roles ON msm_exempt_roles(network_id, guild_id)',
            'CREATE INDEX IF NOT EXISTS idx_msm_audit_network ON msm_audit_log(network_id, created_at)',
            'CREATE INDEX IF NOT EXISTS idx_msm_announcements_network ON msm_announcements(network_id, created_at)',
            'CREATE INDEX IF NOT EXISTS idx_msm_ann_deliveries ON msm_announcement_deliveries(network_id, target_guild_id, status)',
            'CREATE INDEX IF NOT EXISTS idx_msm_ann_deliveries_ann ON msm_announcement_deliveries(announcement_id)',
            'CREATE INDEX IF NOT EXISTS idx_msm_watchlist_network ON msm_watchlist(network_id, status)',
            'CREATE INDEX IF NOT EXISTS idx_msm_watchlist_user ON msm_watchlist(network_id, user_id, status)'
        ];

        for (const indexSQL of indexes) {
            await this.run(indexSQL);
        }

        console.log('📋 Database tables created/verified');
    }

    async run(sql, params = [], options = {}) {
        // Detect writes to guild_configs / guild_settings and emit granular events
        const lower = String(sql || '').toLowerCase();
        const touchesConfigs = lower.includes('guild_configs');
        const touchesSettings = lower.includes('guild_settings');

        // Helper to guess guildId from params
        const guessGuildId = (p) => {
            if (!p || !Array.isArray(p) || p.length === 0) return null;
            for (const v of p) {
                if (v && typeof v === 'string' && /^\d{16,20}$/.test(v)) return v;
            }
            if (p[0] && typeof p[0] === 'string' && p[0].length > 4) return p[0];
            return null;
        };

        const guildId = guessGuildId(params);

        let beforeRow = null;
        try {
            if (touchesConfigs && guildId) beforeRow = await this.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]).catch(() => null);
            if (touchesSettings && guildId && !beforeRow) beforeRow = await this.get('SELECT * FROM guild_settings WHERE guild_id = ?', [guildId]).catch(() => null);
        } catch (e) {
            beforeRow = null;
        }

        const self = this;
        return new Promise((resolve, reject) => {
            self.db.run(sql, params, function(err) {
                if (err) {
                    reject(err);
                } else {
                    const result = { id: this.lastID, changes: this.changes };
                    resolve(result);

                    // Fire-and-forget: compute diffs and emit events
                    (async () => {
                        try {
                            if (!options.suppressConfigEvents && (touchesConfigs || touchesSettings) && guildId && result.changes >= 0 && self && self.bot) {
                                let afterRow = null;
                                try {
                                    if (touchesConfigs) afterRow = await self.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]).catch(() => null);
                                    if (touchesSettings && !afterRow) afterRow = await self.get('SELECT * FROM guild_settings WHERE guild_id = ?', [guildId]).catch(() => null);
                                } catch (e) {
                                    afterRow = null;
                                }

                                if (afterRow) {
                                    try {
                                        const ignoreCols = new Set(['id', 'created_at', 'updated_at', 'guild_id']);
                                        for (const k of Object.keys(afterRow)) {
                                            if (ignoreCols.has(k)) continue;
                                            const beforeVal = beforeRow ? (beforeRow[k] === undefined ? null : beforeRow[k]) : null;
                                            const afterVal = afterRow[k] === undefined ? null : afterRow[k];
                                            // Compare loosely via JSON stringify to handle numbers/booleans
                                            const beforeStr = beforeVal === null || typeof beforeVal === 'undefined' ? null : String(beforeVal);
                                            const afterStr = afterVal === null || typeof afterVal === 'undefined' ? null : String(afterVal);
                                            if (beforeStr !== afterStr) {
                                                try {
                                                    if (typeof self.bot.emitSettingChange === 'function') {
                                                        // Emit with userId 'System' for DB-driven changes
                                                        try { self.bot.emitSettingChange(String(guildId), 'System', k, afterVal); } catch (e) { /* ignore */ }
                                                    }
                                                } catch (e) {
                                                    // ignore per-key emit errors
                                                }
                                            }
                                        }
                                    } catch (e) {
                                        // ignore
                                    }
                                }
                            }
                        } catch (e) {
                            // ignore emit errors
                        }
                    })();
                }
            });
        });
    }

    async get(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.db.get(sql, params, (err, row) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(row);
                }
            });
        });
    }

    async all(sql, params = []) {
        return new Promise((resolve, reject) => {
            this.db.all(sql, params, (err, rows) => {
                if (err) {
                    reject(err);
                } else {
                    resolve(rows);
                }
            });
        });
    }

    async close() {
        return new Promise((resolve, reject) => {
            this.db.close((err) => {
                if (err) {
                    reject(err);
                } else {
                    console.log('📊 Database connection closed');
                    resolve();
                }
            });
        });
    }

    // Helper methods for common operations
    async getGuildConfig(guildId) {
        // Check cache first
        const cached = this.getConfigCache(guildId);
        if (cached) {
            return cached;
        }

        const config = await this.get('SELECT * FROM guild_configs WHERE guild_id = ?', [guildId]);
        if (!config) {
            // Create default config. Explicitly set the safe raid_action default so
            // new guilds never inherit a legacy aggressive column default ('kick').
            try {
                await this.run(`INSERT OR IGNORE INTO guild_configs (guild_id, raid_action) VALUES (?, 'quarantine')`, [guildId]);
            } catch (e) {
                await this.run(`INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)`, [guildId]);
            }
            return this.getGuildConfig(guildId);
        }
        
        // Cache the config
        this.setConfigCache(guildId, config);
        return config;
    }

    // ========================
    // COLUMN ALLOWLIST (SQL INJECTION PREVENTION)
    // Only these columns can be written via updateGuildConfig.
    // Any key not in this set is silently rejected.
    // ========================
    static VALID_CONFIG_COLUMNS = new Set([
        // Security toggles
        'anti_raid_enabled', 'anti_spam_enabled', 'anti_links_enabled',
        'anti_phishing_enabled', 'verification_enabled', 'antinuke_enabled',
        'antiraid_enabled', 'antispam_enabled', 'antiphishing_enabled',
        'auto_mod_enabled', 'ai_enabled',
        // Channel/role IDs
        'verification_channel_id', 'logs_channel_id', 'log_channel_id',
        'unverified_role_id', 'verified_role_id', 'mod_role_id', 'admin_role_id', 'mute_role_id',
        'alert_channel', 'mod_log_channel', 'welcome_channel', 'goodbye_channel',
        'notification_settings',
        'verified_welcome_channel_id', 'verified_welcome_message',
        // Thresholds
        'raid_threshold', 'raid_join_threshold', 'raid_time_window', 'raid_lockdown_duration_ms', 'raid_action',
        'spam_threshold', 'account_age_hours', 'account_age_enabled', 'min_account_age', 'verification_level',
        'antinuke_role_limit', 'antinuke_channel_limit', 'antinuke_ban_limit',
        'antinuke_limit', 'antinuke_window', 'antinuke_punishment',
        'antinuke_protections', 'antinuke_whitelist',
        'spam_action', 'spam_punishment_threshold', 'spam_mute_duration',
        'antispam_bypass_channels', 'antispam_flood_messages', 'antispam_flood_seconds',
        'antispam_flood_mid', 'antispam_flood_high',
        'antispam_duplicate_mid', 'antispam_duplicate_high',
        'antispam_mention_threshold', 'antispam_emoji_mid', 'antispam_emoji_high',
        'antispam_link_threshold', 'antispam_caps_ratio', 'antispam_caps_min_letters',
        // Welcome/Goodbye
        'welcome_enabled', 'welcome_message', 'welcome_embed_enabled', 'welcome_ping_user', 'welcome_delete_after',
        'goodbye_enabled', 'goodbye_message',
        // Tickets
        'tickets_enabled', 'ticket_category', 'ticket_panel_channel',
        'ticket_transcript_channel', 'ticket_support_roles', 'ticket_categories',
        'ticket_welcome_message', 'ticket_autoclose', 'ticket_autoclose_hours', 'ticket_max_open',
        'ticket_category_id', 'ticket_channel_id', 'ticket_manage_role', 'ticket_log_channel',
        'ticket_staff_role',
        // Moderation
        'dm_on_warn', 'dm_on_kick', 'dm_on_ban', 'max_warnings', 'warning_action',
        'protected_roles', 'escalation_warn_to_timeout', 'escalation_timeout_to_kick',
        'escalation_kick_to_ban', 'offense_decay_days',
        // Verification advanced
        'verification_method', 'verification_profile', 'verification_timeout_minutes',
        'verification_min_account_age_days', 'captcha_mode', 'verification_dm_message',
        'verification_expiration', 'verification_max_attempts', 'verification_cooldown',
        'verification_fail_action', 'verification_require_captcha', 'verification_log_attempts',
        'verification_role', 'manual_approval_enabled', 'auto_kick_unverified',
        'custom_verification_message', 'verification_staff_role_id', 'verification_staff_channel_id',
        'verification_timeout_action', 'verification_deny_action', 'verification_bot_action',
        'verification_bypass_roles', 'verification_bypass_users', 'verification_dm_instructions',
        'verification_dm_result', 'verification_delete_response_after_success', 'verification_embed_title', 'verification_embed_description',
        'verification_button_label', 'verification_rules_text',
        // XP system
        'xp_enabled', 'xp_message', 'xp_voice', 'xp_cooldown',
        'xp_levelup_channel', 'xp_levelup_message',
        // Pro/subscription
        'pro_enabled', 'pro_expires_at',
        // Customization
        'ticket_theme', 'dashboard_theme', 'ai_personality', 'workflow_rules',
        // Permissions
        'mod_perm_tickets', 'mod_perm_analytics', 'mod_perm_security',
        'mod_perm_overview', 'mod_perm_customize',
        'admin_perm_tickets', 'admin_perm_analytics', 'admin_perm_security',
        'admin_perm_overview', 'admin_perm_customize',
        // Privacy
        'optional_stats_disabled',
        // AutoRole / ReactionRoles
        'autorole_enabled', 'autorole_delay_seconds', 'autorole_bypass_bots',
        'reactionroles_enabled', 'reaction_roles_enabled',
        // Anti-Phishing advanced
        'phishing_action', 'phishing_log_all', 'phishing_dm_user', 'phishing_sensitivity',
        'phishing_block_shorteners', 'phishing_block_ip_links',
        'phishing_blacklist_domains', 'phishing_whitelist_domains', 'phishing_ignored_channels',
        // Anti-links / emoji spam
        'antilinks_allowed_domains', 'antilinks_blocked_domains', 'antilinks_phishing_domains',
        'antilinks_iplogger_domains', 'safe_browsing_enabled',
        'emoji_spam_enabled', 'emoji_spam_max', 'emoji_spam_action', 'sticker_spam_max',
    ]);

    isValidConfigColumn(key) {
        return Database.VALID_CONFIG_COLUMNS.has(String(key));
    }

    async updateGuildConfig(guildId, updates) {
        // Filter to only valid columns — reject anything not in the allowlist
        const safeUpdates = {};
        const rejectedKeys = [];
        for (const key of Object.keys(updates)) {
            if (Database.VALID_CONFIG_COLUMNS.has(key)) {
                safeUpdates[key] = updates[key];
            } else {
                rejectedKeys.push(key);
            }
        }

        if (rejectedKeys.length > 0) {
            console.warn(`[Database] updateGuildConfig rejected invalid columns: ${rejectedKeys.join(', ')}`);
            return {
                changes: 0,
                appliedKeys: [],
                rejectedKeys,
                config: null
            };
        }

        if (Object.keys(safeUpdates).length === 0) {
            console.warn('[Database] updateGuildConfig called with no valid columns');
            return { changes: 0, appliedKeys: [], rejectedKeys: [], config: null };
        }

        // Keep legacy and canonical security flags in sync for compatibility.
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_spam_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'antispam_enabled')) {
            safeUpdates.antispam_enabled = safeUpdates.anti_spam_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'antispam_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_spam_enabled')) {
            safeUpdates.anti_spam_enabled = safeUpdates.antispam_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_raid_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'antiraid_enabled')) {
            safeUpdates.antiraid_enabled = safeUpdates.anti_raid_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'antiraid_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_raid_enabled')) {
            safeUpdates.anti_raid_enabled = safeUpdates.antiraid_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_phishing_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'antiphishing_enabled')) {
            safeUpdates.antiphishing_enabled = safeUpdates.anti_phishing_enabled;
        }
        if (Object.prototype.hasOwnProperty.call(safeUpdates, 'antiphishing_enabled') && !Object.prototype.hasOwnProperty.call(safeUpdates, 'anti_phishing_enabled')) {
            safeUpdates.anti_phishing_enabled = safeUpdates.antiphishing_enabled;
        }

        const setClause = Object.keys(safeUpdates).map(key => `${key} = ?`).join(', ');
        const values = [...Object.values(safeUpdates), guildId];
        
        const result = await this.run(`
            UPDATE guild_configs 
            SET ${setClause}, updated_at = CURRENT_TIMESTAMP 
            WHERE guild_id = ?
        `, values, { suppressConfigEvents: true });

        // Invalidate BOTH cache layers
        this.invalidateConfigCache(guildId);
        // Emit event so ConfigService can also invalidate
        if (this.bot?.configService) {
            this.bot.configService.invalidate(guildId);
        }
        
        const config = result.changes > 0 ? await this.getGuildConfig(guildId) : null;
        return {
            ...result,
            appliedKeys: Object.keys(safeUpdates),
            rejectedKeys: [],
            config
        };
    }

    async insertAuditLog(data) {
        const {
            guild_id,
            event_type,
            event_category = 'config_change',
            executor_id,
            executor_tag,
            target_type = 'setting',
            target_id = null,
            target_name = null,
            changes = null,
            reason = null,
            before_state = null,
            after_state = null,
            can_replay = 0,
            ip_hash = null,
            device_fingerprint = null
        } = data;

        return this.run(`
            INSERT INTO audit_logs (
                guild_id, event_type, event_category, executor_id, executor_tag,
                target_type, target_id, target_name, changes, reason,
                before_state, after_state, can_replay, ip_hash, device_fingerprint
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            guild_id, event_type, event_category, executor_id, executor_tag,
            target_type, target_id, target_name,
            changes ? JSON.stringify(changes) : null,
            reason,
            before_state ? JSON.stringify(before_state) : null,
            after_state ? JSON.stringify(after_state) : null,
            can_replay, ip_hash, device_fingerprint
        ]);
    }

    async createXPEvent(data) {
        const { guild_id, event_name, multiplier, start_time, end_time, created_by, description } = data;
        return this.run(`
            INSERT INTO xp_events (guild_id, event_name, multiplier, start_time, end_time, created_by, description)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [guild_id, event_name, multiplier, start_time, end_time, created_by, description]);
    }

    async getActiveXPEvents(guildId) {
        const now = new Date().toISOString();
        return this.all(`
            SELECT * FROM xp_events 
            WHERE guild_id = ? AND is_active = 1 
            AND datetime(start_time) <= datetime(?) 
            AND datetime(end_time) >= datetime(?)
            ORDER BY start_time DESC
        `, [guildId, now, now]);
    }

    async getAllXPEvents(guildId) {
        return this.all(`
            SELECT * FROM xp_events 
            WHERE guild_id = ? 
            ORDER BY start_time DESC
        `, [guildId]);
    }

    async deleteXPEvent(eventId) {
        return this.run('DELETE FROM xp_events WHERE id = ?', [eventId]);
    }

    async createSeason(guildId, seasonName, startDate, endDate) {
        return this.run(`
            INSERT INTO xp_seasons (guild_id, season_name, start_date, end_date, status)
            VALUES (?, ?, ?, ?, 'active')
        `, [guildId, seasonName, startDate, endDate]);
    }

    async getActiveSeason(guildId) {
        const now = new Date().toISOString();
        return this.get(`
            SELECT * FROM xp_seasons 
            WHERE guild_id = ? AND status = 'active'
            AND datetime(start_date) <= datetime(?)
            AND datetime(end_date) >= datetime(?)
            LIMIT 1
        `, [guildId, now, now]);
    }

    async getSeasonById(seasonId) {
        return this.get('SELECT * FROM xp_seasons WHERE id = ?', [seasonId]);
    }

    async getAllSeasons(guildId) {
        return this.all(`
            SELECT * FROM xp_seasons 
            WHERE guild_id = ?
            ORDER BY end_date DESC
        `, [guildId]);
    }

    async endSeason(seasonId) {
        return this.run('UPDATE xp_seasons SET status = ? WHERE id = ?', ['ended', seasonId]);
    }

    async recordSeasonSnapshot(seasonId, guildId, userId, username, xp, level) {
        return this.run(`
            INSERT INTO xp_season_snapshots (season_id, guild_id, user_id, username, xp, level)
            VALUES (?, ?, ?, ?, ?, ?)
        `, [seasonId, guildId, userId, username, xp, level]);
    }

    async recordSeasonRewards(seasonId, guildId, userId, rank, rewardType, rewardValue) {
        return this.run(`
            UPDATE xp_season_snapshots 
            SET rank = ?, reward_type = ?, reward_value = ?
            WHERE season_id = ? AND user_id = ? AND guild_id = ?
        `, [rank, rewardType, rewardValue, seasonId, userId, guildId]);
    }

    async getSeasonLeaderboard(seasonId, limit = 10) {
        return this.all(`
            SELECT * FROM xp_season_snapshots 
            WHERE season_id = ?
            ORDER BY rank ASC
            LIMIT ?
        `, [seasonId, limit]);
    }

    async claimSeasonReward(snapshotId) {
        return this.run(`
            UPDATE xp_season_snapshots 
            SET claim_status = 1, claimed_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `, [snapshotId]);
    }

    // ========================
    // CACHING SYSTEM
    // ========================

    getConfigCache(guildId) {
        const cacheKey = `config_${guildId}`;
        const expiry = this.cacheExpiry.get(cacheKey);
        
        // Check if cache has expired
        if (expiry && Date.now() > expiry) {
            this.configCache.delete(cacheKey);
            this.cacheExpiry.delete(cacheKey);
            return null;
        }
        
        return this.configCache.get(cacheKey);
    }

    setConfigCache(guildId, config, ttl = null) {
        const cacheKey = `config_${guildId}`;
        const expiryTime = Date.now() + (ttl || this.cacheTTL);
        
        this.configCache.set(cacheKey, config);
        this.cacheExpiry.set(cacheKey, expiryTime);
    }

    invalidateConfigCache(guildId) {
        const cacheKey = `config_${guildId}`;
        this.configCache.delete(cacheKey);
        this.cacheExpiry.delete(cacheKey);
    }

    invalidateAllCache() {
        this.configCache.clear();
        this.cacheExpiry.clear();
    }

    getCacheStats() {
        return {
            size: this.configCache.size,
            maxSize: this.cacheTTL,
            entries: Array.from(this.configCache.keys())
        };
    }

    async getGuildSubscription(guildId) {
        const existing = await this.get(
            'SELECT * FROM guild_subscriptions WHERE guild_id = ?',
            [guildId]
        );

        if (existing) return existing;

        await this.run(
            'INSERT OR IGNORE INTO guild_subscriptions (guild_id, plan, status) VALUES (?, ?, ?)',
            [guildId, 'free', 'inactive']
        );

        return this.get(
            'SELECT * FROM guild_subscriptions WHERE guild_id = ?',
            [guildId]
        );
    }

    async setGuildSubscription(guildId, data = {}) {
        const allowedPlans = new Set(['free', 'pro', 'enterprise']);
        const allowedStatuses = new Set(['active', 'trialing', 'inactive', 'past_due', 'canceled', 'unpaid']);

        const existing = await this.getGuildSubscription(guildId);

        let plan = String(data.plan || existing?.plan || 'free').toLowerCase();
        if (!allowedPlans.has(plan)) plan = 'free';

        let status = data.status || existing?.status || 'inactive';
        if (!allowedStatuses.has(status)) status = 'inactive';

        const hasPeriodEnd = Object.prototype.hasOwnProperty.call(data, 'current_period_end');
        const currentPeriodEnd = hasPeriodEnd
            ? (data.current_period_end === null || data.current_period_end === undefined
                ? null
                : Math.floor(Number(data.current_period_end)) || null)
            : (existing?.current_period_end || null);

        const stripeCustomerId = data.stripe_customer_id || existing?.stripe_customer_id || null;
        const stripeSubscriptionId = data.stripe_subscription_id || existing?.stripe_subscription_id || null;
        const sourceType = String(data.source_type || existing?.source_type || 'stripe').slice(0, 64);
        const sourceId = data.source_id ?? existing?.source_id ?? stripeSubscriptionId;
        const sourceUserId = data.source_user_id ?? existing?.source_user_id ?? null;

        await this.run(`
            INSERT INTO guild_subscriptions (
                guild_id, plan, status, current_period_end, stripe_customer_id,
                stripe_subscription_id, source_type, source_id, source_user_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(guild_id) DO UPDATE SET
                plan = excluded.plan,
                status = excluded.status,
                current_period_end = excluded.current_period_end,
                stripe_customer_id = COALESCE(excluded.stripe_customer_id, guild_subscriptions.stripe_customer_id),
                stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, guild_subscriptions.stripe_subscription_id),
                source_type = excluded.source_type,
                source_id = excluded.source_id,
                source_user_id = excluded.source_user_id
        `, [
            guildId,
            plan,
            status,
            currentPeriodEnd,
            stripeCustomerId,
            stripeSubscriptionId,
            sourceType,
            sourceId,
            sourceUserId
        ]);

        return this.getGuildSubscription(guildId);
    }

    async upsertStripeSubscription(data = {}) {
        const subscriptionId = String(data.subscriptionId || data.subscription_id || '').trim();
        const customerId = String(data.customerId || data.customer_id || '').trim();
        if (!/^sub_[A-Za-z0-9_-]+$/.test(subscriptionId)) throw new Error('Invalid Stripe subscription id');
        if (!customerId) throw new Error('Stripe customer id is required');

        const plan = String(data.plan || data.planType || data.plan_type || '').toLowerCase();
        if (!['pro', 'enterprise'].includes(plan)) throw new Error('Invalid subscription plan');

        const allowedStatuses = new Set([
            'active', 'trialing', 'past_due', 'canceled', 'unpaid',
            'incomplete', 'incomplete_expired', 'paused', 'inactive'
        ]);
        const status = String(data.status || 'inactive').toLowerCase();
        if (!allowedStatuses.has(status)) throw new Error('Invalid subscription status');

        const eventCreated = Math.max(0, Math.floor(Number(data.eventCreated || data.event_created) || 0));
        const periodStart = data.currentPeriodStart ?? data.current_period_start ?? null;
        const periodEnd = data.currentPeriodEnd ?? data.current_period_end ?? null;
        const cancelAtPeriodEnd = (data.cancelAtPeriodEnd ?? data.cancel_at_period_end) ? 1 : 0;
        const guildId = data.guildId || data.guild_id || null;
        const userId = data.userId || data.user_id || null;
        const customerEmail = data.customerEmail || data.customer_email || null;
        const eventId = data.eventId || data.event_id || null;

        return this.withEntitlementTransaction(async () => {
            const previousRecord = await this.get(
                'SELECT * FROM stripe_subscriptions WHERE subscription_id = ?',
                [subscriptionId]
            );
            const result = await this.run(`
                INSERT INTO stripe_subscriptions (
                    subscription_id, customer_id, customer_email, guild_id, user_id,
                    status, plan_type, current_period_start, current_period_end,
                    cancel_at_period_end, last_event_created, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                ON CONFLICT(subscription_id) DO UPDATE SET
                    customer_id = excluded.customer_id,
                    customer_email = COALESCE(excluded.customer_email, stripe_subscriptions.customer_email),
                    guild_id = excluded.guild_id,
                    user_id = COALESCE(excluded.user_id, stripe_subscriptions.user_id),
                    status = excluded.status,
                    plan_type = excluded.plan_type,
                    current_period_start = excluded.current_period_start,
                    current_period_end = excluded.current_period_end,
                    cancel_at_period_end = excluded.cancel_at_period_end,
                    last_event_created = excluded.last_event_created,
                    updated_at = CURRENT_TIMESTAMP
                WHERE excluded.last_event_created >= COALESCE(stripe_subscriptions.last_event_created, 0)
            `, [
                subscriptionId,
                customerId,
                customerEmail,
                guildId,
                userId,
                status,
                plan,
                periodStart,
                periodEnd,
                cancelAtPeriodEnd,
                eventCreated
            ]);

            const applied = (result?.changes || 0) > 0;
            if (applied) {
                await this.logEntitlementAudit('provider_subscription_updated', {
                    scope: plan === 'pro' ? 'guild' : 'user',
                    targetId: plan === 'pro' ? guildId : userId,
                    plan,
                    expiresAt: periodEnd,
                    actor: 'stripe_webhook',
                    details: {
                        subscriptionId,
                        status,
                        eventId,
                        eventCreated,
                        cancelAtPeriodEnd: Boolean(cancelAtPeriodEnd)
                    }
                });
            }

            const record = await this.get(
                'SELECT * FROM stripe_subscriptions WHERE subscription_id = ?',
                [subscriptionId]
            );
            return { applied, record, previousRecord };
        });
    }

    async clearGuildSubscriptionProjection(guildId, subscriptionId) {
        if (!guildId || !subscriptionId) return false;
        const result = await this.run(`
            UPDATE guild_subscriptions
            SET plan = 'free', status = 'inactive', current_period_end = NULL,
                source_type = 'stripe', source_id = NULL, source_user_id = NULL
            WHERE guild_id = ?
              AND (source_id = ? OR stripe_subscription_id = ?)
        `, [String(guildId), String(subscriptionId), String(subscriptionId)]);
        return (result?.changes || 0) > 0;
    }

    async moveProSubscriptionBinding({
        subscriptionId,
        userId,
        previousGuildId = null,
        newGuildId,
        status,
        currentPeriodEnd = null,
        customerId = null,
        changedAt,
        actor
    }) {
        if (!/^sub_[A-Za-z0-9_-]+$/.test(String(subscriptionId || ''))) {
            throw new Error('Invalid Stripe subscription id');
        }
        if (!/^\d{5,25}$/.test(String(newGuildId || ''))) throw new Error('Invalid target guild id');
        const timestamp = Math.floor(Number(changedAt) || Date.now() / 1000);

        return this.withEntitlementTransaction(async () => {
            const update = await this.run(`
                UPDATE stripe_subscriptions
                SET guild_id = ?, updated_at = CURRENT_TIMESTAMP
                WHERE subscription_id = ? AND user_id = ? AND plan_type = 'pro'
            `, [newGuildId, subscriptionId, userId]);
            if ((update?.changes || 0) !== 1) throw new Error('Pro subscription binding changed concurrently');

            if (previousGuildId) {
                await this.clearGuildSubscriptionProjection(previousGuildId, subscriptionId);
            }
            await this.setGuildSubscription(newGuildId, {
                plan: 'pro',
                status,
                current_period_end: currentPeriodEnd,
                stripe_customer_id: customerId,
                stripe_subscription_id: subscriptionId,
                source_type: 'stripe',
                source_id: subscriptionId,
                source_user_id: userId
            });
            await this.run(`
                INSERT INTO pro_server_changes (
                    subscription_id, user_id, previous_guild_id, new_guild_id, changed_at
                ) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(subscription_id) DO UPDATE SET
                    user_id = excluded.user_id,
                    previous_guild_id = excluded.previous_guild_id,
                    new_guild_id = excluded.new_guild_id,
                    changed_at = excluded.changed_at
            `, [subscriptionId, userId, previousGuildId, newGuildId, timestamp]);
            await this.logEntitlementAudit('pro_server_changed', {
                scope: 'guild',
                targetId: newGuildId,
                plan: 'pro',
                actor,
                details: { from: previousGuildId, subscriptionId }
            });
            return this.getGuildSubscription(newGuildId);
        });
    }

    async setPlanFree(guildId) {
        return this.setGuildSubscription(guildId, {
            plan: 'free',
            status: 'inactive',
            current_period_end: null
        });
    }

    async setPlanPro(guildId, stripeCustomerId = null, stripeSubscriptionId = null, periodEnd = null) {
        return this.setGuildSubscription(guildId, {
            plan: 'pro',
            status: 'active',
            current_period_end: periodEnd,
            stripe_customer_id: stripeCustomerId,
            stripe_subscription_id: stripeSubscriptionId
        });
    }

    async setPlanEnterprise(guildId, stripeCustomerId = null, stripeSubscriptionId = null, periodEnd = null) {
        return this.setGuildSubscription(guildId, {
            plan: 'enterprise',
            status: 'active',
            current_period_end: periodEnd,
            stripe_customer_id: stripeCustomerId,
            stripe_subscription_id: stripeSubscriptionId
        });
    }

    // ── Manual (admin-granted) plan entitlements ──────────────────────────────
    // These let an admin comp a plan without Stripe. User-scope grants cover a
    // Discord user across all their managed servers (Enterprise-style); guild
    // grants remain a separate source and never overwrite provider state.
    // Every mutation is written to entitlement_audit_log.

    /** Write an entitlement audit entry. Required lifecycle writes fail closed. */
    async logEntitlementAudit(action, { scope = null, targetId = null, plan = null, reason = null, expiresAt = null, actor = null, details = null } = {}) {
        const event = String(action || '').trim().slice(0, 100);
        if (!event) throw new Error('Entitlement audit action is required');
        await this.run(`
            INSERT INTO entitlement_audit_log (action, scope, target_id, plan, reason, expires_at, actor, details, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            event,
            scope, targetId, plan, reason,
            expiresAt || null,
            actor,
            details ? (typeof details === 'string' ? details : JSON.stringify(details)) : null,
            Math.floor(Date.now() / 1000)
        ]);
    }

    async withEntitlementTransaction(work) {
        const previous = this._entitlementTransactionTail || Promise.resolve();
        let release;
        this._entitlementTransactionTail = new Promise(resolve => { release = resolve; });
        await previous;

        let began = false;
        try {
            await this.run('BEGIN IMMEDIATE TRANSACTION');
            began = true;
            const result = await work();
            await this.run('COMMIT');
            began = false;
            return result;
        } catch (error) {
            if (began) await this.run('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            release();
        }
    }

    /**
     * Create or update a manual plan grant (audited).
     * @param {'user'|'guild'} scope
     * @param {string} targetId Discord user id or guild id
     * @param {'free'|'pro'|'enterprise'} plan  ('free' clears the grant)
     * @param {string|null} grantedBy audit label (admin identity)
     * @param {{reason?: string|null, expiresAt?: number|null}} options expiresAt = unix seconds, null = lifetime
     */
    async setManualPlanGrant(scope, targetId, plan, grantedBy = null, options = {}) {
        const s = String(scope || '').toLowerCase();
        if (!['user', 'guild'].includes(s)) throw new Error('Invalid grant scope');
        const p = String(plan || '').toLowerCase();
        if (!['free', 'pro', 'enterprise'].includes(p)) throw new Error('Invalid plan');
        const id = String(targetId || '').trim();
        if (!/^\d{5,25}$/.test(id)) throw new Error('Invalid Discord ID');
        const now = Math.floor(Date.now() / 1000);

        const reason = options.reason ? String(options.reason).slice(0, 500) : null;
        let expiresAt = null;
        if (options.expiresAt !== undefined && options.expiresAt !== null) {
            expiresAt = Math.floor(Number(options.expiresAt));
            if (!Number.isFinite(expiresAt) || expiresAt <= now) throw new Error('Expiration must be a future unix timestamp');
        }

        await this.withEntitlementTransaction(async () => {
            const previousGrant = await this.get(
                'SELECT plan FROM manual_plan_grants WHERE scope = ? AND target_id = ?',
                [s, id]
            );
            if (p === 'free') {
                await this.run('DELETE FROM manual_plan_grants WHERE scope = ? AND target_id = ?', [s, id]);
                await this.logEntitlementAudit('manual_grant_revoked', {
                    scope: s,
                    targetId: id,
                    plan: previousGrant?.plan || 'free',
                    reason,
                    actor: grantedBy
                });
            } else {
                await this.run(`
                    INSERT INTO manual_plan_grants (scope, target_id, plan, granted_by, created_at, updated_at, reason, expires_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(scope, target_id) DO UPDATE SET
                        plan = excluded.plan,
                        granted_by = excluded.granted_by,
                        updated_at = excluded.updated_at,
                        reason = excluded.reason,
                        expires_at = excluded.expires_at
                `, [s, id, p, grantedBy, now, now, reason, expiresAt]);
                await this.logEntitlementAudit(previousGrant ? 'manual_grant_updated' : 'manual_grant_created', {
                    scope: s,
                    targetId: id,
                    plan: p,
                    reason,
                    expiresAt,
                    actor: grantedBy,
                    details: previousGrant ? { previousPlan: previousGrant.plan } : null
                });
            }
        });

        return { scope: s, target_id: id, plan: p, reason, expires_at: expiresAt };
    }

    /**
     * Redeem an approved legacy/Pro activation code into an expiring guild grant.
     * Validation, claiming, redemption tracking, grant creation, and audit are
     * committed atomically so a code cannot be double-spent under concurrency.
     */
    async redeemPlanCode(code, userId, guildId) {
        const normalizedCode = String(code || '').trim().toUpperCase();
        const uid = String(userId || '').trim();
        const gid = String(guildId || '').trim();
        if (!/^[A-Z0-9-]{6,64}$/.test(normalizedCode)) throw new Error('Invalid activation code');
        if (!/^\d{5,25}$/.test(uid)) throw new Error('Invalid user identity');
        if (!/^\d{5,25}$/.test(gid)) throw new Error('Invalid guild identity');

        return this.withEntitlementTransaction(async () => {
            const now = Math.floor(Date.now() / 1000);
            let durationDays = 30;
            let codeType = 'legacy';

            const legacy = await this.get(
                'SELECT * FROM activation_codes WHERE code = ?',
                [normalizedCode]
            );

            if (legacy) {
                if (legacy.used) throw new Error('Code already used');
                const claimed = await this.run(
                    `UPDATE activation_codes
                     SET used = 1, used_at = CURRENT_TIMESTAMP
                     WHERE id = ? AND used = 0`,
                    [legacy.id]
                );
                if ((claimed?.changes || 0) !== 1) throw new Error('Code already used');
            } else {
                codeType = 'pro';
                const record = await this.get('SELECT * FROM pro_codes WHERE code = ?', [normalizedCode]);
                if (!record) throw new Error('Code not found');
                if (record.status && record.status !== 'active') throw new Error('Code is not active');
                const redemptionDeadline = record.expires_at ? new Date(record.expires_at).getTime() : null;
                if (redemptionDeadline !== null && (!Number.isFinite(redemptionDeadline) || redemptionDeadline <= Date.now())) {
                    throw new Error('Code has expired');
                }
                if (Number(record.current_uses || 0) >= Number(record.max_uses || 1)) {
                    throw new Error('Code has reached maximum uses');
                }
                const existingRedemption = await this.get(
                    'SELECT 1 AS redeemed FROM pro_redemptions WHERE code = ? AND user_id = ?',
                    [normalizedCode, uid]
                );
                if (existingRedemption) throw new Error('You have already redeemed this code');

                const claimed = await this.run(
                    `UPDATE pro_codes
                     SET current_uses = current_uses + 1, last_used_at = CURRENT_TIMESTAMP
                     WHERE code = ? AND status = 'active' AND current_uses < max_uses`,
                    [normalizedCode]
                );
                if ((claimed?.changes || 0) !== 1) throw new Error('Code has reached maximum uses');

                await this.run(
                    `INSERT INTO pro_redemptions (code, user_id, guild_id, redeemed_at)
                     VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
                    [normalizedCode, uid, gid]
                );
                durationDays = Math.min(Math.max(Number(record.duration_days) || 30, 1), 3650);
            }

            const requestedExpiry = now + (durationDays * 86400);
            const existingGrant = await this.get(
                'SELECT plan, expires_at FROM manual_plan_grants WHERE scope = ? AND target_id = ?',
                ['guild', gid]
            );
            const existingIsCurrent = existingGrant && (
                existingGrant.expires_at === null || Number(existingGrant.expires_at) > now
            );

            let effectivePlan = 'pro';
            let effectiveExpiry = requestedExpiry;
            if (existingIsCurrent && existingGrant.plan === 'enterprise') {
                effectivePlan = 'enterprise';
                effectiveExpiry = existingGrant.expires_at;
            } else if (existingIsCurrent && existingGrant.plan === 'pro') {
                effectiveExpiry = existingGrant.expires_at === null
                    ? null
                    : Math.max(Number(existingGrant.expires_at), requestedExpiry);
            }

            await this.run(`
                INSERT INTO manual_plan_grants (
                    scope, target_id, plan, granted_by, created_at, updated_at, reason, expires_at
                ) VALUES ('guild', ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(scope, target_id) DO UPDATE SET
                    plan = excluded.plan,
                    granted_by = excluded.granted_by,
                    updated_at = excluded.updated_at,
                    reason = excluded.reason,
                    expires_at = excluded.expires_at
            `, [
                gid,
                effectivePlan,
                `activation:${uid}`,
                now,
                now,
                'Approved temporary activation code',
                effectiveExpiry
            ]);

            const fingerprint = require('crypto')
                .createHash('sha256')
                .update(normalizedCode)
                .digest('hex')
                .slice(0, 16);
            await this.logEntitlementAudit('plan_code_redeemed', {
                scope: 'guild',
                targetId: gid,
                plan: effectivePlan,
                expiresAt: effectiveExpiry,
                actor: uid,
                details: { codeType, codeFingerprint: fingerprint, requestedDurationDays: durationDays }
            });

            return {
                guildId: gid,
                plan: effectivePlan,
                expiresAt: effectiveExpiry,
                durationDays
            };
        });
    }

    /**
     * Fetch a manual grant row if it is still valid. Expired grants are
     * lazily removed (with an audit entry and guild mirror cleanup).
     */
    async getActiveManualGrant(scope, targetId) {
        const s = String(scope || '').toLowerCase();
        const id = String(targetId || '').trim();
        if (!id) return null;
        const row = await this.get(
            `SELECT * FROM manual_plan_grants WHERE scope = ? AND target_id = ?`,
            [s, id]
        );
        if (!row) return null;

        const now = Math.floor(Date.now() / 1000);
        if (row.expires_at && row.expires_at <= now) {
            await this.withEntitlementTransaction(async () => {
                await this.run('DELETE FROM manual_plan_grants WHERE scope = ? AND target_id = ?', [s, id]);
                await this.logEntitlementAudit('manual_grant_expired', {
                    scope: s,
                    targetId: id,
                    plan: row.plan,
                    reason: row.reason,
                    expiresAt: row.expires_at,
                    actor: 'system'
                });
            });
            return null;
        }
        return row;
    }

    /** Highest active manual grant plan for a Discord user id, or null. */
    async getManualUserPlan(userId) {
        const row = await this.getActiveManualGrant('user', userId);
        return row?.plan || null;
    }

    /** Manual grant plan for a Discord guild id, or null. */
    async getManualGuildPlan(guildId) {
        const row = await this.getActiveManualGrant('guild', guildId);
        return row?.plan || null;
    }

    /** List all manual grants (admin view). Includes expired-but-not-yet-purged rows flagged. */
    async listManualPlanGrants() {
        const rows = await this.all('SELECT * FROM manual_plan_grants ORDER BY updated_at DESC');
        const now = Math.floor(Date.now() / 1000);
        return rows.map(r => ({ ...r, expired: Boolean(r.expires_at && r.expires_at <= now) }));
    }

    /** Remove a manual grant without modifying provider subscription state. */
    async removeManualPlanGrant(scope, targetId, actor = null, reason = null) {
        return this.setManualPlanGrant(scope, targetId, 'free', actor, { reason });
    }

    // ── Stripe webhook idempotency ────────────────────────────────────────────

    /**
     * Atomically claim a Stripe event for processing. Failed deliveries and
     * expired processing leases may be retried; succeeded events are terminal.
     */
    async claimStripeEvent(eventId, eventType, eventCreated = 0, leaseSeconds = 300) {
        const id = String(eventId || '').trim();
        if (!/^evt_[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid Stripe event id');

        const now = Math.floor(Date.now() / 1000);
        const lease = now + Math.min(Math.max(Number(leaseSeconds) || 300, 30), 900);
        const created = Math.max(0, Math.floor(Number(eventCreated) || 0));
        const type = String(eventType || 'unknown').slice(0, 100);
        const result = await this.run(`
            INSERT INTO stripe_webhook_events (
                event_id, event_type, event_created, status, attempt_count,
                received_at, updated_at, lease_expires_at, processed_at, last_error_code
            ) VALUES (?, ?, ?, 'processing', 1, ?, ?, ?, 0, NULL)
            ON CONFLICT(event_id) DO UPDATE SET
                event_type = excluded.event_type,
                event_created = CASE
                    WHEN excluded.event_created > stripe_webhook_events.event_created
                    THEN excluded.event_created ELSE stripe_webhook_events.event_created END,
                status = 'processing',
                attempt_count = stripe_webhook_events.attempt_count + 1,
                updated_at = excluded.updated_at,
                lease_expires_at = excluded.lease_expires_at,
                last_error_code = NULL
            WHERE stripe_webhook_events.status = 'failed'
               OR (stripe_webhook_events.status = 'processing'
                   AND COALESCE(stripe_webhook_events.lease_expires_at, 0) <= excluded.updated_at)
        `, [id, type, created, now, now, lease]);
        return (result?.changes || 0) > 0;
    }

    async completeStripeEvent(eventId) {
        const now = Math.floor(Date.now() / 1000);
        const result = await this.run(`
            UPDATE stripe_webhook_events
            SET status = 'succeeded', processed_at = ?, updated_at = ?,
                lease_expires_at = NULL, last_error_code = NULL
            WHERE event_id = ? AND status = 'processing'
        `, [now, now, String(eventId)]);
        if ((result?.changes || 0) !== 1) throw new Error('Stripe event completion lease was not held');
    }

    async failStripeEvent(eventId, errorCode = 'processing_failed') {
        const now = Math.floor(Date.now() / 1000);
        const safeCode = String(errorCode || 'processing_failed')
            .replace(/[^A-Za-z0-9_.:-]/g, '_')
            .slice(0, 100);
        const result = await this.run(`
            UPDATE stripe_webhook_events
            SET status = 'failed', updated_at = ?, lease_expires_at = NULL,
                last_error_code = ?
            WHERE event_id = ? AND status = 'processing'
        `, [now, safeCode, String(eventId)]);
        if ((result?.changes || 0) !== 1) throw new Error('Stripe event failure lease was not held');
    }

    /** Prune webhook event records older than 30 days. */
    async pruneStripeEvents() {
        const cutoff = Math.floor(Date.now() / 1000) - (30 * 24 * 60 * 60);
        await this.run(
            `DELETE FROM stripe_webhook_events WHERE status = 'succeeded' AND processed_at > 0 AND processed_at < ?`,
            [cutoff]
        );
    }

    // ── Feature rollouts (Enterprise -> Pro -> Free) ──────────────────────────

    async getFeatureRollout(featureKey) {
        return this.get('SELECT * FROM feature_rollouts WHERE feature_key = ?', [String(featureKey)]);
    }

    async listFeatureRollouts() {
        return this.all('SELECT * FROM feature_rollouts ORDER BY created_at DESC');
    }

    async upsertFeatureRollout(data, actor = null) {
        const key = String(data.feature_key || data.featureKey || '').trim().toLowerCase();
        if (!/^[a-z0-9_.-]{2,64}$/.test(key)) throw new Error('Invalid feature key');
        const rawTier = String(data.required_tier ?? data.requiredTier ?? '').toLowerCase();
        const requiredTier = ['free', 'pro', 'enterprise'].includes(rawTier) ? rawTier : 'enterprise';
        const rawArea = String(data.area || '').toLowerCase();
        const area = ['bot', 'dashboard', 'ridgeline', 'website', 'security', 'moderation'].includes(rawArea)
            ? rawArea : 'bot';
        const rawStatus = String(data.rollout_status ?? data.rolloutStatus ?? '').toLowerCase();
        const rolloutStatus = ['planned', 'beta', 'rolling_out', 'ga'].includes(rawStatus) ? rawStatus : 'beta';
        const now = Math.floor(Date.now() / 1000);

        const toTs = (v) => {
            if (v === null || v === undefined || v === '') return null;
            const n = Math.floor(Number(v));
            return Number.isFinite(n) && n > 0 ? n : null;
        };

        await this.run(`
            INSERT INTO feature_rollouts (
                feature_key, name, description, required_tier, rollout_status, area, enabled,
                enterprise_available_at, pro_available_at, free_available_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(feature_key) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                required_tier = excluded.required_tier,
                rollout_status = excluded.rollout_status,
                area = excluded.area,
                enabled = excluded.enabled,
                enterprise_available_at = excluded.enterprise_available_at,
                pro_available_at = excluded.pro_available_at,
                free_available_at = excluded.free_available_at,
                updated_at = excluded.updated_at
        `, [
            key,
            String(data.name || key).slice(0, 120),
            data.description ? String(data.description).slice(0, 1000) : null,
            requiredTier,
            rolloutStatus,
            area,
            data.enabled === false || data.enabled === 0 ? 0 : 1,
            toTs(data.enterprise_available_at ?? data.enterpriseAvailableAt),
            toTs(data.pro_available_at ?? data.proAvailableAt),
            toTs(data.free_available_at ?? data.freeAvailableAt),
            now,
            now
        ]);

        await this.logEntitlementAudit('feature_rollout_upsert', {
            targetId: key, plan: requiredTier, actor,
            details: { area, rolloutStatus, enabled: data.enabled !== false }
        });
        return this.getFeatureRollout(key);
    }

    async deleteFeatureRollout(featureKey, actor = null) {
        const key = String(featureKey || '').trim().toLowerCase();
        await this.run(`DELETE FROM feature_rollouts WHERE feature_key = ?`, [key]);
        await this.logEntitlementAudit('feature_rollout_deleted', { targetId: key, actor });
    }

    async logSecurityIncident(guildId, type, severity, data = {}) {
        const result = await this.run(`
            INSERT INTO security_incidents 
            (guild_id, incident_type, severity, user_id, channel_id, description, data)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `, [
            guildId,
            type,
            severity,
            data.userId || null,
            data.channelId || null,
            data.description || null,
            JSON.stringify(data)
        ]);

        const guild = this.bot?.client?.guilds?.cache?.get(String(guildId));
        if (guild && this.bot.discordLogger) {
            await this.bot.discordLogger.logSecurity(guild, {
                event: type,
                severity,
                userId: data.userId,
                channel: data.channelId,
                action: data.action || data.actionTaken || data.response || 'Logged for staff review',
                reason: data.description || data.reason,
                affected: data.affected || data.target,
                module: data.module || String(type || 'DarkLock Security').replace(/[_-]+/g, ' '),
                incidentId: result?.id,
                details: data
            }).catch(() => {});
        }

        return result;
    }

    async getUserRecord(guildId, userId) {
        return this.get(`
            SELECT * FROM user_records 
            WHERE guild_id = ? AND user_id = ?
        `, [guildId, userId]);
    }

    async createOrUpdateUserRecord(guildId, userId, userData) {
        // SECURITY FIX: Column name allowlist to prevent SQL injection via object keys
        const protectedUserData = this.userPrivacy.protectUserRecord(userData, userId);
        const ALLOWED_COLUMNS = new Set([
            'username', 'display_name', 'avatar', 'discriminator',
            'username_encrypted', 'username_hash', 'display_name_encrypted',
            'display_name_hash', 'discriminator_encrypted', 'account_metadata_encrypted',
            'privacy_version', 'avatar_url', 'account_created', 'last_activity',
            'trust_score', 'risk_level', 'flags', 'notes',
            'verification_status', 'verified_at', 'verified_by',
            'join_count', 'last_join', 'last_leave',
            'total_messages', 'total_warnings', 'total_kicks', 'total_bans',
            'is_blocked', 'blocked_reason', 'blocked_at',
            'behavior_score', 'alt_account_of', 'metadata'
        ]);

        // Filter userData to only allowed columns
        const safeData = {};
        for (const [key, value] of Object.entries(protectedUserData)) {
            if (ALLOWED_COLUMNS.has(key)) {
                safeData[key] = value;
            } else {
                console.warn(`[Security] Rejected unknown column in createOrUpdateUserRecord: ${key}`);
            }
        }

        if (Object.keys(safeData).length === 0) {
            console.warn('[Security] No valid columns in createOrUpdateUserRecord');
            return null;
        }

        const existing = await this.getUserRecord(guildId, userId);
        
        if (existing) {
            const setClause = Object.keys(safeData).map(key => `${key} = ?`).join(', ');
            const values = [...Object.values(safeData), guildId, userId];
            
            return this.run(`
                UPDATE user_records 
                SET ${setClause}, updated_at = CURRENT_TIMESTAMP 
                WHERE guild_id = ? AND user_id = ?
            `, values);
        } else {
            const columns = ['guild_id', 'user_id', ...Object.keys(safeData)];
            const placeholders = columns.map(() => '?').join(', ');
            const values = [guildId, userId, ...Object.values(safeData)];
            
            return this.run(`
                INSERT INTO user_records (${columns.join(', ')})
                VALUES (${placeholders})
            `, values);
        }
    }

    // Action Logging System
    async logAction(actionData) {
        const result = await this.run(`
            INSERT INTO action_logs 
            (guild_id, action_type, action_category, target_user_id, target_username, 
             moderator_id, moderator_username, reason, duration, channel_id, details, 
             can_undo, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
            actionData.guildId,
            actionData.actionType,
            actionData.actionCategory || 'moderation',
            actionData.targetUserId || null,
            actionData.targetUsername || null,
            actionData.moderatorId,
            actionData.moderatorUsername || null,
            actionData.reason || 'No reason provided',
            actionData.duration || null,
            actionData.channelId || null,
            actionData.details ? JSON.stringify(actionData.details) : null,
            actionData.canUndo ? 1 : 0,
            actionData.expiresAt || null
        ]);

        // Also log to the new Logger system for security events
        if (this.bot && this.bot.logger) {
            try {
                await this.bot.logger.logSecurityEvent({
                    eventType: actionData.actionType,
                    guildId: actionData.guildId,
                    channelId: actionData.channelId || null,
                    moderatorId: actionData.moderatorId,
                    moderatorTag: actionData.moderatorUsername || null,
                    targetId: actionData.targetUserId || null,
                    targetTag: actionData.targetUsername || null,
                    reason: actionData.reason || 'No reason provided',
                    details: {
                        category: actionData.actionCategory || 'moderation',
                        duration: actionData.duration || null,
                        canUndo: actionData.canUndo || false,
                        ...actionData.details
                    }
                });
            } catch (err) {
                // Non-fatal, don't block action logging
                console.error('[Database] Failed to log action to Logger:', err);
            }
        }

        return result;
    }

    async getRecentActions(guildId, limit = 100, category = null) {
        let query = `
            SELECT * FROM action_logs 
            WHERE guild_id = ?
        `;
        const params = [guildId];

        if (category) {
            query += ' AND action_category = ?';
            params.push(category);
        }

        query += ' ORDER BY created_at DESC LIMIT ?';
        params.push(limit);

        return this.all(query, params);
    }

    async getActionById(actionId) {
        return this.get('SELECT * FROM action_logs WHERE id = ?', [actionId]);
    }

    async markActionAsUndone(actionId, undoneBy, undoReason) {
        return this.run(`
            UPDATE action_logs 
            SET undone = 1, undone_by = ?, undone_at = CURRENT_TIMESTAMP, undo_reason = ?
            WHERE id = ?
        `, [undoneBy, undoReason, actionId]);
    }

    async getActionStats(guildId, days = 7) {
        // SECURITY FIX: Parameterize 'days' instead of string interpolation
        const safeDays = Math.max(1, Math.min(365, parseInt(days, 10) || 7));
        return this.all(`
            SELECT 
                action_category,
                action_type,
                COUNT(*) as count,
                SUM(CASE WHEN undone = 1 THEN 1 ELSE 0 END) as undone_count
            FROM action_logs
            WHERE guild_id = ? AND created_at > datetime('now', '-' || CAST(? AS INTEGER) || ' days')
            GROUP BY action_category, action_type
            ORDER BY count DESC
        `, [guildId, safeDays]);
    }

    async logEvent(eventData) {
        try {
            const { type, guildId, userId, timestamp, metadata } = eventData;
            
            await this.run(`
                INSERT INTO action_logs (
                    guild_id,
                    action_type,
                    action_category,
                    moderator_id,
                    target_user_id,
                    reason,
                    details,
                    can_undo
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                guildId,
                type,
                'system',
                userId,
                metadata?.targetUserId,
                metadata?.reason || 'System action',
                JSON.stringify(metadata),
                false
            ]);
        } catch (error) {
            console.error('Failed to log event:', error);
        }
    }

    // ============================================
    // ECONOMY SYSTEM METHODS (Atomic Operations)
    // ============================================

    // --- Core Balance Operations ---

    async getCoins(guildId, userId) {
        const result = await this.get(
            'SELECT balance FROM coins WHERE guild_id = ? AND user_id = ?',
            [guildId, userId]
        );
        return result ? result.balance : 0;
    }

    async addCoins(guildId, userId, amount, reason = 'Admin grant') {
        // SECURITY FIX: Validate amount is a positive integer
        amount = Math.floor(Number(amount));
        if (!Number.isFinite(amount) || amount <= 0) {
            return { success: false, error: 'Amount must be a positive number' };
        }

        try {
            await this.run(
                'INSERT OR IGNORE INTO coins (guild_id, user_id, balance) VALUES (?, ?, 0)',
                [guildId, userId]
            );
            await this.run(
                'INSERT OR IGNORE INTO user_economy (guild_id, user_id, balance, bank, total_earned, total_spent) VALUES (?, ?, 0, 0, 0, 0)',
                [guildId, userId]
            );

            // Atomic increment on both tables
            await this.run(
                'UPDATE coins SET balance = balance + ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ? AND user_id = ?',
                [amount, guildId, userId]
            );
            await this.run(
                'UPDATE user_economy SET balance = balance + ?, total_earned = total_earned + ? WHERE guild_id = ? AND user_id = ?',
                [amount, amount, guildId, userId]
            );

            await this.run(
                'INSERT INTO coin_transactions (guild_id, from_user_id, to_user_id, amount, transaction_type, reason) VALUES (?, ?, ?, ?, ?, ?)',
                [guildId, 'SYSTEM', userId, amount, 'ADMIN_GRANT', reason]
            );

            const newBalance = await this.getCoins(guildId, userId);
            return { success: true, balance: newBalance };
        } catch (error) {
            console.error('Error adding coins:', error);
            return { success: false, error: error.message };
        }
    }

    async transferCoins(guildId, fromUserId, toUserId, amount) {
        // SECURITY FIX: Validate amount is a positive integer
        amount = Math.floor(Number(amount));
        if (!Number.isFinite(amount) || amount <= 0) {
            return { success: false, error: 'Amount must be a positive number' };
        }
        // Prevent self-transfer
        if (fromUserId === toUserId) {
            return { success: false, error: 'Cannot transfer coins to yourself' };
        }

        return new Promise((resolve) => {
            this.db.serialize(() => {
                this.db.run('BEGIN IMMEDIATE TRANSACTION', (beginErr) => {
                    if (beginErr) {
                        console.error('Error starting coin transfer transaction:', beginErr);
                        return resolve({ success: false, error: 'Transfer failed - try again' });
                    }

                    this.db.get(
                        'SELECT balance FROM coins WHERE guild_id = ? AND user_id = ?',
                        [guildId, fromUserId],
                        (err, row) => {
                            if (err) {
                                this.db.run('ROLLBACK');
                                return resolve({ success: false, error: 'Transfer failed - try again' });
                            }
                            const balance = row ? row.balance : 0;
                            if (balance < amount) {
                                this.db.run('ROLLBACK');
                                return resolve({ success: false, error: 'Insufficient coins' });
                            }

                            let failed = false;
                            const checkErr = (stepName) => (err) => {
                                if (err && !failed) {
                                    failed = true;
                                    console.error(`Transfer step ${stepName} failed:`, err);
                                    this.db.run('ROLLBACK');
                                    resolve({ success: false, error: 'Transfer failed - try again' });
                                }
                            };

                            // Init recipient in both tables
                            this.db.run('INSERT OR IGNORE INTO coins (guild_id, user_id, balance) VALUES (?, ?, 0)',
                                [guildId, toUserId], checkErr('init_coins'));
                            this.db.run('INSERT OR IGNORE INTO user_economy (guild_id, user_id, balance, bank, total_earned, total_spent) VALUES (?, ?, 0, 0, 0, 0)',
                                [guildId, toUserId], checkErr('init_economy_recipient'));
                            this.db.run('INSERT OR IGNORE INTO user_economy (guild_id, user_id, balance, bank, total_earned, total_spent) VALUES (?, ?, 0, 0, 0, 0)',
                                [guildId, fromUserId], checkErr('init_economy_sender'));

                            // Debit sender
                            this.db.run('UPDATE coins SET balance = balance - ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ? AND user_id = ?',
                                [amount, guildId, fromUserId], checkErr('debit_coins'));
                            this.db.run('UPDATE user_economy SET balance = balance - ?, total_spent = total_spent + ? WHERE guild_id = ? AND user_id = ?',
                                [amount, amount, guildId, fromUserId], checkErr('debit_economy'));

                            // Credit recipient
                            this.db.run('UPDATE coins SET balance = balance + ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ? AND user_id = ?',
                                [amount, guildId, toUserId], checkErr('credit_coins'));
                            this.db.run('UPDATE user_economy SET balance = balance + ?, total_earned = total_earned + ? WHERE guild_id = ? AND user_id = ?',
                                [amount, amount, guildId, toUserId], checkErr('credit_economy'));

                            // Log transaction
                            this.db.run('INSERT INTO coin_transactions (guild_id, from_user_id, to_user_id, amount, transaction_type) VALUES (?, ?, ?, ?, ?)',
                                [guildId, fromUserId, toUserId, amount, 'TRANSFER'], checkErr('log'));

                            this.db.run('COMMIT', async (commitErr) => {
                                if (commitErr || failed) {
                                    if (!failed) {
                                        this.db.run('ROLLBACK');
                                        console.error('Error committing coin transfer:', commitErr);
                                        resolve({ success: false, error: 'Transfer failed - try again' });
                                    }
                                    return;
                                }
                                const newSender = await this.getCoins(guildId, fromUserId);
                                const newRecipient = await this.getCoins(guildId, toUserId);
                                resolve({ success: true, senderBalance: newSender, recipientBalance: newRecipient });
                            });
                        }
                    );
                });
            });
        });
    }

    async getCoinLeaderboard(guildId, limit = 10) {
        const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit)) || 10), 100);
        return this.all(
            'SELECT user_id, balance FROM coins WHERE guild_id = ? AND balance > 0 ORDER BY balance DESC LIMIT ?',
            [guildId, safeLimit]
        );
    }

    async getCoinTransactions(guildId, userId, limit = 20) {
        const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit)) || 20), 100);
        return this.all(
            `SELECT * FROM coin_transactions 
             WHERE guild_id = ? AND (from_user_id = ? OR to_user_id = ?)
             ORDER BY timestamp DESC LIMIT ?`,
            [guildId, userId, userId, safeLimit]
        );
    }

    async logIncident(data) {
        try {
            await this.run(
                `INSERT INTO mod_actions (
                    guild_id, action_type, action_category,
                    moderator_id, target_user_id, reason, details, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    data.guildId,
                    data.type,
                    data.category || 'moderation',
                    data.moderatorId,
                    data.targetUserId,
                    data.reason || 'No reason provided',
                    JSON.stringify(data.details || {}),
                    new Date().toISOString()
                ]
            );
            this.logger?.debug(`Logged incident: ${data.type} in guild ${data.guildId}`);
            
            // Track moderation action for analytics if bot is attached
            if (this.bot && this.bot.analyticsManager) {
                this.bot.analyticsManager.trackModerationAction(data.guildId, data.type);
            }
        } catch (error) {
            this.logger?.error('Error logging incident:', error);
            // Don't throw - let the action continue even if logging fails
        }
    }
}

module.exports = Database;
