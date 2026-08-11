'use strict';

const crypto = require('crypto');

// Quarantined from src/dashboard/dashboard.js. Refreshing a reusable web
// verification link weakens the single-session challenge model.
module.exports = async function legacyWebVerifyRefresh(bot, req, res) {
    try {
        const { token, guildId, userId } = req.body;
        if (!token && (!guildId || !userId)) {
            return res.status(400).json({ error: 'Token or guild/user IDs required' });
        }

        const session = token
            ? await bot.database?.get('SELECT * FROM verification_sessions WHERE token = ?', [token])
            : await bot.database?.get(
                `SELECT * FROM verification_sessions
                 WHERE guild_id = ? AND user_id = ? AND status = 'pending'
                 ORDER BY created_at DESC LIMIT 1`,
                [guildId, userId]
            );
        if (!session || session.status !== 'pending') {
            return res.status(404).json({ error: 'Invalid session' });
        }

        const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        let code = '';
        for (let index = 0; index < 6; index += 1) {
            code += alphabet.charAt(crypto.randomInt(alphabet.length));
        }
        const codeHash = crypto.createHash('sha256').update(code.toLowerCase()).digest('hex');
        const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
        await bot.database?.run(
            'UPDATE verification_sessions SET code_hash = ?, expires_at = ?, attempts = 0 WHERE id = ?',
            [codeHash, expiresAt, session.id]
        );
        return res.json({ success: true, expiresAt, captchaCode: code });
    } catch (error) {
        bot.logger?.error('Legacy web verification refresh failed:', error);
        return res.status(500).json({ error: 'Server error' });
    }
};
