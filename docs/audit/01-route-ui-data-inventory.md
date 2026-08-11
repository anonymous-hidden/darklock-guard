# Darklock Route, UI, And Data Inventory

Verified on branch `overhaul/full-pass` after the final local integration checkpoint. This inventory
describes the embedded production topology: `src/dashboard/dashboard.js` owns the customer
dashboard and mounts `darklock/server.js` into the same Express application during startup.
It does not authorize a production deployment.

## Canonical Runtime Order

1. `src/bot.js` starts the Discord bot and the customer dashboard.
2. `src/dashboard/dashboard.js` registers customer-dashboard, `/site`, payment, and shared API
   routes.
3. `DarklockPlatform.mountOn()` from `darklock/server.js` adds `/platform`, account, polls,
   public platform API, and admin-v4 routes.
4. The branded 404 handler is registered only after both route owners finish mounting.
5. The dashboard WebSocket is `/ws`; authentication and guild authorization remain mandatory.

`DarklockPlatform.setupRoutes()` is the standalone port-3011 implementation. It contains
several route bodies duplicated by `mountOn()`. Changes intended for the embedded public app
must account for `mountOn()` explicitly and must not assume the standalone implementation is
the public request path.

## Public Site And Payment

| Route | Active owner | Rendered surface |
| --- | --- | --- |
| `/` | customer dashboard | Redirects to `/platform` |
| `/site/` | `express.static(website/)` | `website/index.html` |
| `/site/features` | customer dashboard | `src/dashboard/views/site/features.html` |
| `/site/pricing` | customer dashboard | `src/dashboard/views/site/pricing.html` |
| `/site/add-bot` | customer dashboard | `src/dashboard/views/site/add-bot.html` |
| `/site/docs`, `/site/documentation` | customer dashboard | `src/dashboard/views/site/documentation.html` |
| `/site/support` | customer dashboard | `src/dashboard/views/site/support.html` |
| `/site/bug-report`, `/site/bug-reports` | customer dashboard | `src/dashboard/views/site/bug-reports.html` |
| `/site/security`, `/site/privacy`, `/site/terms` | customer dashboard | matching `src/dashboard/views/site/*.html` |
| `/site/status` | customer dashboard | Redirects to `/platform/status` |
| `/payment`, `/payment.html` | customer dashboard | `src/dashboard/public/payment.html` with server-injected Stripe key |
| `/payment-success.html`, `/payment-failed.html` | customer dashboard | matching payment result page |

The pricing comparison section is present in `src/dashboard/views/site/pricing.html` and must
remain. Checkout is handled by the authenticated billing routes mounted from
`src/dashboard/routes/billing.js`; plan entitlement is server-authoritative.

Public landing statistics have two live-data contracts:

- `/api/public/stats` in `src/dashboard/dashboard.js` returns threat actions, member totals,
  guild totals, gateway latency, and process uptime.
- `/api/stats` and `/platform/api/stats` in the embedded `DarklockPlatform.mountOn()` return
  guild/member totals plus bot uptime. They read the live Discord cache first and the persisted
  `bot_status.json` snapshot only when the client cache is unavailable.

Both contracts now use live client state or the persisted status snapshot. Unknown latency,
uptime, reachability, or counts are returned as unavailable/partial instead of randomized or
synthesized. Static integrity tests reject the former `99.9%` uptime and randomized-latency
patterns.

## Platform And Account

| Route family | Active owner | Notes |
| --- | --- | --- |
| `/platform` | `DarklockPlatform.mountOn()` | Platform home; visual sitemap section is locked |
| `/platform/ridgeline` | `DarklockPlatform.mountOn()` | Separate Ridgeline product; visual identity is locked |
| `/platform/status`, `/docs`, `/changelog`, `/privacy`, `/terms`, `/security`, `/downloads` | `DarklockPlatform.mountOn()` | Static platform views |
| `/platform/auth/*` | `darklock/routes/auth.js` | Login, signup, OAuth, passkeys, and sessions |
| `/platform/profile/*` | `darklock/routes/profile.js` | Authenticated account/profile/security APIs |
| `/platform/polls`, `/platform/polls/api/*` | platform page plus `darklock/routes/polls.js` | Public read/vote surface with server validation |
| `/platform/update/*` | `darklock/routes/platform/updates.js` | Public update metadata/download flow |

The public platform status is backed by `platform_settings`, `announcements`, and
`service_status`, with a runtime reachability overlay. Error fallback must not report a service
as online unless a runtime check established that state.

## Customer Dashboard

The active authenticated pages are served directly by `src/dashboard/dashboard.js`:

- `/dashboard` -> `index-modern.html`
- `/analytics` -> `analytics-modern.html`
- `/tickets` -> `tickets-enhanced.html`
- `/dashboard/console` -> `console.html`
- `/logs` -> `logs.html`
- `/help` -> `help-modern.html`
- `/command-permissions` -> `command-permissions.html`
- `/access-share` -> `access-share.html`
- `/setup/*` -> the matching canonical setup view or an explicit redirect

The customer navigation hierarchy is locked. Shared appearance/account/accessibility controls
are implemented by `src/dashboard/public/js/settings-panel.js`. Global visual preferences are
stored in `user_preferences` under the reserved guild scope `__dashboard__`. A per-guild data
collection choice must not be stored there; it belongs in `guild_configs` and must pass through
the existing guild authorization and `ConfigService` path.

## Optional Analytics Collection

The optional analytics writer is `src/utils/AnalyticsManager.js`. Its event methods
write to:

- `message_analytics`
- `command_analytics`
- `join_analytics`
- `leave_analytics`
- `reaction_analytics`
- `voice_analytics`

It also maintains in-memory counters and broadcasts `analytics_update` events. Security,
moderation, anti-abuse, and required audit records use separate tables and must continue when
optional statistics are disabled.

The canonical per-guild opt-out is implemented as one end-to-end change:

1. Migration `033_optional_statistics_preference` adds boolean `optional_stats_disabled` to
   `guild_configs`, defaulting to false.
2. `ConfigService` and the database write allowlist share that typed key.
3. Authenticated, admin-only selected-guild routes read and update the preference.
4. Every optional `AnalyticsManager` collection and broadcast path checks the preference and
   fails closed when the preference cannot be read.
5. Analytics APIs distinguish disabled/unavailable collection from a legitimate zero.
6. Dashboard and chart-builder views show an explicit warning instead of invented or
   misleading zero-filled activity.

Existing moderation/security tables remain readable and continue to collect required records.

## Analytics And Chart Builder

`GET /api/analytics/full` is the active advanced chart contract. It reads real guild-scoped
data from analytics, moderation, security, raid, anti-nuke, action, and audit tables. It returns
empty date buckets when a table has no rows so axes can render, and includes collection-state
metadata so a disabled preference is not confused with a legitimate zero.

`src/dashboard/views/analytics-modern.html` renders the advanced analytics page with Chart.js
and its local widget system. `src/dashboard/public/js/chart-builder.js` stores custom chart
definitions in local storage. It refreshes widget definitions after create/edit/delete and
consumes an explicit page-owned analytics provider. The advanced analytics page and dashboard
surface disabled/unavailable collection states and accessible summaries. These contracts are
covered by `analytics-dashboard-integration` and `analytics-privacy` tests.

## Admin V4

`/admin` serves `darklock/admin-v4/views/dashboard.html`. Its API is mounted at
`/api/v4/admin` and applies authentication, no-store caching, admin-keyed rate limiting, CSRF,
and route capabilities before protected handlers.

The shell returns only tabs authorized by the centralized capability model. Active operational
tabs include overview, tickets, platform updates, accounts, role/access, app updates, shop,
server, polls, tasks, bug reports, system logs, maintenance, settings, and analytics.

Tasks are backed by `admin_tasks` and `admin_task_comments`. Bug reports are backed by
`bug_reports_v2`. The existing task model supports title, description, priority, status,
category, role/user assignment, requester, approver, due date, completion time, and comments.
The bug model supports source, reporter, contact email, title, description, severity, status,
version, environment, logs, internal notes, assignment, request metadata, bounded reproduction
steps, expected and actual results, browser/device context, attachment links, and scoped bug
comments. Stored links are restricted to credential-free HTTPS URLs and query writes remain
parameterized.

## Duplicate Or Non-Canonical Implementations

- Most files under `src/dashboard/routes/` are not mounted. Active modular dashboard mounts are
  backups, billing, billing-admin, and verification API.
- `darklock/server.js` contains standalone and embedded copies of several public handlers.
- `darklock/routes/dashboard.js` is not the embedded customer dashboard owner.
- `darklock/views/platform/updates.ejs` and its release-card component are not active.
- The customer dashboard's `index-modern.html` and `analytics-modern.html` each include local
  widget logic; edits must be scoped to the page actually using that copy.

## Implementation Boundaries

- Preserve authentication, CSRF, cookie, CORS, rate-limit, capability, and guild-access guards.
- Preserve the customer dashboard navigation hierarchy.
- Preserve the payment comparison section and server-authoritative entitlements.
- Do not change the locked `/platform` sitemap section or Ridgeline page appearance.
- Do not deploy production services during this overhaul.
- Do not report empty, stale, disabled, or disconnected data as healthy live data.
