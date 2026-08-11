'use strict';

const { resolveGuildEntitlement, applyEntitlementMask } = require('./tier-enforcement');

async function getRuntimeGuildConfig(bot, guildId) {
    if (!bot || !guildId) return {};

    if (typeof bot.configService?.resolveEffective === 'function') {
        try {
            const effective = await bot.configService.resolveEffective(guildId);
            if (effective) return effective;
        } catch (error) {
            bot.logger?.warn?.('[RuntimeConfig] Effective config lookup failed:', error.message || error);
        }
    }

    const raw = await bot.database?.getGuildConfig?.(guildId);
    const entitlement = await resolveGuildEntitlement(bot, guildId);
    return applyEntitlementMask(raw || {}, entitlement);
}

module.exports = { getRuntimeGuildConfig };
