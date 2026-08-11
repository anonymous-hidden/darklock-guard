'use strict';

const OPERATIONAL_ROLES = Object.freeze(['owner', 'coowner', 'admin', 'mod', 'helper']);

const ROLE_DEFINITIONS = Object.freeze({
    owner: Object.freeze({ level: 100, aliases: Object.freeze(['owner']) }),
    coowner: Object.freeze({ level: 90, aliases: Object.freeze(['coowner', 'co-owner', 'co_owner']) }),
    admin: Object.freeze({ level: 70, aliases: Object.freeze(['admin', 'administrator', 'developer']) }),
    pr: Object.freeze({ level: 60, aliases: Object.freeze(['pr', 'public-relations', 'public_relations']) }),
    mod: Object.freeze({ level: 50, aliases: Object.freeze(['mod', 'moderator']) }),
    bug_tester: Object.freeze({ level: 45, aliases: Object.freeze(['bug_tester', 'bug-tester', 'bugtester']) }),
    helper: Object.freeze({ level: 30, aliases: Object.freeze(['helper']) })
});

const ROLE_ALIASES = Object.freeze(Object.fromEntries(
    Object.entries(ROLE_DEFINITIONS).flatMap(([role, definition]) => (
        definition.aliases.map(alias => [alias, role])
    ))
));

function normalizeRole(value) {
    const key = String(value || '').trim().toLowerCase();
    return ROLE_ALIASES[key] || null;
}

function getRoleLevel(value) {
    const role = normalizeRole(value);
    return role ? ROLE_DEFINITIONS[role].level : -1;
}

function operationalRolesAtOrAbove(minimumLevel) {
    return OPERATIONAL_ROLES.filter(role => ROLE_DEFINITIONS[role].level >= minimumLevel);
}

const definitions = {};

function defineCapability(key, options = {}) {
    if (definitions[key]) throw new Error(`Duplicate capability definition: ${key}`);
    definitions[key] = Object.freeze({
        key,
        category: options.category || 'general',
        description: options.description || key,
        dangerous: options.dangerous === true,
        roles: Object.freeze((options.roles || []).map(normalizeRole).filter(Boolean)),
        surfaces: Object.freeze(options.surfaces || [])
    });
}

const ADMIN_V4_GRANTS = Object.freeze({
    overview: ['owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester', 'helper'],
    tickets: ['owner', 'coowner', 'admin', 'mod'],
    platform_updates: ['owner', 'coowner', 'admin', 'pr'],
    polls: ['owner', 'coowner', 'admin'],
    tasks: ['owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester'],
    'tasks.request': ['owner', 'coowner', 'admin', 'pr', 'mod', 'bug_tester'],
    'tasks.create': ['owner', 'coowner'],
    'tasks.assign': ['owner', 'coowner'],
    'tasks.delete': ['owner', 'coowner'],
    bug_reports: ['owner', 'coowner', 'admin', 'mod', 'bug_tester', 'helper'],
    'bug_reports.manage': ['owner', 'coowner', 'admin', 'bug_tester'],
    'bug_reports.assign': ['owner', 'coowner', 'admin'],
    'bug_reports.delete': ['owner', 'coowner', 'admin'],
    accounts: ['owner', 'coowner', 'admin'],
    'accounts.server_lookup': ['owner', 'coowner', 'admin'],
    'accounts.server_premium': ['owner', 'coowner'],
    'accounts.server_block': ['owner', 'coowner'],
    roles: ['owner', 'coowner'],
    'roles.create': ['owner', 'coowner'],
    'roles.edit': ['owner', 'coowner'],
    'roles.remove': ['owner', 'coowner'],
    app_updates: ['owner', 'coowner', 'admin'],
    system_logs: ['owner', 'coowner', 'admin', 'mod'],
    security: ['owner', 'coowner'],
    settings: ['owner', 'coowner', 'admin'],
    shop: ['owner', 'coowner', 'admin'],
    server: ['owner', 'coowner', 'admin'],
    maintenance: ['owner', 'coowner', 'admin'],
    analytics: ['owner', 'coowner', 'admin', 'mod']
});

for (const [key, roles] of Object.entries(ADMIN_V4_GRANTS)) {
    defineCapability(key, {
        category: key.split('.')[0],
        description: `Admin capability: ${key}`,
        roles,
        surfaces: ['admin-v4']
    });
}

const LEGACY_RBAC_PERMISSIONS = Object.freeze([
    { key: 'dashboard.view', category: 'overview', description: 'View dashboard overview', minRoleLevel: 0 },
    { key: 'dashboard.health', category: 'overview', description: 'View system health', minRoleLevel: 0 },
    { key: 'dashboard.quick_actions', category: 'overview', description: 'Use quick actions', minRoleLevel: 50 },
    { key: 'status.view', category: 'monitoring', description: 'View service status', minRoleLevel: 0 },
    { key: 'status.detailed', category: 'monitoring', description: 'View detailed metrics', minRoleLevel: 50 },
    { key: 'maintenance.view', category: 'maintenance', description: 'View maintenance status', minRoleLevel: 0 },
    { key: 'maintenance.toggle', category: 'maintenance', description: 'Toggle maintenance mode', minRoleLevel: 70, dangerous: true },
    { key: 'maintenance.schedule', category: 'maintenance', description: 'Schedule maintenance', minRoleLevel: 70 },
    { key: 'users.view', category: 'users', description: 'View admin users', minRoleLevel: 90 },
    { key: 'users.invite', category: 'users', description: 'Invite new admins', minRoleLevel: 90, dangerous: true },
    { key: 'users.edit', category: 'users', description: 'Edit admin users', minRoleLevel: 90, dangerous: true },
    { key: 'users.suspend', category: 'users', description: 'Suspend admin users', minRoleLevel: 90, dangerous: true },
    { key: 'users.delete', category: 'users', description: 'Delete admin users', minRoleLevel: 100, dangerous: true },
    { key: 'permissions.view', category: 'permissions', description: 'View permission settings', minRoleLevel: 90 },
    { key: 'permissions.edit', category: 'permissions', description: 'Edit role permissions', minRoleLevel: 90, dangerous: true },
    { key: 'bot.view', category: 'bot', description: 'View bot status', minRoleLevel: 0 },
    { key: 'bot.config', category: 'bot', description: 'Configure bot settings', minRoleLevel: 70 },
    { key: 'bot.commands', category: 'bot', description: 'Manage bot commands', minRoleLevel: 70 },
    { key: 'bot.shards', category: 'bot', description: 'Manage bot shards', minRoleLevel: 90, dangerous: true },
    { key: 'bot.restart', category: 'bot', description: 'Restart bot', minRoleLevel: 90, dangerous: true },
    { key: 'bot.lockdown', category: 'bot', description: 'Emergency lockdown', minRoleLevel: 90, dangerous: true },
    { key: 'platform.view', category: 'platform', description: 'View platform status', minRoleLevel: 0 },
    { key: 'platform.features', category: 'platform', description: 'Manage feature flags', minRoleLevel: 70 },
    { key: 'platform.announcements', category: 'platform', description: 'Manage announcements', minRoleLevel: 70 },
    { key: 'platform.cache', category: 'platform', description: 'Purge cache', minRoleLevel: 70 },
    { key: 'platform.deploy', category: 'platform', description: 'View deploy info', minRoleLevel: 50 },
    { key: 'logs.view', category: 'logs', description: 'View logs', minRoleLevel: 0 },
    { key: 'logs.export', category: 'logs', description: 'Export logs', minRoleLevel: 70 },
    { key: 'logs.live', category: 'logs', description: 'View live logs', minRoleLevel: 50 },
    { key: 'audit.view', category: 'audit', description: 'View audit trail', minRoleLevel: 0 },
    { key: 'audit.detailed', category: 'audit', description: 'View detailed audit', minRoleLevel: 70 },
    { key: 'audit.export', category: 'audit', description: 'Export audit logs', minRoleLevel: 90 },
    { key: 'security.view', category: 'security', description: 'View security overview', minRoleLevel: 0 },
    { key: 'security.events', category: 'security', description: 'View security events', minRoleLevel: 70 },
    { key: 'security.sessions', category: 'security', description: 'Manage sessions', minRoleLevel: 90, dangerous: true },
    { key: 'security.secrets', category: 'security', description: 'View secrets status', minRoleLevel: 90 },
    { key: 'integrations.view', category: 'integrations', description: 'View integrations', minRoleLevel: 0 },
    { key: 'integrations.webhooks', category: 'integrations', description: 'Manage webhooks', minRoleLevel: 70 },
    { key: 'integrations.api_keys', category: 'integrations', description: 'Manage API keys', minRoleLevel: 90, dangerous: true },
    { key: 'settings.view', category: 'settings', description: 'View settings', minRoleLevel: 0 },
    { key: 'settings.edit', category: 'settings', description: 'Edit settings', minRoleLevel: 70 },
    { key: 'settings.branding', category: 'settings', description: 'Edit branding', minRoleLevel: 70 },
    { key: 'services.restart', category: 'services', description: 'Restart services', minRoleLevel: 90, dangerous: true },
    { key: 'services.config', category: 'services', description: 'Configure services', minRoleLevel: 70 }
].map(permission => Object.freeze(permission)));

for (const permission of LEGACY_RBAC_PERMISSIONS) {
    if (definitions[permission.key]) continue;
    defineCapability(permission.key, {
        category: permission.category,
        description: permission.description,
        dangerous: permission.dangerous,
        roles: operationalRolesAtOrAbove(permission.minRoleLevel),
        surfaces: ['legacy-rbac']
    });
}

const TEAM_PERMISSION_CAPABILITIES = Object.freeze({
    canViewLogs: 'team.logs.view',
    canManageTickets: 'team.tickets.manage',
    canWarnUsers: 'team.moderation.warn',
    canKickUsers: 'team.moderation.kick',
    canBanUsers: 'team.moderation.ban',
    canManageRoles: 'team.roles.manage',
    canManageServer: 'team.server.manage',
    canAccessDashboard: 'team.dashboard.access',
    canViewAnalytics: 'team.analytics.view',
    canManageBot: 'team.bot.manage'
});

const TEAM_CAPABILITY_GRANTS = Object.freeze({
    'team.logs.view': operationalRolesAtOrAbove(30),
    'team.tickets.manage': operationalRolesAtOrAbove(30),
    'team.moderation.warn': operationalRolesAtOrAbove(30),
    'team.moderation.kick': operationalRolesAtOrAbove(50),
    'team.moderation.ban': operationalRolesAtOrAbove(50),
    'team.roles.manage': operationalRolesAtOrAbove(70),
    'team.server.manage': operationalRolesAtOrAbove(70),
    'team.dashboard.access': operationalRolesAtOrAbove(30),
    'team.analytics.view': operationalRolesAtOrAbove(50),
    'team.bot.manage': operationalRolesAtOrAbove(90)
});

for (const [key, roles] of Object.entries(TEAM_CAPABILITY_GRANTS)) {
    defineCapability(key, {
        category: 'team',
        description: `Team capability: ${key}`,
        dangerous: /manage|kick|ban/.test(key),
        roles,
        surfaces: ['legacy-team']
    });
}

const CAPABILITY_DEFINITIONS = Object.freeze(definitions);
const CAPABILITY_ALIASES = Object.freeze({
    announcements: 'platform_updates',
    'system-logs': 'system_logs',
    ...TEAM_PERMISSION_CAPABILITIES
});

function normalizeCapability(value) {
    const key = String(value || '').trim();
    const canonical = CAPABILITY_ALIASES[key] || key;
    return Object.prototype.hasOwnProperty.call(CAPABILITY_DEFINITIONS, canonical)
        ? canonical
        : null;
}

function isGranted(value) {
    if (value === true || value === 1) return true;
    if (typeof value === 'string') return ['1', 'true', 'yes', 'on', 'allow'].includes(value.toLowerCase());
    return false;
}

function normalizeOverride(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const capability = normalizeCapability(entry.permission || entry.capability || entry.key);
    if (!capability) return null;
    return { capability, granted: isGranted(entry.granted ?? entry.allowed ?? entry.value) };
}

function resolveCapabilities(roleValue, overrides = []) {
    const role = normalizeRole(roleValue);
    if (!role) return Object.freeze([]);

    const granted = new Set();
    for (const definition of Object.values(CAPABILITY_DEFINITIONS)) {
        if (definition.roles.includes(role)) granted.add(definition.key);
    }

    // Owner remains the recovery authority for every declared capability. Unknown
    // capability names are still denied because they never enter this set.
    if (role !== 'owner' && Array.isArray(overrides)) {
        for (const rawOverride of overrides) {
            const override = normalizeOverride(rawOverride);
            if (!override) continue;
            if (override.granted) granted.add(override.capability);
            else granted.delete(override.capability);
        }
    }

    return Object.freeze([...granted].sort());
}

function resolveCapabilityDecision(roleValue, capabilityValue, overrides = []) {
    const role = normalizeRole(roleValue);
    const capability = normalizeCapability(capabilityValue);
    if (!role) return Object.freeze({ allowed: false, reason: 'unknown_role', role: null, capability });
    if (!capability) return Object.freeze({ allowed: false, reason: 'unknown_capability', role, capability: null });
    const allowed = resolveCapabilities(role, overrides).includes(capability);
    return Object.freeze({ allowed, reason: allowed ? 'granted' : 'not_granted', role, capability });
}

function hasCapability(roleValue, capabilityValue, overrides = []) {
    return resolveCapabilityDecision(roleValue, capabilityValue, overrides).allowed;
}

function getAdminV4RoleHierarchy() {
    return Object.freeze(Object.fromEntries(
        Object.entries(ROLE_DEFINITIONS).map(([role, definition]) => [role, definition.level])
    ));
}

function getAdminV4DefaultPermissions() {
    const result = {};
    for (const role of Object.keys(ROLE_DEFINITIONS)) {
        const permissions = {};
        for (const key of Object.keys(ADMIN_V4_GRANTS)) {
            if (hasCapability(role, key)) permissions[key] = true;
        }
        result[role] = Object.freeze(permissions);
    }
    return Object.freeze(result);
}

function getLegacyRbacRoles() {
    return Object.freeze({
        owner: ROLE_DEFINITIONS.owner.level,
        'co-owner': ROLE_DEFINITIONS.coowner.level,
        admin: ROLE_DEFINITIONS.admin.level,
        moderator: ROLE_DEFINITIONS.mod.level,
        helper: ROLE_DEFINITIONS.helper.level
    });
}

function getLegacyRbacPermissionDefinitions() {
    return LEGACY_RBAC_PERMISSIONS.map(permission => ({
        key: permission.key,
        category: permission.category,
        description: permission.description,
        min_role_level: permission.minRoleLevel,
        is_dangerous: permission.dangerous ? 1 : 0
    }));
}

function getLegacyTeamRoleHierarchy() {
    return Object.freeze({ helper: 1, mod: 2, admin: 3, 'co-owner': 4, owner: 5 });
}

function getLegacyTeamRolePresets() {
    const roleMap = { helper: 'helper', mod: 'mod', admin: 'admin', 'co-owner': 'coowner', owner: 'owner' };
    return Object.freeze(Object.fromEntries(Object.entries(roleMap).map(([legacyRole, canonicalRole]) => [
        legacyRole,
        Object.freeze(Object.fromEntries(Object.entries(TEAM_PERMISSION_CAPABILITIES).map(([legacyPermission, capability]) => [
            legacyPermission,
            hasCapability(canonicalRole, capability)
        ])))
    ])));
}

module.exports = {
    ADMIN_V4_GRANTS,
    CAPABILITY_DEFINITIONS,
    OPERATIONAL_ROLES,
    ROLE_DEFINITIONS,
    TEAM_PERMISSION_CAPABILITIES,
    getAdminV4DefaultPermissions,
    getAdminV4RoleHierarchy,
    getLegacyRbacPermissionDefinitions,
    getLegacyRbacRoles,
    getLegacyTeamRoleHierarchy,
    getLegacyTeamRolePresets,
    getRoleLevel,
    hasCapability,
    normalizeCapability,
    normalizeRole,
    resolveCapabilities,
    resolveCapabilityDecision
};
