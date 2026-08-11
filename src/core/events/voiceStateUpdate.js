/**
 * Voice State Update Event Handler
 * Tracks voice activity for analytics and monitoring
 */

const { getEntitlementService } = require('../../services/entitlements');

async function hasCurrentEnterprise(bot, guildId) {
    if (!guildId) return false;

    try {
        const entitlement = await getEntitlementService(bot).guildHasTier(guildId, 'enterprise');
        return entitlement.state === 'current' && entitlement.allowed === true;
    } catch (error) {
        bot?.logger?.warn?.('[VoiceMonitor] Entitlement check unavailable; paid monitoring skipped.');
        return false;
    }
}

module.exports = {
    name: 'voiceStateUpdate',
    once: false,
    async execute(oldState, newState, bot) {
        try {
            // Voice monitoring system
            const guildId = newState?.guild?.id || oldState?.guild?.id;
            if (bot.voiceMonitor && await hasCurrentEnterprise(bot, guildId)) {
                await bot.voiceMonitor.handleVoiceUpdate(oldState, newState);
            }

            // Analytics tracking
            if (bot.analyticsManager) {
                await bot.analyticsManager.trackVoiceActivity(oldState, newState);
            }
        } catch (error) {
            bot.logger.error('Error in voice state handler:', error);
        }
    }
};
