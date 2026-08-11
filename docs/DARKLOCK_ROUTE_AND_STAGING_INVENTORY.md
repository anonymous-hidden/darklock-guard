# DarkLock Route And Staging Inventory

Last updated: 2026-08-10

## Scope

This is the active page and API-family inventory for the embedded DarkLock runtime. The
Phase 0 scanner found 1,191 JavaScript/TypeScript route declarations across active, alternate,
legacy, test, and copied sources. Listing every declaration as if it were reachable would be
misleading. This document identifies the mounted owners, canonical pages, authorization
boundary, and external staging requirement. The detailed setup wiring is in
`DARKLOCK_DASHBOARD_WIRING_MATRIX.md`.

The embedded request order is:

1. `src/dashboard/dashboard.js` mounts the customer dashboard, `/site`, billing, and shared APIs.
2. `DarklockPlatform.mountOn()` in `darklock/server.js` mounts platform/account/admin surfaces.
3. The branded 404 handler runs after both owners.

## Public And Platform Pages

| Route or family | Owner / view | Authentication | Data source | Local result | External staging |
| --- | --- | --- | --- | --- | --- |
| `/` | Customer dashboard router | Public | None | Redirects to `/platform`; deep links unchanged | Browser navigation |
| `/site/` | `website/index.html` | Public | Public stats and billing catalog | Accessible shell and truthful unavailable states verified | Responsive browser pass |
| `/site/features` | `site/features.html` | Public | Repository-backed feature copy | Claims/static integrity verified | Browser pass |
| `/site/pricing` | `site/pricing.html` | Public | Server billing catalog | Comparison preserved; checkout fails closed when unconfigured | Stripe test mode |
| `/site/add-bot` | `site/add-bot.html` | Public | Discord invite configuration | Static route verified | Discord OAuth/invite |
| `/site/docs`, `/site/documentation` | `site/documentation.html` | Public | Static documentation | Deep-link compatibility retained | Link crawl |
| `/site/support` | `site/support.html` | Public | Support destinations | No invented availability | Support-link staging |
| `/site/bug-report`, `/site/bug-reports` | `site/bug-reports.html` | Public write with CSRF/rate limits | `bug_reports_v2` | Structured bounded input and authorization tests pass | Browser submission |
| `/site/security`, `/site/privacy`, `/site/terms` | Matching site views | Public | Static policy content | Landmarks, headings, and safe links verified | Policy owner review |
| `/site/status` | Customer router | Public | None | Redirects to `/platform/status` | Browser navigation |
| `/platform` | `DarklockPlatform.mountOn()` | Public | Platform state | Canonical root destination | Responsive browser pass |
| `/platform/ridgeline` | Platform mount | Public | Separate product content | Preserved; no Ridgeline code changed | Existing product smoke test |
| `/platform/status` | Platform status view/API | Public | Live checks plus persisted service snapshot | Unknown state is not reported healthy | Live dependency outage test |
| `/docs`, `/changelog`, `/privacy`, `/terms`, `/security`, `/downloads` | Platform static views | Public | Static/version data | Route ownership verified | Link/download staging |
| `/platform/auth/*` | `darklock/routes/auth.js` | Mixed public/session | Account/session stores | Session and factor security suites pass | OAuth, passkey, email, RFID |
| `/platform/profile/*` | `darklock/routes/profile.js` | Authenticated | Account/profile/session stores | Session ownership tests pass | Real account/browser pass |
| `/platform/polls`, `/platform/polls/api/*` | Poll view and routes | Public read/vote; admin mutations separate | Poll tables | Admin authorization tests pass | Browser vote flow |
| `/platform/update/*` | Platform update routes | Public read/download | Signed update records | Release-auth and upload boundaries pass | Signed artifact staging |
| `/payment`, `/payment.html` | Dashboard payment view | Authenticated flow | Verified billing catalog | No permissive fallback plan | Stripe test mode |
| `/payment-success.html`, `/payment-failed.html` | Payment result views | Public return pages | Validated checkout state | Static routes retained | Stripe return flow |
| Unknown routes | Final branded handler | Mixed | None | 404 is mounted last | Browser deep-link pass |

## Customer Dashboard Pages

All pages below require an authenticated dashboard session. Guild pages resolve the selected
guild through `guildGuard`; conflicting route/body/query/header guild identifiers are rejected.

| Page route | Canonical view / redirect | Write boundary | Local result | External staging |
| --- | --- | --- | --- | --- |
| `/dashboard` | `index-modern.html` | Selected-guild read APIs | Guild isolation and real status states pass | Live guild statistics |
| `/analytics` | `analytics-modern.html` | Guild-scoped aggregate reads; optional-stat preference is admin-only | Privacy, chart creation, provider refresh, and disabled state pass | Real event volume/export review |
| `/tickets` | `tickets-enhanced.html` | Guild-scoped claim/close/note/history | Cross-guild denial and real counts pass | Channel/transcript lifecycle |
| `/dashboard/console` | `console.html` | Guild-scoped read/clear | Generic process output cannot fan out to guilds | Authenticated WebSocket stream |
| `/logs` | `logs.html` | Guild-scoped event reads | Fake/random fallback removed | Live Discord event coverage |
| `/help`, `/commands` | `help-modern.html`; `/commands` redirects | Read-only active command metadata | Runtime permission/feature/plan filtering passes | Compare real member/admin output |
| `/command-permissions` | `command-permissions.html` | Manager-only role/command policy writes | Guild role validation passes | Live command denial |
| `/access-share`, `/access-generator` | `access-share.html`; legacy route redirects | Owner/manager scoped grants and access codes | Capability and guild scope verified | Code redemption |
| `/setup/features`, `/setup/security` | Feature/security views | Manager settings path | Server entitlement and config path verified | Permission warnings/live actions |
| `/setup/anti-raid` | `setup-anti-raid.html` | Manager ConfigService writes | Threshold/action persistence verified | Controlled join burst |
| `/setup/anti-spam` | `setup-anti-spam.html` | Manager ConfigService writes | Runtime key agreement verified | Controlled message flood |
| `/setup/antinuke`, `/setup/anti-nuke` | Modern view; legacy route redirects | Manager and Pro server gate | Threshold, punishment, and audit matching tests pass | Disposable-guild destructive test |
| `/setup/anti-phishing` | Modern view | Manager and Pro server gate | URL normalization/config refresh verified | Reputation provider/live deletion |
| `/setup/moderation`, `/setup/wordfilter`, `/setup/automod` | Canonical moderation view; aliases redirect | Manager settings plus preset APIs | Selectors, escalation, and appeal bridge verified | Moderation/appeal interactions |
| `/setup/verification` | Verification view and dedicated API | Manager config; staff runtime actions | Transaction/session/code tests pass | Panel, role, email, web methods |
| `/setup/tickets` | Ticket setup view | Manager ticket configuration | Persistence and scope verified | Panel/category creation |
| `/setup/welcome`, `/setup/goodbye` | Welcome/goodbye view; alias redirects | Manager settings | Runtime keys wired | Member join/leave sends |
| `/setup/autorole`, `/setup/reactionroles` | Autorole view; alias redirects | Manager writes; panel paths Pro | Free autorole and Pro panel gates pass | Role hierarchy/panel clicks |
| `/setup/notifications`, `/setup/logging` | Notifications view; alias redirects | Manager notification settings | 9 contract tests pass | Discord category routes and test sends |
| `/setup/multi-server` | Multi-server view | Enterprise, owner/admin, double opt-in | API/runtime gates verified | Two or more real guilds |
| `/setup/permissions` | Redirects to `/command-permissions` | Manager | Canonical destination verified | Browser redirect |
| `/setup/webhook-protection` | Redirects to `/setup/security` | Manager | Canonical destination verified | Webhook audit action |

## Internal Admin

`/admin` serves `darklock/admin-v4/views/dashboard.html`; direct APIs are under
`/api/v4/admin`. Protected routes require a valid admin session, canonical capability,
admin-keyed rate limiting, CSRF for mutations, no-store response policy, and any stricter
owner/admin role boundary declared by the operation.

| Tab / API family | Capability | Storage/runtime | Local result | External staging |
| --- | --- | --- | --- | --- |
| Overview | `overview` | Read-only platform and bot summaries | Capability middleware passes | Live data review |
| Platform updates / announcements | `platform_updates` | Draft/publish records, public update sync, durable guild outbox | Drafts stay private; publish/withdrawal tests pass | One test guild and one opted-out guild |
| Tickets | `tickets` | Internal admin ticket routes | Capability boundary passes | Workflow exercise |
| Accounts and sessions | Account capabilities plus owner boundaries | Platform users/sessions/devices | Session epoch and owner-boundary tests pass | Real account mutation with recovery plan |
| Roles and access | Role/capability management | Admin roles and permission rows | Unknown capabilities fail closed | Multi-role UI pass |
| App updates | App-update capability | Signed update metadata/package service | Upload/auth/release tests pass | Signed staging artifact |
| Shop and billing administration | Shop/billing capabilities | Product and entitlement records | Server-side entitlement tests pass | Stripe test mode |
| Server accounts | Server capability | Server account/plan records | Owner/capability boundaries pass | Test guild grant/revoke |
| Polls | Poll capability | Poll tables | Admin authorization passes | Public/admin round trip |
| Tasks | Task capability | Tasks, comments, assignments, safe links | Structured workflow tests pass | Role assignment UI |
| Bug reports | Bug capability | Structured reports/comments/attachments | Validation and tester boundaries pass | Public-to-admin round trip |
| System logs and audit | Log/audit capabilities | Redacted audit records | Protected values are redacted | Retention/export review |
| Maintenance and settings | Explicit maintenance/settings capabilities | Platform configuration | Direct-route capability inventory passes | Controlled maintenance window only |
| Analytics | Analytics capability | Aggregated platform data | No fake counts introduced | Live-volume review |

## API Families Without A Dedicated Page

| Family | Boundary | Notes |
| --- | --- | --- |
| `/api/guild/:guildId/*`, `/api/guilds/:guildId/*` | Session plus selected-guild authorization | Guild IDs from all request locations must agree |
| `/api/settings/*` | Session, guild manager, schema validation, entitlement where applicable | Canonical ConfigService or dedicated transactional service |
| `/api/selectors/*` and member/role/channel search | Session plus guild guard | Bounded data, pagination for members, role/manageability and channel readiness metadata |
| `/api/analytics/*` | Session plus guild scope | Real persisted aggregates and explicit disabled/unavailable state |
| `/api/multi-server/*` | Enterprise plus network membership/authority | Cross-guild propagation still requires staging |
| `/api/logs/*` | Session plus guild scope | No generic process-output broadcast |
| `/api/v4/admin/*` | Admin session, canonical capability, CSRF on mutations | Every direct protected route is capability-declared |
| `/ws` | Authenticated dashboard connection plus guild subscription scope | Live connection and reconnect behavior require staging |

## Non-Canonical And Quarantined Surfaces

- Most modules under `src/dashboard/routes/` are alternates and are not mounted; active modular
  mounts are backups, billing, billing-admin, and verification.
- `darklock/server.js` retains standalone and embedded route bodies; embedded changes must be
  made in `mountOn()` as well as any intended standalone owner.
- `darklock/routes/dashboard.js` is not the embedded customer dashboard owner.
- `darklock/views/platform/updates.ejs` and its release-card component are not active.
- This run did not delete dormant routes or rewrite route ownership without proof.

## Staging Rule

Local verification proves code contracts, authorization denials, storage behavior, and dry-run
payloads. It does not prove Discord, Stripe, OAuth, passkeys, email, RFID, WebSocket, webhook,
or rate-limit behavior. Use `STAGING_COMMAND_SIGNOFF.md`,
`VERIFICATION_STAGING_CHECKLIST.md`, and `LOGGING_STAGING_CHECKLIST.md` before production.
