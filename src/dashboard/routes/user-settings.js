const PREFERENCE_SCOPE = '__dashboard__';

const DASHBOARD_DEFAULTS = Object.freeze({
    theme: 'dark',
    accentColor: '#4f7cff',
    fontScale: 100,
    compactMode: false,
    reduceMotion: false,
    highContrast: false,
    dashboardAlerts: true,
    desktopNotifications: false
});

const ALLOWED_ACCENTS = new Set(['#4f7cff', '#22a06b', '#0f9fd6', '#c47a16', '#c13c4a']);
const ALLOWED_THEMES = new Set(['dark', 'light', 'system', 'auto']);
const ALLOWED_FONT_SCALES = new Set([90, 100, 110, 120]);

function normalizeDashboardPreferences(input) {
    const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
    const requestedTheme = ALLOWED_THEMES.has(source.theme) ? source.theme : DASHBOARD_DEFAULTS.theme;
    const fontScale = Number(source.fontScale);
    const booleanValue = (key) => typeof source[key] === 'boolean' ? source[key] : DASHBOARD_DEFAULTS[key];

    return {
        ...DASHBOARD_DEFAULTS,
        theme: requestedTheme === 'auto' ? 'system' : requestedTheme,
        accentColor: ALLOWED_ACCENTS.has(source.accentColor) ? source.accentColor : DASHBOARD_DEFAULTS.accentColor,
        fontScale: ALLOWED_FONT_SCALES.has(fontScale) ? fontScale : DASHBOARD_DEFAULTS.fontScale,
        compactMode: booleanValue('compactMode'),
        reduceMotion: booleanValue('reduceMotion'),
        highContrast: booleanValue('highContrast'),
        dashboardAlerts: booleanValue('dashboardAlerts'),
        desktopNotifications: booleanValue('desktopNotifications')
    };
}

function preferenceUserId(req) {
    return req.user?.discordId || req.user?.userId || req.user?.id || null;
}

function registerUserSettingsRoutes(dashboard) {
    const { app, bot } = dashboard;

    app.get('/api/user/settings', async (req, res) => {
        const userId = preferenceUserId(req);
        if (!userId) return res.status(401).json({ error: 'Authentication required' });

        try {
            const row = await bot.database.get(
                'SELECT preferences_json FROM user_preferences WHERE user_id = ? AND guild_id = ?',
                [userId, PREFERENCE_SCOPE]
            );
            let stored = {};
            try {
                stored = JSON.parse(row?.preferences_json || '{}');
            } catch (_) {
                stored = {};
            }
            return res.json({ success: true, settings: normalizeDashboardPreferences(stored) });
        } catch (error) {
            bot.logger?.error?.('Dashboard preference load failed:', error?.message || error);
            return res.status(500).json({ error: 'Unable to load dashboard settings' });
        }
    });

    app.post('/api/user/settings', async (req, res) => {
        const userId = preferenceUserId(req);
        if (!userId) return res.status(401).json({ error: 'Authentication required' });

        try {
            const settings = normalizeDashboardPreferences(req.body);
            await bot.database.run(`
                INSERT INTO user_preferences (user_id, guild_id, preferences_json, updated_at)
                VALUES (?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(user_id, guild_id) DO UPDATE SET
                    preferences_json = excluded.preferences_json,
                    updated_at = CURRENT_TIMESTAMP
            `, [userId, PREFERENCE_SCOPE, JSON.stringify(settings)]);
            return res.json({ success: true, settings });
        } catch (error) {
            bot.logger?.error?.('Dashboard preference save failed:', error?.message || error);
            return res.status(500).json({ error: 'Unable to save dashboard settings' });
        }
    });
}

module.exports = registerUserSettingsRoutes;
module.exports.DASHBOARD_DEFAULTS = DASHBOARD_DEFAULTS;
module.exports.PREFERENCE_SCOPE = PREFERENCE_SCOPE;
module.exports.normalizeDashboardPreferences = normalizeDashboardPreferences;
