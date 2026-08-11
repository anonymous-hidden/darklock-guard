# DarkLock Dashboard Wiring Matrix

Last updated: 2026-08-10

## Scope and completion standard

This matrix focuses on the authenticated bot dashboard, its setup pages, selected-guild APIs, configuration storage, runtime consumers, entitlement checks, and local verification. Public, payment, and internal-admin work is summarized in `DARKLOCK_OVERHAUL_FINAL_REPORT.md`; this matrix does not duplicate those inventories.

`Local verified` means the route, validation, persistence path, runtime consumer, and relevant automated checks were inspected or exercised locally. `Discord staging required` means the code path is wired but still needs a real guild and bot permissions to prove the external Discord side effect.

The canonical settings path is:

`selected guild control -> authenticated guild guard -> input/reference validation -> ConfigService or dedicated transactional service -> SQLite -> configChanged/cache invalidation -> tier-masked runtime consumer`

## Complete tab inventory and wiring matrix

| Page | Frontend and route | API and storage | Runtime consumer | Plan and authorization | Result |
| --- | --- | --- | --- | --- | --- |
| Overview and server selector | `index-modern.html`, `/dashboard` | Dashboard/status APIs; selected guild from request, never first cached guild | Read-only bot, guild, incident, and feature state | Authenticated; selected-guild read access | Local verified; live statistics need staging |
| Feature control / Security | `setup-features.html`, `setup-security.html`, `/setup/features`, `/setup/security` | `/api/settings/features`, `/api/settings/security`, `guild_configs` through validated settings paths | Feature-specific security modules through ConfigService invalidation | Per-feature tier enforcement; manager write access | Wired; webhook action staging required |
| Anti-Raid | `setup-anti-raid.html`, `/setup/anti-raid` | `/api/guild/:guildId/settings`; canonical and legacy raid flags, join threshold/window, action, lockdown duration, account-age and alert settings | `antiraid`, member-join pipeline, runtime guild config | Free baseline; advanced keys retain existing plan ownership; manager writes | Local verified; join burst and lockdown staging required |
| Anti-Spam | `setup-anti-spam.html`, `/setup/anti-spam` | Shared guild settings; `antispam_*`, bypass channels, flood/duplicate/mention/emoji/link/caps limits | `antispam`, `emojispam`, message-create pipeline | Free baseline; manager writes | Local verified; message-rate staging required |
| Anti-Nuke | `setup-antinuke-modern.html`, `/setup/antinuke` | `/api/settings/antinuke`; enabled, per-action limits, window, punishment, protected categories, exempt roles; ConfigService and `guild_configs` | `antiNukeHandlers` and `security/antinuke`; live tier mask, cache invalidation, target-matched audit attribution | Pro; POST is server-side Pro-gated; guild manager required | Local verified, including configurable punishment and thresholds; destructive staging must use a disposable guild |
| Anti-Phishing | `setup-anti-phishing-modern.html`, `/setup/anti-phishing` | `/api/settings/antiphishing`; action, sensitivity, URL handling, allow/block lists; ConfigService | `LinkAnalyzer`, `antilinks`, `antiphishing`, live message pipeline | Pro route and runtime mask | Local verified; external reputation providers and live deletion need staging |
| Moderation, Word Filter, AutoMod | `setup-moderation.html`, `/setup/moderation`; `/setup/wordfilter` and `/setup/automod` redirect here | Shared guild settings plus word-filter preset API; roles/channels validated against selected guild; appeal save bridges both config stores atomically | Moderation commands, `strikesystem`, `appealsystem`, `WordFilterEngine`, automod handlers | Authenticated manager; individual paid keys remain server-enforced | Local verified; moderation actions, DMs, and appeal review staging required |
| Verification | `setup-verification.html`, `/setup/verification` | `/api/guild/:guildId/verification` and `/panel`; canonical config plus verification session/audit tables | `VerificationService`, join deadlines, button/modal/staff/rules/web flows | Free; guild manager write, staff authorization at runtime | 38 dedicated assertions pass; panel send, role assignment, and email/web staging required |
| Ticket setup | `setup-tickets.html`, `/setup/tickets` | `/api/settings/tickets`; categories, panel/transcript channels, staff roles, max-open, autoclose, panel data | `EnhancedTicketManager`, `TicketSystem`, `DMTicketManager`, DiscordLogger | Free baseline; existing advanced entitlement presentation preserved | Local verified; channel creation, panel publish, transcript staging required |
| Ticket management | `tickets-enhanced.html`, `/tickets` | Guild-scoped ticket list, claim/close/note/history APIs; `ticket_notes` and `ticket_history` include `guild_id` | Live ticket managers and DiscordLogger | Authenticated selected-guild access; premium route policy preserved | Cross-guild scope fixed; live lifecycle staging required |
| Welcome and Goodbye | `setup-welcome-goodbye-redesign.html`, `/setup/welcome`; `/setup/goodbye` redirects | Shared guild settings; channel selectors, messages, embeds, ping/delete timing | Member join/leave handlers and welcome/goodbye commands | Free; manager write | Wired; test sends and leave event require staging |
| Autorole, Reaction Roles, and Self Roles | `setup-autorole.html`, `/setup/autorole`; `/setup/reactionroles` redirects | Shared settings plus `autoroles`, `reaction_role_panels`, `reaction_role_mappings`, and `self_roles`; role/channel/hierarchy validation | Member-join handler, reaction/button handlers, `/autorole`, `/reactionroles`, and `/selfrole` | Standard delayed autorole is Free; reaction-role and self-role panels are Pro at API, command, and runtime boundaries | Local migration/config and entitlement checks pass; live role assignment and panel interactions need staging |
| Notifications, Logging, and Platform Updates | `setup-notifications.html`, `/setup/notifications`; `/setup/logging` redirects | Dedicated load/save/reset/test APIs; validated log routes; one explicit updates channel plus all/critical/off preference in `notification_settings` | `DiscordLogger`; `GlobalAnnouncementService`; instrumented ticket/member/security/moderation events | Free core; selected-guild admin write; platform publication remains internal-capability gated | Notification contract and durable delivery tests pass; Discord delivery, email, invite, webhook, and voice events need staging |
| Multi-Server Moderation | `setup-multi-server.html`, `/setup/multi-server` | `/api/multi-server/*`; `msm_networks`, members, requests, actions, exemptions, review, audit, announcements, watchlist | `multiServerModeration` propagation/review runtime | Enterprise on every API and runtime path; admin/owner guards; double opt-in | Local entitlement and route wiring verified; multi-guild staging required |
| Command Permissions | `command-permissions.html`, `/command-permissions`; `/setup/permissions` redirects | `/api/guilds/:guildId/commands` and `/permissions`; `command_permissions` through PermissionManager | PermissionManager checks before command execution in both active interaction pipelines | Guild manager write; selected-guild role validation | Local verified; role-based command denial needs staging |
| Console | `console.html`, `/dashboard/console` | `/api/logs/:guildId`, clear API, per-guild memory and `console_logs` persistence | Bot console broadcast path | Pro feature map; selected-guild access; clear requires management | Guild-scoped and authenticated; live stream staging required |
| Access Share and Codes | `access-share.html`, `/access-share`; `/access-generator` redirects to `#codes` | User/role/code grants, revoke, list, and paged member search; dashboard access tables | Dashboard guild guard resolves viewer/moderator/admin access on every request | Pro feature map; owner-only role grants and privileged mutations | Local auth/scope verified; code redemption staging required |
| Logs | `logs.html`, `/logs` | Guild-scoped security, incident, moderation, ticket, and audit queries | Read-only persisted event stores | Selected-guild read access | Fake/random fallbacks removed; live event volume staging required |
| Analytics | `analytics-modern.html`, `/analytics` | Guild-scoped real aggregate queries | Read-only DB/runtime metrics | Existing premium route policy | Fake/random values removed; drilldown/export explicitly unavailable |
| Help | `help-modern.html`, `/help`; `/commands` redirects | `/api/me`, server list, active command inventory | Read-only command metadata | Authenticated | Verification copy no longer advertises unsupported methods |

## Canonical redirects and removed duplicate surfaces

| Legacy route | Canonical destination |
| --- | --- |
| `/setup` | `/dashboard` |
| `/setup/ai` | `/dashboard` |
| `/setup/anti-nuke` | `/setup/antinuke` |
| `/setup/goodbye` | `/setup/welcome` |
| `/setup/reactionroles` | `/setup/autorole` |
| `/setup/permissions` | `/command-permissions` |
| `/setup/wordfilter`, `/setup/automod` | `/setup/moderation` |
| `/setup/webhook-protection` | `/setup/security` |
| `/setup/logging` | `/setup/notifications` |
| `/access-generator` | `/access-share#codes` |

## Selector and authorization implementation

- Role API: `/api/guild/:guildId/roles`. Returns role name/color/position, integration status, actor manageability, DarkLock manageability, hierarchy warnings, and disabled reasons. IDs remain internal values.
- Channel API: `/api/guild/:guildId/channels`. Returns name/type/category, View Channel, Send Messages, and Manage Channels readiness. Channels DarkLock cannot view are not selectable.
- Member API: `/api/guild/:guildId/members/search`. Uses exact-ID fetch or Discord server search, limits pages to 5-50 records, caps cursor depth, excludes bots by default, and returns a next cursor. It does not fetch every member in a large guild.
- Every selector route requires authentication and access to `req.guildId`. Selected-guild middleware rejects mismatched path/query/header guild IDs and unavailable guilds.
- Viewer grants are read-only. Management writes require a higher access level; owner-only operations remain owner-only. Role and channel references are checked again server-side at save time.
- Normal reviewed forms use server-fed selectors. Diagnostic views may show an ID as secondary text, but do not require users to type role/channel/user IDs.

## Configuration and runtime synchronization

- `ConfigService` validates supported booleans, numbers, enums, Snowflakes, arrays, and objects; writes through the database allowlist; records non-sensitive history; invalidates cache; emits `configChanged`; and broadcasts the new version.
- `runtime-guild-config` applies the selected guild's effective tier before a bot module acts. Stored paid configuration remains intact when access expires, while paid execution is masked off.
- `config-subscriber` and direct `onSettingsChanged` hooks clear feature caches that otherwise could keep stale behavior.
- Unknown or missing database columns are not silently reported as saved. Dedicated transactional saves, including appeals and role automation, roll back on failure.
- Anti-Nuke now consumes its saved window, action limits, protected categories, exempt roles, and punishment choice. Audit executor lookup must match the event target before punishment.
- Notification settings expose only the logger contract; sensitive configuration values are excluded from config history and public responses.

## Entitlements

- The existing entitlement source remains authoritative. No normal-user bypass was added.
- Pro toggles and advanced keys are rejected by server-side enforcement, not merely hidden in the browser. Anti-Nuke and Anti-Phishing have explicit Pro API enforcement.
- Multi-server settings and execution are Enterprise-only. Free and Pro runtime configurations are masked to propagation-off values.
- Expired paid configuration is preserved in storage and suppressed at runtime until entitlement returns.
- Public plan copy and the canonical server-side catalog now agree that reaction-role and self-role panels are Pro, while standard delayed autorole remains Free. Checkout and Stripe remain server-authoritative.

## Database migrations

| Version | Purpose | Data preservation / rollback note |
| --- | --- | --- |
| `024_dashboard_access_levels` | Creates scoped user/role/code access levels and baseline raid/spam keys | Additive; invalid old permission values become `viewer`; old tables/columns remain |
| `025_dashboard_runtime_columns` | Adds runtime-backed anti-raid, anti-spam, welcome, autorole, reaction-role, verification, and ticket columns | Additive; canonical flags are backfilled only when null |
| `026_ticket_audit_guild_scope` | Adds guild scope and indexes to ticket notes/history | Existing rows with ambiguous guild ownership are preserved but not guessed into another guild |
| `027_canonical_bot_settings` | Copies legacy settings into `guild_configs` | Uses `COALESCE`, so canonical values are never overwritten; legacy source remains |
| `028_normalize_phishing_actions` | Maps legacy composite phishing actions to runtime enums | Old columns remain; restore a pre-migration DB backup only if rolling back to code that requires old enum names |
| `029_ticket_open_limit` | Persists and bounds per-member open ticket limits | Additive; invalid values normalize to the safe value `1` |
| `030_appeal_runtime_config` | Bridges dashboard appeal fields into `appeal_config` | Old config fields remain; upsert is repeatable |
| `031_role_automation_runtime` | Creates autorole and reaction-panel/mapping tables and backfills valid legacy JSON | Legacy JSON remains as fallback; invalid IDs/mappings are skipped, not deleted |
| `032_entitlement_lifecycle` | Adds subscription provenance plus retryable, leased Stripe webhook processing | Additive; existing Enterprise projections are marked as legacy provenance rather than erased |
| `033_optional_statistics_preference` | Adds the guild-scoped optional analytics preference | Additive; required security and moderation records remain enabled |
| `034_moderation_escalation_config` | Adds protected-role and escalation/decay controls | Additive with conservative defaults |
| `035_canonical_modmail_schema` | Creates canonical ModMail configuration, ticket, message, and snippet tables | Legacy message storage is renamed only when its shape conflicts, preserving old rows |
| `036_guild_scoped_help_tickets` | Creates canonical guild-scoped support tickets and messages | Additive; every lookup and mutation requires guild scope |
| `037_global_announcement_delivery` | Creates durable announcement records and one idempotent delivery row per guild | Additive; unique announcement/guild keys prevent duplicate sends and preserve retry history |

All migrations are forward-only and idempotent. Before production deployment, take a SQLite backup. Code rollback can leave the additive columns/tables in place; do not drop them during an emergency rollback.

## Explicitly unsupported controls

The following old endpoints now return HTTP 501 with `code: NOT_IMPLEMENTED` instead of fabricated success or data:

- Snapshot creation and rollback execution
- Analytics drilldown and export
- Ticket transcript browsing and ratings
- AI scan

No active page should present these as working controls.

## Primary files changed

- Dashboard/auth/API: `src/dashboard/dashboard.js`, `middleware/guildGuard.js`, `security-helpers.js`, `routes/settings.js`, `routes/guild.js`, `routes/tickets.js`, `verification-api.js`, `notification-settings.js`.
- Shared frontend: `public/css/dashboard-foundation.css`, `public/css/dashboard-modern.css`, `public/js/server-selectors.js`, `settings-panel.js`, `command-permissions.js`, `dashboard-pro.js`, `premium-gating.js`.
- Pages: overview, anti-raid, anti-spam, anti-nuke, anti-phishing, moderation, verification, tickets, welcome/goodbye, autorole/reaction roles, notifications, multi-server, command permissions, console, access share, logs, analytics, help, and ticket management views.
- Storage/config: `src/database/database.js`, `MigrationRunner.js`, `migrations/008_add_setup_page_columns.js`, `ConfigService.js`, `config-subscriber.js`, `runtime-guild-config.js`, `tier-enforcement.js`, `xpDatabase.js`.
- Runtime: `src/bot.js`, Anti-Nuke/Anti-Raid/Anti-Spam/Anti-Phishing/AutoMod/word-filter modules, verification and ticket services, DiscordLogger, member/reaction/message handlers, appeals, and multi-server moderation.
- Tests/tools: dashboard authorization, selector security, entitlement, verification, notifications, ticket logging, Anti-Nuke/security regressions, command loader smoke, and dry-run command registration scripts.

## Verification performed

- Jest: 78 suites and 692 assertions pass after the announcement and entitlement corrections.
- Node test runner: notification contract 9/9; enterprise services 23/23.
- Fresh SQLite initialization: all tracked migrations through `037_global_announcement_delivery` applied; required tables and migration record verified.
- Command loading: 71 definitions discovered and 53 final commands selected, including 52 slash payloads; no import/payload errors or duplicate final names; no live registration.
- Frontend build, TypeScript typecheck, ESLint, and syntax checks pass.
- `npm audit --json`: 0 known vulnerabilities across 748 dependencies at verification time.

## Manual staging routes and residual risks

Use a disposable Discord guild for dangerous actions.

- Anti-Raid: join burst, account-age branch, verify/quarantine/kick/lockdown, alert channel.
- Anti-Spam/Phishing/AutoMod: message floods, duplicate/mention/emoji/link cases, allowlist, deletion, timeout, and logging.
- Anti-Nuke: each protected event, each punishment choice, exempt roles, missing permissions, backup/restore integrity, and audit-log attribution.
- Verification: all supported methods, role hierarchy, staff approval, web callback, code expiry, and email delivery.
- Tickets: panel publish, permissions, create/claim/close/reopen, max-open, autoclose, transcript, and logging.
- Welcome/Goodbye/Autorole/Reaction Roles: real join/leave, delayed assignment, bot bypass, panel deployment, and reaction add/remove.
- Notifications: each test category, email verification, voice/invite/webhook events, and privacy defaults.
- Global announcements: publish a normal and security announcement; verify all/critical/off guild preferences, selected-channel permissions, retry records, delivery totals, and duplicate suppression.
- Multi-Server: double opt-in linking, review queue, panic switch, per-server pauses, announcements, watchlist, and propagation loop/rate guards across at least two Enterprise guilds.
- Console/Access Share: second-user viewer/moderator/admin sessions, code expiry/revocation, persistent logs, and clear authorization.
- Responsive browser QA: authenticated desktop/tablet/mobile sessions and browser console inspection.

Residual risks:

- Live Discord, SMTP, reputation-provider, and Enterprise multi-guild side effects cannot be proven without external credentials and staging servers.
- `dashboard.js` is still a large legacy class with some duplicate method definitions. JavaScript uses the final definitions and active paths are tested, but extracting route modules remains worthwhile future maintenance.
- Historical ticket note/history rows without trustworthy guild ownership are intentionally hidden rather than assigned to a guessed guild.
- Dependency advisories can change after this report; rerun `npm audit --json` before release rather than relying on this point-in-time zero-vulnerability result.
- URLVoid remains optional; without its API key, that external reputation source is disabled while local/domain-list checks continue to work.
