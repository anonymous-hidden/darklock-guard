const { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getDiscordLocaleChoices } = require('../../i18n/locale-registry');

/**
 * Language Command
 * Sets the server language which affects all bot responses
 */
module.exports = {
    data: new SlashCommandBuilder()
        .setName('language')
        .setDescription('Set the server language for bot responses')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
        .addSubcommand(sub => sub
            .setName('set')
            .setDescription('Set the server language')
            .addStringOption(opt => opt
                .setName('language')
                .setDescription('Language to use')
                .setRequired(true)
                .addChoices(...getDiscordLocaleChoices())))
        .addSubcommand(sub => sub
            .setName('current')
            .setDescription('View current server language'))
        .addSubcommand(sub => sub
            .setName('view')
            .setDescription('View current server language'))
        .addSubcommand(sub => sub
            .setName('list')
            .setDescription('List all supported languages')),

    async execute(interaction, bot) {
        const sub = interaction.options.getSubcommand();
        const langSystem = bot?.languageSystem || interaction.client.languageSystem;

        if (!langSystem) {
            const message = interaction.t?.('errors.systemNotInitialized') || 'The language system is not initialized.';
            return interaction.reply({ content: message, ephemeral: true });
        }

        switch (sub) {
            case 'set':
                return this.handleSet(interaction, langSystem);
            case 'current':
            case 'view':
                return this.handleCurrent(interaction, langSystem);
            case 'list':
                return this.handleList(interaction, langSystem);
        }
    },

    async handleSet(interaction, langSystem) {
        const language = interaction.options.getString('language');
        const guildId = interaction.guildId;

        const result = await langSystem.setLanguage(guildId, language, interaction.user.id);

        if (!result.success) {
            const t = await langSystem.createTranslator(guildId);
            const message = result.error === 'Database error'
                ? t('errors.operationFailed')
                : t('language.invalid', {
                    language,
                    available: langSystem.supportedLanguages.join(', ')
                });
            return interaction.reply({
                content: `❌ ${message}`,
                ephemeral: true
            });
        }

        const t = await langSystem.createTranslator(guildId);
        const info = langSystem.getLanguageInfo(language);

        const embed = new EmbedBuilder()
            .setTitle(`🌐 ${t('language.updated')}`)
            .setColor(0x00FF00)
            .setDescription(t('language.set', {
                flag: info.flag,
                native: info.native,
                language: info.native
            }))
            .setFooter({ text: t('language.updatedFooter') })
            .setTimestamp();

        return interaction.reply({ embeds: [embed] });
    },

    async handleCurrent(interaction, langSystem) {
        const guildId = interaction.guildId;
        const language = await langSystem.getLanguage(guildId);
        const info = langSystem.getLanguageInfo(language);
        const t = await langSystem.createTranslator(guildId);

        const embed = new EmbedBuilder()
            .setTitle(`🌐 ${t('language.title')}`)
            .setColor(0x5865F2)
            .setDescription(t('language.current', {
                flag: info.flag,
                native: info.native,
                language: info.native,
                code: language
            }))
            .setTimestamp();

        return interaction.reply({ embeds: [embed] });
    },

    async handleList(interaction, langSystem) {
        const languages = langSystem.getSupportedLanguages();
        const guildId = interaction.guildId;
        const currentLang = await langSystem.getLanguage(guildId);
        const t = await langSystem.createTranslator(guildId);

        const embed = new EmbedBuilder()
            .setTitle(`🌐 ${t('language.list')}`)
            .setColor(0x5865F2)
            .setDescription(languages.map(l => {
                const current = l.code === currentLang ? ` ${t('language.currentMarker')}` : '';
                return `${l.flag} **${l.native}** (${l.name}) - \`${l.code}\`${current}`;
            }).join('\n'))
            .setFooter({ text: t('language.listFooter') })
            .setTimestamp();

        return interaction.reply({ embeds: [embed] });
    }
};
