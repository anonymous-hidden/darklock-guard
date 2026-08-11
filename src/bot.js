// === ANTI-TAMPER PRE-FLIGHT (auto-generated, do not edit by hand) ===
// Regenerate via: node scripts/update-antitamper-manifest.js
(function antiTamperPreflight() {
    const _fs = require('fs');
    const _path = require('path');
    const _crypto = require('crypto');
    const REQUIRED = {
        "../file-protection/index.js": "cd04ba7c97aed1a2058d77f3523cee0b25a1176e8f9dbdb9b8d9e1be6f3694e2",
        "../file-protection/agent/watcher.js": "a468e4d3d470ff5dda094bbe83b251b811c07f6f01048961bf4f3078c2badeee",
        "../file-protection/agent/validator.js": "df803b1329264fb28b26f1772392a98aa25ff6dd0a62329fdf96ce6769124ec6",
        "../file-protection/agent/baseline-manager.js": "7a1d2ef23cab7de954279f2cd3a7045a0e6ebcba260fe60e8587b43173ac68be",
        "../file-protection/agent/protector.js": "baec13203d3efbf16d8a80cfdcf3edd60f54c27f6dbb72510e09d37667ff80f7",
        "../file-protection/agent/response-handler.js": "bb4eb4686565dbd0024fa93cdba13bcf3921bbd0d7990e3074fd4a8ca9bd62a6",
        "../file-protection/agent/file-enumerator.js": "ec90cb0812b7a1fba628e03ebf3faa57c66db18f0e6268f10f386dab54ec2752",
        "../file-protection/agent/environment-guard.js": "80779afb4f2173fb95e13ec6f3d074f3adcb5ca4a1868cd0832a33373ae6d6f1",
        "../file-protection/agent/hasher.js": "34ad46b31b89b845f300c7548b8d1da161df0aa78b65c919536bc058c55145ca",
        "../file-protection/agent/constants.js": "12c6578d3ffdc693c594657a2281792c6bd1292faece5e3821d17dade65f5a9e",
        "utils/antiTamperGuard.js": "57afe060518fcaa913688e5b4cd8c0a03791faab4df3da0f3fa6b89bbf226054"
    };
    const failures = [];
    for (const rel of Object.keys(REQUIRED)) {
        const abs = _path.join(__dirname, rel);
        if (!_fs.existsSync(abs)) { failures.push(`MISSING: ${rel}`); continue; }
        try {
            const h = _crypto.createHash('sha256').update(_fs.readFileSync(abs)).digest('hex');
            if (h !== REQUIRED[rel]) failures.push(`MODIFIED: ${rel} (expected ${REQUIRED[rel].slice(0,12)}.., got ${h.slice(0,12)}..)`);
        } catch (e) { failures.push(`UNREADABLE: ${rel} - ${e.message}`); }
    }
    if (failures.length) {
        process.stderr.write('\n\x1b[1;31m╔══════════════════════════════════════════════════════════════╗\n');
        process.stderr.write('║   ANTI-TAMPER PRE-FLIGHT FAILED — REFUSING TO START BOT      ║\n');
        process.stderr.write('╚══════════════════════════════════════════════════════════════╝\x1b[0m\n');
        for (const f of failures) process.stderr.write(`  • ${f}\n`);
        process.stderr.write('\nThe file-integrity protection system has been tampered with or removed.\n');
        process.stderr.write('If this change was intentional, run:\n');
        process.stderr.write('   node scripts/update-antitamper-manifest.js\n');
        process.stderr.write('and restart.\n\n');
        process.exit(7);
    }
})();
// === END ANTI-TAMPER PRE-FLIGHT ===

const { Client, GatewayIntentBits, Partials, Collection, EmbedBuilder, REST, Routes, PermissionFlagsBits, MessageFlags } = require('discord.js');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

// Web verification must use the public site, not the admin dashboard host.
// DASHBOARD_URL can point at admin.darklock.net for staff tools, so do not use it
// as the verification origin fallback.
if (!process.env.WEB_VERIFY_BASE_URL) {
    process.env.WEB_VERIFY_BASE_URL = 'https://darklock.net';
}
if (!process.env.DASHBOARD_ORIGIN) {
    process.env.DASHBOARD_ORIGIN = process.env.WEB_VERIFY_BASE_URL;
}
if (!process.env.BASE_URL) {
    process.env.BASE_URL = process.env.DASHBOARD_ORIGIN;
}

// Initialize Tamper Protection System (with embedded anti-tamper guard)
const AntiTamperGuard = require('./utils/antiTamperGuard');
const antiTamperGuard = new AntiTamperGuard();
const TamperProtectionSystem = require('../file-protection/index');
const tamperProtection = new TamperProtectionSystem();

// Validate environment variables on startup
const EnvValidator = require('./utils/env-validator');
const envValidator = new EnvValidator();
envValidator.sanitize();
const validationResult = envValidator.validate();

const reportOk = envValidator.printReport();

// Test and CI processes may bypass service credentials, but production must
// always fail closed on missing security configuration.
const isProductionRuntime = process.env.NODE_ENV === 'production';
const hostAutoSkip = !isProductionRuntime && !!(
    process.env.CI === 'true' ||
    process.env.RENDER ||
    process.env.HEROKU ||
    process.env.GITHUB_ACTIONS === 'true' ||
    process.env.RAILWAY ||
    process.env.NETLIFY
);

const SKIP_VALIDATION = !isProductionRuntime && (
    process.env.SKIP_ENV_VALIDATION === '1' ||
    process.env.SKIP_ENV_VALIDATION === 'true' ||
    hostAutoSkip
);

if (!reportOk) {
    if (SKIP_VALIDATION) {
        if (hostAutoSkip && !process.env.SKIP_ENV_VALIDATION) {
            console.warn('\n⚠️ Environment validation reported errors, but a hosting/CI environment was detected — continuing startup. To force strict validation, unset CI/RENDER/HEROKU/GITHUB_ACTIONS/RAILWAY/NETLIFY or set `SKIP_ENV_VALIDATION=0`.\n');
        } else {
            console.warn('\n⚠️ Environment validation reported errors, but `SKIP_ENV_VALIDATION` is set — continuing startup. Discord login may be skipped if the token is invalid.\n');
        }
    } else {
        console.error('\n❌ Environment validation failed! Please fix the errors above before starting the bot.\n');
        process.exit(1);
    }
}

// Import core modules
const Database = require('./database/database');
const Logger = require('./utils/logger');
const ConfigManager = require('./utils/config');

// Import security modules
const AntiRaid = require('./security/antiraid');
const AntiSpam = require('./security/antispam');
const AntiNuke = require('./security/antinuke');
const AntiNukeManager = require('./security/AntiNukeManager');
const antiNukeHandlers = require('./core/interactions/antiNukeHandlers');
const AntiMaliciousLinks = require('./security/antilinks');
const AntiPhishing = require('./security/antiphishing');
const LinkAnalyzer = require('./security/LinkAnalyzer');
const RoleAuditing = require('./security/roleaudit');
const ChannelProtection = require('./security/channelprotection');
const UserVerification = require('./security/userverification');
const ToxicityFilter = require('./security/toxicity');
const BehaviorDetection = require('./security/behavior');
const WordFilterEngine = require('./security/WordFilterEngine');
const setupAuditWatcher = require('./security/auditWatcher');
const MultiServerModeration = require('./security/multiServerModeration');

// Import utility modules
const BackupManager = require('./utils/backup');
const SecurityDashboard = require('./dashboard/dashboard');
const TicketManager = require('./utils/ticket-manager');
const DMTicketManager = require('./utils/DMTicketManager');
const EventEmitter = require('./utils/EventEmitter');
const HelpTicketSystem = require('./utils/HelpTicketSystem');
const TrustScore = require('./utils/TrustScore');

// Import new enhanced modules
const AnalyticsManager = require('./utils/AnalyticsManager');

const EnhancedTicketManager = require('./utils/EnhancedTicketManager');
const SettingsManager = require('./utils/SettingsManager');
const PermissionManager = require('./utils/PermissionManager');
const SetupWizard = require('./utils/SetupWizard');
const SecurityScanner = require('./utils/SecurityScanner');
const DashboardLogger = require('./utils/DashboardLogger');
const ConfirmationManager = require('./utils/ConfirmationManager');
const TicketSystem = require('./utils/TicketSystem');
const ForensicsManager = require('./utils/ForensicsManager');
const LockdownManager = require('./utils/LockdownManager');
const AppealSystem = require('./systems/appealsystem');
const DiscordLogger = require('./systems/DiscordLogger');
const ServerBackupSystem = require('./systems/serverbackup');
const AuditLogViewer = require('./systems/auditlogviewer');
const InviteTracker = require('./systems/invitetracker');
const LanguageSystem = require('./systems/language');
const ModMail = require('./systems/modmail');
const LEGACY_COMMAND_MIGRATIONS = require('./commands/legacy-migrations');
const loadActiveCommands = require('./commands/load-active-commands');
const { handleHelpInteraction, PREFIX: HELP_PREFIX } = require('./core/interactions/helpV2Handler');

// Import rank system modules
const RankSystem = require('./utils/RankSystem');
const RankCardGenerator = require('./utils/RankCardGenerator');
const OpenAIClient = require('./utils/OpenAIClient');
let wireGuildCounterDisplay;
try {
    wireGuildCounterDisplay = require('./hardware/guildCounterDisplay');
} catch (err) {
    console.warn('[7seg] guild counter display disabled:', err.message);
}
let HardwareStatusWriter;
try {
    HardwareStatusWriter = require('./hardware/statusWriter');
} catch (err) {
    console.warn('[StatusWriter] not available:', err.message);
}

// Import new XP system modules
const XPDatabase = require('./db/xpDatabase');
const XPTracker = require('./bot/xpTracker');
const WebDashboard = require('./web/server');

// Import new enterprise services
const SecurityMiddleware = require('./services/SecurityMiddleware');
const ModerationQueue = require('./services/ModerationQueue');
const ConfigService = require('./services/ConfigService');
const VerificationService = require('./services/VerificationService');
const { GlobalAnnouncementService } = require('./services/GlobalAnnouncementService');
const { getRuntimeGuildConfig } = require('./services/runtime-guild-config');
const {
    COMMAND_PLAN_REQUIREMENTS,
    SUBCOMMAND_PLAN_REQUIREMENTS
} = require('./services/plan-catalog');

class SecurityBot {
    constructor() {
        // Global error handler for uncaught exceptions (logger may not exist yet)
        process.on('uncaughtException', (err) => {
            try {
                console.error('Uncaught Exception:', err);
            } catch {}
        });
        // Initialize Discord client with necessary intents
        this.client = new Client({
            intents: [
                GatewayIntentBits.Guilds,
                GatewayIntentBits.GuildMembers,
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.GuildMessageReactions,
                GatewayIntentBits.GuildVoiceStates,
                GatewayIntentBits.GuildPresences,
                GatewayIntentBits.MessageContent,
                GatewayIntentBits.DirectMessages,
                GatewayIntentBits.DirectMessageReactions,
                GatewayIntentBits.GuildModeration,
                GatewayIntentBits.GuildInvites,
                GatewayIntentBits.GuildWebhooks,
                GatewayIntentBits.GuildIntegrations,
                GatewayIntentBits.GuildEmojisAndStickers
            ],
            partials: [
                Partials.Message,
                Partials.Channel,
                Partials.Reaction,
                Partials.User,
                Partials.GuildMember
            ]
        });
        if (wireGuildCounterDisplay) {
            wireGuildCounterDisplay(this.client);
        }

        this.commands = new Collection();
        this.cooldowns = new Collection();

        // Initialize core systems
        this.database = null;
        this.logger = null;
        this.config = null;

        // Initialize security modules
        this.antiRaid = null;
        this.antiSpam = null;
        this.antiNuke = null;
        this.antiNukeManager = null;
        this.antiMaliciousLinks = null;
        this.antiPhishing = null;
        this.roleAuditing = null;
        this.channelProtection = null;
        this.userVerification = null;
        this.joinQueue = null;
        this.dmQueue = null;
        this.toxicityFilter = null;
        this.behaviorDetection = null;

        // Initialize utility modules
        this.backupManager = null;
        this.dashboard = null;
        this.ticketManager = null;
        this.trustScore = null;

        // Initialize new enhanced systems
        this.securityManager = null;
        this.analyticsManager = null;
        this.enhancedTicketManager = null;
        this.settingsManager = null;
        this.setupWizard = null;
        this.securityScanner = null;
        this.dashboardLogger = null;
        this.confirmationManager = null;
        this.ticketSystem = null;
        this.forensicsManager = null;
        this.lockdownManager = null;
        this.auditLogViewer = null;
        this.inviteTracker = null;
        this.languageSystem = null;

        // Initialize rank system
        this.rankSystem = null;
        this.rankCardGenerator = null;

        // Initialize new XP system
        this.xpDatabase = null;
        this.xpTracker = null;
        this.webDashboard = null;

        // Initialize new enterprise services
        this.securityMiddleware = null;
        this.moderationQueue = null;
        this.configService = null;
        this.verificationService = null;

        // Plan gating map for premium features
        // Whole-command plan gates. Basic security/tickets/analytics/XP stay FREE;
        // only advanced config / chart-building / admin tooling is gated. Finer-grained
        // per-subcommand gating lives in this.subcommandPlanRequirements below.
        this.planRequirements = { ...COMMAND_PLAN_REQUIREMENTS };

        // Fine-grained subcommand gating. Basic/view subcommands stay FREE; only the
        // advanced "config" / chart / export actions require an upgrade.
        // Keys may be a plain subcommand name ('config'), 'group.sub', 'group.*', or '*'.
        this.subcommandPlanRequirements = Object.fromEntries(
            Object.entries(SUBCOMMAND_PLAN_REQUIREMENTS).map(([command, requirements]) => [
                command,
                { ...requirements }
            ])
        );

        // Per-guild console buffer: guildId -> entries (max 5000 per guild)
        this.consoleBuffer = new Map();

        // One-release compatibility aliases that still execute their legacy
        // command before directing users to a registered canonical path.
        this.legacyCommandMigrations = { ...LEGACY_COMMAND_MIGRATIONS };
    }

    getLegacyCommandTarget(commandName) {
        const key = String(commandName || '').toLowerCase();
        return this.legacyCommandMigrations[key] || null;
    }

    normalizeInteractionPayload(payload = {}) {
        const normalized = { ...payload };
        if (Object.prototype.hasOwnProperty.call(normalized, 'ephemeral')) {
            if (normalized.ephemeral && normalized.flags === undefined) {
                normalized.flags = MessageFlags.Ephemeral;
            }
            delete normalized.ephemeral;
        }
        return normalized;
    }

    isStaleInteractionError(error) {
        return error?.code === 10062 || error?.code === 40060
            || /Unknown interaction|Interaction has already been acknowledged/i.test(error?.message || '');
    }

    async safeInteractionResponse(interaction, payload, context = 'interaction_response') {
        const response = this.normalizeInteractionPayload(payload);

        try {
            if (interaction.replied || interaction.deferred) {
                return await interaction.followUp(response);
            }
            return await interaction.reply(response);
        } catch (error) {
            if (error?.code === 40060) {
                try {
                    return await interaction.followUp(response);
                } catch (followUpError) {
                    if (this.isStaleInteractionError(followUpError)) {
                        this.logger?.debug?.(`Dropped stale ${context} follow-up: ${followUpError.message}`);
                        return null;
                    }
                    throw followUpError;
                }
            }

            if (this.isStaleInteractionError(error)) {
                this.logger?.debug?.(`Dropped stale ${context} response: ${error.message}`);
                return null;
            }

            throw error;
        }
    }

    async bindInteractionLocale(interaction) {
        if (!this.languageSystem) {
            const fallback = (key) => key;
            interaction.darklockLocale = 'en';
            interaction.t = fallback;
            return fallback;
        }

        try {
            return await this.languageSystem.bindInteraction(interaction);
        } catch (error) {
            this.logger?.warn?.(`[Language] Failed to resolve interaction locale: ${error.message}`);
            const fallback = (key, vars = {}) => this.languageSystem.translate('en', key, vars);
            interaction.darklockLocale = 'en';
            interaction.t = fallback;
            return fallback;
        }
    }

    async sendLegacyDeprecationNotice(interaction, commandName) {
        const movedTo = this.getLegacyCommandTarget(commandName);
        if (!movedTo) return;

        const message = interaction.t
            ? `⚠️ ${interaction.t('commands.aliasNotice', { replacement: movedTo })}`
            : `⚠️ This command has moved to ${movedTo}. I ran it for you this time, but please use ${movedTo} going forward.`;

        try {
            await this.safeInteractionResponse(interaction, {
                content: message,
                flags: MessageFlags.Ephemeral
            }, 'legacy_deprecation_notice');
        } catch (_) {
            // Never fail command execution because a deprecation notice could not be sent.
        }
    }

    async initialize() {
        try {
            // Initialize database first
            this.database = new Database();
            await this.database.initialize();
            this.database.attachBot(this);

            // Initialize logger with database reference
            this.logger = new Logger(this);
            await this.logger.initialize();

            // Start log rotation / auto-cleanup
            const LogRotation = require('./utils/log-rotation');
            this.logRotation = new LogRotation(this);
            this.logRotation.start();

            console.log('🤖 Initializing Discord Security Bot...');
            await this.logger.logInternal({
                eventType: 'bot_startup',
                message: 'Bot initialization started',
                details: { version: require('../package.json').version }
            });

            this.config = new ConfigManager();
            await this.config.loadConfig();

            this.trustScore = new TrustScore(this);
            await this.trustScore.initialize();
            this.client.trustScore = this.trustScore;
            this.logger.info('   ✅ Trust Score system initialized');

            // Load commands
            await this.loadCommands();

            console.log('🔧 Core modules loaded, initializing security modules...');

            // Initialize security modules
            this.antiRaid = new AntiRaid(this);
            this.antiSpam = new AntiSpam(this);
            this.antiNuke = new AntiNuke(this);
            this.logger.info('   ✅ Anti-nuke module loaded');
            this.antiMaliciousLinks = new AntiMaliciousLinks(this);
            this.antiPhishing = new AntiPhishing(this);
            this.roleAuditing = new RoleAuditing(this);
            this.channelProtection = new ChannelProtection(this);
            this.userVerification = new UserVerification(this);
            this.logger.info(`[DEBUG] UserVerification type: ${typeof this.userVerification}, verifyNewMember: ${typeof this.userVerification?.verifyNewMember}`);

            const JoinQueue = require('./utils/joinQueue');
            this.joinQueue = new JoinQueue(this);

            const DMQueue = require('./utils/dmQueue');
            this.dmQueue = new DMQueue(this);
            this.toxicityFilter = new ToxicityFilter(this);
            this.behaviorDetection = new BehaviorDetection(this);
            this.antiNukeManager = new AntiNukeManager(this);
            // Multi-server moderation (Enterprise): linked moderation networks
            this.multiServerModeration = new MultiServerModeration(this);
            this.logger.info('   ✅ Multi-server moderation module loaded');

            // Initialize Word Filter Engine
            this.wordFilter = new WordFilterEngine(this);
            await this.wordFilter.initialize();
            this.client.wordFilter = this.wordFilter; // Attach to client for command access
            console.log('[DEBUG] Word Filter attached to client:', !!this.client.wordFilter);
            console.log('[DEBUG] Client has wordFilter method:', typeof this.client.wordFilter?.checkMessage);
            this.logger.info('   ✅ Word Filter Engine initialized');

            // Initialize Link Analyzer for phishing/malicious link detection
            this.linkAnalyzer = new LinkAnalyzer(this);
            await this.linkAnalyzer.initialize();
            this.logger.info('   ✅ Link Analyzer initialized');

            // Start audit watcher for fast anti-nuke detection
            try {
                setupAuditWatcher(this.client);
                this.logger.info('   ✅ AuditWatcher initialized');
            } catch (err) {
                this.logger.warn('   ⚠️ Failed to initialize AuditWatcher:', err?.message || err);
            }

            // Initialize utility modules
            this.backupManager = new BackupManager(this);

            // Initialize Server Backup System (used by /serverbackup commands and dashboard)
            try {
                this.serverBackup = new ServerBackupSystem(this);
                await this.serverBackup.initialize();
                this.client.serverBackup = this.serverBackup;
                this.logger.info('   ✅ Server Backup System initialized');
            } catch (err) {
                this.logger.warn('   ⚠️ Server Backup System failed to init:', err?.message || err);
                this.serverBackup = null;
                this.client.serverBackup = null;
            }

            // Initialize dashboard (but don't start it here)
            this.dashboard = new SecurityDashboard(this);

            // Set logger reference in dashboard for WebSocket broadcasting
            if (this.logger) {
                this.logger.setDashboard(this.dashboard);
            }

            // Initialize DM-based ticket manager (new system)
            this.dmTicketManager = new DMTicketManager(this);
            await this.dmTicketManager.initialize();
            console.log('   ✅ DM Ticket Manager initialized');

            // Initialize old ticket manager (for backwards compatibility)
            this.ticketManager = new TicketManager(this.client);

            // Initialize new enhanced systems
            this.logger.info('🚀 Initializing enhanced systems...');

            // Analytics Manager for detailed data tracking
            this.analyticsManager = new AnalyticsManager(this);
            this.logger.info('   ✅ Analytics Manager initialized');

            // Enhanced Ticket Manager for advanced support system
            this.enhancedTicketManager = new EnhancedTicketManager(this);
            await this.enhancedTicketManager.initialize();
            this.logger.info('   ✅ Enhanced Ticket Manager initialized');

            // Settings Manager for configuration
            this.settingsManager = new SettingsManager(this);
            this.logger.info('   ✅ Settings Manager initialized');

            // Permission Manager for role-based access
            this.permissionManager = new PermissionManager(this);
            this.logger.info('   ✅ Permission Manager initialized');

            // Setup Wizard for initial configuration
            this.setupWizard = new SetupWizard(this);
            this.logger.info('   ✅ Setup Wizard initialized');

            // Security Scanner for proactive threat detection
            this.securityScanner = new SecurityScanner(this);
            this.logger.info('   ✅ Security Scanner initialized');

            // Dashboard Logger for comprehensive command tracking
            this.dashboardLogger = new DashboardLogger(this);
            this.logger.info('   ✅ Dashboard Logger initialized');

            // Confirmation Manager for setting change notifications
            this.confirmationManager = new ConfirmationManager(this);
            this.logger.info('   ✅ Confirmation Manager initialized');

            // Ticket System for panel-based ticketing
            this.ticketSystem = new TicketSystem(this);
            this.logger.info('   ✅ Ticket System initialized');
            // Forensics Manager for immutable audit logging
            this.forensicsManager = new ForensicsManager(this);
            this.logger.info('   ✅ Forensics Manager initialized');

            this.auditLogViewer = new AuditLogViewer(this);
            await this.auditLogViewer.initialize();
            this.client.auditLogViewer = this.auditLogViewer;
            this.logger.info('   ✅ Audit Log Viewer initialized');

            this.inviteTracker = new InviteTracker(this);
            await this.inviteTracker.initialize();
            this.client.inviteTracker = this.inviteTracker;
            this.logger.info('   ✅ Invite Tracker initialized');

            this.languageSystem = new LanguageSystem(this);
            await this.languageSystem.initialize();
            this.client.languageSystem = this.languageSystem;
            this.t = (guildId, key, vars) => this.languageSystem.t(guildId, key, vars);
            this.logger.info('   ✅ Language System initialized');

            this.modmail = new ModMail(this);
            await this.modmail.initialize();
            this.client.modmail = this.modmail;
            this.logger.info('   ModMail System initialized');

            // Lockdown Manager for server lockdowns
            this.lockdownManager = new LockdownManager(this);
            await this.lockdownManager.initialize();
            this.logger.info('   ✅ Lockdown Manager initialized');

            // Help Ticket System
            this.helpTicketSystem = new HelpTicketSystem(this.database, this.logger);
            await this.helpTicketSystem.initialize();
            this.logger.info('   ✅ Help Ticket System initialized');

            // Appeal System
            try {
                this.appealSystem = new AppealSystem(this);
                await this.appealSystem.initialize();
                this.logger.info('   ✅ Appeal System initialized');
            } catch (e) {
                this.logger.warn('   ⚠️ Appeal System failed to init:', e.message);
            }

            // Discord Logger (event logging to configured channels)
            this.discordLogger = new DiscordLogger(this);
            this.client.discordLogger = this.discordLogger;
            this.logger.info('   ✅ Discord Logger initialized');

            // Rank System for XP and leveling
            this.rankSystem = new RankSystem(this);
            this.rankCardGenerator = new RankCardGenerator();
            // OpenAI client (optional)
            this.openAIClient = new OpenAIClient(this);
            this.logger.info('   ✅ Rank System initialized');

            // Initialize new Arcane-style XP system
            this.logger.info('🎮 Initializing Arcane XP system...');
            this.xpDatabase = new XPDatabase('./data/xp.db');
            await this.xpDatabase.initialize();
            this.logger.info('   ✅ XP Database initialized');

            // Keep one XP pipeline: RankSystem below owns XP and card notifications.
            // The legacy tracker uses a second database and sends plain-text notices.
            this.xpTracker = null;
            this.client.xpDatabase = this.xpDatabase;
            this.logger.info('   ✅ XP Tracker initialized');

            this.webDashboard = new WebDashboard(
                this.xpDatabase,
                this.client,
                parseInt(process.env.XP_DASHBOARD_PORT || '3007')
            );
            this.logger.info('   ✅ Web Dashboard initialized');

            // Initialize new enterprise services
            this.logger.info('🛡️ Initializing enterprise security services...');

            this.securityMiddleware = new SecurityMiddleware(this);
            this.logger.info('   ✅ Security Middleware initialized');

            this.moderationQueue = new ModerationQueue(this);
            this.logger.info('   ✅ Moderation Queue initialized');

            this.configService = new ConfigService(this);
            await this.configService.initialize();
            this.logger.info('   ✅ Config Service initialized');

            this.globalAnnouncementService = new GlobalAnnouncementService(this);
            await this.globalAnnouncementService.initialize();
            this.logger.info('   Global announcement delivery initialized');

            // Bind config change events to security modules
            const ConfigSubscriber = require('./services/config-subscriber');
            this.configSubscriber = new ConfigSubscriber(this);
            this.configSubscriber.bind();
            this.logger.info('   ✅ Config Subscriber bound');

            this.verificationService = new VerificationService(this);
            await this.verificationService.initialize();
            this.logger.info('   ✅ Verification Service initialized');

            // Event Emitter for bot and dashboard communication
            this.eventEmitter = new EventEmitter(this);
            this.logger.info('   ✅ Event Emitter initialized');

            // Broadcast helper for console messages
            this.broadcastConsole = (guildId, message) => {
                try {
                    if (this.dashboard && typeof this.dashboard.broadcastToGuild === 'function') {
                        this.dashboard.broadcastToGuild(guildId || null, { type: 'botConsole', message: String(message), timestamp: Date.now() });
                    }
                } catch (e) {
                    // Don't let console broadcasting crash the bot
                    try { this.logger?.warn && this.logger.warn('broadcastConsole failed:', e?.message || e); } catch (_) {}
                }
            };

            // Append to per-guild console buffer, persist to DB, and broadcast
            this.appendConsoleLog = (guildId, entry) => {
                if (!guildId) return;
                if (!this.consoleBuffer.has(guildId)) this.consoleBuffer.set(guildId, []);
                const buf = this.consoleBuffer.get(guildId);
                buf.push(entry);
                if (buf.length > 5000) buf.shift();

                // Persist so console history survives restarts and is visible cross-device.
                try {
                    if (this.database && typeof this.database.run === 'function') {
                        const payload = JSON.stringify(entry);
                        this.database.run(
                            'INSERT INTO console_logs (guild_id, entry, created_at) VALUES (?, ?, ?)',
                            [guildId, payload, entry.timestamp || Date.now()]
                        ).catch(() => {});
                    }
                } catch (_) {}

                if (this.dashboard && typeof this.dashboard.broadcastToGuild === 'function') {
                    this.dashboard.broadcastToGuild(guildId, { type: 'botConsole', ...entry });
                }
            };

            // Structured event logging into console buffer
            this.logEvent = (type, data = {}) => {
                try {
                    const guildId = data.guildId || (data.guild && data.guild.id) || null;
                    if (!guildId) return; // scope to guild for console page
                    const entry = {
                        level: 'event',
                        eventType: String(type),
                        message: data.message || null,
                        data,
                        timestamp: Date.now()
                    };
                    this.appendConsoleLog(guildId, entry);
                } catch (_) {}
            };

            // Generic process output is intentionally not copied into guild consoles.
            // Only callers with an explicit guild ID may use appendConsoleLog/logEvent.

            // Humanize helper for setting keys (e.g. anti_spam_enabled -> Anti Spam Enabled)
            this.humanizeSettingKey = (key) => {
                if (!key || typeof key !== 'string') return String(key);
                return key.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
            };

            // Lightweight helper: emit a universal setting change event
            this.emitSettingChange = (guildId, userId, settingKey, newValue, before = null, category = 'configuration', metadata = {}) => {
                if (!this.eventEmitter || typeof this.eventEmitter.emit !== 'function') return;
                try {
                    return this.eventEmitter.emit('settingChanged', {
                        guildId,
                        userId,
                        settingKey,
                        newValue,
                        before,
                        category,
                        ...metadata
                    });
                } catch (e) {
                    this.logger?.warn && this.logger.warn('emitSettingChange emit failed:', e?.message || e);
                }
            };

            // Save a history row for setting changes (helper for commands & listeners)
            this.saveSettingHistory = async (guildId, userId, settingKey, oldValue, newValue) => {
                try {
                    if (!this.database) return;
                    const oldStr = (typeof oldValue === 'undefined' || oldValue === null) ? null : JSON.stringify(oldValue);
                    const newStr = (typeof newValue === 'undefined' || newValue === null) ? null : JSON.stringify(newValue);
                    await this.database.run(
                        `INSERT INTO settings_history (guild_id, user_id, setting_key, old_value, new_value) VALUES (?, ?, ?, ?, ?)`,
                        [String(guildId), userId ? String(userId) : null, String(settingKey), oldStr, newStr]
                    );
                } catch (e) {
                    this.logger?.warn && this.logger.warn('saveSettingHistory failed:', e?.message || e);
                }
            };

            // Rollback a setting to the most recent value before targetTimestamp
            this.rollbackSetting = async (guildId, settingKey, targetTimestamp) => {
                try {
                    if (!this.database) throw new Error('Database unavailable');
                    // Normalize timestamp: accept ms or ISO
                    let cutoff;
                    if (!targetTimestamp) cutoff = new Date().toISOString();
                    else if (!isNaN(Number(targetTimestamp))) cutoff = new Date(Number(targetTimestamp)).toISOString();
                    else cutoff = new Date(targetTimestamp).toISOString();

                    const row = await this.database.get(
                        `SELECT * FROM settings_history WHERE guild_id = ? AND setting_key = ? AND timestamp < ? ORDER BY timestamp DESC LIMIT 1`,
                        [String(guildId), String(settingKey), cutoff]
                    );

                    if (!row) throw new Error('No historical record found before specified timestamp');

                    let oldVal = row.old_value;
                    try { oldVal = oldVal === null ? null : JSON.parse(oldVal); } catch (e) { /* leave as raw */ }

                    // Determine whether target is a guild_configs column (no dot and exists) or guild_settings JSON
                    const isColumn = !String(settingKey).includes('.');
                    let applied = false;

                    if (isColumn) {
                        // Check if column exists in guild_configs
                        const cfg = await this.database.get('SELECT * FROM guild_configs WHERE guild_id = ?', [String(guildId)]).catch(() => null);
                        if (cfg && Object.prototype.hasOwnProperty.call(cfg, settingKey)) {
                            // Safe update using parameterized value
                            await this.database.run(`UPDATE guild_configs SET ${settingKey} = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`, [oldVal, String(guildId)]);
                            applied = true;
                        }
                    }

                    if (!applied) {
                        // Treat as nested key inside guild_settings.settings JSON
                        const settingsRow = await this.database.get('SELECT settings FROM guild_settings WHERE guild_id = ?', [String(guildId)]).catch(() => null);
                        let settingsObj = {};
                        if (settingsRow && settingsRow.settings) {
                            try { settingsObj = JSON.parse(settingsRow.settings); } catch (e) { settingsObj = {}; }
                        }

                        const parts = String(settingKey).split('.');
                        let ref = settingsObj;
                        for (let i = 0; i < parts.length - 1; i++) {
                            if (!ref[parts[i]] || typeof ref[parts[i]] !== 'object') ref[parts[i]] = {};
                            ref = ref[parts[i]];
                        }
                        ref[parts[parts.length - 1]] = oldVal;

                        // Ensure row exists, then update
                        await this.database.run('INSERT OR IGNORE INTO guild_settings (guild_id, settings) VALUES (?, ?)', [String(guildId), JSON.stringify(settingsObj)]);
                        await this.database.run('UPDATE guild_settings SET settings = ?, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?', [JSON.stringify(settingsObj), String(guildId)]);
                        applied = true;
                    }

                    if (applied) {
                        // Notify listeners and dashboard about the rollback
                        try { if (typeof this.emitSettingChange === 'function') await this.emitSettingChange(String(guildId), 'System', settingKey, oldVal); } catch (e) { /* ignore */ }
                        return { success: true, setting: settingKey, value: oldVal };
                    }

                    throw new Error('Rollback failed: could not apply historical value');
                } catch (e) {
                    this.logger?.warn && this.logger.warn('rollbackSetting failed:', e?.message || e);
                    throw e;
                }
            };

            // Global listener: react to any settingChanged event and notify Discord & dashboard
            try {
                if (this.eventEmitter && typeof this.eventEmitter.on === 'function') {
                    this.eventEmitter.on('settingChanged', async (data) => {
                        try {
                            // Support both old and new payload shapes for compatibility
                            const guildId = data.guildId || data.guild_id || data.guild || null;
                            const userId = data.userId || data.user_id || data.user || null;
                            const settingKey = data.settingKey || data.setting_key || data.key || null;
                            const newValue = typeof data.newValue !== 'undefined' ? data.newValue : (typeof data.after !== 'undefined' ? data.after : null);

                            if (!guildId || !settingKey) return;

                            const guild = this.client.guilds.cache.get(String(guildId));
                            if (!guild) return;

                            const sensitiveSetting = /(token|secret|password|credential|api[_-]?key|authorization|cookie|notification_settings|webhook.*(?:url|token|secret))/i.test(String(settingKey));
                            const safeChange = this.discordLogger?.sanitizeAuditData
                                ? this.discordLogger.sanitizeAuditData({ [settingKey]: newValue })
                                : { [settingKey]: sensitiveSetting ? '[redacted]' : newValue };
                            const safeBeforeChange = this.discordLogger?.sanitizeAuditData
                                ? this.discordLogger.sanitizeAuditData({ [settingKey]: data.before })
                                : { [settingKey]: sensitiveSetting ? '[redacted]' : data.before };
                            const safeNewValue = safeChange[settingKey];
                            const safeBefore = safeBeforeChange[settingKey];

                            const user = await guild.members.fetch(String(userId)).catch(() => null);

                            const prettyName = (settingKey || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
                            const status = (typeof safeNewValue === 'boolean') ? (safeNewValue ? 'enabled' : 'disabled') : String(safeNewValue);

                            // ---------- Send log message to Discord ----------
                            try {
                                if (this.discordLogger && settingKey !== 'notification_settings') {
                                    this.discordLogger.queueDashboardChange(guild, {
                                        event: 'setting_changed',
                                        title: 'Configuration Changed',
                                        admin: user?.user || (userId ? { id: String(userId) } : null),
                                        setting: settingKey,
                                        before: safeBefore,
                                        after: safeNewValue,
                                        source: data.source || (data.category === 'command' ? 'Bot Command' : 'Dashboard')
                                    });
                                } else if (!this.discordLogger) {
                                let cfg = null;
                                if (this.database && typeof this.database.getGuildConfig === 'function') {
                                    try { cfg = await this.database.getGuildConfig(String(guildId)); } catch (_) { cfg = null; }
                                }

                                let logChannel = null;
                                if (cfg && cfg.log_channel_id) {
                                    logChannel = guild.channels.cache.get(String(cfg.log_channel_id)) || null;
                                }
                                if (!logChannel) {
                                    logChannel = guild.channels.cache.find(c => {
                                        try {
                                            return c && c.name && ['security', 'mod', 'logs'].some(n => c.name.toLowerCase().includes(n));
                                        } catch (_) {
                                            return false;
                                        }
                                    }) || null;
                                }

                                if (logChannel && typeof logChannel.isTextBased === 'function' ? logChannel.isTextBased() : (logChannel && String(logChannel.type || '').toLowerCase().includes('text'))) {
                                    try {
                                        await logChannel.send(`🔧 **${prettyName}** was **${status}** by ${user ? user.toString() : 'Unknown'}`);
                                    } catch (e) {
                                        this.logger?.warn && this.logger.warn('Failed to send confirmation to guild log channel:', e?.message || e);
                                    }
                                }
                                }
                            } catch (e) {
                                this.logger?.warn && this.logger.warn('settingChanged -> Discord logging error:', e?.message || e);
                            }

                            // ---------- Broadcast to dashboard ----------
                            try {
                                if (this.dashboard && typeof this.dashboard.broadcastToGuild === 'function') {
                                    this.dashboard.broadcastToGuild(String(guildId), {
                                        type: 'settingUpdate',
                                        key: settingKey,
                                        value: safeNewValue,
                                        userId: userId,
                                        userTag: user?.user?.username || 'Unknown',
                                        timestamp: Date.now()
                                    });
                                }
                            } catch (e) {
                                this.logger?.warn && this.logger.warn('settingChanged -> dashboard broadcast error:', e?.message || e);
                            }

                            // ---------- Log to Bot Console ----------
                            this.logEvent('settingChanged', { guildId: String(guildId), userId, key: settingKey, newValue: safeNewValue, message: `Setting changed: ${settingKey} -> ${status}` });

                            // ---------- External Webhook Notification ----------
                            try {
                                const webhookUrl = process.env.EXTERNAL_LOG_WEBHOOK_URL;
                                if (webhookUrl) {
                                    const payload = {
                                        guildId: String(guildId),
                                        userId: userId ? String(userId) : null,
                                        userTag: user?.user?.username || 'Unknown',
                                        setting: settingKey,
                                        value: safeNewValue,
                                        timestamp: Date.now()
                                    };
                                    const controller = new (global.AbortController || require('abort-controller'))();
                                    const timeoutHandle = setTimeout(() => {
                                        try { controller.abort(); } catch (_) {}
                                    }, 3000);
                                    const doFetch = async () => {
                                        if (typeof fetch === 'function') return fetch;
                                        try {
                                            const mod = await import('node-fetch');
                                            return mod.default || mod;
                                        } catch (e) {
                                            return null;
                                        }
                                    };
                                    const f = await doFetch();
                                    if (f) {
                                        f(webhookUrl, {
                                            method: 'POST',
                                            headers: { 'Content-Type': 'application/json' },
                                            body: JSON.stringify(payload),
                                            signal: controller.signal
                                        }).then(res => {
                                            if (!res.ok) {
                                                this.logger?.warn && this.logger.warn(`External webhook responded with status ${res.status}`);
                                            }
                                        }).catch(err => {
                                            if (err && err.name === 'AbortError') {
                                                this.logger?.warn && this.logger.warn('External webhook request timed out (3s)');
                                            } else {
                                                this.logger?.warn && this.logger.warn('External webhook post failed:', err?.message || err);
                                            }
                                        }).finally(() => {
                                            clearTimeout(timeoutHandle);
                                        });
                                    } else {
                                        clearTimeout(timeoutHandle);
                                        this.logger?.warn && this.logger.warn('Fetch unavailable: cannot send external setting change webhook');
                                    }
                                }
                            } catch (e) {
                                this.logger?.warn && this.logger.warn('External webhook logic error:', e?.message || e);
                            }

                            // ---------- Persist change to settings_history (if applicable) ----------
                            try {
                                const beforeVal = typeof data.before !== 'undefined' ? data.before : null;
                                const afterVal = newValue;
                                const beforeStr = beforeVal === null || typeof beforeVal === 'undefined' ? null : String(beforeVal);
                                const afterStr = afterVal === null || typeof afterVal === 'undefined' ? null : String(afterVal);
                                if (!sensitiveSetting && data.category !== 'config_service' && beforeStr !== afterStr) {
                                    try {
                                        if (typeof this.saveSettingHistory === 'function') {
                                            await this.saveSettingHistory(String(guildId), userId || 'System', String(settingKey), beforeVal, afterVal);
                                        } else if (this.database) {
                                            const oldStr = (typeof beforeVal === 'undefined' || beforeVal === null) ? null : JSON.stringify(beforeVal);
                                            const newStr = (typeof afterVal === 'undefined' || afterVal === null) ? null : JSON.stringify(afterVal);
                                            await this.database.run(`INSERT INTO settings_history (guild_id, user_id, setting_key, old_value, new_value) VALUES (?, ?, ?, ?, ?)`, [String(guildId), userId ? String(userId) : null, String(settingKey), oldStr, newStr]);
                                        }
                                    } catch (e) {
                                        this.logger?.warn && this.logger.warn('Failed to persist settings_history:', e?.message || e);
                                    }
                                }
                            } catch (e) {
                                this.logger?.warn && this.logger.warn('settings_history logic error:', e?.message || e);
                            }

                            // ---------- Local logging & forensics ----------
                            try {
                                this.logger?.info && this.logger.info(`[SETTING] ${prettyName} ${status} by ${userId}`);
                                if (this.forensicsManager && typeof this.forensicsManager.record === 'function') {
                                    await this.forensicsManager.record({ type: 'settingChanged', guildId: guildId, userId: userId, key: settingKey, before: safeBefore ?? null, after: safeNewValue, category: data.category || null, timestamp: Date.now() });
                                }
                            } catch (e) {
                                this.logger?.warn && this.logger.warn('settingChanged -> local logging/forensics error:', e?.message || e);
                            }
                        } catch (err) {
                            this.logger?.error && this.logger.error('Settings change handler error:', err);
                        }
                    });
                }
            } catch (e) {
                this.logger.warn('Failed to attach settingChanged listener:', e?.message || e);
            }

            // Start verification cleanup job (expire pending challenges and optional auto-kick)
            try {
                const VerificationCleanup = require('./utils/verificationCleanup');
                this.verificationCleanup = VerificationCleanup;
                this.verificationCleanup.start(this);
            } catch (err) {
                this.logger?.warn && this.logger.warn('Failed to start verification cleanup job:', err?.message || err);
            }

            // Feature gate helper: uses the class method isFeatureEnabledForGuild() below.
            // (Arrow function override removed — consolidated into class method)

            // Setup event handlers
            await this.setupEventHandlers();

            // Start web dashboard if enabled
            if (process.env.ENABLE_WEB_DASHBOARD === 'true') {
                // Prefer platform-assigned PORT, then DASHBOARD_PORT, then WEB_PORT, then fallback to 3001
                const port = process.env.PORT || process.env.DASHBOARD_PORT || process.env.WEB_PORT || 3001;
                try {
                    await this.dashboard.start(port);
                    this.logger.info(`🌐 Dashboard started on http://localhost:${port}`);
                } catch (error) {
                    const isAddrInUse = String(error?.message || '').includes('EADDRINUSE');
                    if (isAddrInUse) {
                        this.logger.warn(`⚠️ Dashboard port ${port} already in use; continuing without embedded dashboard.`);
                    } else {
                        this.logger.warn(`⚠️ Failed to start embedded dashboard: ${error?.message || error}`);
                    }
                }
            }

            // Start XP Web Dashboard
            if (this.webDashboard) {
                try {
                    await this.webDashboard.start();
                    this.logger.info('🎮 XP Leaderboard Dashboard started');
                } catch (error) {
                    this.logger.warn('⚠️ Failed to start XP dashboard:', error.message);
                }
            }

            this.logger.info('✅ Bot initialization complete!');
        } catch (error) {
            this.logger.error('❌ Failed to initialize bot:', error);
            throw error;
        }
    }

    async loadCommands() {
        return loadActiveCommands(this);
    }

    async setupEventHandlers() {
        // Ready event (clientReady to avoid deprecation warning)
        this.client.once('clientReady', async () => {
            this.logger.info(`🚀 Bot is online as ${this.client.user.username}`);
            this.logger.info(`📊 Serving ${this.client.guilds.cache.size} guilds`);

            // Plan gating mode — loud so ops can immediately see the live policy.
            const allFeaturesFree = String(process.env.DARKLOCK_ALL_FEATURES_FREE || 'false').toLowerCase() === 'true';
            if (allFeaturesFree) {
                this.logger.warn('💳 Plan gating: DISABLED (DARKLOCK_ALL_FEATURES_FREE=true) — all Pro/Enterprise commands are open to everyone');
            } else {
                this.logger.info('💳 Plan gating: ENFORCED — Pro/Enterprise commands require an active subscription or admin grant');
            }

            // Set bot presence
            this.client.user.setActivity('🛡️ guardianbot.xyz | Protecting servers', { type: 'WATCHING' });

            // Write hardware status file for Pico LED bridge
            if (HardwareStatusWriter) {
                this._statusWriter = new HardwareStatusWriter(this);
                this._statusWriter.start();
            }

            // Register slash commands (global + per-guild for immediacy)
            await this.registerSlashCommands();

            if (this.inviteTracker) {
                await this.inviteTracker.cacheAllGuildInvites().catch(err => {
                    this.logger.warn(`Invite cache warmup failed: ${err.message}`);
                });
            }
        });

        // Interaction handling
        this.client.on('interactionCreate', async (interaction) => {
            const t = await this.bindInteractionLocale(interaction);

            if (interaction.isAutocomplete?.()) {
                const command = this.commands.get(interaction.commandName);
                if (!command || typeof command.autocomplete !== 'function') {
                    return interaction.respond([]).catch(() => {});
                }

                try {
                    await command.autocomplete(interaction, this);
                } catch (error) {
                    this.logger?.warn?.(`[Autocomplete] /${interaction.commandName} failed: ${error.message}`);
                    if (!interaction.responded) await interaction.respond([]).catch(() => {});
                }
                return;
            }

            if (interaction.isChatInputCommand()) {
                const command = this.commands.get(interaction.commandName);

                if (!command) {
                    return await interaction.reply({
                        content: t('errors.commandNotFound', { command: interaction.commandName }),
                        flags: MessageFlags.Ephemeral
                    });
                }

                // Check cooldowns
                if (!this.cooldowns.has(command.data.name)) {
                    this.cooldowns.set(command.data.name, new Collection());
                }

                const now = Date.now();
                const timestamps = this.cooldowns.get(command.data.name);
                const cooldownAmount = (command.cooldown || 3) * 1000;

                if (timestamps.has(interaction.user.id)) {
                    const expirationTime = timestamps.get(interaction.user.id) + cooldownAmount;

                    if (now < expirationTime) {
                        const timeLeft = (expirationTime - now) / 1000;
                        return await interaction.reply({
                            content: `⏰ ${t('commands.cooldown', { seconds: timeLeft.toFixed(1) })}`,
                            flags: MessageFlags.Ephemeral
                        });
                    }
                }

                timestamps.set(interaction.user.id, now);
                setTimeout(() => timestamps.delete(interaction.user.id), cooldownAmount);

                const startTime = Date.now();
                let commandSuccess = true;
                let commandError = null;

                try {
                    // Enterprise security middleware check
                    if (this.securityMiddleware) {
                        const securityCheck = await this.securityMiddleware.checkCommand(interaction, command);
                        if (!securityCheck.passed) {
                            return await interaction.reply({
                                content: securityCheck.errorKey
                                    ? `❌ ${t(securityCheck.errorKey)}`
                                    : (securityCheck.error || t('errors.permissionDenied')),
                                flags: MessageFlags.Ephemeral
                            });
                        }
                    }

                    // Feature gating
                    const blocked = await this.isFeatureBlocked(interaction);
                    if (blocked) {
                        return await interaction.reply({ content: `❌ ${t('commands.featureDisabled')}`, flags: MessageFlags.Ephemeral });
                    }

                    // Plan-based gating (Free / Pro / Enterprise) — single authority
                    if (interaction.guild) {
                        const access = await this.checkCommandPlanAccess(interaction, command);
                        if (!access.allowed) {
                            return await interaction.reply({ content: access.message, flags: MessageFlags.Ephemeral });
                        }
                    }

                    // Role-based permission check (before command execution)
                    if (this.permissionManager) {
                        const allowed = await this.permissionManager.isAllowed(interaction);
                        if (!allowed) {
                            return await interaction.reply({
                                content: `🚫 ${t('commands.permissionDenied')}`,
                                flags: MessageFlags.Ephemeral
                            });
                        }
                    }

                    // Feature gating: if the command declares a feature requirement, ensure it's enabled for the guild
                    if (interaction.guild && command.feature) {
                        try {
                            const enabled = await this.isFeatureEnabledForGuild(interaction.guild.id, command.feature);
                            if (!enabled) {
                                return await interaction.reply({
                                    content: `⚠️ ${t('commands.requiredFeatureDisabled', { feature: command.feature })}`,
                                    flags: MessageFlags.Ephemeral
                                });
                            }
                        } catch (e) {
                            await this.logger.logError({
                                error: e,
                                context: 'feature_gate_check',
                                guildId: interaction.guild.id,
                                userId: interaction.user.id
                            });
                        }
                    }

                    // Premium tier gating is handled by checkCommandPlanAccess() above,
                    // which also honors per-command `command.premium` flags.

                    // Track command usage for analytics
                    if (this.eventEmitter && interaction.guild) {
                        await this.eventEmitter.emitCommandUsed(
                            interaction.guild.id,
                            interaction.commandName,
                            interaction.user.id
                        );
                    }

                    // Pass bot instance to commands that need it
                    await command.execute(interaction, this);

                    await this.sendLegacyDeprecationNotice(interaction, interaction.commandName);

                    // Broadcast command execution to console
                    try {
                        const guildId = interaction.guild ? interaction.guild.id : null;
                        const who = interaction.user ? `${interaction.user.username} (${interaction.user.id})` : String(interaction.user?.id || 'Unknown');
                        const cmd = command.data && command.data.name ? command.data.name : interaction.commandName;
                        this.broadcastConsole(guildId, `[COMMAND] ${who} -> /${cmd}`);
                    } catch (e) {
                        /* ignore */
                    }

                    // NEW: Track command usage in analytics
                    if (this.analyticsManager) {
                        await this.analyticsManager.trackCommand(interaction);
                    }
                } catch (error) {
                    commandSuccess = false;
                    commandError = error.message || String(error);

                    await this.logger.logError({
                        error,
                        context: `command_${interaction.commandName}`,
                        userId: interaction.user.id,
                        userTag: interaction.user.username,
                        guildId: interaction.guild?.id,
                        channelId: interaction.channel?.id
                    });

                    // Broadcast error to console
                    try {
                        const guildId = interaction.guild ? interaction.guild.id : null;
                        this.broadcastConsole(guildId, `[CMD ERROR] /${interaction.commandName} failed: ${error.message || error}`);
                    } catch (_) {}

                    const errorMessage = {
                        content: t('errors.operationFailed'),
                        flags: MessageFlags.Ephemeral
                    };

                    await this.safeInteractionResponse(interaction, errorMessage, `command_${interaction.commandName}_error`);
                } finally {
                    // Log command execution
                    const duration = Date.now() - startTime;
                    await this.logger.logCommand({
                        commandName: interaction.commandName,
                        userId: interaction.user.id,
                        userTag: interaction.user.username,
                        guildId: interaction.guild?.id,
                        channelId: interaction.channel?.id,
                        options: interaction.options?.data || {},
                        success: commandSuccess,
                        duration,
                        error: commandError
                    });
                }

                return;
            }

            if (interaction.isMessageContextMenuCommand()) {
                const command = this.commands.get(interaction.commandName);

                if (!command) {
                    return await interaction.reply({
                        content: t('errors.commandNotFound', { command: interaction.commandName }),
                        flags: MessageFlags.Ephemeral
                    });
                }

                const startTime = Date.now();
                let commandSuccess = true;
                let commandError = null;

                try {
                    if (this.permissionManager) {
                        const allowed = await this.permissionManager.isAllowed(interaction);
                        if (!allowed) {
                            return await interaction.reply({
                                content: `🚫 ${t('commands.permissionDenied')}`,
                                flags: MessageFlags.Ephemeral
                            });
                        }
                    }

                    await command.execute(interaction, this);
                    await this.sendLegacyDeprecationNotice(interaction, interaction.commandName);
                } catch (error) {
                    commandSuccess = false;
                    commandError = error.message || String(error);

                    await this.logger.logError({
                        error,
                        context: `context_menu_${interaction.commandName}`,
                        userId: interaction.user.id,
                        userTag: interaction.user.username,
                        guildId: interaction.guild?.id,
                        channelId: interaction.channel?.id
                    });

                    const errorMessage = {
                        content: t('errors.operationFailed'),
                        flags: MessageFlags.Ephemeral
                    };

                    await this.safeInteractionResponse(interaction, errorMessage, `context_menu_${interaction.commandName}_error`);
                } finally {
                    const duration = Date.now() - startTime;
                    await this.logger.logCommand({
                        commandName: interaction.commandName,
                        userId: interaction.user.id,
                        userTag: interaction.user.username,
                        guildId: interaction.guild?.id,
                        channelId: interaction.channel?.id,
                        options: {},
                        success: commandSuccess,
                        duration,
                        error: commandError
                    });
                }

                return;
            }

            // Handle button interactions
            if (interaction.isButton()) {
                // Backup confirm/cancel buttons are handled by the awaitMessageComponent
                // collector set up in the /serverbackup restore command itself — do NOT
                // process them here, or we'll consume the interaction before the
                // collector sees it and the user gets "Unknown button interaction".
                if (interaction.customId?.startsWith('backup_confirm_') ||
                    interaction.customId === 'backup_cancel') {
                    return;
                }

                const buttonSuccess = await (async () => {
                    try {
                        if (interaction.customId?.startsWith(HELP_PREFIX)) {
                            return await handleHelpInteraction(interaction, this);
                        }

                        // Enterprise security middleware check for buttons
                        if (this.securityMiddleware) {
                            const securityCheck = await this.securityMiddleware.checkButton(interaction);
                            if (!securityCheck.passed) {
                                return interaction.reply({
                                    content: securityCheck.error || '❌ Security check failed.',
                                    flags: MessageFlags.Ephemeral
                                });
                            }
                        }

                        // Handle multi-server moderation link approve/deny buttons.
                        // Authorization is enforced inside the handler (target-guild admin only).
                        if (interaction.customId.startsWith('msmod_link_') && this.multiServerModeration) {
                            await this.multiServerModeration.handleLinkButton(interaction);
                            return true;
                        }

                        // Handle verification through enterprise VerificationService
                        if ((interaction.customId === 'darklock_verify_start' || interaction.customId === 'darklock_verify_channel' || interaction.customId === 'verify_button' || interaction.customId.startsWith('verify_method_')) && this.verificationService) {
                            await this.verificationService.handleVerifyButton(interaction);
                            return true;
                        }

                        // Handle emoji verification buttons
                        if (interaction.customId.startsWith('verify_emoji_') && this.verificationService) {
                            await this.verificationService.handleEmojiVerify(interaction);
                            return true;
                        }

                        if (interaction.customId.startsWith('verify_sequence_') && this.verificationService) {
                            await this.verificationService.handleSequenceVerify(interaction);
                            return true;
                        }

                        if ((interaction.customId.startsWith('darklock_verify_rules_') || interaction.customId.startsWith('verify_rules_')) && this.verificationService) {
                            await this.verificationService.handleRulesAction(interaction);
                            return true;
                        }

                        // Verification staff decisions are authorized and applied by
                        // the verification service so role hierarchy and policy are
                        // enforced consistently.
                        if ((interaction.customId.startsWith('darklock_verify_staff_') || interaction.customId.startsWith('verify_allow_') || interaction.customId.startsWith('verify_deny_')) && this.verificationService) {
                            await this.verificationService.handleStaffButton(interaction);
                            return true;
                        }
                        // Handle enhanced ticket system buttons
                        if (interaction.customId.startsWith('close_ticket_') ||
                            interaction.customId.startsWith('claim_ticket_') ||
                            interaction.customId.startsWith('add_user_') ||
                            interaction.customId.startsWith('confirm_close_') ||
                            interaction.customId.startsWith('cancel_close_') ||
                            interaction.customId.startsWith('rate_ticket_')) {
                            if (this.enhancedTicketManager) {
                                await this.enhancedTicketManager.handleTicketInteraction(interaction);
                            } else {
                                await this.safeInteractionResponse(interaction, {
                                    content: 'This ticket action is temporarily unavailable. No changes were made.',
                                    flags: MessageFlags.Ephemeral
                                }, 'enhanced_ticket_unavailable');
                            }
                            return true;
                        }
                        // Handle leaderboard time-range buttons
                        else if (interaction.customId.startsWith('leaderboard:') || interaction.customId.startsWith('leaderboard_')) {
                            const leaderboardCommand = this.commands.get('leaderboard');
                            if (leaderboardCommand && leaderboardCommand.handleLeaderboardButton) {
                                await leaderboardCommand.handleLeaderboardButton(interaction, this);
                            } else {
                                await this.safeInteractionResponse(interaction, {
                                    content: 'This leaderboard control is no longer available. Run `/leaderboard` to refresh it.',
                                    flags: MessageFlags.Ephemeral
                                }, 'leaderboard_button_unavailable');
                            }
                            return true;
                        }
                        // Handle setup wizard buttons
                        else if (interaction.customId.startsWith('setup_') && interaction.customId !== 'setup_guide') {
                            if (this.setupWizard) {
                                await this.setupWizard.handleSetupInteraction(interaction);
                            } else {
                                await this.safeInteractionResponse(interaction, {
                                    content: 'The setup session is unavailable. Run `/setup start` to begin again.',
                                    flags: MessageFlags.Ephemeral
                                }, 'setup_wizard_unavailable');
                            }
                            return true;
                        }
                        // Handle security scan decision buttons (scanaction:<action>:<decisionId>)
                        else if (interaction.customId.startsWith('scanaction:') ||
                                 interaction.customId.startsWith('scanreview:')) {
                            const { getActionExecutor } = require('./security');
                            await getActionExecutor(this).handleInteraction(interaction);
                            return true;
                        }
                        // NOTE: verify_allow_ and verify_deny_ already handled above - removed duplicate
                        // Handle settings buttons
                        else if (interaction.customId.startsWith('toggle_') ||
                                 interaction.customId.startsWith('configure_') ||
                                 interaction.customId === 'settings_back') {
                            if (this.settingsManager) {
                                await this.settingsManager.handleSettingsInteraction(interaction);
                            } else {
                                await this.safeInteractionResponse(interaction, {
                                    content: 'This settings control is no longer active. Open a fresh settings panel.',
                                    flags: MessageFlags.Ephemeral
                                }, 'settings_button_unavailable');
                            }
                            return true;
                        }
                        // Handle self-role buttons created by /selfrole panel
                        else if (interaction.customId.startsWith('selfrole_')) {
                            const roleId = interaction.customId.slice('selfrole_'.length);
                            const role = interaction.guild?.roles.cache.get(roleId);

                            if (!role) {
                                await interaction.reply({ content: '❌ This role no longer exists.', flags: MessageFlags.Ephemeral });
                                return true;
                            }

                            const allowedSelfRole = await this.database.get(
                                'SELECT 1 AS ok FROM self_roles WHERE guild_id = ? AND role_id = ? LIMIT 1',
                                [interaction.guild.id, roleId]
                            );

                            if (!allowedSelfRole) {
                                await interaction.reply({ content: '❌ This role is no longer self-assignable.', flags: MessageFlags.Ephemeral });
                                return true;
                            }

                            const botMember = interaction.guild.members.me;
                            if (!botMember?.permissions.has(PermissionFlagsBits.ManageRoles)) {
                                await interaction.reply({ content: '❌ I need Manage Roles permission to do that.', flags: MessageFlags.Ephemeral });
                                return true;
                            }

                            if (role.managed || role.position >= botMember.roles.highest.position) {
                                await interaction.reply({ content: '❌ I cannot manage that role due to role hierarchy or integration restrictions.', flags: MessageFlags.Ephemeral });
                                return true;
                            }

                            const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
                            if (!member || !member.manageable) {
                                await interaction.reply({ content: '❌ I cannot update your roles due to hierarchy restrictions.', flags: MessageFlags.Ephemeral });
                                return true;
                            }

                            const hasRole = member.roles.cache.has(roleId);
                            if (hasRole) {
                                await member.roles.remove(role, 'Self-role button toggle');
                                await interaction.reply({ content: `✅ Removed the **${role.name}** role.`, flags: MessageFlags.Ephemeral });
                            } else {
                                await member.roles.add(role, 'Self-role button toggle');
                                await interaction.reply({ content: `✅ Added the **${role.name}** role.`, flags: MessageFlags.Ephemeral });
                            }

                            return true;
                        }
                        // Handle reaction-role buttons (panels created via /reactionroles)
                        else if (interaction.customId.startsWith('rr_')) {
                            const reactionRoleButtonHandler = require('./events/reactionRoleButtons');
                            await reactionRoleButtonHandler(interaction);
                            return true;
                        }
                        // Handle channel access buttons
                        else if (interaction.customId.startsWith('channel_access_')) {
                            const channelAccessHandler = require('./events/channelAccessHandler');
                            await channelAccessHandler.handleChannelAccessButton(interaction, this);
                            return true;
                        }
                        // Handle legacy ticket system and other buttons
                        else {
                            await this.handleButtonInteraction(interaction);
                            return true;
                        }
                    } catch (error) {
                        await this.logger.logError({
                            error,
                            context: `button_${interaction.customId}`,
                            userId: interaction.user.id,
                            userTag: interaction.user.username,
                            guildId: interaction.guild?.id,
                            channelId: interaction.channel?.id
                        });
                        await this.safeInteractionResponse(interaction, {
                            content: 'This action could not be completed. No changes were made. Refresh the panel and try again.',
                            flags: MessageFlags.Ephemeral
                        }, `button_${interaction.customId}_error`);
                        return false;
                    }
                })();

                // Log button interaction
                await this.logger.logButton({
                    customId: interaction.customId,
                    userId: interaction.user.id,
                    userTag: interaction.user.username,
                    guildId: interaction.guild?.id,
                    channelId: interaction.channel?.id,
                    messageId: interaction.message?.id,
                    action: interaction.customId.split('_')[0],
                    success: buttonSuccess
                });
            }
            // Handle select menu interactions
            else if (interaction.isStringSelectMenu()) {
                // Handle channel access role selection
                if (interaction.customId.startsWith('channel_access_select_')) {
                    const channelAccessHandler = require('./events/channelAccessHandler');
                    await channelAccessHandler.handleChannelAccessSelect(interaction, this);
                }
                // Handle leaderboard time range selection
                else if (interaction.customId === 'leaderboard_select') {
                    const leaderboardCommand = this.commands.get('leaderboard');
                    if (leaderboardCommand && leaderboardCommand.handleLeaderboardSelect) {
                        await leaderboardCommand.handleLeaderboardSelect(interaction, this);
                    }
                }
                // Handle ticket category selection
                else if (interaction.customId === 'ticket_category_select') {
                    if (this.enhancedTicketManager) {
                        await this.enhancedTicketManager.handleTicketButton(interaction);
                    }
                }
                // Handle ticket creation selector menus (category/priority)
                else if (interaction.customId === 'ticket_create_category_select' || interaction.customId === 'ticket_create_priority_select') {
                    if (this.ticketSystem && typeof this.ticketSystem.handleCreateSelection === 'function') {
                        await this.ticketSystem.handleCreateSelection(interaction);
                    }
                }
                // Handle settings category selection
                else if (interaction.customId === 'settings_category_select') {
                    if (this.settingsManager) {
                        await this.settingsManager.handleSettingsInteraction(interaction);
                    }
                }
                // Handle help category selection
                else if (interaction.customId === 'help-category-select') {
                    const category = interaction.values[0];

                    if (!this.helpTicketSystem) {
                        return await interaction.reply({ content: '❌ Help ticket system not available', flags: MessageFlags.Ephemeral });
                    }

                    // Show modal for the selected category
                    const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');

                    const modal = new ModalBuilder()
                        .setCustomId(`help-ticket-modal-${category}`)
                        .setTitle(`🆘 ${this.helpTicketSystem.getCategoryLabel(category)}`);

                    const subjectInput = new TextInputBuilder()
                        .setCustomId('help-subject')
                        .setLabel('Subject/Title')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('Brief description of your issue')
                        .setMinLength(5)
                        .setMaxLength(100)
                        .setRequired(true);

                    const reasonInput = new TextInputBuilder()
                        .setCustomId('help-reason')
                        .setLabel('Reason')
                        .setStyle(TextInputStyle.Short)
                        .setPlaceholder('Why do you need help with this?')
                        .setMinLength(5)
                        .setMaxLength(200)
                        .setRequired(true);

                    const descriptionInput = new TextInputBuilder()
                        .setCustomId('help-description')
                        .setLabel('Detailed Description')
                        .setStyle(TextInputStyle.Paragraph)
                        .setPlaceholder('Please provide as much detail as possible...')
                        .setMinLength(10)
                        .setMaxLength(2000)
                        .setRequired(true);

                    modal.addComponents(
                        new ActionRowBuilder().addComponents(subjectInput),
                        new ActionRowBuilder().addComponents(reasonInput),
                        new ActionRowBuilder().addComponents(descriptionInput)
                    );

                    await interaction.showModal(modal);
                }
            }
            // Handle modal submissions
            else if (interaction.isModalSubmit()) {
                // Enterprise security middleware check for modals
                if (this.securityMiddleware) {
                    const securityCheck = await this.securityMiddleware.checkModal(interaction);
                    if (!securityCheck.passed) {
                        return interaction.reply({
                            content: securityCheck.error || '❌ Security check failed.',
                            flags: MessageFlags.Ephemeral
                        });
                    }
                }

                if (interaction.customId?.startsWith(HELP_PREFIX)) {
                    await handleHelpInteraction(interaction, this);
                    return;
                }

                // Handle verification captcha modal through enterprise VerificationService
                if ((interaction.customId.startsWith('darklock_verify_code_') || interaction.customId.startsWith('verify_captcha_') || interaction.customId.startsWith('verify_code_modal_')) && this.verificationService) {
                    await this.verificationService.handleCodeModalSubmit(interaction);
                    return;
                }

                if (interaction.customId === 'ticket_modal') {
                    await this.handleTicketSubmit(interaction);
                } else if (interaction.customId === 'ticket_create_modal') {
                    if (this.ticketSystem) {
                        await this.ticketSystem.handleModalSubmit(interaction);
                    }
                } else if (interaction.customId.startsWith('appeal_modal_')) {
                    if (!this.appealSystem) {
                        return interaction.reply({ content: '❌ Appeal system is not available.', flags: MessageFlags.Ephemeral });
                    }

                    const guildId = interaction.customId.replace('appeal_modal_', '');
                    const appealReason = interaction.fields.getTextInputValue('appeal_reason');
                    const additionalInfo = interaction.fields.fields.has('additional_info')
                        ? interaction.fields.getTextInputValue('additional_info')
                        : '';

                    const result = await this.appealSystem.submitAppeal(guildId, interaction.user.id, {
                        appealReason,
                        additionalInfo,
                        banReason: null
                    });

                    if (result.success) {
                        await interaction.reply({
                            content: `✅ Your appeal has been submitted (Appeal #${result.appealId}). Staff will review it soon.`,
                            flags: MessageFlags.Ephemeral
                        });
                    } else {
                        await interaction.reply({
                            content: `❌ ${result.error}`,
                            flags: MessageFlags.Ephemeral
                        });
                    }
                } else if (interaction.customId === 'help-modal') {
                    await this.handleHelpModal(interaction);
                } else if (interaction.customId.startsWith('help-ticket-modal-')) {
                    // Handle help ticket modal submission
                    await this.handleHelpTicketModal(interaction);
                }
            }
        });

        // Message events for security modules
        this.client.on('messageCreate', async (message) => {
            if (message.author.bot || !message.guild) return;

            try {
                // Get guild config once for all checks
                const guildConfig = await getRuntimeGuildConfig(this, message.guild.id).catch(() => ({}));

                // Anti-spam check (support both legacy and canonical config columns)
                const antiSpamEnabledRaw = (guildConfig.anti_spam_enabled ?? guildConfig.antispam_enabled ?? 1);
                const antiSpamEnabled = this.antiSpam && this.antiSpam.isEnabledFlag
                    ? this.antiSpam.isEnabledFlag(antiSpamEnabledRaw)
                    : antiSpamEnabledRaw !== 0;

                if (this.antiSpam && antiSpamEnabled) {
                    const spamResult = await this.antiSpam.checkMessage(message);
                    // checkMessage returns true if spam detected
                    if (spamResult === true) {
                        this.logger.debug(`Spam detected, message handled by antiSpam`);
                        return;
                    }
                }

                // Anti-phishing / malicious link check.
                // NOTE: LinkAnalyzer is the feature-complete engine (custom per-guild
                // domain lists, subdomain matching, preset bad-domain DB, log-channel
                // routing) and is what the messageUpdate (edit) pipeline already uses
                // via src/events/messageUpdate.js — this keeps messageCreate consistent
                // with that so an edited message and a new message get the same checks.
                // It performs its own enablement/bypass checks internally.
                if (this.linkAnalyzer) {
                    const linkResult = await this.linkAnalyzer.analyzeMessage(message);
                    if (linkResult?.dominated) return;
                } else if (this.antiMaliciousLinks && guildConfig.anti_phishing_enabled !== 0) {
                    // Fallback if LinkAnalyzer failed to initialize
                    const linkResult = await this.antiMaliciousLinks.checkMessage(message);
                    if (linkResult === true || linkResult?.isBlocked || linkResult?.blocked) return;
                }

                // Word filter check (banned words/phrases)
                if (this.wordFilter && guildConfig.word_filter_enabled) {
                    try {
                        const filterResult = await this.wordFilter.checkMessage(message);
                        if (filterResult?.blocked) {
                            this.logger.debug(`Word filter blocked message from ${message.author.username}: ${filterResult.term}`);
                            return;
                        }
                    } catch (e) {
                        this.logger.warn('Word filter check failed:', e.message);
                    }
                }

                // Toxicity filter (part of auto-mod)
                if (this.toxicityFilter && guildConfig.ai_enabled && guildConfig.auto_mod_enabled !== 0) {
                    await this.toxicityFilter.checkMessage(message);
                }

                // Behavior detection
                if (this.behaviorDetection && guildConfig.behavior_analysis_enabled) {
                    await this.behaviorDetection.trackUserBehavior(message);
                }

                // NEW: Analytics tracking
                if (this.analyticsManager) {
                    await this.analyticsManager.trackMessage(message);
                }

                // Rank System: Add XP for message
                const xpEnabled = guildConfig.xp_enabled === true ||
                    guildConfig.xp_enabled === 1 || guildConfig.xp_enabled === '1';
                if (this.rankSystem && xpEnabled) {
                    // Anti-ghost XP protection
                    const content = message.content.trim();

                    // Check minimum length (5 characters)
                    if (content.length < 5) {
                        this.logger.debug('Message too short for XP');
                    }
                    // Check emoji-only messages
                    else if (/^[\p{Emoji}\s]+$/u.test(content)) {
                        this.logger.debug('Emoji-only message, no XP');
                    }
                    else {
                        const result = await this.rankSystem.addXP(message.guild.id, message.author.id, message.content);

                        // If user leveled up, send congratulations
                        if (result && result.leveledUp) {
                            // Get guild config for custom level-up message
                            const config = await this.database.getGuildConfig(message.guild.id);

                            // Build custom message with variable replacement
                            const defaultMessage = 'Congratulations {user}! You\'ve reached **Level {level}**!';
                            let customMessage = config?.xp_levelup_message || defaultMessage;
                            const userData = this.rankSystem.getUserData(message.guild.id, message.author.id);

                            // Get role name if role reward exists
                            let roleName = 'None';
                            if (result.roleReward) {
                                const role = message.guild.roles.cache.get(result.roleReward);
                                roleName = role ? role.name : result.roleReward;
                            }

                            // Replace variables
                            customMessage = customMessage
                                .replace(/{user}/g, message.author.toString())
                                .replace(/{username}/g, message.author.username)
                                .replace(/{level}/g, result.newLevel.toString())
                                .replace(/{xp}/g, this.rankSystem.formatXP(result.currentXP))
                                .replace(/{role}/g, roleName)
                                .replace(/{messages}/g, userData.totalMessages.toString());

                            const embedTitle = config?.xp_levelup_title || '🎉 Level Up!';
                            const embedColor = config?.xp_levelup_embed_color || '#00ff41';
                            const showXP = config?.xp_levelup_show_xp !== 0;
                            const showMessages = config?.xp_levelup_show_messages !== 0;

                            const levelUpEmbed = new EmbedBuilder()
                                .setColor(embedColor)
                                .setTitle(embedTitle)
                                .setDescription(customMessage)
                                .setThumbnail(message.author.displayAvatarURL({ dynamic: true }))
                                .setTimestamp();

                            // Add optional fields
                            if (showXP) {
                                levelUpEmbed.addFields({ name: 'Total XP', value: this.rankSystem.formatXP(result.currentXP), inline: true });
                            }
                            if (showMessages) {
                                levelUpEmbed.addFields({ name: 'Messages', value: userData.totalMessages.toString(), inline: true });
                            }

                            // Check for role rewards and add to embed
                            if (result.roleReward) {
                                try {
                                    const role = message.guild.roles.cache.get(result.roleReward);
                                    if (role) {
                                        await message.member.roles.add(role);
                                        levelUpEmbed.addFields({ name: '🏆 Role Earned', value: `${role}`, inline: true });
                                    }
                                } catch (e) {
                                    this.logger.warn('Failed to assign role reward:', e.message);
                                }
                            }

                            try {
                                // Check for custom level-up channel
                                const levelUpChannelId = config?.xp_levelup_channel;
                                const targetChannel = levelUpChannelId
                                    ? message.guild.channels.cache.get(levelUpChannelId)
                                    : message.channel;

                                if (targetChannel && targetChannel.isTextBased()) {
                                    await targetChannel.send({ embeds: [levelUpEmbed] });
                                } else {
                                    await message.channel.send({ embeds: [levelUpEmbed] });
                                }
                            } catch (e) {
                                // Couldn't send level up message (permissions)
                            }

                        }
                    }
                }

                // Ticket system message logging
                if (this.ticketSystem) {
                    await this.ticketSystem.handleTicketMessage(message);
                }
            } catch (error) {
                this.logger.error('Error in message handler:', error);
            }
        });

        // Message delete logging
        this.client.on('messageDelete', async (message) => {
            try {
                if (this.discordLogger) await this.discordLogger.logMessageDelete(message);
            } catch (err) {
                this.logger.debug('Error in messageDelete logger:', err.message);
            }
        });

        this.client.on('messageDeleteBulk', async (messages, channel) => {
            try {
                if (this.discordLogger) await this.discordLogger.logMessageDeleteBulk(messages, channel);
            } catch (err) {
                this.logger.debug('Error in messageDeleteBulk logger:', err.message);
            }
        });

        // Message edit security — Security Rule 9
        // Runs the same security pipeline on edited messages to prevent bypass
        this.client.on('messageUpdate', async (oldMessage, newMessage) => {
            try {
                // Log edit to Discord channel (respects log_edits toggle)
                if (this.discordLogger) await this.discordLogger.logMessageEdit(oldMessage, newMessage).catch(() => {});

                const messageUpdateHandler = require('./events/messageUpdate');
                await messageUpdateHandler.execute(oldMessage, newMessage, this);
            } catch (error) {
                this.logger.error('Error in messageUpdate handler:', error);
            }
        });

        // Member join events
        this.client.on('guildMemberAdd', async (member) => {
            try {
                // Broadcast to console
                try {
                    this.broadcastConsole(member.guild.id, `[JOIN] ${member.user.username} (${member.id}) joined ${member.guild.name}`);
                } catch (_) {}

                // Lockdown check - handle first
                if (this.lockdownManager) {
                    await this.lockdownManager.handleNewJoin(member);
                }

                // Anti-raid check
                if (this.antiRaid) {
                    const raidResult = await this.antiRaid.checkNewMember(member);
                    if (raidResult && raidResult.isRaid) return;
                }

                // Enterprise verification service (preferred over legacy)
                if (this.verificationService) {
                    await this.verificationService.handleMemberJoin(member);
                }
                // Fallback: User verification via join queue (raid-safe)
                else if (this.joinQueue) {
                    this.joinQueue.enqueueJoin(member);
                } else if (this.userVerification && typeof this.userVerification.verifyNewMember === 'function') {
                    await this.userVerification.verifyNewMember(member);
                }

                // Log join
                if (this.database) {
                    await this.database.logEvent({
                        type: 'member_join',
                        guildId: member.guild.id,
                        userId: member.id,
                        timestamp: Date.now(),
                        metadata: {
                            accountAge: Date.now() - member.user.createdTimestamp,
                            joinMethod: 'unknown'
                        }
                    });
                }

                // Multi-server moderation: alert if a watchlisted user joins.
                if (this.multiServerModeration && typeof this.multiServerModeration.handleMemberJoin === 'function') {
                    this.multiServerModeration.handleMemberJoin(member).catch(() => {});
                }

                // NEW: Analytics tracking
                if (this.analyticsManager) {
                    await this.analyticsManager.trackMemberJoin(member);
                }

                if (this.inviteTracker) {
                    await this.inviteTracker.handleMemberJoin(member).catch(err => {
                        this.logger.debug('Invite tracking error:', err.message);
                    });
                }

                // Forensics audit log
                if (this.forensicsManager) {
                    await this.forensicsManager.logAuditEvent({
                        guildId: member.guild.id,
                        eventType: 'member_join',
                        eventCategory: 'member',
                        executor: { id: member.id, tag: member.user.username },
                        target: { id: member.id, name: member.user.username, type: 'user' },
                        changes: { accountAgeMs: Date.now() - member.user.createdTimestamp },
                        canReplay: false
                    });
                }

                // Log join to Discord log channel
                if (this.discordLogger) await this.discordLogger.logMemberJoin(member).catch(() => {});

                // Welcome message
                if (this.database) {
                    const config = this.configService
                        ? await this.configService.resolveEffective(member.guild.id)
                        : await this.database.getGuildConfig(member.guild.id);

                    if (config?.autorole_enabled && !(member.user.bot && config.autorole_bypass_bots)) {
                        const delayMs = Math.min(Math.max(Number(config.autorole_delay_seconds) || 0, 0), 300) * 1000;
                        if (delayMs > 0) {
                            setTimeout(() => {
                                this.applyConfiguredAutoroles(member).catch(error => {
                                    this.logger.warn(`[AUTOROLE] Delayed assignment failed in ${member.guild.id}: ${error.message}`);
                                });
                            }, delayMs);
                        } else {
                            await this.applyConfiguredAutoroles(member);
                        }
                    }

                    if (config && config.welcome_enabled && (config.welcome_channel || config.welcome_channel_id)) {
                        try {
                            const channelId = config.welcome_channel_id || config.welcome_channel;
                            let channel = member.guild.channels.cache.get(channelId);
                            // Fallback: fetch channel if not in cache
                            if (!channel) {
                                try { channel = await member.guild.channels.fetch(channelId); } catch (_) {}
                            }
                            if (channel && channel.permissionsFor(member.guild.members.me)?.has('SendMessages')) {
                                const welcomeMessage = this.formatWelcomeMessage(
                                    config.welcome_message || 'Welcome {user} to **{server}**! You are member #{memberCount}! 🎉',
                                    member
                                );
                                await channel.send(welcomeMessage);
                                this.logger.info(`📩 Sent welcome message for ${member.user.username} in ${member.guild.name}`);
                            } else {
                                this.logger.warn(`[Welcome] Channel ${channelId} not found or no perms in ${member.guild.name}`);
                            }
                        } catch (error) {
                            this.logger.error('Error sending welcome message:', error);
                        }
                    }
                }
            } catch (error) {
                this.logger.error('Error in member join handler:', error);
            }
        });

        // Bot added to new server
        this.client.on('guildCreate', async (guild) => {
            try {
                this.logger.info(`Bot added to new server: ${guild.name} (${guild.id})`);

                if (this.database) {
                    await this.database.getGuildConfig(guild.id);
                }

                let owner = null;
                try {
                    owner = await guild.fetchOwner();
                } catch (err) {
                    this.logger.warn(`Could not fetch owner of ${guild.name}: ${err.message}`);
                }

                // Welcome DM to owner only. No public channel post — that was causing
                // users to see unsolicited security messages in the first text channel.
                if (owner) {
                    try {
                        const dashboardURL = process.env.DASHBOARD_URL || 'https://darklock.xyz/dashboard';
                        const welcomeDM = new EmbedBuilder()
                            .setTitle('Welcome to DarkLock')
                            .setDescription(
                                `Thanks for adding DarkLock to **${guild.name}**.\n\n` +
                                `Quick start:\n` +
                                `• Run \`/wizard\` for guided setup\n` +
                                `• Run \`/help\` for the command list\n` +
                                `• Dashboard: ${dashboardURL}\n\n` +
                                `A silent background scan is running. I'll DM you the summary when it finishes.`
                            )
                            .setColor(0x6366f1)
                            .setThumbnail(this.client.user.displayAvatarURL())
                            .setTimestamp();

                        await owner.send({ embeds: [welcomeDM] });
                    } catch (dmError) {
                        this.logger.warn(`Could not DM owner of ${guild.name}: ${dmError.message}`);
                    }
                }

                // Initial scan results go to the owner's DM, not a public channel.
                setTimeout(async () => {
                    try {
                        const { createScanEngine } = require('./security');
                        const scanEngine = createScanEngine(this);
                        const report = await scanEngine.scan(guild, { maxMessagesPerChannel: 100 });
                        const flagged = report.flaggedItems?.length || 0;

                        this.logger.info(`Initial security scan complete for ${guild.name}: ${flagged} flagged`);

                        if (!owner) return;

                        const summary = new EmbedBuilder()
                            .setTitle('Initial Security Scan Complete')
                            .setDescription(
                                flagged === 0
                                    ? `No threats found in **${guild.name}**.`
                                    : `Found **${flagged}** item${flagged === 1 ? '' : 's'} to review in **${guild.name}**.\n\n` +
                                      `Use \`/security scan\` or open the dashboard to act on flagged content. ` +
                                      `No messages were auto-deleted.`
                            )
                            .setColor(flagged === 0 ? 0x51cf66 : 0xffd43b)
                            .setFooter({ text: 'DarkLock • Report Only mode' })
                            .setTimestamp();

                        await owner.send({ embeds: [summary] }).catch(() => {});
                    } catch (error) {
                        this.logger.error('Error during initial security scan:', error);
                    }
                }, 5000);

            } catch (error) {
                this.logger.error('Error in guildCreate handler:', error);
            }
        });

        // Member leave events
        this.client.on('guildMemberRemove', async (member) => {
            try {
                // Broadcast to console
                try {
                    this.broadcastConsole(member.guild.id, `[LEAVE] ${member.user.username} (${member.id}) left ${member.guild.name}`);
                } catch (_) {}

                if (this.database) {
                    await this.database.logEvent({
                        type: 'member_leave',
                        guildId: member.guild.id,
                        userId: member.id,
                        timestamp: Date.now()
                    });
                }

                // NEW: Analytics tracking
                if (this.analyticsManager) {
                    await this.analyticsManager.trackMemberLeave(member);
                }

                if (this.inviteTracker) {
                    await this.inviteTracker.handleMemberLeave(member).catch(err => {
                        this.logger.debug('Invite leave tracking error:', err.message);
                    });
                }

                // Log leave to Discord log channel
                if (this.discordLogger) await this.discordLogger.logMemberLeave(member).catch(() => {});

                // Goodbye message
                if (this.database) {
                    const config = await this.database.getGuildConfig(member.guild.id).catch(() => ({}));
                    if (config?.goodbye_enabled && (config.goodbye_channel_id || config.goodbye_channel)) {
                        try {
                            const channelId = config.goodbye_channel_id || config.goodbye_channel;
                            let ch = member.guild.channels.cache.get(channelId);
                            if (!ch) {
                                try { ch = await member.guild.channels.fetch(channelId); } catch (_) {}
                            }
                            if (ch && ch.permissionsFor(member.guild.members.me)?.has('SendMessages')) {
                                const msg = this.formatWelcomeMessage(
                                    config.goodbye_message || 'Goodbye **{username}**! We will miss you. 👋',
                                    member
                                );
                                await ch.send(msg);
                                this.logger.info(`👋 Sent goodbye message for ${member.user.username} in ${member.guild.name}`);
                            }
                        } catch (err) {
                            this.logger.warn('Error sending goodbye message:', err.message);
                        }
                    }
                }

                if (this.forensicsManager) {
                    await this.forensicsManager.logAuditEvent({
                        guildId: member.guild.id,
                        eventType: 'member_leave',
                        eventCategory: 'member',
                        executor: { id: member.id, tag: member.user.username },
                        target: { id: member.id, name: member.user.username, type: 'user' },
                        canReplay: false
                    });
                }
            } catch (error) {
                this.logger.error('Error in member leave handler:', error);
            }
        });

        // Member update events (role conflict resolution + timeout notifications)
        this.client.on('guildMemberUpdate', async (oldMember, newMember) => {
            try {
                if (this.discordLogger) await this.discordLogger.logMemberUpdate(oldMember, newMember).catch(() => {});

                // 1) Auto-resolve role conflicts (verified + unverified)
                const cfg = await this.database.getGuildConfig(newMember.guild.id).catch(() => null);
                if (cfg?.verified_role_id && cfg?.unverified_role_id) {
                    if (newMember.roles.cache.has(cfg.verified_role_id) && newMember.roles.cache.has(cfg.unverified_role_id)) {
                        await newMember.roles.remove(cfg.unverified_role_id).catch(() => {});
                        this.logger?.info && this.logger.info(`[RoleConflict] Removed Unverified from ${newMember.user.username} (has Verified)`);
                    }
                }

                // 2) Timeout notifications
                const { EmbedBuilder, AuditLogEvent } = require('discord.js');

                // Check if timeout status changed
                const wasTimedOut = oldMember.communicationDisabledUntil;
                const isTimedOut = newMember.communicationDisabledUntil;

                // User was just timed out
                if (!wasTimedOut && isTimedOut) {
                    this.logger.info(`🔇 Timeout detected: ${newMember.user.username} in ${newMember.guild.name}`);

                    // Multi-server moderation: propagate timeout across the network.
                    // The manager's loop guard prevents re-propagating our own timeouts.
                    if (this.multiServerModeration) {
                        const durationMs = new Date(isTimedOut).getTime() - Date.now();
                        this.multiServerModeration.propagateAction({
                            originGuildId: newMember.guild.id,
                            actionType: 'timeout',
                            targetUserId: newMember.id,
                            targetUserTag: newMember.user?.tag || null,
                            moderatorId: 'unknown',
                            reason: 'Synced timeout',
                            durationMs: durationMs > 0 ? durationMs : null
                        }).catch(() => {});
                    }

                    const timeoutUntil = new Date(isTimedOut);
                    const duration = Math.round((timeoutUntil - Date.now()) / 1000 / 60); // minutes
                    const audit = this.discordLogger
                        ? await this.discordLogger._executor(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id).catch(() => null)
                        : null;

                    // Legacy fallback only. The central DiscordLogger already handled this
                    // gateway update above and owns category toggles/channel routing.
                    if (!this.discordLogger) {
                    // Get guild config
                    const config = await this.database.getGuildConfig(newMember.guild.id);

                    // Find log channel
                    let logChannel = null;
                    if (config && config.log_channel_id) {
                        logChannel = newMember.guild.channels.cache.get(config.log_channel_id);
                    }

                    if (!logChannel) {
                        logChannel = newMember.guild.channels.cache.find(c =>
                            c.name.toLowerCase().includes('log') ||
                            c.name.toLowerCase().includes('mod') ||
                            c.name.toLowerCase().includes('security')
                        );
                    }

                    if (logChannel && logChannel.isTextBased()) {
                        const timeoutEmbed = new EmbedBuilder()
                            .setTitle('🔇 Member Timed Out')
                            .setDescription(`**${newMember.user.username}** has been timed out`)
                            .addFields(
                                { name: '👤 User', value: `${newMember.user.username}\n<@${newMember.user.id}>\n\`${newMember.user.id}\``, inline: true },
                                { name: 'Actor', value: audit?.user ? `${audit.user.username}\n<@${audit.user.id}>\n\`${audit.user.id}\`` : '*Not resolved from audit log*', inline: true },
                                { name: '⏰ Duration', value: `${duration} minutes`, inline: true },
                                { name: '🕐 Until', value: `<t:${Math.floor(timeoutUntil.getTime() / 1000)}:F>`, inline: true }
                            )
                            .setThumbnail(newMember.user.displayAvatarURL({ dynamic: true }))
                            .setColor('#ffa502')
                            .setTimestamp();

                        try {
                            await logChannel.send({ embeds: [timeoutEmbed] });
                            this.logger.info(`✅ Timeout notification sent to #${logChannel.name}`);
                        } catch (error) {
                            this.logger.error('Failed to send timeout notification:', error);
                        }
                    }

                    }

                    // Send to dashboard via WebSocket
                    if (this.dashboard && this.dashboard.wss) {
                        this.dashboard.broadcastToGuild(newMember.guild.id, {
                            type: 'timeout_alert',
                            data: {
                                type: 'TIMEOUT',
                                userId: newMember.user.id,
                                userTag: newMember.user.username,
                                userAvatar: newMember.user.displayAvatarURL({ dynamic: true }),
                                guildId: newMember.guild.id,
                                guildName: newMember.guild.name,
                                duration: duration,
                                until: timeoutUntil.toISOString(),
                                timestamp: new Date().toISOString(),
                                severity: 'MEDIUM'
                            }
                        });
                        this.logger.info('✅ Timeout notification sent to dashboard');
                    }

                    // Log to new Logger system
                    try {
                        await this.logger.logSecurityEvent({
                            eventType: 'TIMEOUT',
                            guildId: newMember.guild.id,
                            channelId: null,
                            moderatorId: audit?.user?.id || null,
                            moderatorTag: audit?.user?.tag || audit?.user?.username || null,
                            targetId: newMember.user.id,
                            targetTag: newMember.user.username,
                            reason: audit?.reason || `Timed out for ${duration} minutes`,
                            details: {
                                duration: duration,
                                until: timeoutUntil.toISOString()
                            }
                        });
                        this.logger.info('✅ Timeout logged to database');
                    } catch (error) {
                        this.logger.error('Failed to log timeout to database:', error);
                    }
                }

                // User timeout was removed
                if (wasTimedOut && !isTimedOut) {
                    this.logger.info(`✅ Timeout removed: ${newMember.user.username} in ${newMember.guild.name}`);
                }

            } catch (error) {
                this.logger.error('Error handling member update:', error);
            }
        });

        this.client.on('userUpdate', async (oldUser, newUser) => {
            try {
                if (this.discordLogger) await this.discordLogger.logUserUpdate(oldUser, newUser).catch(() => {});
            } catch (error) {
                this.logger.debug('Error in userUpdate logger:', error.message);
            }
        });

        // Error handling
        this.client.on('error', (error) => {
            this.logger.error('Discord client error:', error);
        });

        this.client.on('warn', (warning) => {
            this.logger.warn('Discord client warning:', warning);
        });

        // NEW: Voice state tracking for analytics
        this.client.on('voiceStateUpdate', async (oldState, newState) => {
            try {
                if (this.analyticsManager) {
                    await this.analyticsManager.trackVoiceActivity(oldState, newState);
                }
                if (this.discordLogger) await this.discordLogger.logVoiceState(oldState, newState).catch(() => {});
            } catch (error) {
                this.logger.error('Error in voice state handler:', error);
            }
        });

        // Reaction tracking for analytics + emoji reaction roles
        this.client.on('messageReactionAdd', async (reaction, user) => {
            try {
                if (this.analyticsManager && !user.bot) {
                    await this.analyticsManager.trackReaction(reaction, user);
                }
                if (!user.bot) {
                    const reactionRoleHandler = require('./events/messageReactionAdd');
                    await reactionRoleHandler.execute(reaction, user);
                }
            } catch (error) {
                this.logger.error('Error in reaction handler:', error);
            }
        });

        // Emoji reaction role removal
        this.client.on('messageReactionRemove', async (reaction, user) => {
            try {
                if (!user.bot) {
                    const reactionRoleRemoveHandler = require('./events/messageReactionRemove');
                    await reactionRoleRemoveHandler.execute(reaction, user);
                }
            } catch (error) {
                this.logger.error('Error in reaction remove handler:', error);
            }
        });

        // Anti-Nuke Event Handlers
        this.client.on('roleCreate', async (role) => {
            try {
                await this.handleRoleCreate(role);
                if (this.discordLogger && role.guild) await this.discordLogger.logRoleEvent(role, 'create').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling roleCreate:', error);
            }
        });

        this.client.on('roleDelete', async (role) => {
            try {
                await this.handleRoleDelete(role);
                if (this.discordLogger && role.guild) await this.discordLogger.logRoleEvent(role, 'delete').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling roleDelete:', error);
            }
        });

        this.client.on('channelCreate', async (channel) => {
            try {
                await this.handleChannelCreate(channel);
                if (this.discordLogger && channel.guild) await this.discordLogger.logChannelEvent(channel, 'create').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling channelCreate:', error);
            }
        });

        this.client.on('channelDelete', async (channel) => {
            try {
                await this.handleChannelDelete(channel);
                if (this.discordLogger && channel.guild) await this.discordLogger.logChannelEvent(channel, 'delete').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling channelDelete:', error);
            }
        });

        this.client.on('guildBanAdd', async (ban) => {
            try {
                await this.handleBanAdd(ban);
                if (this.discordLogger) await this.discordLogger.logBanEvent(ban, 'ban').catch(() => {});

                // Multi-server moderation: propagate the ban across the network.
                // The manager's loop guard + reason-prefix check prevent echo loops.
                if (this.multiServerModeration && ban?.guild?.id && ban?.user?.id) {
                    this.multiServerModeration.propagateAction({
                        originGuildId: ban.guild.id,
                        actionType: 'ban',
                        targetUserId: ban.user.id,
                        targetUserTag: ban.user?.tag || null,
                        moderatorId: 'unknown',
                        reason: ban.reason || null
                    }).catch(() => {});
                }
            } catch (error) {
                this.logger.error('Error handling guildBanAdd:', error);
            }
        });

        this.client.on('guildBanRemove', async (ban) => {
            try {
                if (this.discordLogger) await this.discordLogger.logBanEvent(ban, 'unban').catch(() => {});

                // Multi-server moderation: propagate the unban across the network
                // to servers that opted into unban sync. Loop-guarded like bans.
                if (this.multiServerModeration && ban?.guild?.id && ban?.user?.id) {
                    this.multiServerModeration.propagateAction({
                        originGuildId: ban.guild.id,
                        actionType: 'unban',
                        targetUserId: ban.user.id,
                        targetUserTag: ban.user?.tag || null,
                        moderatorId: 'unknown',
                        reason: ban.reason || null
                    }).catch(() => {});
                }
            } catch (error) {
                this.logger.error('Error handling guildBanRemove:', error);
            }
        });

        this.client.on('webhookUpdate', async (channel) => {
            try {
                await this.handleWebhookUpdate(channel);
                if (this.discordLogger && channel.guild) await this.discordLogger.logWebhookUpdate(channel).catch(() => {});
            } catch (error) {
                this.logger.error('Error handling webhookUpdate:', error);
            }
        });

        this.client.on('inviteCreate', async (invite) => {
            if (this.inviteTracker && invite.guild) {
                await this.inviteTracker.cacheGuildInvites(invite.guild).catch(err => {
                    this.logger.debug('Invite create cache refresh failed:', err.message);
                });
            }
            if (this.discordLogger && invite.guild) await this.discordLogger.logInviteEvent(invite, 'create').catch(() => {});
        });

        this.client.on('inviteDelete', async (invite) => {
            if (this.inviteTracker && invite.guild) {
                await this.inviteTracker.cacheGuildInvites(invite.guild).catch(err => {
                    this.logger.debug('Invite delete cache refresh failed:', err.message);
                });
            }
            if (this.discordLogger && invite.guild) await this.discordLogger.logInviteEvent(invite, 'delete').catch(() => {});
        });

        // Role Update (permission escalation detection)
        this.client.on('roleUpdate', async (oldRole, newRole) => {
            try {
                await this.handleRoleUpdate(oldRole, newRole);
                if (this.discordLogger && newRole.guild) await this.discordLogger.logRoleEvent(newRole, 'update', oldRole).catch(() => {});
            } catch (error) {
                this.logger.error('Error handling roleUpdate:', error);
            }
        });

        // Channel Update (snapshot maintenance)
        this.client.on('channelUpdate', async (oldChannel, newChannel) => {
            try {
                await this.handleChannelUpdate(oldChannel, newChannel);
                if (this.discordLogger && newChannel.guild) await this.discordLogger.logChannelEvent(newChannel, 'update', oldChannel).catch(() => {});
            } catch (error) {
                this.logger.error('Error handling channelUpdate:', error);
            }
        });

        this.client.on('guildUpdate', async (oldGuild, newGuild) => {
            try {
                if (this.discordLogger) await this.discordLogger.logGuildUpdate(oldGuild, newGuild).catch(() => {});
            } catch (error) {
                this.logger.error('Error handling guildUpdate:', error);
            }
        });

        this.client.on('threadCreate', async (thread) => {
            try {
                if (this.discordLogger && thread.guild) await this.discordLogger.logThreadEvent(thread, 'create').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling threadCreate:', error);
            }
        });

        this.client.on('threadUpdate', async (oldThread, newThread) => {
            try {
                if (this.discordLogger && newThread.guild) await this.discordLogger.logThreadEvent(newThread, 'update', oldThread).catch(() => {});
            } catch (error) {
                this.logger.error('Error handling threadUpdate:', error);
            }
        });

        this.client.on('threadDelete', async (thread) => {
            try {
                if (this.discordLogger && thread.guild) await this.discordLogger.logThreadEvent(thread, 'delete').catch(() => {});
            } catch (error) {
                this.logger.error('Error handling threadDelete:', error);
            }
        });

        this.client.on('emojiCreate', async (emoji) => {
            if (this.discordLogger && emoji.guild) await this.discordLogger.logEmojiEvent(emoji, 'create', 'emoji').catch(() => {});
        });
        this.client.on('emojiUpdate', async (oldEmoji, newEmoji) => {
            if (this.discordLogger && newEmoji.guild) await this.discordLogger.logEmojiEvent(newEmoji, 'update', 'emoji', oldEmoji).catch(() => {});
        });
        this.client.on('emojiDelete', async (emoji) => {
            if (this.discordLogger && emoji.guild) await this.discordLogger.logEmojiEvent(emoji, 'delete', 'emoji').catch(() => {});
        });
        this.client.on('stickerCreate', async (sticker) => {
            if (this.discordLogger && sticker.guild) await this.discordLogger.logEmojiEvent(sticker, 'create', 'sticker').catch(() => {});
        });
        this.client.on('stickerUpdate', async (oldSticker, newSticker) => {
            if (this.discordLogger && newSticker.guild) await this.discordLogger.logEmojiEvent(newSticker, 'update', 'sticker', oldSticker).catch(() => {});
        });
        this.client.on('stickerDelete', async (sticker) => {
            if (this.discordLogger && sticker.guild) await this.discordLogger.logEmojiEvent(sticker, 'delete', 'sticker').catch(() => {});
        });

        this.client.on('autoModerationRuleCreate', async (rule) => {
            if (this.discordLogger && rule.guild) await this.discordLogger.logAutoModerationRule(rule, 'create').catch(() => {});
        });
        this.client.on('autoModerationRuleUpdate', async (oldRule, newRule) => {
            if (this.discordLogger && newRule.guild) await this.discordLogger.logAutoModerationRule(newRule, 'update', oldRule).catch(() => {});
        });
        this.client.on('autoModerationRuleDelete', async (rule) => {
            if (this.discordLogger && rule.guild) await this.discordLogger.logAutoModerationRule(rule, 'delete').catch(() => {});
        });
        this.client.on('autoModerationActionExecution', async (execution) => {
            if (this.discordLogger) await this.discordLogger.logAutoModerationAction(execution).catch(() => {});
        });

        // Bot addition detection
        this.client.on('guildMemberAdd', async (member) => {
            try {
                if (member.user.bot) {
                    await this.handleBotAdd(member);
                }
            } catch (error) {
                this.logger.error('Error handling guildMemberAdd (antinuke):', error);
            }
        });

        // Kick detection
        this.client.on('guildMemberRemove', async (member) => {
            try {
                await this.handleMemberRemove(member);
            } catch (error) {
                this.logger.error('Error handling guildMemberRemove (antinuke):', error);
            }
        });

        process.on('unhandledRejection', (error) => {
            try {
                this.logger.error('Unhandled promise rejection:', error);
            } catch {
                console.error('Unhandled Promise Rejection:', error);
            }
        });
    }

    /**
     * Runtime feature block check for interactions.
     * Prefers a command-declared `feature` property, falls back to a small name->feature map.
     */
    async isFeatureBlocked(interaction) {
        try {
            if (!interaction || !interaction.guild) return false;

            const commandName = interaction.commandName || (interaction?.customId || '').split('_')[1] || null;
            const command = commandName ? this.commands.get(commandName) : null;

            // If command explicitly declares a feature, use that as authoritative
            if (command && command.feature) {
                const enabled = await this.isFeatureEnabledForGuild(interaction.guild.id, command.feature);
                return !enabled;
            }

            // Fallback small map of command name -> feature flag
            // NOTE: Only map commands that TRULY should be disabled when feature is off.
            // Do NOT gate setup/config commands — they need to work to enable the feature!
            // Do NOT gate core moderation commands (ban, kick, etc.) — they should always work.
            const fallbackMap = {
                ai: 'ai',
                verify: 'verification'
            };

            const feature = commandName ? (fallbackMap[commandName] || null) : null;
            if (feature) {
                const enabled = await this.isFeatureEnabledForGuild(interaction.guild.id, feature);
                return !enabled;
            }

            return false;
        } catch (e) {
            this.logger?.warn('isFeatureBlocked check failed:', e.message || e);
            return false;
        }
    }

    async handleButtonInteraction(interaction) {
        const { customId } = interaction;

        try {
            // Early catch for verification buttons if event handler did not consume
            if (customId.startsWith('verify_user_')) {
                return interaction.reply({
                    content: 'This legacy verification button has expired. Use the current verification panel.',
                    flags: MessageFlags.Ephemeral
                });
            }
            switch (customId) {
                case 'refresh_status':
                    // Refresh security status
                    const statusCommand = this.commands.get('status');
                    if (statusCommand) {
                        await statusCommand.execute(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Security status is temporarily unavailable. Run `/status` again shortly.',
                            flags: MessageFlags.Ephemeral
                        }, 'refresh_status_unavailable');
                    }
                    break;

                case 'setup_guide':
                    const setupEmbed = new EmbedBuilder()
                        .setTitle('DarkLock Setup Guide')
                        .setDescription('Follow these steps to secure your server:')
                        .addFields(
                            { name: '1. Start setup', value: 'Run `/setup start` for the guided configuration.', inline: false },
                            { name: '2. Configure logging', value: 'Run `/setup logging` and select a channel DarkLock can send to.', inline: false },
                            { name: '3. Review protection', value: 'Use `/security audit summary` to review supported protections and permission readiness.', inline: false },
                            { name: '4. Check status', value: 'Run `/status` to check the bot connection and Discord permissions.', inline: false },
                            { name: '5. Continue in the dashboard', value: 'Use the DarkLock dashboard for detailed, guild-scoped settings.', inline: false }
                        )
                        .setColor('#00d4ff');

                    await interaction.reply({ embeds: [setupEmbed], flags: MessageFlags.Ephemeral });
                    break;

                case 'security_guide':
                    const securityEmbed = new EmbedBuilder()
                        .setTitle('Security Best Practices')
                        .setDescription('Improve your server security:')
                        .addFields(
                            { name: 'Require moderator 2FA', value: 'Use Discord server safety settings to require 2FA for moderation actions.', inline: false },
                            { name: 'Set a verification level', value: 'Choose a Discord verification level appropriate for your community.', inline: false },
                            { name: 'Limit powerful roles', value: 'Review Administrator, Manage Roles, Manage Channels, and Manage Webhooks access.', inline: false },
                            { name: 'Review security logs', value: 'Check correlated incident logs and investigate unexpected changes.', inline: false },
                            { name: 'Keep permissions current', value: 'Recheck DarkLock role hierarchy after changing staff or integration roles.', inline: false }
                        )
                        .setColor('#2ed573');

                    await interaction.reply({ embeds: [securityEmbed], flags: MessageFlags.Ephemeral });
                    break;

                case 'check_status':
                    const statusCmd = this.commands.get('status');
                    if (statusCmd) {
                        await statusCmd.execute(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Security status is temporarily unavailable. Run `/status` again shortly.',
                            flags: MessageFlags.Ephemeral
                        }, 'check_status_unavailable');
                    }
                    break;

                // Ticket system buttons
                case 'ticket_open':
                case 'ticket_create':
                    if (this.ticketSystem) {
                        await this.ticketSystem.handleCreateButton(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Ticket creation is temporarily unavailable. No ticket was created.',
                            flags: MessageFlags.Ephemeral
                        }, 'ticket_create_unavailable');
                    }
                    break;

                case 'ticket_create_open_modal':
                    if (this.ticketSystem && typeof this.ticketSystem.handleCreateContinue === 'function') {
                        await this.ticketSystem.handleCreateContinue(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Ticket creation is temporarily unavailable. No ticket was created.',
                            flags: MessageFlags.Ephemeral
                        }, 'ticket_modal_unavailable');
                    }
                    break;

                case 'ticket_claim':
                    if (this.ticketSystem) {
                        await this.ticketSystem.handleClaim(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Ticket claiming is temporarily unavailable. No changes were made.',
                            flags: MessageFlags.Ephemeral
                        }, 'ticket_claim_unavailable');
                    }
                    break;

                case 'ticket_close':
                    if (this.ticketSystem) {
                        await this.ticketSystem.handleClose(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'Ticket closing is temporarily unavailable. No changes were made.',
                            flags: MessageFlags.Ephemeral
                        }, 'ticket_close_unavailable');
                    }
                    break;

                // Spam action buttons
                default:
                    if (customId.startsWith('appeal_submit_')) {
                        if (!this.appealSystem) {
                            return interaction.reply({ content: '❌ Appeal system is not available.', flags: MessageFlags.Ephemeral });
                        }

                        const guildId = customId.replace('appeal_submit_', '');
                        const { allowed, reason } = await this.appealSystem.canSubmitAppeal(guildId, interaction.user.id);
                        if (!allowed) {
                            return interaction.reply({ content: `❌ ${reason}`, flags: MessageFlags.Ephemeral });
                        }

                        const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');

                        const modal = new ModalBuilder()
                            .setCustomId(`appeal_modal_${guildId}`)
                            .setTitle('Ban Appeal');

                        const reasonInput = new TextInputBuilder()
                            .setCustomId('appeal_reason')
                            .setLabel('Why should your ban be lifted?')
                            .setStyle(TextInputStyle.Paragraph)
                            .setPlaceholder('Explain why you believe you should be unbanned...')
                            .setRequired(true)
                            .setMaxLength(1000);

                        const additionalInput = new TextInputBuilder()
                            .setCustomId('additional_info')
                            .setLabel('Additional information (optional)')
                            .setStyle(TextInputStyle.Paragraph)
                            .setPlaceholder('Any extra context to support your appeal...')
                            .setRequired(false)
                            .setMaxLength(500);

                        modal.addComponents(
                            new ActionRowBuilder().addComponents(reasonInput),
                            new ActionRowBuilder().addComponents(additionalInput)
                        );

                        await interaction.showModal(modal);
                        return;
                    }

                    if (customId.startsWith('appeal_approve_') || customId.startsWith('appeal_deny_')) {
                        if (!this.appealSystem) {
                            return interaction.reply({ content: '❌ Appeal system is not available.', flags: MessageFlags.Ephemeral });
                        }

                        if (!interaction.member.permissions.has(PermissionFlagsBits.BanMembers)) {
                            return interaction.reply({ content: '❌ You need Ban Members permission.', flags: MessageFlags.Ephemeral });
                        }

                        const appealId = parseInt(customId.split('_').pop(), 10);
                        if (!Number.isFinite(appealId)) {
                            return interaction.reply({ content: '❌ Invalid appeal ID.', flags: MessageFlags.Ephemeral });
                        }

                        if (customId.startsWith('appeal_approve_')) {
                            const result = await this.appealSystem.approveAppeal(appealId, interaction.user.id);
                            if (result.success) {
                                await interaction.update({ content: `✅ Appeal #${appealId} approved by ${interaction.user.username}`, components: [] });
                            } else {
                                await interaction.reply({ content: `❌ ${result.error}`, flags: MessageFlags.Ephemeral });
                            }
                            return;
                        }

                        const result = await this.appealSystem.denyAppeal(appealId, interaction.user.id);
                        if (result.success) {
                            await interaction.update({ content: `❌ Appeal #${appealId} denied by ${interaction.user.username}`, components: [] });
                        } else {
                            await interaction.reply({ content: `❌ ${result.error}`, flags: MessageFlags.Ephemeral });
                        }
                        return;
                    }

                    if (customId.startsWith('appeal_info_')) {
                        const appealId = customId.replace('appeal_info_', '');
                        await interaction.reply({ content: `📝 Use /appeal view id:${appealId} to review full details.`, flags: MessageFlags.Ephemeral });
                        return;
                    }

                    // Check if it's a spam action button
                    if (customId.startsWith('spam_')) {
                        await this.handleSpamAction(interaction);
                    } else {
                        await this.safeInteractionResponse(interaction, {
                            content: 'This control is no longer active. Refresh the panel or run the command again.',
                            flags: MessageFlags.Ephemeral
                        }, 'inactive_button');
                    }
            }
        } catch (error) {
            this.logger.error('Error handling button interaction:', error);
            await this.safeInteractionResponse(interaction, {
                content: 'This action could not be completed. No changes were made.',
                flags: MessageFlags.Ephemeral
            }, `legacy_button_${customId}_error`);
        }
    }

    async handleSpamAction(interaction) {
        const { customId, member, guild } = interaction;
        const { PermissionsBitField } = require('discord.js');

        // Check if user has moderation permissions
        if (!member.permissions.has(PermissionsBitField.Flags.ModerateMembers)) {
            return interaction.reply({
                content: '❌ You need Moderate Members permission to use these actions.',
                flags: MessageFlags.Ephemeral
            });
        }

        // Parse the action and user ID from customId
        // Format: spam_action_userId
        const parts = customId.split('_');
        const action = parts[1]; // remove_timeout, warn, kick, ban
        const targetUserId = parts[parts.length - 1];

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            const targetMember = await guild.members.fetch(targetUserId).catch(() => null);

            if (!targetMember) {
                return interaction.editReply({
                    content: '❌ User not found. They may have left the server.'
                });
            }

            const targetUser = targetMember.user;

            switch (action) {
                case 'remove':
                    // Remove timeout (from spam_remove_timeout_userId)
                    if (targetMember.communicationDisabledUntil) {
                        await targetMember.timeout(null, `Timeout removed by ${member.user.username}`);

                        // Log the action
                        await this.database.run(`
                            INSERT INTO mod_actions
                            (guild_id, action_type, target_user_id, moderator_id, reason)
                            VALUES (?, ?, ?, ?, ?)
                        `, [
                            guild.id,
                            'TIMEOUT_REMOVED',
                            targetUserId,
                            member.id,
                            'Manual review: timeout removed after spam detection'
                        ]);

                        await interaction.editReply({
                            content: `✅ Removed timeout from ${targetUser.username}`
                        });
                    } else {
                        await interaction.editReply({
                            content: `ℹ️ ${targetUser.username} is not currently timed out.`
                        });
                    }
                    break;

                case 'warn':
                    // Add additional warning
                    const userRecord = await this.database.getUserRecord(guild.id, targetUserId);
                    const newWarningCount = (userRecord?.warning_count || 0) + 1;

                    await this.database.createOrUpdateUserRecord(guild.id, targetUserId, {
                        warning_count: newWarningCount,
                        trust_score: Math.max(0, (userRecord?.trust_score || 50) - 15)
                    });

                    await this.database.run(`
                        INSERT INTO mod_actions
                        (guild_id, action_type, target_user_id, moderator_id, reason)
                        VALUES (?, ?, ?, ?, ?)
                    `, [
                        guild.id,
                        'WARN',
                        targetUserId,
                        member.id,
                        'Additional warning after spam detection'
                    ]);

                    // Try to DM the user
                    try {
                        await targetUser.send({
                            embeds: [{
                                title: '⚠️ Additional Warning',
                                description: `You received an additional warning in **${guild.name}** from a moderator.`,
                                fields: [
                                    { name: 'Total Warnings', value: `${newWarningCount}`, inline: true },
                                    { name: 'Moderator', value: member.user.username, inline: true }
                                ],
                                color: 0xffa500,
                                timestamp: new Date().toISOString()
                            }]
                        });
                    } catch (e) {
                        // User has DMs disabled
                    }

                    await interaction.editReply({
                        content: `✅ Added warning to ${targetUser.username} (Total: ${newWarningCount})`
                    });
                    break;

                case 'kick':
                    if (!member.permissions.has(PermissionsBitField.Flags.KickMembers)) {
                        return interaction.editReply({
                            content: '❌ You need Kick Members permission to use this action.'
                        });
                    }

                    await targetMember.kick(`Kicked by ${member.user.username} after spam detection`);

                    await this.database.run(`
                        INSERT INTO mod_actions
                        (guild_id, action_type, target_user_id, moderator_id, reason)
                        VALUES (?, ?, ?, ?, ?)
                    `, [
                        guild.id,
                        'KICK',
                        targetUserId,
                        member.id,
                        'Kicked after spam detection review'
                    ]);

                    await interaction.editReply({
                        content: `✅ Kicked ${targetUser.username} from the server`
                    });
                    break;

                case 'ban':
                    if (!member.permissions.has(PermissionsBitField.Flags.BanMembers)) {
                        return interaction.editReply({
                            content: '❌ You need Ban Members permission to use this action.'
                        });
                    }

                    await guild.members.ban(targetUserId, {
                        reason: `Banned by ${member.user.username} after spam detection`,
                        deleteMessageSeconds: 86400 // Delete messages from last 24 hours
                    });

                    await this.database.run(`
                        INSERT INTO mod_actions
                        (guild_id, action_type, target_user_id, moderator_id, reason)
                        VALUES (?, ?, ?, ?, ?)
                    `, [
                        guild.id,
                        'BAN',
                        targetUserId,
                        member.id,
                        'Banned after spam detection review'
                    ]);

                    await interaction.editReply({
                        content: `✅ Banned ${targetUser.username} from the server`
                    });
                    break;

                default:
                    await interaction.editReply({
                        content: '❌ Unknown action.'
                    });
            }

            // Update the original message to show action was taken
            try {
                const originalEmbed = interaction.message.embeds[0];
                if (originalEmbed) {
                    const updatedEmbed = new EmbedBuilder(originalEmbed.data)
                        .setColor(0x00ff00)
                        .addFields({
                            name: '✅ Action Taken',
                            value: `${member.user.username} used: **${action.toUpperCase()}**`,
                            inline: false
                        });

                    await interaction.message.edit({
                        embeds: [updatedEmbed],
                        components: [] // Remove buttons after action
                    });
                }
            } catch (e) {
                // Failed to update original message
            }

        } catch (error) {
            this.logger.error('Error handling spam action:', error);
            await interaction.editReply({
                content: `❌ Failed to execute action: ${error.message}`
            });
        }
    }

    async registerSlashCommands() {
        try {
            this.logger.info('🔄 Refreshing application commands (global only, clearing guild overrides)...');
            const allCommands = Array.from(this.commands.values()).map(c => c.data.toJSON());

            const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

            // Register commands globally
            await rest.put(Routes.applicationCommands(this.client.user.id), { body: allCommands });
            this.logger.info(`✅ Registered ${allCommands.length} global commands`);

            // Clear any guild-specific command sets to avoid duplicates in clients
            for (const guild of this.client.guilds.cache.values()) {
                try {
                    await rest.put(
                        Routes.applicationGuildCommands(this.client.user.id, guild.id),
                        { body: [] }
                    );
                    this.logger.info(`🧹 Cleared guild command overrides for ${guild.id}`);
                } catch (gErr) {
                    this.logger.warn(`⚠️ Failed to clear guild commands for ${guild.id}: ${gErr.message}`);
                }
            }
        } catch (error) {
            this.logger.error('❌ Failed to register slash commands:', error);
        }
    }

    async start() {
        await this.initialize();

        // Make bot and database accessible from client for command handlers
        this.client.bot = this;
        this.client.database = this.database;

        // Prevent attempting Discord login with an obviously invalid token when validation was skipped.
        const token = process.env.DISCORD_TOKEN;
        const tokenLooksValid = token && token.length >= 50 && !token.includes('your_') && !token.includes('paste_');
        const skipValidationFlag = process.env.NODE_ENV !== 'production' &&
            (process.env.SKIP_ENV_VALIDATION === '1' || process.env.SKIP_ENV_VALIDATION === 'true');

        if (!tokenLooksValid) {
            if (skipValidationFlag) {
                this.logger.warn('⚠️ DISCORD_TOKEN appears invalid but SKIP_ENV_VALIDATION is set — skipping Discord login. Web/dashboard features may still start.');
                return;
            } else {
                this.logger.error('❌ DISCORD_TOKEN appears to be invalid. Aborting login.');
                throw new Error('Invalid DISCORD_TOKEN');
            }
        }

        try {
            console.log('🔐 Attempting Discord login...');
            await this.client.login(process.env.DISCORD_TOKEN);
            console.log('✅ Discord login successful');

            // Start tamper protection system
            console.log('🔒 Initializing tamper protection...');
            await tamperProtection.initialize();
            await tamperProtection.start();
            antiTamperGuard.attach(tamperProtection);
            console.log('✅ Tamper protection active - monitoring critical files');
        } catch (e) {
            console.error('❌ Discord login failed:', e?.message || e);
            if (process.env.NODE_ENV === 'production') throw e;
        }
    }

    // Feature gating utilities
    async isFeatureBlocked(interaction) {
        const guild = interaction.guild;
        if (!guild) return false;
        const cfg = await this.database.getGuildConfig(guild.id);
        const name = interaction.commandName;
        // If the command object declares a feature, prefer that authoritative flag
        try {
            const cmdObj = this.commands.get(name);
            if (cmdObj && cmdObj.feature) {
                const enabled = await this.isFeatureEnabledForGuild(guild.id, cmdObj.feature);
                return !enabled;
            }
        } catch (e) {
            this.logger?.warn('Error checking command-level feature flag:', e.message || e);
        }
        const featureMap = {
            // Only gate commands that are truly feature-specific and should not work without the feature
            // Do NOT gate setup/config commands or core moderation commands
            ai: ['ai', 'askai', 'ai_security_help'],
            autorole: ['autorole']
        };
        const isDisabled = (flag) => {
            if (flag === 'welcome') return !cfg.welcome_enabled;
            if (flag === 'verification') return !cfg.verification_enabled;
            if (flag === 'tickets') return !cfg.tickets_enabled;
            if (flag === 'ai') return !cfg.ai_enabled;
            if (flag === 'antinuke') return !cfg.antinuke_enabled;
            if (flag === 'antispam') return !cfg.anti_spam_enabled;
            if (flag === 'antiraid') return !cfg.anti_raid_enabled;
            if (flag === 'antiphishing') return !cfg.anti_phishing_enabled;
            if (flag === 'automod') return !cfg.auto_mod_enabled;
            if (flag === 'autorole') return !cfg.autorole_enabled;
            return false;
        };
        for (const [flag, cmds] of Object.entries(featureMap)) {
            if (cmds.includes(name)) return isDisabled(flag);
        }
        return false;
    }

    async isFeatureEnabledForGuild(guildId, feature) {
        if (!this.database) return false; // Fail-closed when DB unavailable
        const cfg = await getRuntimeGuildConfig(this, guildId);
        if (!cfg) return false;
        const featureMap = {
            ai: 'ai_enabled',
            tickets: 'tickets_enabled',
            welcome: 'welcome_enabled',
            verification: 'verification_enabled',
            antinuke: 'antinuke_enabled',
            antispam: 'anti_spam_enabled',
            antiraid: 'anti_raid_enabled',
            antiphishing: 'anti_phishing_enabled',
            automod: 'auto_mod_enabled',
            autorole: 'autorole_enabled',
            links: 'anti_links_enabled',
            xp: 'xp_enabled'
        };
        const key = featureMap[feature];
        if (!key) return false; // Unknown feature = disabled
        return !!cfg[key];
    }

    isSubscriptionActive(record) {
        if (!record) return false;
        const status = String(record.status || '').toLowerCase();
        if (!['active', 'trialing'].includes(status)) return false;
        if (record.current_period_end && record.current_period_end <= Math.floor(Date.now() / 1000)) {
            return false;
        }
        return true;
    }

    async getGuildPlan(guildId) {
        const { getEntitlementService } = require('./services/entitlements');
        const entitlement = await getEntitlementService(this).getGuildEntitlement(guildId);
        return {
            guild_id: guildId,
            plan: entitlement.tier,
            effectivePlan: entitlement.tier,
            status: entitlement.state === 'unavailable'
                ? 'unavailable'
                : (entitlement.allowed ? 'active' : 'inactive'),
            current_period_end: entitlement.expiresAt,
            stripe_customer_id: null,
            stripe_subscription_id: null,
            is_active: entitlement.state === 'current' && entitlement.allowed,
            entitlement_state: entitlement.state,
            entitlement_source: entitlement.source,
            entitlement_reason: entitlement.reason
        };
    }

    async hasProFeatures(guildId) {
        const plan = await this.getGuildPlan(guildId);
        return Boolean(plan?.is_active && ['pro', 'enterprise'].includes(plan.effectivePlan || plan.plan));
    }

    async hasEnterpriseFeatures(guildId) {
        const plan = await this.getGuildPlan(guildId);
        return Boolean(plan?.is_active && (plan.effectivePlan || plan.plan) === 'enterprise');
    }

    async hasUserEnterpriseSubscription(userId) {
        if (!userId) return false;
        const { getEntitlementService } = require('./services/entitlements');
        const result = await getEntitlementService(this).userHasTier(userId, 'enterprise');
        return result.allowed;
    }

    /**
     * Resolve the plan tier required to run a command (or its current subcommand).
     * Lookup order: subcommand map → command.requiredPlan → planRequirements → command.premium.
     * @returns {'pro'|'enterprise'|null}
     */
    getRequiredPlanForCommand(interaction, command) {
        const cmdName = command?.data?.name || interaction.commandName;
        let group = null;
        let sub = null;
        try { group = interaction.options.getSubcommandGroup(false); } catch (_) { /* not a group command */ }
        try { sub = interaction.options.getSubcommand(false); } catch (_) { /* no subcommand */ }

        const subMap = this.subcommandPlanRequirements?.[cmdName];
        if (subMap) {
            if (group && sub && subMap[`${group}.${sub}`]) return subMap[`${group}.${sub}`];
            if (group && subMap[`${group}.*`]) return subMap[`${group}.*`];
            if (sub && subMap[sub]) return subMap[sub];
            if (subMap['*']) return subMap['*'];
        }

        if (command?.requiredPlan) return String(command.requiredPlan).toLowerCase();
        if (this.planRequirements?.[cmdName]) return this.planRequirements[cmdName];
        if (command?.premium) return command.premium === true ? 'pro' : String(command.premium).toLowerCase();
        return null;
    }

    /**
     * Central feature-gate for slash commands. Returns { allowed, message }.
     * Free commands always pass. Paid commands are blocked by the SERVER's plan,
     * with exact upgrade messaging that names the server.
     *
     * ENFORCEMENT IS ON BY DEFAULT. Set DARKLOCK_ALL_FEATURES_FREE=true only
     * for a deliberate free-for-everyone promo window (instant revert switch).
     */
    async checkCommandPlanAccess(interaction, command) {
        const required = this.getRequiredPlanForCommand(interaction, command);

        // Feature rollout gate applies even to free-tier commands that declare a rolloutKey.
        const rolloutKey = command?.rolloutKey || null;

        if ((!required || required === 'free') && !rolloutKey) return { allowed: true };

        // Escape hatch: explicitly open all paid features (promo / rollback).
        const allFeaturesFree = String(process.env.DARKLOCK_ALL_FEATURES_FREE || 'false').toLowerCase() === 'true';
        if (allFeaturesFree && required && required !== 'free') {
            return { allowed: true, required, tier: 'free-temporary-open' };
        }

        const { getEntitlementService } = require('./services/entitlements');
        const entitlements = getEntitlementService(this);

        const entitlement = await entitlements.getGuildEntitlement(interaction.guild.id);
        let tier = entitlement?.tier || 'free';

        if (entitlement?.state === 'unavailable') {
            this.logger?.warn?.(
                `[Plan gate] Entitlement lookup unavailable for guild ${interaction.guild.id}`
            );
            return {
                allowed: false,
                required,
                tier,
                unavailable: true,
                message: '⚠️ DarkLock could not verify this server\'s plan right now. No paid action was run. Please try again shortly.'
            };
        }

        const rank = { free: 0, pro: 1, enterprise: 2 };
        let tierSatisfied = !required || required === 'free' || (rank[tier] || 0) >= (rank[required] || 0);

        // Enterprise purchased by the invoking user also counts — but only in
        // servers they genuinely manage (owner / Administrator / ManageGuild).
        if (!tierSatisfied) {
            const invokingUserId = interaction?.user?.id;
            if (invokingUserId) {
                const userHasEnterprise = await this.hasUserEnterpriseSubscription(invokingUserId);
                if (userHasEnterprise) {
                    const manages = await entitlements.userManagesGuild(interaction.guild.id, invokingUserId).catch(() => false);
                    if (manages) {
                        tier = 'enterprise';
                        tierSatisfied = true;
                    }
                }
            }
        }

        if (!tierSatisfied) {
            const serverName = interaction.guild?.name || 'this server';
            const upgradeUrl = 'https://admin.darklock.net/payment.html';
            const reasonNote = entitlement?.source === 'expired'
                ? `\n⚠️ ${entitlement.reason}`
                : '';
            const message = required === 'enterprise'
                ? `🔒 This command requires **DarkLock Enterprise**.${reasonNote}\nUpgrade at ${upgradeUrl}?plan=enterprise`
                : `🔒 This command requires **DarkLock Pro** for this server (**${serverName}**).${reasonNote}\nUpgrade at ${upgradeUrl}?plan=pro`;
            return { allowed: false, message, required, tier };
        }

        // Tiered feature rollout: a command can declare rolloutKey to follow the
        // Enterprise -> Pro -> Free release schedule managed in the admin panel.
        if (rolloutKey) {
            try {
                const rollout = await entitlements.checkGuildFeature(interaction.guild.id, rolloutKey);
                if (!rollout.available) {
                    if (rollout.state === 'unavailable') {
                        return {
                            allowed: false,
                            required,
                            tier,
                            unavailable: true,
                            message: '⚠️ DarkLock could not verify this feature rollout right now. Please try again shortly.'
                        };
                    }
                    const when = rollout.availableAt
                        ? ` It unlocks for your plan on <t:${rollout.availableAt}:D>.`
                        : '';
                    return {
                        allowed: false,
                        required,
                        tier,
                        message: `🚧 **${command?.data?.name || interaction.commandName}** is rolling out gradually. ${rollout.reason}.${when}`
                    };
                }
            } catch (e) {
                this.logger?.warn?.('Rollout gate check failed:', e.message || e);
                return {
                    allowed: false,
                    required,
                    tier,
                    unavailable: true,
                    message: '⚠️ DarkLock could not verify this feature rollout right now. Please try again shortly.'
                };
            }
        }

        return { allowed: true, required, tier };
    }

    async applySubscriptionUpdate({ guildId, userId = null, plan = 'free', status = 'inactive', currentPeriodEnd = undefined, stripeCustomerId = null, stripeSubscriptionId = null, sourceType = 'stripe' }) {
        if (!guildId) {
            this.logger?.warn('Subscription update received without guildId');
            return null;
        }

        const allowedPlans = new Set(['free', 'pro', 'enterprise']);
        const allowedStatuses = new Set(['active', 'trialing', 'inactive', 'past_due', 'canceled', 'unpaid']);

        const normalizedPlan = allowedPlans.has(plan) ? plan : 'free';
        const normalizedStatus = allowedStatuses.has(status) ? status : 'inactive';

        const previous = await this.database.getGuildSubscription(guildId);
        const updatePayload = {
            plan: normalizedPlan,
            status: normalizedStatus,
            stripe_customer_id: stripeCustomerId,
            stripe_subscription_id: stripeSubscriptionId,
            source_type: sourceType,
            source_id: stripeSubscriptionId,
            source_user_id: userId
        };

        if (currentPeriodEnd !== undefined) {
            updatePayload.current_period_end = currentPeriodEnd;
        }

        const updated = await this.database.setGuildSubscription(guildId, updatePayload);

        await this.handleSubscriptionNotifications(updated, previous, userId);
        return updated;
    }

    async handleSubscriptionNotifications(updated, previous, userId = null) {
        try {
            const wasActive = this.isSubscriptionActive(previous);
            const isActive = this.isSubscriptionActive(updated);
            const statusChanged = (previous?.status || 'inactive') !== (updated?.status || 'inactive');
            const planChanged = (previous?.plan || 'free') !== (updated?.plan || 'free');

            if (isActive && (!wasActive || statusChanged || planChanged)) {
                await this.notifyGuildOwnerPlan(updated.guild_id, updated.plan, 'active');
                return;
            }

            const becameInactive = wasActive && !isActive;
            const movedToPastDue = ['past_due', 'canceled'].includes(updated?.status) && statusChanged;
            if (becameInactive || movedToPastDue) {
                await this.notifyGuildOwnerPlan(updated.guild_id, previous?.plan || updated.plan, 'expired', updated.status);
            }
        } catch (error) {
            this.logger?.warn('Subscription notification error:', error.message || error);
        }
    }

    async notifyGuildOwnerPlan(guildId, plan, type, status = null) {
        try {
            const guild = await this.client.guilds.fetch(guildId);
            const owner = await guild.fetchOwner();

            if (!owner) return;

            if (type === 'active') {
                const planLabel = plan === 'enterprise' ? 'Enterprise Plan' : 'Pro Plan';
                await owner.send(`Your server is now on the **${planLabel}**. Premium features are unlocked and active.`);
            } else {
                const planLabel = plan === 'enterprise' ? 'Enterprise' : 'Pro';
                await owner.send(`⚠️ Your ${planLabel} plan has expired or a payment failed. Status: ${status || 'inactive'}. Premium features are paused until billing is updated.`);
            }
        } catch (error) {
            this.logger?.warn('Failed to send subscription notification:', error.message || error);
        }
    }

    async shutdown() {
        this.logger.info('🔄 Shutting down bot...');

        this.globalAnnouncementService?.stop?.();

        // Stop log rotation timer
        if (this.logRotation) {
            this.logRotation.stop();
        }

        if (this.dashboard && this.dashboard.server) {
            try {
                this.dashboard.server.close(() => {
                    this.logger.info('Dashboard shutdown complete');
                });
            } catch (error) {
                this.logger.warn('Dashboard shutdown error:', error.message);
            }
        }

        if (this.database) {
            await this.database.close();
        }

        this.client.destroy();
        this.logger.info('✅ Bot shutdown complete');
    }

    async applyConfiguredAutoroles(member) {
        const botMember = member.guild.members.me;
        if (!botMember?.permissions?.has('ManageRoles')) {
            this.logger.warn(`[AUTOROLE] DarkLock needs Manage Roles in ${member.guild.name}`);
            return;
        }

        const configured = await this.database.all(
            'SELECT role_id FROM autoroles WHERE guild_id = ? ORDER BY id ASC',
            [member.guild.id]
        );
        const roles = configured
            .map(row => member.guild.roles.cache.get(row.role_id))
            .filter(role => role && role.editable && !role.managed && !member.roles.cache.has(role.id));

        if (roles.length === 0) return;
        await member.roles.add(roles, 'DarkLock autorole assignment');
        this.logger.info(`[AUTOROLE] Assigned ${roles.length} role(s) to ${member.user.username} in ${member.guild.name}`);
    }

    formatWelcomeMessage(messageTemplate, member) {
        const { EmbedBuilder } = require('discord.js');

        if (!messageTemplate) {
            return { content: `Welcome ${member.user} to **${member.guild.name}**!` };
        }

        // Try to parse as JSON for custom embeds
        let customization;
        try {
            customization = JSON.parse(messageTemplate);
        } catch (e) {
            // Not JSON, treat as plain message
            customization = { message: messageTemplate };
        }

        // Ensure message exists
        const rawMessage = customization.message || messageTemplate || 'Welcome {user} to **{server}**!';

        // Replace placeholders
        const message = rawMessage
            .replace(/{user}/g, member.user?.toString() || 'Unknown')
            .replace(/{username}/g, member.user?.username || 'Unknown')
            .replace(/{server}/g, member.guild?.name || 'Server')
            .replace(/{memberCount}/g, (member.guild?.memberCount || 0).toString());

        // Check if embed customization exists
        if (customization.embedTitle || customization.embedColor || customization.imageUrl) {
            const embed = new EmbedBuilder()
                .setColor(customization.embedColor || '#00d4ff')
                .setDescription(message)
                .setTimestamp();

            if (customization.embedTitle) embed.setTitle(customization.embedTitle);
            if (customization.imageUrl) embed.setImage(customization.imageUrl);

            return { embeds: [embed] };
        }

        // Return plain message
        return { content: message };
    }

    // Anti-Nuke Event Handlers v3.0
    // All logic is in antiNukeHandlers.js which properly checks antinuke_enabled,
    // uses rapid in-memory detection, and handles comprehensive recovery.
    async handleRoleCreate(role) {
        return antiNukeHandlers.handleRoleCreate(role, this);
    }

    async handleRoleDelete(role) {
        return antiNukeHandlers.handleRoleDelete(role, this);
    }

    async handleRoleUpdate(oldRole, newRole) {
        return antiNukeHandlers.handleRoleUpdate(oldRole, newRole, this);
    }

    async handleChannelCreate(channel) {
        return antiNukeHandlers.handleChannelCreate(channel, this);
    }

    async handleChannelDelete(channel) {
        return antiNukeHandlers.handleChannelDelete(channel, this);
    }

    async handleChannelUpdate(oldChannel, newChannel) {
        return antiNukeHandlers.handleChannelUpdate(oldChannel, newChannel, this);
    }

    async handleBanAdd(ban) {
        await antiNukeHandlers.handleBanAdd(ban, this);
        // Appeal system — send DM to banned user
        if (this.appealSystem) {
            try { await this.appealSystem.handleBan(ban); } catch (e) {
                this.logger.debug('Appeal DM failed:', e.message);
            }
        }
    }

    async handleWebhookUpdate(channel) {
        return antiNukeHandlers.handleWebhookUpdate(channel, this);
    }

    async handleMemberRemove(member) {
        return antiNukeHandlers.handleMemberRemove(member, this);
    }

    async handleBotAdd(member) {
        return antiNukeHandlers.handleBotAdd(member, this);
    }

    // Handle channel-based ticket creation
    async handleTicketCreate(interaction) {
        const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionsBitField, ChannelType } = require('discord.js');

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        try {
            const guild = interaction.guild;
            const user = interaction.user;

            // Get guild ticket config
            const config = await this.database.get(
                'SELECT ticket_staff_role, ticket_category_id FROM guild_configs WHERE guild_id = ?',
                [guild.id]
            );

            if (!config || !config.ticket_staff_role) {
                return await interaction.editReply({
                    content: '❌ Ticket system is not configured. Ask an admin to run `/ticket-panel setup`.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Check if user already has an open ticket
            const existingTicket = await this.database.get(
                'SELECT channel_id FROM active_tickets WHERE guild_id = ? AND user_id = ? AND status = ?',
                [guild.id, user.id, 'open']
            );

            if (existingTicket) {
                const channel = guild.channels.cache.get(existingTicket.channel_id);
                if (channel) {
                    return await interaction.editReply({
                        content: `❌ You already have an open ticket: ${channel}`,
                        flags: MessageFlags.Ephemeral
                    });
                }
            }

            // Create ticket channel
            const ticketNumber = Date.now().toString().slice(-6);
            const channelName = `ticket-${user.username}-${ticketNumber}`.toLowerCase().replace(/[^a-z0-9-]/g, '');

            const channelOptions = {
                name: channelName,
                type: ChannelType.GuildText,
                parent: config.ticket_category_id || null,
                topic: `Support ticket for ${user.username} | User ID: ${user.id}`,
                permissionOverwrites: [
                    {
                        id: guild.roles.everyone,
                        deny: [PermissionsBitField.Flags.ViewChannel]
                    },
                    {
                        id: user.id,
                        allow: [
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.ReadMessageHistory,
                            PermissionsBitField.Flags.AttachFiles
                        ]
                    },
                    {
                        id: config.ticket_staff_role,
                        allow: [
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.ReadMessageHistory,
                            PermissionsBitField.Flags.ManageMessages
                        ]
                    },
                    {
                        id: this.client.user.id,
                        allow: [
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.ManageChannels
                        ]
                    }
                ]
            };

            const ticketChannel = await guild.channels.create(channelOptions);

            // Save to database
            await this.database.run(`
                INSERT INTO active_tickets (guild_id, channel_id, user_id, status, created_at)
                VALUES (?, ?, ?, 'open', CURRENT_TIMESTAMP)
            `, [guild.id, ticketChannel.id, user.id]);

            // Send welcome message
            const welcomeEmbed = new EmbedBuilder()
                .setTitle('🎫 Support Ticket Created')
                .setDescription(`
Hello ${user}, welcome to your support ticket!

Please describe your issue in detail. A staff member will assist you shortly.

**What happens next:**
• Staff will be notified of your ticket
• Please be patient and wait for a response
• Click the button below when your issue is resolved
                `)
                .setColor('#0096ff')
                .setTimestamp();

            const closeRow = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                        .setCustomId('ticket_close')
                        .setLabel('🔒 Close Ticket')
                        .setStyle(ButtonStyle.Danger)
                );

            await ticketChannel.send({
                content: `${user} | <@&${config.ticket_staff_role}>`,
                embeds: [welcomeEmbed],
                components: [closeRow]
            });

            await interaction.editReply({
                content: `✅ Ticket created! ${ticketChannel}`,
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            this.logger.error('Error creating ticket:', error);
            await interaction.editReply({
                content: '❌ Failed to create ticket. Please contact an administrator.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    // Handle ticket close
    async handleTicketClose(interaction) {
        const { EmbedBuilder } = require('discord.js');

        await interaction.deferReply();

        try {
            const channel = interaction.channel;

            // Check if this is a ticket channel
            const ticket = await this.database.get(
                'SELECT * FROM active_tickets WHERE channel_id = ? AND status = ?',
                [channel.id, 'open']
            );

            if (!ticket) {
                return await interaction.editReply({
                    content: '❌ This is not an active ticket channel.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Check permissions (ticket owner or staff)
            const config = await this.database.get(
                'SELECT ticket_staff_role FROM guild_configs WHERE guild_id = ?',
                [interaction.guild.id]
            );

            const isOwner = interaction.user.id === ticket.user_id;
            const isStaff = config && interaction.member.roles.cache.has(config.ticket_staff_role);
            const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.Administrator);

            if (!isOwner && !isStaff && !isAdmin) {
                return await interaction.editReply({
                    content: '❌ You don\'t have permission to close this ticket.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Update database
            await this.database.run(
                'UPDATE active_tickets SET status = ?, closed_at = CURRENT_TIMESTAMP, closed_by = ? WHERE channel_id = ?',
                ['closed', interaction.user.id, channel.id]
            );

            // Send closing message
            const closeEmbed = new EmbedBuilder()
                .setTitle('🔒 Ticket Closed')
                .setDescription(`
This ticket has been closed by ${interaction.user}.

The channel will be deleted in 10 seconds...
                `)
                .setColor('#ff4757')
                .setTimestamp();

            await interaction.editReply({ embeds: [closeEmbed] });

            // Delete channel after delay
            setTimeout(async () => {
                try {
                    await channel.delete('Ticket closed');
                } catch (error) {
                    this.logger.error('Error deleting ticket channel:', error);
                }
            }, 10000);

        } catch (error) {
            this.logger.error('Error closing ticket:', error);
            await interaction.editReply({
                content: '❌ Failed to close ticket. Please contact an administrator.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    async handleTicketCreateModal(interaction) {
        try {
            const { ModalBuilder, TextInputBuilder, TextInputStyle, ActionRowBuilder } = require('discord.js');

            // Create modal with Problem and Detailed Description fields
            const modal = new ModalBuilder()
                .setCustomId('ticket_modal')
                .setTitle('📨 Create Support Ticket');

            const problemInput = new TextInputBuilder()
                .setCustomId('ticket_problem')
                .setLabel('Problem')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('Brief summary of your issue...')
                .setRequired(true)
                .setMaxLength(100);

            const descriptionInput = new TextInputBuilder()
                .setCustomId('ticket_description')
                .setLabel('Detailed Description')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('Provide all relevant details about your issue...')
                .setRequired(true)
                .setMaxLength(1000);

            const problemRow = new ActionRowBuilder().addComponents(problemInput);
            const descriptionRow = new ActionRowBuilder().addComponents(descriptionInput);

            modal.addComponents(problemRow, descriptionRow);

            await interaction.showModal(modal);
        } catch (error) {
            this.logger.error('Error showing ticket modal:', error);
            await interaction.reply({
                content: '❌ Failed to open ticket creation form.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    async handleTicketSubmit(interaction) {
        try {
            const { ChannelType, PermissionsBitField, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            // Get ticket config
            const config = await this.database.get(
                'SELECT ticket_channel_id, ticket_staff_role, ticket_manage_role, ticket_category_id FROM guild_configs WHERE guild_id = ?',
                [interaction.guild.id]
            );

            if (!config || !config.ticket_channel_id) {
                return await interaction.editReply({
                    content: '❌ Ticket system is not set up. Ask an admin to run `/ticket setup`.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Check if user already has an open ticket
            const existingTicket = await this.database.get(
                'SELECT * FROM active_tickets WHERE guild_id = ? AND user_id = ? AND status = ?',
                [interaction.guild.id, interaction.user.id, 'open']
            );

            if (existingTicket) {
                return await interaction.editReply({
                    content: `❌ You already have an open ticket: <#${existingTicket.channel_id}>`,
                    flags: MessageFlags.Ephemeral
                });
            }

            // Get form data
            const problem = interaction.fields.getTextInputValue('ticket_problem');
            const description = interaction.fields.getTextInputValue('ticket_description');

            // Generate ticket ID
            const ticketCount = await this.database.get(
                'SELECT COUNT(*) as count FROM active_tickets WHERE guild_id = ?',
                [interaction.guild.id]
            );
            const ticketId = (ticketCount.count + 1).toString().padStart(4, '0');

            // Create ticket channel
            const channelName = `ticket-${interaction.user.username}-${ticketId}`.toLowerCase().replace(/[^a-z0-9-]/g, '');

            const ticketChannel = await interaction.guild.channels.create({
                name: channelName,
                type: ChannelType.GuildText,
                parent: config.ticket_category_id || null,
                permissionOverwrites: [
                    {
                        id: interaction.guild.id,
                        deny: [PermissionsBitField.Flags.ViewChannel]
                    },
                    {
                        id: interaction.user.id,
                        allow: [
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.ReadMessageHistory,
                            PermissionsBitField.Flags.AttachFiles
                        ]
                    },
                    {
                        id: config.ticket_staff_role,
                        allow: [
                            PermissionsBitField.Flags.ViewChannel,
                            PermissionsBitField.Flags.SendMessages,
                            PermissionsBitField.Flags.ReadMessageHistory,
                            PermissionsBitField.Flags.AttachFiles
                        ]
                    }
                ]
            });

            // Add manage role if specified
            if (config.ticket_manage_role) {
                await ticketChannel.permissionOverwrites.create(config.ticket_manage_role, {
                    ViewChannel: true,
                    SendMessages: true,
                    ReadMessageHistory: true,
                    ManageChannels: true,
                    ManageMessages: true
                });
            }

            // Save to database
            await this.database.run(
                `INSERT INTO active_tickets (guild_id, channel_id, user_id, ticket_id, subject, description, status, created_at, last_message_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'open', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                [interaction.guild.id, ticketChannel.id, interaction.user.id, ticketId, problem, description]
            );
            // Also insert into tickets table for dashboard visibility
            await this.database.run(
                `INSERT OR IGNORE INTO tickets (guild_id, channel_id, user_id, ticket_id, subject, description, status, created_at, last_message_at)
                 VALUES (?, ?, ?, ?, ?, ?, 'open', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
                [interaction.guild.id, ticketChannel.id, interaction.user.id, ticketId, problem, description]
            );

            // Send welcome message in ticket channel
            const welcomeEmbed = new EmbedBuilder()
                .setTitle(`🎫 Ticket #${ticketId}`)
                .setDescription(`
**Problem:** ${problem}

**Description:**
${description}

**Created by:** ${interaction.user}
**Status:** 🟢 Open

Our support team will be with you shortly!
                `)
                .setColor('#00d4ff')
                .setTimestamp();

            const closeButton = new ButtonBuilder()
                .setCustomId('ticket_close')
                .setLabel('🔒 Close Ticket')
                .setStyle(ButtonStyle.Danger);

            const buttonRow = new ActionRowBuilder().addComponents(closeButton);

            await ticketChannel.send({
                content: `${interaction.user} | <@&${config.ticket_staff_role}>`,
                embeds: [welcomeEmbed],
                components: [buttonRow]
            });

            // Send DM confirmation to user
            try {
                const dmEmbed = new EmbedBuilder()
                    .setTitle('✅ Ticket Created')
                    .setDescription(`
Your support ticket has been created successfully!

**Ticket ID:** #${ticketId}
**Channel:** ${ticketChannel}

Our support team will reach out shortly. Please check the ticket channel for updates.
                    `)
                    .setColor('#2ed573')
                    .setTimestamp();

                await interaction.user.send({ embeds: [dmEmbed] });
            } catch (dmError) {
                this.logger.warn(`Could not send DM to ${interaction.user.username}:`, dmError.message);
            }

            // Reply to interaction
            await interaction.editReply({
                content: `✅ Your ticket has been created: ${ticketChannel}`,
                flags: MessageFlags.Ephemeral
            });

            // Emit event for dashboard
            if (this.backend && this.backend.eventEmitter) {
                this.backend.eventEmitter.emit('ticketCreated', {
                    guildId: interaction.guild.id,
                    ticketId,
                    channelId: ticketChannel.id,
                    userId: interaction.user.id,
                    problem,
                    description
                });
            }

        } catch (error) {
            this.logger.error('Error creating ticket:', error);
            await interaction.editReply({
                content: '❌ Failed to create ticket. Please contact an administrator.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    async handleTicketClaim(interaction) {
        try {
            const { EmbedBuilder, PermissionsBitField } = require('discord.js');

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            // Get ticket config
            const config = await this.database.get(
                'SELECT ticket_staff_role, ticket_manage_role FROM guild_configs WHERE guild_id = ?',
                [interaction.guild.id]
            );

            if (!config) {
                return await interaction.editReply({
                    content: '❌ Ticket system is not configured.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Check if user has staff or manage role
            const hasStaffRole = interaction.member.roles.cache.has(config.ticket_staff_role);
            const hasManageRole = config.ticket_manage_role && interaction.member.roles.cache.has(config.ticket_manage_role);
            const isAdmin = interaction.member.permissions.has(PermissionsBitField.Flags.Administrator);

            if (!hasStaffRole && !hasManageRole && !isAdmin) {
                return await interaction.editReply({
                    content: '❌ You don\'t have permission to claim tickets.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Get ticket from database
            const ticket = await this.database.get(
                'SELECT * FROM active_tickets WHERE channel_id = ? AND status = ?',
                [interaction.channel.id, 'open']
            );

            if (!ticket) {
                return await interaction.editReply({
                    content: '❌ This is not an active ticket channel.',
                    flags: MessageFlags.Ephemeral
                });
            }

            // Check if already claimed
            if (ticket.claimed_by) {
                const claimer = await interaction.guild.members.fetch(ticket.claimed_by);
                return await interaction.editReply({
                    content: `❌ This ticket has already been claimed by ${claimer}.`,
                    flags: MessageFlags.Ephemeral
                });
            }

            // Claim the ticket
            await this.database.run(
                'UPDATE active_tickets SET claimed_by = ?, claimed_at = CURRENT_TIMESTAMP WHERE channel_id = ?',
                [interaction.user.id, interaction.channel.id]
            );

            // Send claim message
            const claimEmbed = new EmbedBuilder()
                .setTitle('✅ Ticket Claimed')
                .setDescription(`This ticket has been claimed by ${interaction.user}`)
                .setColor('#2ed573')
                .setTimestamp();

            await interaction.channel.send({ embeds: [claimEmbed] });

            // Update original panel message to disable claim button (if found)
            try {
                const messages = await interaction.channel.messages.fetch({ limit: 50 });
                const welcomeMessage = messages.find(msg =>
                    msg.author.id === this.client.user.id &&
                    msg.embeds.length > 0 &&
                    msg.embeds[0].title?.includes('Ticket #')
                );

                if (welcomeMessage && welcomeMessage.components.length > 0) {
                    // Keep the close button, but disable claim if it exists
                    const { ButtonBuilder, ButtonStyle, ActionRowBuilder } = require('discord.js');
                    const closeButton = new ButtonBuilder()
                        .setCustomId('ticket_close')
                        .setLabel('🔒 Close Ticket')
                        .setStyle(ButtonStyle.Danger);

                    const buttonRow = new ActionRowBuilder().addComponents(closeButton);
                    await welcomeMessage.edit({ components: [buttonRow] });
                }
            } catch (updateError) {
                this.logger.warn('Could not update ticket message:', updateError.message);
            }

            await interaction.editReply({
                content: '✅ You have claimed this ticket.',
                flags: MessageFlags.Ephemeral
            });

            // Emit event for dashboard
            if (this.backend && this.backend.eventEmitter) {
                this.backend.eventEmitter.emit('ticketClaimed', {
                    guildId: interaction.guild.id,
                    ticketId: ticket.ticket_id,
                    channelId: interaction.channel.id,
                    claimedBy: interaction.user.id
                });
            }

        } catch (error) {
            this.logger.error('Error claiming ticket:', error);
            await interaction.editReply({
                content: '❌ Failed to claim ticket. Please try again.',
                flags: MessageFlags.Ephemeral
            });
        }
    }

    async handleHelpModal(interaction) {
        try {
            const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

            // Get the topic the user selected
            const topic = interaction.fields.getTextInputValue('help-description') || 'General';

            const helpCategories = {
                'Moderation': {
                    emoji: '🔨',
                    color: '#ff6b6b',
                    commands: ['kick', 'ban', 'timeout', 'warn', 'purge', 'unban'],
                    description: 'Manage and moderate your community with powerful tools'
                },
                'Security': {
                    emoji: '🛡️',
                    color: '#00d4ff',
                    commands: ['status', 'lockdown', 'antispam', 'antiraid'],
                    description: 'Advanced protection against raids, spam, and attacks'
                },
                'Verification': {
                    emoji: '✅',
                    color: '#51cf66',
                    commands: ['verify', 'verify-approve', 'verify-reject'],
                    description: 'Verify users with captcha and approval workflows'
                },
                'Admin': {
                    emoji: '⚙️',
                    color: '#ffd43b',
                    commands: ['setup', 'config', 'backup', 'logs'],
                    description: 'Configure and manage bot settings'
                },
                'Leveling': {
                    emoji: '📈',
                    color: '#a78bfa',
                    commands: ['rank', 'leaderboard', 'top10', 'profile'],
                    description: 'XP system with ranks and leaderboards'
                },
                'Utility': {
                    emoji: '🔧',
                    color: '#1f2937',
                    commands: ['help', 'ping', 'info', 'userinfo', 'serverinfo', 'avatar'],
                    description: 'General utility and information commands'
                }
            };

            const helpEmbed = new EmbedBuilder()
                .setTitle('🛡️ GuardianBot - Help Center')
                .setDescription('Select a category from the buttons below to learn more')
                .setColor('#00d4ff')
                .setThumbnail(interaction.client.user.displayAvatarURL({ size: 256 }))
                .setTimestamp()
                .setFooter({ text: 'Use /help <command> for detailed info on specific commands' });

            // Add category information
            let categoryText = '';
            for (const [category, info] of Object.entries(helpCategories)) {
                categoryText += `${info.emoji} **${category}**: ${info.description}\n`;
            }
            helpEmbed.addFields({ name: 'Available Categories', value: categoryText, inline: false });

            // Create buttons for each category
            const buttons = [];
            const categoryNames = Object.keys(helpCategories);

            for (let i = 0; i < categoryNames.length; i += 5) {
                const row = new ActionRowBuilder();
                const slice = categoryNames.slice(i, i + 5);

                slice.forEach(category => {
                    const info = helpCategories[category];
                    row.addComponents(
                        new ButtonBuilder()
                            .setCustomId(`help-category-${category.toLowerCase()}`)
                            .setLabel(category)
                            .setEmoji(info.emoji)
                            .setStyle(ButtonStyle.Secondary)
                    );
                });

                buttons.push(row);
            }

            // Add admin panel button
            const adminRow = new ActionRowBuilder()
                .addComponents(
                    new ButtonBuilder()
                        .setLabel('Admin Panel')
                        .setStyle(ButtonStyle.Link)
                        .setURL(process.env.DASHBOARD_URL || 'https://admin.darklock.net/dashboard')
                        .setEmoji('📊'),
                    new ButtonBuilder()
                        .setLabel('Support Server')
                        .setStyle(ButtonStyle.Link)
                        .setURL(process.env.SUPPORT_INVITE || 'https://discord.gg/Vsq9PUTrgb')
                        .setEmoji('🤝')
                );

            buttons.push(adminRow);

            await interaction.reply({
                embeds: [helpEmbed],
                components: buttons,
                flags: MessageFlags.Ephemeral
            });

        } catch (error) {
            console.error('Error handling help modal:', error);
            if (!interaction.replied) {
                await interaction.reply({
                    content: '❌ An error occurred while processing your request.',
                    flags: MessageFlags.Ephemeral
                }).catch(() => {});
            }
        }
    }

    async handleHelpTicketModal(interaction) {
        const category = interaction.customId.replace('help-ticket-modal-', '');

        try {
            const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

            const subject = interaction.fields.getTextInputValue('help-subject');
            const reason = interaction.fields.getTextInputValue('help-reason');
            const description = interaction.fields.getTextInputValue('help-description');
            const priority = 'normal'; // Default priority

            await interaction.deferReply({ flags: MessageFlags.Ephemeral });

            // Create the ticket (combine reason and description)
            const fullDescription = `**Reason:** ${reason}\n\n**Details:**\n${description}`;
            const result = await this.helpTicketSystem.createTicket(
                interaction.user.id,
                interaction.guildId,
                category,
                subject,
                fullDescription,
                priority
            );

            if (!result || !result.ticketId) {
                return await interaction.editReply({
                    content: '❌ Failed to create ticket. Please try again later.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const ticketId = result.ticketId;

            // Send confirmation to user
            const userEmbed = new EmbedBuilder()
                .setTitle('✅ Support Ticket Created')
                .setColor('#00ff00')
                .addFields(
                    { name: 'Ticket ID', value: `\`${ticketId}\``, inline: false },
                    { name: 'Category', value: `${this.helpTicketSystem.getCategoryEmoji(category)} ${this.helpTicketSystem.getCategoryLabel(category)}`, inline: true },
                    { name: 'Status', value: '🔄 Open', inline: true },
                    { name: '\u200b', value: '\u200b', inline: true },
                    { name: 'Subject', value: subject, inline: false },
                    { name: 'Reason', value: reason, inline: false },
                    { name: 'Description', value: description.slice(0, 400) + (description.length > 400 ? '...' : ''), inline: false },
                )
                .setFooter({ text: 'Our team will review your ticket shortly.' })
                .setTimestamp();

            await interaction.editReply({ embeds: [userEmbed] });

            // Send notification to admins
            try {
                const config = await this.configManager.getGuildConfig(interaction.guildId);
                const supportChannelId = config?.supportChannelId || config?.modLogChannel;

                if (supportChannelId) {
                    const adminChannel = await interaction.guild.channels.fetch(supportChannelId);

                    const adminEmbed = new EmbedBuilder()
                        .setTitle(`🆘 New Support Ticket: ${ticketId}`)
                        .setColor('#ff9900')
                        .addFields(
                            { name: 'User', value: `${interaction.user.username} (${interaction.user.id})`, inline: false },
                            { name: 'Category', value: `${this.helpTicketSystem.getCategoryEmoji(category)} ${this.helpTicketSystem.getCategoryLabel(category)}`, inline: true },
                            { name: 'Status', value: '🔄 Open', inline: true },
                            { name: 'Subject', value: subject, inline: false },
                            { name: 'Reason', value: reason, inline: false },
                            { name: 'Description', value: description.slice(0, 800) + (description.length > 800 ? '...' : ''), inline: false },
                        )
                        .setThumbnail(interaction.user.displayAvatarURL())
                        .setTimestamp();

                    const row = new ActionRowBuilder()
                        .addComponents(
                            new ButtonBuilder()
                                .setCustomId(`ticket-assign-${ticketId}`)
                                .setLabel('Assign to Me')
                                .setStyle(ButtonStyle.Primary),
                            new ButtonBuilder()
                                .setCustomId(`ticket-in-progress-${ticketId}`)
                                .setLabel('Mark In Progress')
                                .setStyle(ButtonStyle.Warning),
                            new ButtonBuilder()
                                .setURL(process.env.DASHBOARD_URL || 'https://admin.darklock.net/admin')
                                .setLabel('View Dashboard')
                                .setStyle(ButtonStyle.Link)
                        );

                    await adminChannel.send({ embeds: [adminEmbed], components: [row] });
                }
            } catch (error) {
                this.logger?.warn('Failed to send ticket notification to admin channel:', error);
            }

            // Try to DM the user
            try {
                await interaction.user.send({
                    embeds: [userEmbed]
                });
            } catch (error) {
                this.logger?.warn('Failed to DM user about ticket:', error);
            }

        } catch (error) {
            this.logger?.error('Error processing help ticket modal:', error);
            await interaction.editReply({
                content: '❌ An error occurred while creating your ticket. Please try again.',
                flags: MessageFlags.Ephemeral
            });
        }
    }
}

// Handle graceful shutdown
process.on('SIGINT', async () => {
    if (global.bot) {
        await global.bot.shutdown();
    }
    process.exit(0);
});

process.on('SIGTERM', async () => {
    if (global.bot) {
        await global.bot.shutdown();
    }
    process.exit(0);
});

// Start the bot
async function startBot() {
    try {
        const bot = new SecurityBot();
        global.bot = bot;
        await bot.start();
    } catch (error) {
        console.error('Failed to start bot:', error);
        process.exit(1);
    }
}

if (require.main === module) {
    startBot();
}

module.exports = SecurityBot;




