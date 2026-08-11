'use strict';

// Quarantined duplicate from darklock/routes/team-management.js.
// Excluded from runtime discovery; retained only as migration evidence.
const ROLE_HIERARCHY = Object.freeze({
    helper: 1,
    mod: 2,
    admin: 3,
    'co-owner': 4,
    owner: 5
});

const ROLE_PRESETS = Object.freeze({
    helper: Object.freeze({
        canViewLogs: true, canManageTickets: true, canWarnUsers: true,
        canKickUsers: false, canBanUsers: false, canManageRoles: false,
        canManageServer: false, canAccessDashboard: true,
        canViewAnalytics: false, canManageBot: false
    }),
    mod: Object.freeze({
        canViewLogs: true, canManageTickets: true, canWarnUsers: true,
        canKickUsers: true, canBanUsers: true, canManageRoles: false,
        canManageServer: false, canAccessDashboard: true,
        canViewAnalytics: true, canManageBot: false
    }),
    admin: Object.freeze({
        canViewLogs: true, canManageTickets: true, canWarnUsers: true,
        canKickUsers: true, canBanUsers: true, canManageRoles: true,
        canManageServer: true, canAccessDashboard: true,
        canViewAnalytics: true, canManageBot: false
    }),
    'co-owner': Object.freeze({
        canViewLogs: true, canManageTickets: true, canWarnUsers: true,
        canKickUsers: true, canBanUsers: true, canManageRoles: true,
        canManageServer: true, canAccessDashboard: true,
        canViewAnalytics: true, canManageBot: true
    }),
    owner: Object.freeze({
        canViewLogs: true, canManageTickets: true, canWarnUsers: true,
        canKickUsers: true, canBanUsers: true, canManageRoles: true,
        canManageServer: true, canAccessDashboard: true,
        canViewAnalytics: true, canManageBot: true
    })
});

module.exports = { ROLE_HIERARCHY, ROLE_PRESETS };
