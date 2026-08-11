const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { applySetupTemplate, TEMPLATE_CHOICES, ROLE_MODE_CHOICES } = require('../../utils/setupTemplates');

/**
 * /server setup — free, all-in-one server setup.
 *
 * Builds a ready-to-go server for a chosen community type (gaming, business,
 * large community, education, creative, development, general). Creates roles
 * with sensible permissions, categories, text/voice channels, ticket support
 * channels and logging channels (mod-logs, join-leave-logs, audit-log,
 * ticket-logs, ticket-transcripts), posts default rules, and wires
 * verification.
 *
 * This command is intentionally FREE: the top-level command name `server` is
 * not present in bot.js `planRequirements` / `subcommandPlanRequirements`, so
 * `getRequiredPlanForCommand` resolves it to no required plan. Do NOT add a
 * `requiredPlan` / `premium` field here, or a `server` entry to those maps, or
 * it will stop being free.
 */
module.exports = {
    data: new SlashCommandBuilder()
        .setName('server')
        .setDescription('🏗️ All-in-one server setup — roles, permissions, channels, tickets & logging')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addSubcommand(subcommand =>
            subcommand
                .setName('setup')
                .setDescription('Build a ready-to-go server for your community type (free)')
                .addStringOption(option =>
                    option.setName('template')
                        .setDescription('Type of server to build (gaming, business, large community, and more)')
                        .setRequired(true)
                        .addChoices(...TEMPLATE_CHOICES))
                .addStringOption(option =>
                    option.setName('roles')
                        .setDescription('How to handle roles (default: create template roles)')
                        .setRequired(false)
                        .addChoices(...ROLE_MODE_CHOICES))
                .addBooleanOption(option =>
                    option.setName('keep_existing')
                        .setDescription('Keep existing channels and roles instead of replacing them (default: false)')
                        .setRequired(false))),

    async execute(interaction) {
        const subcommand = interaction.options.getSubcommand();

        if (subcommand === 'setup') {
            // applySetupTemplate reads the `template`, `roles` and `keep_existing`
            // options directly from the interaction and handles its own deferral,
            // permission checks, progress embed and error reporting.
            return applySetupTemplate(interaction);
        }

        return interaction.reply({ content: '❌ Unknown subcommand.', ephemeral: true });
    }
};
