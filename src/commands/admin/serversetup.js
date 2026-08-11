const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { applySetupTemplate, TEMPLATE_CHOICES, ROLE_MODE_CHOICES } = require('../../utils/setupTemplates');

module.exports = {
    deprecated: true,
    newCommand: '/setup template apply',
    data: new SlashCommandBuilder()
        .setName('serversetup')
        .setDescription('🏗️ Complete server setup with channels, roles, and categories')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addStringOption(option =>
            option.setName('template')
                .setDescription('Server template type')
                .setRequired(true)
                .addChoices(...TEMPLATE_CHOICES))
        .addStringOption(option =>
            option.setName('roles')
                .setDescription('How to handle roles')
                .setRequired(false)
                .addChoices(...ROLE_MODE_CHOICES))
        .addBooleanOption(option =>
            option.setName('keep_existing')
                .setDescription('Keep existing channels and roles? (default: false)')
                .setRequired(false)),

    async execute(interaction) {
        return applySetupTemplate(interaction);
    }
};
