'use strict';

// Quarantined from src/bot.js. The active handler rejects these retired
// verify_user_* controls so stale Discord messages cannot complete verification.
module.exports = async function handleLegacyVerifyUserButton(bot, interaction) {
    const parts = interaction.customId.split('_');
    if (parts.length < 4) return null;

    const guildId = parts[2];
    const targetUserId = parts[3];
    if (interaction.user.id !== targetUserId) {
        return interaction.reply({ content: 'This verification button is not for you.', ephemeral: true });
    }

    const pending = await bot.database.get(
        `SELECT * FROM verification_queue
         WHERE guild_id = ? AND user_id = ? AND status = 'pending'
         ORDER BY created_at DESC LIMIT 1`,
        [guildId, targetUserId]
    );
    if (!pending) return interaction.reply({ content: 'No active verification challenge found.', ephemeral: true });

    const isExpired = pending.expires_at && new Date(pending.expires_at).getTime() < Date.now();
    if (isExpired) {
        await bot.database.run(
            `UPDATE verification_queue
             SET status = 'expired', completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
            [pending.id]
        );
        return interaction.reply({ content: 'Verification challenge expired. Ask staff to resend.', ephemeral: true });
    }

    const guild = bot.client.guilds.cache.get(guildId);
    const member = await guild?.members.fetch(targetUserId).catch(() => null);
    if (!member) return interaction.reply({ content: 'You are no longer in the server.', ephemeral: true });

    await bot.userVerification.markVerified(member, 'button');
    await bot.database.run(
        `UPDATE verification_queue
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [pending.id]
    );
    return interaction.reply({ content: 'You are now verified. Welcome.', ephemeral: true });
};
