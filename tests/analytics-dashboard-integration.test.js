'use strict';

const fs = require('fs');
const path = require('path');
const AnalyticsManager = require('../src/utils/AnalyticsManager');
const ConfigService = require('../src/services/ConfigService');
const Database = require('../src/database/database');
const MigrationRunner = require('../src/database/MigrationRunner');

const ROOT = path.join(__dirname, '..');

describe('analytics privacy dashboard integration', () => {
    test('schema, write allowlist, and migration agree on the preference key', async () => {
        const configService = new ConfigService({});
        expect(configService.schema.optional_stats_disabled).toEqual({
            type: 'boolean',
            default: false
        });
        expect(Database.VALID_CONFIG_COLUMNS.has('optional_stats_disabled')).toBe(true);

        const runner = new MigrationRunner({}, { info() {}, warn() {}, error() {} });
        runner.safeAddColumn = jest.fn().mockResolvedValue(undefined);
        const migration = runner.getMigrations().find(item => item.version === '033_optional_statistics_preference');
        expect(migration).toBeDefined();

        await migration.up();

        expect(runner.safeAddColumn).toHaveBeenCalledWith(
            'guild_configs',
            'optional_stats_disabled',
            'INTEGER NOT NULL DEFAULT 0'
        );
    });

    test('collection state identifies every optional chart series', async () => {
        jest.spyOn(AnalyticsManager.prototype, 'startCleanupInterval').mockImplementation(() => {});
        const manager = new AnalyticsManager({
            database: { get: jest.fn().mockResolvedValue({ optional_stats_disabled: 1 }) },
            logger: { warn: jest.fn() }
        });

        await expect(manager.getCollectionState('guild-1')).resolves.toEqual(expect.objectContaining({
            optionalStatsDisabled: true,
            status: 'disabled',
            disabledSeries: ['memberActivity', 'commandUsage', 'hourlyActivity', 'topCommands']
        }));
    });

    test('chart builder consumes the explicit page provider and refreshes definitions', () => {
        const builder = fs.readFileSync(
            path.join(ROOT, 'src/dashboard/public/js/chart-builder.js'),
            'utf8'
        );
        const page = fs.readFileSync(
            path.join(ROOT, 'src/dashboard/views/analytics-modern.html'),
            'utf8'
        );
        const dashboard = fs.readFileSync(
            path.join(ROOT, 'src/dashboard/views/index-modern.html'),
            'utf8'
        );

        expect(builder).not.toContain('_cachedAnalyticsData');
        expect(builder).toContain('window.getDarklockAnalyticsData');
        expect(builder).toContain('window.refreshCustomChartWidgets');
        expect(builder).toContain("'dl_analytics_layout'");
        expect(page).toContain('window.getDarklockAnalyticsData = () => analyticsData || {}');
        expect(page).toContain('window.refreshCustomChartWidgets = function refreshCustomChartWidgets()');
        expect(page).toContain('Server statistics collection is disabled in settings, so this chart may be unavailable or incomplete.');
        expect(dashboard).toContain('window.getDarklockAnalyticsData = () => _cachedAnalyticsData || {}');
        expect(dashboard).toContain('renderDashboardStatisticsDisabled()');
        expect(dashboard).toContain('Server statistics collection is disabled in settings, so this chart may be unavailable or incomplete.');
    });
});
