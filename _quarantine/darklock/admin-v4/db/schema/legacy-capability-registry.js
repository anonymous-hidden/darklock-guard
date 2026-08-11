'use strict';

// Quarantined duplicate from darklock/admin-v4/db/schema.js.
// Excluded from runtime discovery; retained only as migration evidence.
const ROLE_HIERARCHY = Object.freeze({
    owner: 100,
    coowner: 90,
    admin: 70,
    pr: 60,
    mod: 50,
    bug_tester: 45,
    helper: 30
});

const DEFAULT_PERMISSIONS = Object.freeze({
    owner: Object.freeze({ '*': true }),
    coowner: Object.freeze({
        overview: true, tickets: true, platform_updates: true, polls: true,
        tasks: true, bug_reports: true, 'bug_reports.manage': true,
        accounts: true, 'accounts.server_lookup': true,
        'accounts.server_premium': true, 'accounts.server_block': true,
        roles: true, 'roles.create': true, 'roles.edit': true,
        'roles.remove': true, app_updates: true, system_logs: true,
        security: true, settings: true
    }),
    admin: Object.freeze({
        overview: true, tickets: true, platform_updates: true, polls: true,
        tasks: true, bug_reports: true, 'bug_reports.manage': true,
        accounts: true, 'accounts.server_lookup': true, app_updates: true,
        system_logs: true
    }),
    pr: Object.freeze({ overview: true, platform_updates: true, tasks: true, 'tasks.request': true }),
    mod: Object.freeze({ overview: true, tickets: true, tasks: true, bug_reports: true, system_logs: true }),
    bug_tester: Object.freeze({ overview: true, bug_reports: true, tasks: true }),
    helper: Object.freeze({ overview: true, bug_reports: true })
});

module.exports = { DEFAULT_PERMISSIONS, ROLE_HIERARCHY };
