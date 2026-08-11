'use strict';

const {
    CAPABILITY_DEFINITIONS,
    getAdminV4DefaultPermissions,
    getLegacyRbacPermissionDefinitions,
    getLegacyTeamRolePresets,
    getRoleLevel,
    hasCapability,
    normalizeCapability,
    normalizeRole,
    resolveCapabilities,
    resolveCapabilityDecision
} = require('../src/core/capabilities');

describe('canonical capability resolution', () => {
    test('normalizes compatibility role aliases to one canonical role', () => {
        expect(normalizeRole('co-owner')).toBe('coowner');
        expect(normalizeRole('co_owner')).toBe('coowner');
        expect(normalizeRole('moderator')).toBe('mod');
        expect(normalizeRole('developer')).toBe('admin');
        expect(getRoleLevel('co-owner')).toBe(90);
        expect(getRoleLevel('not-a-role')).toBe(-1);
    });

    test('denies unknown roles and capabilities, including for owner', () => {
        expect(resolveCapabilityDecision('missing', 'overview')).toMatchObject({
            allowed: false,
            reason: 'unknown_role'
        });
        expect(resolveCapabilityDecision('owner', 'invented.permission')).toMatchObject({
            allowed: false,
            reason: 'unknown_capability'
        });
        expect(hasCapability('owner', 'invented.permission')).toBe(false);
    });

    test('preserves specialized admin-v4 grants without rank inference', () => {
        expect(hasCapability('pr', 'platform_updates')).toBe(true);
        expect(hasCapability('pr', 'accounts')).toBe(false);
        expect(hasCapability('bug_tester', 'bug_reports')).toBe(true);
        expect(hasCapability('bug_tester', 'bug_reports.manage')).toBe(true);
        expect(hasCapability('bug_tester', 'bug_reports.assign')).toBe(false);
        expect(hasCapability('bug_tester', 'tasks.request')).toBe(true);
        expect(hasCapability('bug_tester', 'tasks.create')).toBe(false);
        expect(hasCapability('admin', 'tasks.request')).toBe(true);
        expect(hasCapability('owner', 'tasks.create')).toBe(true);
        expect(hasCapability('bug_tester', 'system_logs')).toBe(false);
        expect(hasCapability('helper', 'overview')).toBe(true);
        expect(hasCapability('helper', 'app_updates')).toBe(false);
    });

    test('applies explicit database grants and denies to non-owner roles', () => {
        const overrides = [
            { permission: 'overview', granted: 0 },
            { permission: 'app_updates', granted: 1 },
            { permission: 'unknown', granted: 1 }
        ];
        const capabilities = resolveCapabilities('helper', overrides);
        expect(capabilities).not.toContain('overview');
        expect(capabilities).toContain('app_updates');
        expect(capabilities).not.toContain('unknown');
    });

    test('does not let a database row remove the declared owner recovery authority', () => {
        expect(hasCapability('owner', 'app_updates', [
            { permission: 'app_updates', granted: 0 }
        ])).toBe(true);
    });

    test('maps compatibility capability names without creating new grants', () => {
        expect(normalizeCapability('announcements')).toBe('platform_updates');
        expect(normalizeCapability('canManageBot')).toBe('team.bot.manage');
        expect(normalizeCapability('__proto__')).toBeNull();
    });

    test('derives legacy registries from canonical definitions', () => {
        const adminPermissions = getAdminV4DefaultPermissions();
        expect(adminPermissions.admin.app_updates).toBe(true);
        expect(adminPermissions.pr.app_updates).toBeUndefined();

        const legacyPermissions = getLegacyRbacPermissionDefinitions();
        expect(legacyPermissions.find(item => item.key === 'users.delete')).toMatchObject({
            min_role_level: 100,
            is_dangerous: 1
        });
        expect(legacyPermissions.every(item => CAPABILITY_DEFINITIONS[item.key])).toBe(true);

        const teamPresets = getLegacyTeamRolePresets();
        expect(teamPresets.helper.canWarnUsers).toBe(true);
        expect(teamPresets.helper.canKickUsers).toBe(false);
        expect(teamPresets['co-owner'].canManageBot).toBe(true);
    });
});
