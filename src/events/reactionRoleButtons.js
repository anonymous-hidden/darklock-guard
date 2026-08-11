const { getEntitlementService } = require('../services/entitlements');

async function hasCurrentPro(bot, guildId) {
    try {
        const entitlement = await getEntitlementService(bot).guildHasTier(guildId, 'pro');
        return entitlement.state === 'current' && entitlement.allowed === true;
    } catch (error) {
        bot?.logger?.warn?.('[ReactionRoles] Entitlement check unavailable; paid action skipped.');
        return false;
    }
}

module.exports = async function handleReactionRoleButton(interaction) {
    if (!interaction.isButton() || !interaction.customId.startsWith('rr_')) return;

    try {
        await interaction.deferReply({ ephemeral: true });

        const bot = interaction.client.bot;
        if (!await hasCurrentPro(bot, interaction.guild?.id)) {
            return await interaction.editReply({ content: 'Reaction roles are currently unavailable for this server.' });
        }

        const reactionConfig = bot?.configService
            ? await bot.configService.resolveEffective(interaction.guild.id)
            : await interaction.client.database.getGuildConfig(interaction.guild.id);
        if (!(reactionConfig?.reaction_roles_enabled || reactionConfig?.reactionroles_enabled)) {
            return await interaction.editReply({ content: 'Reaction roles are currently disabled for this server.' });
        }

        // customId format: rr_<panelId>_<roleId>
        // roleId is always a numeric Discord snowflake, so split it off from the end.
        const body = interaction.customId.slice(3); // strip 'rr_'
        const lastSep = body.lastIndexOf('_');
        if (lastSep === -1) {
            return await interaction.editReply({ content: '❌ Invalid button.' });
        }
        const panelId = body.slice(0, lastSep);
        const roleId = body.slice(lastSep + 1);

        // Get panel
        const panel = await interaction.client.database.get(
            'SELECT * FROM reaction_role_panels WHERE panel_id = ? AND guild_id = ?',
            [panelId, interaction.guild.id]
        );

        if (!panel) {
            return await interaction.editReply({ content: '❌ This panel no longer exists!' });
        }

        // Get role mapping
        const roleMapping = await interaction.client.database.get(
            'SELECT * FROM reaction_role_mappings WHERE panel_id = ? AND role_id = ?',
            [panelId, roleId]
        );

        if (!roleMapping) {
            return await interaction.editReply({ content: '❌ This role is no longer available!' });
        }

        const role = interaction.guild.roles.cache.get(roleId);
        if (!role) {
            return await interaction.editReply({ content: '❌ Role not found!' });
        }

        const member = interaction.member;
        const hasRole = member.roles.cache.has(role.id);

        // Check if single mode - remove other roles from this panel
        if (!hasRole && panel.mode === 'single') {
            const allRoles = await interaction.client.database.all(
                'SELECT role_id FROM reaction_role_mappings WHERE panel_id = ?',
                [panel.panel_id]
            );

            let removedRoles = [];
            for (const r of allRoles) {
                if (r.role_id !== role.id && member.roles.cache.has(r.role_id)) {
                    const otherRole = interaction.guild.roles.cache.get(r.role_id);
                    if (otherRole) {
                        await member.roles.remove(otherRole).catch(console.error);
                        removedRoles.push(otherRole.name);
                    }
                }
            }

            if (removedRoles.length > 0) {
                await member.roles.add(role);
                return await interaction.editReply({ 
                    content: `✅ You've been given the **${role.name}** role!\n❌ Removed: ${removedRoles.join(', ')} (single role mode)` 
                });
            }
        }

        // Toggle the role
        if (hasRole) {
            await member.roles.remove(role);
            console.log(`Removed role ${role.name} from ${member.user.username} via button`);
            await interaction.editReply({ content: `❌ The **${role.name}** role has been removed!` });
        } else {
            await member.roles.add(role);
            console.log(`Added role ${role.name} to ${member.user.username} via button`);
            await interaction.editReply({ content: `✅ You've been given the **${role.name}** role!` });
        }
    } catch (error) {
        console.error('Error handling reaction role button:', error);
        
        if (interaction.deferred) {
            await interaction.editReply({ content: '❌ Failed to assign role. Please try again later.' });
        } else {
            await interaction.reply({ content: '❌ Failed to assign role. Please try again later.', ephemeral: true });
        }
    }
};
