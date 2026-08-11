const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');

function stripTrailingSlash(url) {
    return String(url || '').replace(/\/+$/, '');
}

function getPublicBaseUrl() {
    return stripTrailingSlash(
        process.env.WEB_VERIFY_BASE_URL ||
        process.env.BASE_URL ||
        'https://darklock.net'
    );
}

function getBotInviteUrl(interaction) {
    const configured = process.env.BOT_INVITE_URL;
    if (configured) return configured;

    const clientId = process.env.CLIENT_ID || process.env.DISCORD_CLIENT_ID || interaction.client.user?.id;
    return clientId
        ? `https://discord.com/oauth2/authorize?client_id=${clientId}&permissions=8&scope=bot%20applications.commands`
        : getPublicBaseUrl();
}

function getSupportUrl() {
    return process.env.SUPPORT_SERVER_URL || process.env.SUPPORT_INVITE_URL || 'https://discord.gg/Vsq9PUTrgb';
}

function getDashboardUrl() {
    return process.env.DASHBOARD_URL || `${getPublicBaseUrl()}/dashboard`;
}

function getStatusUrl() {
    return `${getPublicBaseUrl()}/platform/status`;
}

function buildUnavailableEmbed(reason) {
    return new EmbedBuilder()
        .setTitle('Invite Tracking Unavailable')
        .setColor(0xffa200)
        .setDescription(reason)
        .addFields({ name: 'Platform Status', value: getStatusUrl() })
        .setTimestamp();
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('invite')
        .setDescription('Invite links and invite tracking tools')
        .addSubcommand(sub => sub
            .setName('bot')
            .setDescription('Get the bot invite link'))
        .addSubcommand(sub => sub
            .setName('support')
            .setDescription('Get the support server link'))
        .addSubcommand(sub => sub
            .setName('dashboard')
            .setDescription('Get the dashboard and platform status links'))
        .addSubcommand(sub => sub
            .setName('tracking')
            .setDescription('Show invite tracking status for this server'))
        .addSubcommand(sub => sub
            .setName('leaderboard')
            .setDescription('Show the invite leaderboard for this server'))
        .addSubcommand(sub => sub
            .setName('user')
            .setDescription('Show invite stats for a user')
            .addUserOption(opt => opt
                .setName('user')
                .setDescription('User to check (defaults to yourself)')
                .setRequired(false))),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand();

        switch (sub) {
            case 'bot':
                return this.handleBotInvite(interaction);
            case 'support':
                return this.handleSupport(interaction);
            case 'dashboard':
                return this.handleDashboard(interaction);
            case 'tracking':
                return this.handleTracking(interaction);
            case 'leaderboard':
                return this.handleLeaderboard(interaction);
            case 'user':
                return this.handleUser(interaction);
            default:
                return interaction.reply({ content: '❌ Unknown subcommand.', ephemeral: true });
        }
    },

    async handleBotInvite(interaction) {
        const embed = new EmbedBuilder()
            .setTitle('Invite DarkLock')
            .setColor(0x5865F2)
            .setDescription(getBotInviteUrl(interaction))
            .setTimestamp();

        return interaction.reply({ embeds: [embed], ephemeral: true });
    },

    async handleSupport(interaction) {
        const embed = new EmbedBuilder()
            .setTitle('DarkLock Support Server')
            .setColor(0x5865F2)
            .setDescription(getSupportUrl())
            .setTimestamp();

        return interaction.reply({ embeds: [embed], ephemeral: true });
    },

    async handleDashboard(interaction) {
        const embed = new EmbedBuilder()
            .setTitle('DarkLock Links')
            .setColor(0x5865F2)
            .addFields(
                { name: 'Dashboard', value: getDashboardUrl() },
                { name: 'Platform Status', value: getStatusUrl() }
            )
            .setTimestamp();

        return interaction.reply({ embeds: [embed], ephemeral: true });
    },

    async handleTracking(interaction) {
        const tracker = interaction.client.inviteTracker;
        if (!tracker) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('Invite tracker is not initialized on this bot instance.')],
                ephemeral: true
            });
        }

        if (!interaction.guildId) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('Invite tracking can only be viewed inside a server.')],
                ephemeral: true
            });
        }

        const config = await tracker.getConfig(interaction.guildId).catch(() => null);
        const enabled = !!config?.enabled;
        const logChannel = config?.log_channel_id ? `<#${config.log_channel_id}>` : 'Not configured';

        const embed = new EmbedBuilder()
            .setTitle('Invite Tracking Status')
            .setColor(enabled ? 0x57f287 : 0xffa200)
            .addFields(
                { name: 'Available', value: 'Yes', inline: true },
                { name: 'Enabled', value: enabled ? 'Yes' : 'No', inline: true },
                { name: 'Log Channel', value: logChannel, inline: true },
                { name: 'Platform Status', value: getStatusUrl(), inline: false }
            )
            .setTimestamp();

        if (!config) {
            embed.setDescription('Tracking is installed but not configured for this server yet.');
        }

        return interaction.reply({ embeds: [embed], ephemeral: true });
    },

    async handleLeaderboard(interaction) {
        const tracker = interaction.client.inviteTracker;
        if (!tracker || !interaction.guildId) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('Invite leaderboard is only available when tracking is active in a server.')],
                ephemeral: true
            });
        }

        const config = await tracker.getConfig(interaction.guildId).catch(() => null);
        if (!config?.enabled) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('Invite tracking is not enabled for this server.')],
                ephemeral: true
            });
        }

        const leaderboard = await tracker.getLeaderboard(interaction.guildId, 15);
        if (!leaderboard.length) {
            return interaction.reply({
                content: '📊 Invite tracking is enabled, but there is no leaderboard data yet.',
                ephemeral: true
            });
        }

        const lines = leaderboard.map((entry, idx) => {
            const rank = idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : `**${idx + 1}.**`;
            return `${rank} <@${entry.inviter_id}> - **${entry.effective_invites}** invites`;
        });

        const embed = new EmbedBuilder()
            .setTitle('🏆 Invite Leaderboard')
            .setColor(0xFFD700)
            .setDescription(lines.join('\n'))
            .setTimestamp();

        return interaction.reply({ embeds: [embed], ephemeral: true });
    },

    async handleUser(interaction) {
        const tracker = interaction.client.inviteTracker;
        if (!tracker || !interaction.guildId) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('User invite stats are only available in servers with invite tracking.')],
                ephemeral: true
            });
        }

        const config = await tracker.getConfig(interaction.guildId).catch(() => null);
        if (!config?.enabled) {
            return interaction.reply({
                embeds: [buildUnavailableEmbed('Invite tracking is not enabled for this server.')],
                ephemeral: true
            });
        }

        const user = interaction.options.getUser('user') || interaction.user;
        const stats = await tracker.getInviterStats(interaction.guildId, user.id);
        const invitedUsers = await tracker.getInvitedUsers(interaction.guildId, user.id).catch(() => []);
        const invitedBy = await tracker.getInviter(interaction.guildId, user.id).catch(() => null);
        const effective = stats.regular_invites + stats.bonus_invites - stats.fake_invites - stats.left_invites;

        const embed = new EmbedBuilder()
            .setTitle(`📊 Invite Stats for ${user.username}`)
            .setThumbnail(user.displayAvatarURL({ dynamic: true }))
            .setColor(0x5865F2)
            .addFields(
                { name: 'Effective Invites', value: `**${effective}**`, inline: true },
                { name: 'Regular', value: `${stats.regular_invites}`, inline: true },
                { name: 'Bonus', value: `${stats.bonus_invites}`, inline: true },
                { name: 'Fake', value: `${stats.fake_invites}`, inline: true },
                { name: 'Left', value: `${stats.left_invites}`, inline: true },
                { name: 'Total Tracked', value: `${stats.total_invites}`, inline: true },
                { name: 'Users Invited', value: `${invitedUsers.length}`, inline: true },
                { name: 'Invited By', value: invitedBy ? `<@${invitedBy}>` : 'Unknown', inline: true }
            )
            .setFooter({ text: 'Effective = Regular + Bonus - Fake - Left' })
            .setTimestamp();

        return interaction.reply({ embeds: [embed], ephemeral: true });
    }
};
