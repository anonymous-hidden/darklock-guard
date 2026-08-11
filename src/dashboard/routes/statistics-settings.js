'use strict';

const SETTINGS_WARNING = 'Turning this on disables optional server statistics and may make charts, trends, and analytics unavailable. Security logs and required moderation records may still be kept for safety and abuse prevention.';
const CHART_WARNING = 'Server statistics collection is disabled in settings, so this chart may be unavailable or incomplete.';
const DISABLED_SERIES = Object.freeze([
    'memberActivity',
    'commandUsage',
    'hourlyActivity',
    'topCommands'
]);

function asyncRoute(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function normalizeDisabled(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
}

async function readPreference(dashboard, guildId) {
    if (dashboard.bot.configService) {
        const config = await dashboard.bot.configService.get(guildId, true);
        return normalizeDisabled(config?.optional_stats_disabled);
    }

    const row = await dashboard.bot.database?.get(
        'SELECT optional_stats_disabled FROM guild_configs WHERE guild_id = ?',
        [guildId]
    );
    return normalizeDisabled(row?.optional_stats_disabled);
}

function responseBody(guildId, disabled) {
    return {
        success: true,
        guildId,
        disabled,
        status: disabled ? 'disabled' : 'enabled',
        warning: SETTINGS_WARNING,
        chartWarning: CHART_WARNING,
        disabledSeries: disabled ? [...DISABLED_SERIES] : []
    };
}

module.exports = function registerStatisticsSettingsRoutes(dashboard) {
    const { app, bot } = dashboard;

    app.get(
        '/api/guild/:guildId/statistics-settings',
        dashboard._requireGuildAccess({ readOnly: true }),
        asyncRoute(async (req, res) => {
            if (!bot.database && !bot.configService) {
                return res.status(503).json({ error: 'Statistics settings are unavailable' });
            }

            const disabled = await readPreference(dashboard, req.guildId);
            return res.json(responseBody(req.guildId, disabled));
        })
    );

    app.put(
        '/api/guild/:guildId/statistics-settings',
        dashboard._requireGuildAccess({ adminOnly: true }),
        asyncRoute(async (req, res) => {
            if (typeof req.body?.disabled !== 'boolean') {
                return res.status(400).json({ error: 'disabled must be a boolean' });
            }
            if (!bot.database && !bot.configService) {
                return res.status(503).json({ error: 'Statistics settings are unavailable' });
            }

            const disabled = req.body.disabled;
            const actorId = dashboard.getRequestUserId(req) || 'dashboard';

            if (bot.configService) {
                const result = await bot.configService.update(
                    req.guildId,
                    { optional_stats_disabled: disabled },
                    actorId
                );
                if (!result?.success) {
                    return res.status(500).json({
                        error: result?.errors?.[0] || 'Could not save statistics preference'
                    });
                }
            } else {
                await bot.database.updateGuildConfig(req.guildId, {
                    optional_stats_disabled: disabled
                });
            }

            bot.analyticsManager?.setOptionalStatsDisabled(req.guildId, disabled);
            return res.json(responseBody(req.guildId, disabled));
        })
    );
};

module.exports.SETTINGS_WARNING = SETTINGS_WARNING;
module.exports.CHART_WARNING = CHART_WARNING;
module.exports.DISABLED_SERIES = DISABLED_SERIES;
