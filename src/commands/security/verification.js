'use strict';

const {
    ChannelType,
    EmbedBuilder,
    MessageFlags,
    PermissionFlagsBits,
    SlashCommandBuilder
} = require('discord.js');

const METHOD_CHOICES = [
    { name: 'Button verification', value: 'button' },
    { name: 'Code verification', value: 'code' },
    { name: 'Staff approval', value: 'staff' },
    { name: 'Rules acceptance', value: 'rules' },
    { name: 'Web verification', value: 'web' }
];

function canManage(interaction) {
    return interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)
        || interaction.memberPermissions?.has(PermissionFlagsBits.Administrator);
}

async function ensureManager(interaction) {
    if (canManage(interaction)) return true;
    await interaction.editReply('You need Manage Server or Administrator to use this verification command.');
    return false;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('verification')
        .setDescription('Configure and manage server verification')
        .addSubcommand(sub => sub.setName('configure').setDescription('Configure verification and refresh its panel')
            .addChannelOption(option => option.setName('channel').setDescription('Public verification channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
            .addRoleOption(option => option.setName('verified_role').setDescription('Role granted after verification').setRequired(true))
            .addStringOption(option => option.setName('method').setDescription('Verification method').addChoices(...METHOD_CHOICES).setRequired(true))
            .addRoleOption(option => option.setName('unverified_role').setDescription('Role restricted until verification completes').setRequired(true))
            .addRoleOption(option => option.setName('staff_role').setDescription('Role allowed to review staff approval requests').setRequired(true))
            .addChannelOption(option => option.setName('staff_channel').setDescription('Channel for staff approval requests').addChannelTypes(ChannelType.GuildText).setRequired(true)))
        .addSubcommand(sub => sub.setName('panel').setDescription('Post the configured verification panel')
            .addChannelOption(option => option.setName('channel').setDescription('Override the configured verification channel').addChannelTypes(ChannelType.GuildText)))
        .addSubcommand(sub => sub.setName('status').setDescription('Show verification health and configuration')),

    async execute(interaction, bot) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const service = bot.verificationService;
        if (!service) return interaction.editReply('Verification is temporarily unavailable.');
        const subcommand = interaction.options.getSubcommand();
        const guild = interaction.guild;
        if (!guild) return interaction.editReply('This command can only be used in a server.');

        if (!(await ensureManager(interaction))) return;

        if (subcommand === 'configure') {
            const previous = await service.getConfig(guild.id, true);
            const channel = interaction.options.getChannel('channel', true);
            const verifiedRole = interaction.options.getRole('verified_role', true);
            const unverifiedRole = interaction.options.getRole('unverified_role', true);
            const method = interaction.options.getString('method', true);
            const staffRole = interaction.options.getRole('staff_role', true);
            const staffChannel = interaction.options.getChannel('staff_channel', true);
            const candidate = {
                verification_enabled: 1,
                verification_method: method,
                verification_channel_id: channel.id,
                verified_role_id: verifiedRole.id,
                unverified_role_id: unverifiedRole.id,
                verification_staff_role_id: staffRole.id,
                verification_staff_channel_id: staffChannel.id
            };
            const validation = service.validateSetup(guild, candidate);
            if (!validation.valid) return interaction.editReply(`Verification was not enabled:\n- ${validation.errors.join('\n- ')}`);
            try {
                await service.restrictUnverifiedRole(guild, candidate);
            } catch (error) {
                return interaction.editReply(`Verification was not enabled because the unverified role could not be restricted: ${error.message}`);
            }

            if (bot.configService?.update) {
                const saved = await bot.configService.update(guild.id, candidate, interaction.user.id);
                if (!saved.success) return interaction.editReply(`Verification was not saved:\n- ${(saved.errors || ['Configuration rejected']).join('\n- ')}`);
            } else {
                await bot.database.updateGuildConfig(guild.id, candidate);
                bot.configService?.invalidate?.(guild.id);
            }
            await service.expireGuildSessions(guild.id, interaction.user.id);
            await service.logVerification(guild, {
                action: 'verification_config_changed', status: 'saved', method,
                staffId: interaction.user.id, channelId: channel.id,
                reason: `Verified role: ${verifiedRole.id}; unverified role: ${unverifiedRole.id}`
            });
            const specificChanges = [
                ['verification_method', method, 'verification_method_changed'],
                ['verified_role_id', verifiedRole.id, 'verification_role_changed'],
                ['unverified_role_id', unverifiedRole.id, 'verification_role_changed'],
                ['verification_channel_id', channel.id, 'verification_channel_changed']
            ];
            for (const [key, value, action] of specificChanges) {
                if (String(previous[key] || '') === String(value || '')) continue;
                await service.logVerification(guild, {
                    action, status: 'saved', method, staffId: interaction.user.id, channelId: channel.id,
                    reason: `${key} changed from ${previous[key] || 'none'} to ${value || 'none'}`
                });
            }
            let panelMessage = null;
            let panelError = null;
            try {
                panelMessage = await service.postPanel(guild, channel, interaction.user.id);
            } catch (error) {
                panelError = error;
                await service.logVerification(guild, {
                    action: 'verification_panel_publish_failed', status: 'failed', method,
                    staffId: interaction.user.id, channelId: channel.id, reason: error.message
                });
            }

            const description = panelMessage
                ? `The verification gate is enabled and its panel is ready in ${channel}.`
                : 'The verification gate is enabled, but the panel could not be refreshed. Use `/verification panel` after fixing the channel permissions.';
            const embed = new EmbedBuilder().setColor(panelMessage ? 0x3fa66b : 0xd97706).setTitle('Verification configured')
                .setDescription(description)
                .addFields(
                    { name: 'Method', value: method, inline: true },
                    { name: 'Channel', value: channel.toString(), inline: true },
                    { name: 'Verified role', value: verifiedRole.toString(), inline: true },
                    { name: 'Unverified role', value: unverifiedRole.toString(), inline: true }
                );
            if (panelError) embed.addFields({ name: 'Panel refresh', value: panelError.message, inline: false });
            return interaction.editReply({
                embeds: [embed]
            });
        }

        if (subcommand === 'panel') {
            const config = await service.getConfig(guild.id, true);
            const channel = interaction.options.getChannel('channel') || guild.channels.cache.get(config.verification_channel_id);
            if (!channel?.isTextBased?.()) return interaction.editReply('Choose a text channel or configure a verification channel first.');
            try {
                const message = await service.postPanel(guild, channel, interaction.user.id);
                return interaction.editReply(`Verification panel posted in ${channel}: ${message.url}`);
            } catch (error) {
                return interaction.editReply(`Could not post the verification panel: ${error.message}`);
            }
        }

        if (subcommand === 'status') {
            const config = await service.getConfig(guild.id, true);
            const validation = service.validateSetup(guild, config);
            const pending = await bot.database.get(
                "SELECT COUNT(*) AS count FROM verification_sessions WHERE guild_id = ? AND status IN ('pending', 'awaiting_approval')",
                [guild.id]
            ).catch(() => ({ count: 0 }));
            const embed = new EmbedBuilder().setColor(validation.valid && config.verification_enabled ? 0x3fa66b : 0xd97706)
                .setTitle('Verification status')
                .addFields(
                    { name: 'State', value: config.verification_enabled ? 'Enabled' : 'Disabled', inline: true },
                    { name: 'Method', value: config.verification_method, inline: true },
                    { name: 'Pending', value: String(pending?.count || 0), inline: true },
                    { name: 'Verification channel', value: config.verification_channel_id ? `<#${config.verification_channel_id}>` : 'Not configured', inline: true },
                    { name: 'Verified role', value: config.verified_role_id ? `<@&${config.verified_role_id}>` : 'Not configured', inline: true },
                    { name: 'Health', value: validation.valid ? 'Ready' : validation.errors.join('\n'), inline: false }
                );
            return interaction.editReply({ embeds: [embed] });
        }

        return interaction.editReply('Unknown verification action.');
    }
};
