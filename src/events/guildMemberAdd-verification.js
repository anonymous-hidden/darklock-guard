'use strict';

module.exports = {
    name: 'guildMemberAdd',
    once: false,
    async execute(member, bot) {
        if (!bot.verificationService) return;
        return bot.verificationService.handleMemberJoin(member);
    },
    async handleVerificationButtons(interaction, bot) {
        if (!interaction.isButton?.() || !bot.verificationService) return false;
        if (!interaction.customId.startsWith('darklock_verify_staff_') && !interaction.customId.startsWith('verify_allow_') && !interaction.customId.startsWith('verify_deny_')) return false;
        await bot.verificationService.handleStaffButton(interaction);
        return true;
    }
};
