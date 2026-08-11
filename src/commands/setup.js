const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ChannelType } = require('discord.js');
const { applySetupTemplate, TEMPLATE_CHOICES, ROLE_MODE_CHOICES } = require('../utils/setupTemplates');
const { getDiscordLocaleChoices } = require('../i18n/locale-registry');
const {
    autoroleHandlers,
    onboardingHandlers,
    permissionHandlers,
    wizardHandlers
} = require('./handlers');

/**
 * /setup command - Server configuration and onboarding
 * Consolidates: wizard, serversetup, language, onboarding, autorole, permissions, welcome, goodbye
 */
module.exports = {
    data: new SlashCommandBuilder()
        .setName('setup')
        .setDescription('⚙️ Server configuration and setup')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        
        .addSubcommand(sub => sub
            .setName('start')
            .setDescription('Compatibility alias: use /setup wizard start'))
        
        .addSubcommand(sub => sub
            .setName('language')
            .setDescription('Compatibility alias: use /language set')
            .addStringOption(opt => opt
                .setName('lang')
                .setDescription('Language to use')
                .setRequired(true)
                .addChoices(...getDiscordLocaleChoices())))
        
        .addSubcommand(sub => sub
            .setName('roles')
            .setDescription('Compatibility alias: use /autorole add')
            .addRoleOption(opt => opt
                .setName('role')
                .setDescription('Role to auto-assign')
                .setRequired(true))
            .addBooleanOption(opt => opt
                .setName('on_join')
                .setDescription('Assign on member join (default: true)')))
        
        .addSubcommand(sub => sub
            .setName('welcome')
            .setDescription('Configure welcome messages')
            .addBooleanOption(opt => opt
                .setName('enabled')
                .setDescription('Enable welcome messages')
                .setRequired(true))
            .addChannelOption(opt => opt
                .setName('channel')
                .setDescription('Welcome channel'))
            .addStringOption(opt => opt
                .setName('message')
                .setDescription('Welcome message (use {user}, {server})')))
        
        .addSubcommand(sub => sub
            .setName('goodbye')
            .setDescription('Configure goodbye messages')
            .addBooleanOption(opt => opt
                .setName('enabled')
                .setDescription('Enable goodbye messages')
                .setRequired(true))
            .addChannelOption(opt => opt
                .setName('channel')
                .setDescription('Goodbye channel'))
            .addStringOption(opt => opt
                .setName('message')
                .setDescription('Goodbye message (use {user}, {server})')))
        
        .addSubcommand(sub => sub
            .setName('tickets')
            .setDescription('Configure ticket system')
            .addBooleanOption(opt => opt
                .setName('enabled')
                .setDescription('Enable tickets')
                .setRequired(true))
            .addChannelOption(opt => opt
                .setName('category')
                .setDescription('Tickets category'))
            .addRoleOption(opt => opt
                .setName('staff_role')
                .setDescription('Staff role for tickets')))
        
        .addSubcommand(sub => sub
            .setName('logging')
            .setDescription('Set up one channel for all server logs')
            .addChannelOption(opt => opt
                .setName('channel')
                .setDescription('Optional existing channel (if omitted, one will be created)')
                .setRequired(false)))
        
        .addSubcommand(sub => sub
            .setName('view')
            .setDescription('View current server configuration'))

        // Migration: serversetup functionality accessible under /setup template apply
        .addSubcommandGroup(group => group
            .setName('template')
            .setDescription('Apply a full server template (roles, channels, categories)')
            .addSubcommand(sub => sub
                .setName('apply')
                .setDescription('Apply a server template')
                .addStringOption(option => option.setName('template').setDescription('Template to apply').setRequired(true)
                    .addChoices(...TEMPLATE_CHOICES))
                .addStringOption(option => option.setName('roles').setDescription('How to handle roles').setRequired(false)
                    .addChoices(...ROLE_MODE_CHOICES))
                .addBooleanOption(option => option.setName('keep_existing').setDescription('Keep existing channels and roles?').setRequired(false))))

        .addSubcommandGroup(group => group
            .setName('wizard')
            .setDescription('Interactive setup wizard')
            .addSubcommand(sub => sub.setName('start').setDescription('Start the interactive setup wizard'))
            .addSubcommand(sub => sub.setName('restart').setDescription('Restart the setup wizard from scratch'))
            .addSubcommand(sub => sub.setName('cancel').setDescription('Cancel the current setup wizard'))
            .addSubcommand(sub => sub.setName('status').setDescription('Check setup completion status')))

        .addSubcommandGroup(group => group
            .setName('onboarding')
            .setDescription('Verification and onboarding settings')
            .addSubcommand(sub => sub.setName('enable').setDescription('Enable verification mode'))
            .addSubcommand(sub => sub.setName('disable').setDescription('Disable verification mode'))
            .addSubcommand(sub => sub.setName('status').setDescription('View verification status'))
            .addSubcommand(sub => sub
                .setName('channel')
                .setDescription('Set the verification channel')
                .addChannelOption(opt => opt
                    .setName('channel')
                    .setDescription('Channel for verification')
                    .addChannelTypes(ChannelType.GuildText)
                    .setRequired(true)))
            .addSubcommand(sub => sub
                .setName('message')
                .setDescription('Set the post-verification message')
                .addStringOption(opt => opt
                    .setName('content')
                    .setDescription('Message to send after verification')
                    .setRequired(true)))
            .addSubcommand(sub => sub.setName('test').setDescription('Preview the verification message')))

        .addSubcommandGroup(group => group
            .setName('permissions')
            .setDescription('Command permission management')
            .addSubcommand(sub => sub
                .setName('set-group')
                .setDescription('Set roles allowed to use a command group')
                .addStringOption(opt => opt
                    .setName('group')
                    .setDescription('Command group')
                    .setRequired(true)
                    .addChoices(
                        { name: 'admin', value: 'admin' },
                        { name: 'security', value: 'security' },
                        { name: 'moderation', value: 'moderation' },
                        { name: 'utility', value: 'utility' },
                        { name: 'analytics', value: 'analytics' },
                        { name: 'tickets', value: 'tickets' }
                    ))
                .addRoleOption(opt => opt.setName('role1').setDescription('Allowed role 1').setRequired(true))
                .addRoleOption(opt => opt.setName('role2').setDescription('Allowed role 2'))
                .addRoleOption(opt => opt.setName('role3').setDescription('Allowed role 3'))
                .addRoleOption(opt => opt.setName('role4').setDescription('Allowed role 4'))
                .addRoleOption(opt => opt.setName('role5').setDescription('Allowed role 5')))
            .addSubcommand(sub => sub
                .setName('set-command')
                .setDescription('Set roles allowed to use a command')
                .addStringOption(opt => opt.setName('command').setDescription('Command name').setRequired(true))
                .addRoleOption(opt => opt.setName('role1').setDescription('Allowed role 1').setRequired(true))
                .addRoleOption(opt => opt.setName('role2').setDescription('Allowed role 2'))
                .addRoleOption(opt => opt.setName('role3').setDescription('Allowed role 3'))
                .addRoleOption(opt => opt.setName('role4').setDescription('Allowed role 4'))
                .addRoleOption(opt => opt.setName('role5').setDescription('Allowed role 5')))
            .addSubcommand(sub => sub.setName('list').setDescription('View all permission rules'))
            .addSubcommand(sub => sub
                .setName('clear')
                .setDescription('Clear permission rules')
                .addStringOption(opt => opt
                    .setName('scope')
                    .setDescription('What to clear')
                    .addChoices(
                        { name: 'all', value: 'all' },
                        { name: 'group', value: 'group' },
                        { name: 'command', value: 'command' }
                    ))
                .addStringOption(opt => opt
                    .setName('name')
                    .setDescription('Group or command name when clearing one rule')))),

    async execute(interaction, bot) {
        const t = interaction.t || ((key) => key);
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
            return interaction.reply({
                content: t('errors.adminOnly'),
                ephemeral: true
            });
        }

        const subcommand = interaction.options.getSubcommand();
        const group = interaction.options.getSubcommandGroup(false);

        // Handle shared template setup directly under /setup template apply
        if (group === 'template') {
            if (subcommand === 'apply') {
                return await applySetupTemplate(interaction);
            }
        }

        if (group === 'wizard') return this.handleWizard(interaction, bot, subcommand);
        if (group === 'onboarding') return this.handleOnboarding(interaction, bot, subcommand);
        if (group === 'permissions') return this.handlePermissions(interaction, bot, subcommand);

        try {
            // Ensure guild config row exists before any setup operation
            const guildId = interaction.guild.id;
            const existing = await bot.database.get('SELECT guild_id FROM guild_configs WHERE guild_id = ?', [guildId]);
            if (!existing) {
                await bot.database.run('INSERT OR IGNORE INTO guild_configs (guild_id) VALUES (?)', [guildId]);
            }

            switch (subcommand) {
                case 'start':
                    return await this.handleStart(interaction, bot);
                case 'language':
                    return await this.handleLanguage(interaction, bot);
                case 'roles':
                    return await this.handleRoles(interaction, bot);
                case 'welcome':
                    return await this.handleWelcome(interaction, bot);
                case 'goodbye':
                    return await this.handleGoodbye(interaction, bot);
                case 'tickets':
                    return await this.handleTickets(interaction, bot);
                case 'logging':
                    return await this.handleLogging(interaction, bot);
                case 'view':
                    return await this.handleView(interaction, bot);
                default:
                    return interaction.reply({ content: t('errors.unknownCategory'), ephemeral: true });
            }
        } catch (error) {
            bot.logger.error('[Setup Command] Error:', error);
            const errorMsg = { content: t('errors.operationFailed'), ephemeral: true };
            
            if (interaction.replied) {
                return interaction.followUp(errorMsg);
            } else if (interaction.deferred) {
                return interaction.editReply(errorMsg);
            } else {
                return interaction.reply(errorMsg);
            }
        }
    },

    async handleWizard(interaction, bot, subcommand) {
        if (subcommand === 'start') return wizardHandlers.start(interaction, bot, false);
        if (subcommand === 'restart') return wizardHandlers.start(interaction, bot, true);
        if (subcommand === 'cancel') return wizardHandlers.cancel(interaction, bot);
        if (subcommand === 'status') return wizardHandlers.status(interaction, bot);
    },

    async handleOnboarding(interaction, bot, subcommand) {
        if (subcommand === 'enable') return onboardingHandlers.setMode(interaction, bot, 'verify');
        if (subcommand === 'disable') return onboardingHandlers.setMode(interaction, bot, 'disable');
        if (subcommand === 'status') return onboardingHandlers.setMode(interaction, bot, 'view');
        if (subcommand === 'channel') {
            return onboardingHandlers.setChannel(interaction, bot, interaction.options.getChannel('channel'));
        }
        if (subcommand === 'message') {
            return onboardingHandlers.setMessage(interaction, bot, interaction.options.getString('content'));
        }
        if (subcommand === 'test') return onboardingHandlers.testMessage(interaction, bot);
    },

    async handlePermissions(interaction, bot, subcommand) {
        await interaction.deferReply({ ephemeral: true });
        const roles = ['role1', 'role2', 'role3', 'role4', 'role5']
            .map((name) => interaction.options.getRole(name))
            .filter(Boolean);

        if (subcommand === 'set-group') {
            return permissionHandlers.setGroup(interaction, bot, interaction.options.getString('group'), roles);
        }
        if (subcommand === 'set-command') {
            return permissionHandlers.setCommand(interaction, bot, interaction.options.getString('command'), roles);
        }
        if (subcommand === 'list') return permissionHandlers.list(interaction, bot);
        if (subcommand === 'clear') {
            return permissionHandlers.clear(
                interaction,
                bot,
                interaction.options.getString('scope') || 'all',
                interaction.options.getString('name')
            );
        }
    },

    async handleStart(interaction, bot) {
        return wizardHandlers.start(interaction, bot, false);
    },

    async handleLanguage(interaction, bot) {
        const lang = interaction.options.getString('lang');
        const guildId = interaction.guild.id;
        const langSystem = bot.languageSystem;
        if (!langSystem) {
            const message = interaction.t?.('errors.systemNotAvailable') || 'The language service is unavailable.';
            return interaction.reply({ content: message, ephemeral: true });
        }
        const result = await langSystem.setLanguage(guildId, lang, interaction.user.id);
        const t = typeof langSystem.createTranslator === 'function'
            ? await langSystem.createTranslator(guildId)
            : (interaction.t || ((key) => key));

        if (!result.success) {
            const message = result.error === 'Database error'
                ? t('errors.operationFailed')
                : t('language.invalid', {
                    language: lang,
                    available: langSystem.supportedLanguages.join(', ')
                });
            return interaction.reply({
                content: `❌ ${message}`,
                ephemeral: true
            });
        }

        const info = typeof langSystem.getLanguageInfo === 'function'
            ? langSystem.getLanguageInfo(lang)
            : { flag: '', native: lang, name: lang };

        return interaction.reply({
            embeds: [new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle(`✅ ${t('language.updated')}`)
                .setDescription(t('language.set', {
                    flag: info.flag,
                    native: info.native,
                    language: info.native
                }))
                .setTimestamp()]
        });
    },

    async handleRoles(interaction, bot) {
        const role = interaction.options.getRole('role');
        const onJoin = interaction.options.getBoolean('on_join');
        if (onJoin === false) {
            return autoroleHandlers.remove(interaction, bot, role);
        }
        return autoroleHandlers.add(interaction, bot, role);
    },

    async handleWelcome(interaction, bot) {
        const enabled = interaction.options.getBoolean('enabled');
        const channel = interaction.options.getChannel('channel');
        const message = interaction.options.getString('message');
        const guildId = interaction.guild.id;

        const updates = ['welcome_enabled = ?'];
        const values = [enabled ? 1 : 0];

        if (channel) {
            updates.push('welcome_channel = ?');
            values.push(channel.id);
        }
        if (message) {
            updates.push('welcome_message = ?');
            values.push(message);
        }

        values.push(guildId);

        await bot.database.run(
            `UPDATE guild_configs SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
            values
        );

        const fields = [
            channel ? { name: 'Channel', value: `<#${channel.id}>` } : null,
            message ? { name: 'Message Preview', value: message } : null
        ].filter(Boolean);

        const embed = new EmbedBuilder()
            .setColor(enabled ? '#00ff00' : '#ff0000')
            .setTitle(enabled ? '✅ Welcome Messages Enabled' : '❌ Welcome Messages Disabled')
            .setTimestamp();
        if (fields.length > 0) embed.addFields(fields);

        return interaction.reply({ embeds: [embed] });
    },

    async handleGoodbye(interaction, bot) {
        const enabled = interaction.options.getBoolean('enabled');
        const channel = interaction.options.getChannel('channel');
        const message = interaction.options.getString('message');
        const guildId = interaction.guild.id;

        const updates = ['goodbye_enabled = ?'];
        const values = [enabled ? 1 : 0];

        if (channel) {
            updates.push('goodbye_channel = ?');
            values.push(channel.id);
        }
        if (message) {
            updates.push('goodbye_message = ?');
            values.push(message);
        }

        values.push(guildId);

        await bot.database.run(
            `UPDATE guild_configs SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
            values
        );

        return interaction.reply({
            embeds: [new EmbedBuilder()
                .setColor(enabled ? '#00ff00' : '#ff0000')
                .setTitle(enabled ? '✅ Goodbye Messages Enabled' : '❌ Goodbye Messages Disabled')
                .setTimestamp()]
        });
    },

    async handleTickets(interaction, bot) {
        const enabled = interaction.options.getBoolean('enabled');
        const category = interaction.options.getChannel('category');
        const staffRole = interaction.options.getRole('staff_role');
        const guildId = interaction.guild.id;

        const updates = ['tickets_enabled = ?'];
        const values = [enabled ? 1 : 0];

        if (category) {
            updates.push('ticket_category = ?');
            values.push(category.id);
        }
        if (staffRole) {
            updates.push('ticket_staff_role = ?');
            values.push(staffRole.id);
        }

        values.push(guildId);

        await bot.database.run(
            `UPDATE guild_configs SET ${updates.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE guild_id = ?`,
            values
        );

        return interaction.reply({
            embeds: [new EmbedBuilder()
                .setColor(enabled ? '#00ff00' : '#ff0000')
                .setTitle(enabled ? '✅ Tickets Enabled' : '❌ Tickets Disabled')
                .setTimestamp()]
        });
    },

    async handleLogging(interaction, bot) {
        let channel = interaction.options.getChannel('channel');
        const guildId = interaction.guild.id;

        // Create a default channel when one is not provided.
        if (!channel) {
            channel = await interaction.guild.channels.create({
                name: 'server-logs',
                reason: 'Automatic setup via /setup logging',
            });
        }

        const notificationSettings = {
            message_log_channel: channel.id,
            join_leave_channel: channel.id,
            automod_log_channel: channel.id,
            server_changes_channel: channel.id,
        };

        await bot.database.run(
            `UPDATE guild_configs
             SET log_channel_id = ?,
                 mod_log_channel = ?,
                 notification_settings = ?,
                 updated_at = CURRENT_TIMESTAMP
             WHERE guild_id = ?`,
            [channel.id, channel.id, JSON.stringify(notificationSettings), guildId]
        );

        await bot.database.run(
            `INSERT INTO guild_customization (
                guild_id,
                mod_logging,
                log_edits,
                log_deletes,
                log_members,
                log_roles,
                log_channels,
                log_compact,
                updated_at
            ) VALUES (?, 1, 0, 0, 1, 0, 0, 1, CURRENT_TIMESTAMP)
            ON CONFLICT(guild_id) DO UPDATE SET
                mod_logging = 1,
                log_edits = 0,
                log_deletes = 0,
                log_members = 1,
                log_roles = 0,
                log_channels = 0,
                log_compact = 1,
                updated_at = CURRENT_TIMESTAMP`,
            [guildId]
        );

        bot.discordLogger?.invalidateCache?.(guildId);

        return interaction.reply({
            embeds: [new EmbedBuilder()
                .setColor('#00ff00')
                .setTitle('Logging configured')
                .addFields(
                    { name: 'Log Channel', value: `<#${channel.id}>` },
                    { name: 'Scope', value: 'All available Discord log events are enabled in this channel.' }
                )
                .setTimestamp()]
        });
    },

    async handleView(interaction, bot) {
        const guildId = interaction.guild.id;
        
        const config = await bot.database.get(
            `SELECT * FROM guild_configs WHERE guild_id = ?`,
            [guildId]
        );

        if (!config) {
            return interaction.reply({
                embeds: [new EmbedBuilder()
                    .setColor('#ff9900')
                    .setTitle('⚠️ No Configuration Found')
                    .setDescription('Run `/setup start` to begin setup.')
                    .setTimestamp()],
                ephemeral: true
            });
        }

        return interaction.reply({
            embeds: [new EmbedBuilder()
                .setColor('#0099ff')
                .setTitle('⚙️ Server Configuration')
                .addFields(
                    { name: 'Language', value: config.language || 'en', inline: true },
                    { name: 'Verification', value: config.verification_enabled ? '✅ Enabled' : '❌ Disabled', inline: true },
                    { name: 'Welcome', value: config.welcome_enabled ? '✅ Enabled' : '❌ Disabled', inline: true },
                    { name: 'Tickets', value: config.tickets_enabled ? '✅ Enabled' : '❌ Disabled', inline: true },
                    { name: 'Logging', value: config.log_channel_id ? `<#${config.log_channel_id}>` : 'Not set', inline: true }
                )
                .setTimestamp()]
        });
    }
};
