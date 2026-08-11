'use strict';

function asyncRoute(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

module.exports = function registerLanguageRoutes(dashboard) {
    const { app, bot } = dashboard;

    app.get(
        '/api/guild/:guildId/language',
        dashboard._requireGuildAccess({ readOnly: true }),
        asyncRoute(async (req, res) => {
            if (!bot.languageSystem) {
                return res.status(503).json({ error: 'Language service is unavailable' });
            }

            const language = await bot.languageSystem.getLanguage(req.guildId);
            return res.json({
                language,
                supportedLanguages: [...bot.languageSystem.supportedLanguages]
            });
        })
    );

    app.put(
        '/api/guild/:guildId/language',
        dashboard._requireGuildAccess(),
        asyncRoute(async (req, res) => {
            if (!bot.languageSystem) {
                return res.status(503).json({ error: 'Language service is unavailable' });
            }

            const result = await bot.languageSystem.setLanguage(
                req.guildId,
                req.body?.language,
                dashboard.getRequestUserId(req) || 'dashboard'
            );

            if (!result.success) {
                const databaseFailure = result.error === 'Database error';
                return res.status(databaseFailure ? 500 : 400).json({
                    error: databaseFailure ? 'Could not save language' : result.error
                });
            }

            return res.json({ success: true, language: result.language });
        })
    );
};
