'use strict';

module.exports = {
    version: 12,
    name: '012_verification_rebuild',
    description: 'Unify verification settings, challenges, cooldowns, staff requests, and audit history',

    async up(db) {
        const addColumn = async (table, name, definition) => {
            const columns = await db.all(`PRAGMA table_info(${table})`);
            if (!columns.some(column => column.name === name)) {
                await db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
            }
        };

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
        for (const [name, definition] of Object.entries(configColumns)) await addColumn('guild_configs', name, definition);

        await db.run(`CREATE TABLE IF NOT EXISTS verification_sessions (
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
        )`);
        for (const [name, definition] of Object.entries({
            code_hash: 'TEXT', token: 'TEXT', attempts: 'INTEGER DEFAULT 0', risk_score: 'INTEGER DEFAULT 0',
            expires_at: 'DATETIME', cooldown_until: 'DATETIME', challenge_sent_at: 'DATETIME',
            request_message_id: 'TEXT', request_channel_id: 'TEXT', updated_at: 'DATETIME',
            completed_at: 'DATETIME', completed_by: 'TEXT'
        })) await addColumn('verification_sessions', name, definition);
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_sessions_active ON verification_sessions(guild_id, user_id, status)');
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_sessions_token ON verification_sessions(token)');

        await db.run(`CREATE TABLE IF NOT EXISTS verification_audit (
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
        )`);
        await db.run('CREATE INDEX IF NOT EXISTS idx_verification_audit_guild ON verification_audit(guild_id, created_at)');
    },

    async down(db) {
        await db.run('DROP TABLE IF EXISTS verification_audit');
    }
};
