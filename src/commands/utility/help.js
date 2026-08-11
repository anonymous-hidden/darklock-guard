/**
 * /help command.
 *
 * Flow:
 *   /help               - main menu embed + category buttons
 *   category button     - update embed to show commands (interaction.update)
 *   Back button         - update embed back to main menu (interaction.update)
 *   Open-ticket button  - showModal
 *   modal submit        - deferReply -> create ticket -> editReply
 *
 * Custom IDs use the 'dl_help_' prefix so routing is unambiguous.
 */

const {
    SlashCommandBuilder,
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    ApplicationCommandOptionType,
    ApplicationCommandType
} = require('discord.js');

const PREFIX    = 'dl_help';
const ID_CAT    = 'dl_help_cat_';
const ID_BACK   = 'dl_help_back';
const ID_TICKET = 'dl_help_ticket_';
const ID_MODAL  = 'dl_help_modal_';

const CATEGORIES = {
    moderation: {
        label: 'Moderation',
        color: 0xff6b6b,
        description: 'Manage and moderate your community',
        commands: [
            { name: '/mod ban',      desc: 'Ban a member' },
            { name: '/mod kick',     desc: 'Kick a member' },
            { name: '/mod timeout',  desc: 'Timeout a member' },
            { name: '/mod warn',     desc: 'Warn a member' },
            { name: '/mod strike',   desc: 'Issue strike points' },
            { name: '/mod purge',    desc: 'Bulk-delete messages' },
            { name: '/mod lock',     desc: 'Lock a channel' },
            { name: '/mod unlock',   desc: 'Unlock a channel' },
            { name: '/mod unban',    desc: 'Unban by user ID' },
            { name: '/cases',        desc: 'Review moderation history' }
        ]
    },
    security: {
        label: 'Security',
        color: 0x00d4ff,
        description: 'Protection against raids, spam, phishing, and nukes',
        commands: [
            { name: '/security antiraid', desc: 'Raid protection status/config' },
            { name: '/security antispam', desc: 'Spam protection status/config' },
            { name: '/security phishing', desc: 'Phishing protection + scans' },
            { name: '/security quarantine', desc: 'Manage quarantined users' },
            { name: '/security audit', desc: 'Security overview and incidents' },
            { name: '/automod',      desc: 'Advanced auto-moderation controls' },
            { name: '/antinuke',     desc: 'Anti-nuke protection settings' },
            { name: '/admin lockdown', desc: 'Emergency server lockdown' },
            { name: '/verification', desc: 'Configure member verification' },
            { name: '/wordfilter',   desc: 'Manage the word filter' }
        ]
    },
    setup: {
        label: 'Setup',
        color: 0xffd43b,
        description: 'Server configuration and bot setup',
        commands: [
            { name: '/setup start',     desc: 'Interactive setup guide' },
            { name: '/verification configure', desc: 'Set the verification method and deploy its panel' },
            { name: '/verification panel', desc: 'Refresh the current verification panel' },
            { name: '/setup welcome',   desc: 'Configure welcome messages' },
            { name: '/setup goodbye',   desc: 'Configure goodbye messages' },
            { name: '/setup roles',     desc: 'Configure auto-role assignment' },
            { name: '/autorole add',    desc: 'Add a join auto-role' },
            { name: '/reactionroles setup', desc: 'Create a reaction role panel' },
            { name: '/selfrole panel',  desc: 'Create a self-assignable role panel' },
            { name: '/setup logging',   desc: 'Pick the log channel' },
            { name: '/setup language',  desc: 'Set the server language' },
            { name: '/setup tickets',   desc: 'Configure ticket defaults' },
            { name: '/setup view',      desc: 'View current server setup' },
            { name: '/setup template apply', desc: 'Apply a server template (roles, channels, categories)' },
            { name: '/admin',           desc: 'Destructive admin actions' }
        ]
    },
    utility: {
        label: 'Utility',
        color: 0x5865f2,
        description: 'General information and utility commands',
        commands: [
            { name: '/help',        desc: 'Show this help menu' },
            { name: '/ping',        desc: 'Check bot latency' },
            { name: '/serverinfo',  desc: 'View server information' },
            { name: '/userinfo',    desc: 'View user information' },
            { name: '/poll',        desc: 'Create a poll' },
            { name: '/announce',    desc: 'Send an announcement embed' },
            { name: '/invite bot',  desc: 'Get the bot invite link' },
            { name: '/invite support', desc: 'Get the support server link' },
            { name: '/invite dashboard', desc: 'Get dashboard and status links' },
            { name: '/invite tracking', desc: 'Show invite tracking status' },
            { name: '/invite leaderboard', desc: 'Show invite leaderboard' },
            { name: '/invite user', desc: 'Show invite stats for a user' },
            { name: '/schedule',    desc: 'Schedule events and reminders' },
            { name: '/analytics',   desc: 'View server analytics' },
            { name: '/status',      desc: 'Bot uptime and status' }
        ]
    },
    leveling: {
        label: 'Leveling',
        color: 0xa78bfa,
        description: 'XP, ranks, and level roles',
        commands: [
            { name: '/rank',        desc: 'View your rank and XP' },
            { name: '/leaderboard', desc: 'View the server leaderboard' },
            { name: '/xp add',      desc: 'Grant XP to a user (admin)' },
            { name: '/xp remove',   desc: 'Remove XP from a user (admin)' },
            { name: '/xp set',      desc: 'Set a user XP amount (admin)' },
            { name: '/xp levelrole', desc: 'Assign roles by level (admin)' },
            { name: '/xp enable',   desc: 'Enable XP system (admin)' }
        ]
    },
    tickets: {
        label: 'Tickets',
        color: 0x51cf66,
        description: 'Support ticket system',
        commands: [
            { name: '/ticket create', desc: 'Create a support ticket' },
            { name: '/ticket close',  desc: 'Close a ticket' },
            { name: '/ticket claim',  desc: 'Claim a ticket as staff' },
            { name: '/ticket add',    desc: 'Add a user to a ticket' },
            { name: '/ticket remove', desc: 'Remove a user from a ticket' },
            { name: '/ticket transfer', desc: 'Transfer a ticket to another staff member' },
            { name: '/ticket priority', desc: 'Set ticket priority' },
            { name: '/ticket tag', desc: 'Apply a ticket tag' },
            { name: '/ticket transcript', desc: 'Generate a ticket transcript' },
            { name: '/ticket reopen', desc: 'Reopen a closed ticket' },
            { name: '/ticket note', desc: 'Add a private staff note' },
            { name: '/ticket lock', desc: 'Lock a ticket channel' },
            { name: '/ticket unlock', desc: 'Unlock a ticket channel' },
            { name: '/ticket rename', desc: 'Rename a ticket channel' },
            { name: '/ticket flag', desc: 'Flag or escalate a ticket' },
            { name: '/ticket blacklist', desc: 'Manage ticket blacklist (admin)' },
            { name: '/ticket setup',  desc: 'Configure ticket channels/roles' },
            { name: '/ticket stats',  desc: 'View ticket metrics' }
        ]
    }
};

const COMMAND_CATEGORY_OVERRIDES = Object.freeze({
    admin: 'setup',
    autorole: 'setup',
    channelaccess: 'setup',
    language: 'setup',
    reactionroles: 'setup',
    selfrole: 'setup',
    server: 'setup',
    serverbackup: 'setup',
    settings: 'setup',
    setup: 'setup',
    xp: 'leveling',
    rank: 'leveling',
    leaderboard: 'leveling',
    ticket: 'tickets',
    modmail: 'tickets',
    mod: 'moderation',
    security: 'security'
});

function resolveCommandCategory(commandName, command) {
    const normalizedName = String(commandName || '').toLowerCase();
    if (COMMAND_CATEGORY_OVERRIDES[normalizedName]) {
        return COMMAND_CATEGORY_OVERRIDES[normalizedName];
    }

    const source = command?._darklockSourceCategory;
    if (source === 'moderation' || source === 'security') return source;
    if (source === 'admin') return 'setup';
    return 'utility';
}

function flattenCommandPaths(command) {
    if (!command?.data || typeof command.data.toJSON !== 'function') return [];

    const json = command.data.toJSON();
    if (Number(json.type || ApplicationCommandType.ChatInput) !== ApplicationCommandType.ChatInput) {
        return [];
    }

    const root = String(json.name || '').trim();
    if (!root) return [];

    const entries = [];
    let hasCommandContainers = false;
    for (const option of (json.options || [])) {
        if (option.type === ApplicationCommandOptionType.Subcommand) {
            hasCommandContainers = true;
            entries.push({
                commandName: root,
                group: null,
                subcommand: option.name,
                name: `/${root} ${option.name}`,
                description: option.description || json.description
            });
        } else if (option.type === ApplicationCommandOptionType.SubcommandGroup) {
            hasCommandContainers = true;
            for (const subcommand of (option.options || [])) {
                if (subcommand.type !== ApplicationCommandOptionType.Subcommand) continue;
                entries.push({
                    commandName: root,
                    group: option.name,
                    subcommand: subcommand.name,
                    name: `/${root} ${option.name} ${subcommand.name}`,
                    description: subcommand.description || option.description || json.description
                });
            }
        }
    }

    if (!hasCommandContainers) {
        entries.push({
            commandName: root,
            group: null,
            subcommand: null,
            name: `/${root}`,
            description: json.description
        });
    }

    return entries;
}

function hasDefaultCommandPermission(command, interaction) {
    const json = command?.data?.toJSON?.();
    const required = json?.default_member_permissions;
    if (required === null || required === undefined || required === '0') return true;
    if (!interaction?.guild) return false;

    const memberPermissions = interaction.memberPermissions || interaction.member?.permissions;
    if (!memberPermissions?.has) return false;

    try {
        return memberPermissions.has(BigInt(required));
    } catch (_) {
        return false;
    }
}

function createPathInteraction(interaction, entry) {
    return {
        commandName: entry.commandName,
        guild: interaction.guild,
        guildId: interaction.guildId,
        member: interaction.member,
        memberPermissions: interaction.memberPermissions,
        user: interaction.user,
        options: {
            getSubcommandGroup: () => entry.group,
            getSubcommand: () => entry.subcommand
        }
    };
}

async function resolveAvailableCommands(categoryKey, interaction, bot) {
    if (!CATEGORIES[categoryKey]) return [];

    const registry = bot?.commands || interaction?.client?.commands;
    if (!(registry instanceof Map)) return [];

    const permissionCache = new Map();
    const featureCache = new Map();
    const planCache = new Map();
    const available = [];

    for (const [commandName, command] of registry) {
        if (command?.isLegacyStandalone) continue;
        if (resolveCommandCategory(commandName, command) !== categoryKey) continue;
        if (!hasDefaultCommandPermission(command, interaction)) continue;

        if (interaction?.guild && bot?.permissionManager?.isAllowed) {
            if (!permissionCache.has(commandName)) {
                const commandInteraction = createPathInteraction(interaction, {
                    commandName,
                    group: null,
                    subcommand: null
                });
                try {
                    permissionCache.set(
                        commandName,
                        Boolean(await bot.permissionManager.isAllowed(commandInteraction))
                    );
                } catch (error) {
                    bot.logger?.warn?.(`[Help] Permission lookup failed for /${commandName}: ${error.message}`);
                    permissionCache.set(commandName, false);
                }
            }
            if (!permissionCache.get(commandName)) continue;
        }

        if (interaction?.guild && command?.feature && bot?.isFeatureEnabledForGuild) {
            if (!featureCache.has(command.feature)) {
                try {
                    featureCache.set(
                        command.feature,
                        Boolean(await bot.isFeatureEnabledForGuild(interaction.guild.id, command.feature))
                    );
                } catch (error) {
                    bot.logger?.warn?.(`[Help] Feature lookup failed for ${command.feature}: ${error.message}`);
                    featureCache.set(command.feature, false);
                }
            }
            if (!featureCache.get(command.feature)) continue;
        }

        for (const entry of flattenCommandPaths(command)) {
            if (interaction?.guild && bot?.getRequiredPlanForCommand) {
                const pathInteraction = createPathInteraction(interaction, entry);
                const required = bot.getRequiredPlanForCommand(pathInteraction, command);
                const planKey = `${required || 'free'}:${command.rolloutKey || ''}`;

                if ((required || command.rolloutKey) && !planCache.has(planKey)) {
                    if (!bot.checkCommandPlanAccess) {
                        planCache.set(planKey, false);
                    } else {
                        try {
                            const access = await bot.checkCommandPlanAccess(pathInteraction, command);
                            planCache.set(planKey, access?.allowed === true);
                        } catch (error) {
                            bot.logger?.warn?.(`[Help] Plan lookup failed for ${entry.name}: ${error.message}`);
                            planCache.set(planKey, false);
                        }
                    }
                }

                if ((required || command.rolloutKey) && !planCache.get(planKey)) continue;
            }

            available.push(entry);
        }
    }

    return available.sort((a, b) => a.name.localeCompare(b.name));
}

function buildCommandFields(commandsList) {
    if (!commandsList.length) {
        return [{ name: 'Commands', value: 'No commands are available to you in this category.' }];
    }

    const fields = [];
    let current = '';
    for (const command of commandsList) {
        const description = String(command.description || 'No description provided.').trim();
        const line = `**${command.name}** - ${description}`;
        const candidate = current ? `${current}\n${line}` : line;
        if (candidate.length > 1024 && current) {
            fields.push({
                name: fields.length ? 'Commands continued' : 'Commands',
                value: current
            });
            current = line.slice(0, 1024);
        } else {
            current = candidate;
        }
    }

    if (current) {
        fields.push({
            name: fields.length ? 'Commands continued' : 'Commands',
            value: current
        });
    }
    return fields.slice(0, 25);
}

function buildMainEmbed(client) {
    const embed = new EmbedBuilder()
        .setTitle('DarkLock - Help Center')
        .setDescription('Choose a category below to browse available commands.')
        .setColor(0x00d4ff)
        .setTimestamp();

    if (client?.user) {
        embed.setThumbnail(client.user.displayAvatarURL({ size: 256 }));
    }

    const list = Object.values(CATEGORIES)
        .map(c => `**${c.label}** - ${c.description}`)
        .join('\n');

    embed.addFields({ name: 'Categories', value: list });
    embed.setFooter({ text: 'Click a button to explore commands' });
    return embed;
}

function buildCategoryEmbed(key, client, commandsList = []) {
    const cat = CATEGORIES[key];
    if (!cat) return null;

    return new EmbedBuilder()
        .setTitle(`${cat.label} Commands`)
        .setDescription(cat.description)
        .setColor(cat.color)
        .addFields(buildCommandFields(commandsList))
        .setFooter({ text: 'Click Back to return to categories' })
        .setTimestamp();
}

function buildMainComponents() {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${ID_CAT}moderation`).setLabel('Moderation').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${ID_CAT}security`).setLabel('Security').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${ID_CAT}setup`).setLabel('Setup').setStyle(ButtonStyle.Secondary)
    );

    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`${ID_CAT}utility`).setLabel('Utility').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${ID_CAT}leveling`).setLabel('Leveling').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`${ID_CAT}tickets`).setLabel('Tickets').setStyle(ButtonStyle.Secondary)
    );

    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setLabel('Dashboard')
            .setStyle(ButtonStyle.Link)
            .setURL(process.env.DASHBOARD_URL || 'https://admin.darklock.net'),
        new ButtonBuilder()
            .setLabel('Support Server')
            .setStyle(ButtonStyle.Link)
            .setURL('https://discord.gg/Vsq9PUTrgb')
    );

    return [row1, row2, row3];
}

function buildCategoryComponents(key) {
    return [
        new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(ID_BACK)
                .setLabel('Back')
                .setStyle(ButtonStyle.Secondary),
            new ButtonBuilder()
                .setCustomId(`${ID_TICKET}${key}`)
                .setLabel('Open a Support Ticket')
                .setStyle(ButtonStyle.Primary)
        )
    ];
}

function buildTicketModal(key) {
    const cat = CATEGORIES[key] || { label: 'General' };

    const modal = new ModalBuilder()
        .setCustomId(`${ID_MODAL}${key}`)
        .setTitle('Open a Support Ticket');

    modal.addComponents(
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('subject')
                .setLabel('Subject')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('Brief description of your issue')
                .setMinLength(5)
                .setMaxLength(100)
                .setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('category')
                .setLabel('Topic')
                .setStyle(TextInputStyle.Short)
                .setValue(cat.label)
                .setMaxLength(100)
                .setRequired(true)
        ),
        new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId('description')
                .setLabel('Description')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('Describe your issue in detail...')
                .setMinLength(10)
                .setMaxLength(2000)
                .setRequired(true)
        )
    );

    return modal;
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('help')
        .setDescription('Get help with bot commands')
        .addStringOption(opt =>
            opt.setName('category')
                .setDescription('Jump directly to a category')
                .setRequired(false)
                .addChoices(
                    ...Object.entries(CATEGORIES).map(([key, cat]) => ({
                        name: cat.label,
                        value: key
                    }))
                )
        ),

    PREFIX, ID_CAT, ID_BACK, ID_TICKET, ID_MODAL, CATEGORIES,
    buildMainEmbed, buildCategoryEmbed, buildCommandFields,
    buildMainComponents, buildCategoryComponents, buildTicketModal,
    flattenCommandPaths, resolveAvailableCommands, resolveCommandCategory,

    async execute(interaction, bot) {
        const key = interaction.options.getString('category');
        if (key && CATEGORIES[key]) {
            const commandsList = await resolveAvailableCommands(key, interaction, bot);
            return interaction.reply({
                embeds: [buildCategoryEmbed(key, interaction.client, commandsList)],
                components: buildCategoryComponents(key),
                ephemeral: true
            });
        }
        return interaction.reply({
            embeds: [buildMainEmbed(interaction.client)],
            components: buildMainComponents(),
            ephemeral: true
        });
    }
};
