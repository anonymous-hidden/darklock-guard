# Darklock Phase 0 Inventory

Verified against local commit `80b7d47` and the production topology available during the
Phase 0 read-only pass. Secret values are intentionally omitted.

## Repository State

- Canonical bot and dashboard root: repository root.
- Canonical Ridgeline source: `secure-channel/`.
- Canonical Darklock public platform source: `darklock/`.
- The worktree was already heavily modified before the overhaul. Existing changes are user
  work and must not be reverted or swept into unrelated commits.
- The five top-level `ridgeline-*` directories are release worktrees or artifact snapshots,
  not independent products.
- `guard-v2/` contains nested repository copies, including another `guard-v2`, and causes test
  discovery and module-name collisions.

## Production Topology

- Main Darklock host observed at Tailscale `100.84.62.66`, Ubuntu 24.04, x86_64, Node 20.
- Ridgeline services belong on the separate Pi host at Tailscale `100.101.134.31`.
- Main host services observed: `darklock-bot`, `darklock-platform`, `darklock-ids`,
  `darklock-relay`, and `cloudflared`.
- `darklock-bot` serves the embedded dashboard on port 3001.
- `darklock-platform` serves the standalone Darklock platform on port 3011.
- A legacy bridge was observed on port 3002.
- Main-host IDS and relay services duplicate the Pi-owned Ridgeline role. This split-brain
  topology must be resolved without deploying Ridgeline to the main host.
- Public `darklock.net`, `/site`, `/platform`, and `/platform/ridgeline` returned 200 during
  discovery. `admin.darklock.net` appeared to resolve to the public site route.
- Legitimate bot deployments require regeneration of the signed anti-tamper baseline before
  restart. Omitting that step causes an intentional crash loop.

## Active Runtime Entrypoints

- `src/bot.js`: active Discord bot, active interaction dispatcher, embedded dashboard startup,
  and XP web server startup.
- `src/dashboard/dashboard.js`: active customer dashboard and embedded Darklock platform mount.
- `src/web/server.js`: XP web server, normally port 3007.
- `darklock/start.js`: standalone Darklock platform launcher.
- `darklock/server.js`: both standalone platform routes and the embedded mount implementation.
- `secure-channel/services/dl_ids/src/server.ts`: Ridgeline identity service.
- `secure-channel/services/dl_rly/src/server.ts`: Ridgeline relay service.
- `cloudflare-worker/worker.js`: public edge worker and fallback responses.

## Route Map

- JavaScript and TypeScript route declarations: 1,191 discovered, 1,079 unique source,
  method, and path signatures after excluding comments, tests, generated output, and copies.
- Python FastAPI route decorators: 42.
- Largest route owners: `src/dashboard/dashboard.js`, `darklock/server.js`, admin-v4 routes,
  IDS server routes, and IDS v1 routes.
- Active dashboard modular mounts: backups, billing, billing-admin, and verification API.
- Other modules under `src/dashboard/routes/` are alternate or unmounted implementations and
  require quarantine decisions before consolidation.
- Active Darklock mounts include auth, polls, admin auth, public API, team, hardware,
  admin-v4, profile, platform security, updates, and admin updates.
- Premium and room-control routes are standalone-only and differ from the embedded platform.
- `darklock/routes/platform/index.js` exports the active platform security and device routes.
- WebSocket paths: dashboard `/ws`, IDS `/gateway/ws` and `/voice/ws`, relay `/ws`.
- Dormant WebSocket paths exist under `darklock-app` and the AI terminal.

## Likely Dead Surfaces

Evidence must be rechecked at quarantine time, but Phase 0 found these likely unreachable:

- `darklock/views/platform/updates.ejs`
- `darklock/views/platform/components/release-card.ejs`
- `src/dashboard/views/access-generator.html`
- `src/dashboard/views/verify-2fa.html`
- `src/dashboard/views/site/index.html`
- `src/dashboard/views/site/status.html`
- `darklock/public/js/home.js`

`darklock/views/landing.html` and `darklock/views/updates.html` are active and must remain.

## Discord Commands And Interactions

- Dry-run registration discovered 73 definitions and selected 53 final commands: 52 slash
  commands and one message context command.
- Two duplicate definitions were skipped. Root `setup` wins over admin `setup`; root
  `security` wins over security `security`.
- Registration is global and guild overrides are cleared.
- Default command cooldown is three seconds.
- PermissionManager permits commands when no explicit rule exists, leaving Discord command
  defaults as the principal gate.
- Existing paid command map: Pro includes setup, settings, admin, serverbackup, language,
  reactionroles, and XP. Enterprise includes channelaccess, trustscore, schedule, and announce.
- The global `DARKLOCK_ALL_FEATURES_FREE` bypass exists and must never be enabled in production.
- Reaction-role and channel-access commands implement autocomplete, but the active
  `src/bot.js` dispatcher does not handle autocomplete interactions. The only matching handler
  is in an orphan dispatcher.
- Multiple inactive dispatch implementations exist beside the direct active dispatcher.
- Active interaction groups include backup, multi-server, verification, tickets, leaderboard,
  setup, scan review, settings, self-role, reaction-role, and channel-access controls.

## Locale Systems

These systems are intentionally separate and must share contracts, not storage files:

- `darklock/public/locales/`: public site. English has 367 keys. German, Spanish, French, and
  Portuguese are complete. Arabic, Italian, Japanese, Korean, Russian, and Chinese are each
  missing 138 keys.
- `locale/`: Discord bot. English has 203 keys. German is missing 21; Spanish 116; French 136;
  Portuguese 136.
- `src/dashboard/public/locale/`: customer dashboard. English has 71 keys; each translated
  locale is missing 16.
- Public locale picker currently exposes English, Spanish, French, German, and Portuguese.
- Dashboard language loader calls `/api/guild/:guildId/language`; no active matching route was
  found.
- Bot language is guild-scoped only. There is no canonical user language preference or
  end-to-end propagation path.
- Public site variants `darklock/public/js/site-fx.js` and `website/js/site.js` have diverged.

## Data Stores

- `data/security_bot.db`: main bot database, 168 tables locally and about 3.29 GB on the
  production host during discovery.
- `data/darklock.db`: platform data, 63 tables locally and about 3.9 MB on production.
- `darklock/data/darklock.db`: 41 tables.
- `darklock-app/data/darklock.db`: five tables.
- `data/xp.db`: two tables.
- `secure-channel/data/rly.db`: relay envelopes and receipts.
- `secure-channel/services/dl_ids/data/ids.db`: 42 tables.
- `secure-channel/services/dl_rly/`: relay database and queue data.
- `security-pipeline/`: security event database.

## Critical And High Security Findings

1. Tracked documentation and deployment scripts contain live-looking SSH or sudo credentials.
   Values must be rotated externally and purged from history; they are not reproduced here.
2. A Cloudflare credential was visible in a production process command line. It requires
   external rotation and safer service-level secret injection.
3. Tracked Pico configuration contains configured-looking Wi-Fi, monitor, and WebREPL secrets.
4. Darklock stores message logs, quarantined content, ticket and modmail transcripts, AI
   content, reasons, evidence, session tokens, verification codes, access codes, TOTP secrets,
   backup codes, IP addresses, and user agents in plaintext or reversibly protected forms.
5. Platform data includes plaintext email, OAuth identifiers, TOTP data, backup codes,
   webhook credentials, RFID challenge tokens, audit details, and report content.
6. Owner RFID is an alternative authentication path instead of a second factor. An unknown
   authorized card can fall back to the first owner or admin account.
7. Passkey encryption falls back to the JWT secret if a dedicated key is absent.
8. Platform sessions use an in-memory store and may use a development fallback secret.
9. Source contains hundreds of HTML assignment sinks; confirmed paths interpolate API or error
   data without consistent output encoding.
10. Current CSP permits inline execution and WebAssembly eval behavior. The edge worker emits
    inline script and style content.
11. CSRF, rate limiting, endpoint capability declarations, and upload content sniffing are not
    uniform across state-changing routes.
12. Admin update upload accepts very large files and relies heavily on extension and supplied
    filename checks.
13. Ridgeline IDS has strong Argon2id and envelope-encryption primitives, but channel and
    scheduled-message paths and metadata are not uniformly protected at rest.

## Protection Components

- Active bot protection: static anti-tamper preflight, signed baseline, and file watcher.
- `guard-v2`: real Rust and Tauri code with built Linux artifacts, not an active production
  service.
- `security-suite`: mostly passive and currently unreferenced monitors.
- `security-pipeline`: Jarvis-oriented scripts; corresponding production services were inactive.
- `pico-watchdog`: MicroPython heartbeat and fallback code; deployment was not verified.
- Falco, Vector, Redis, security triage, Jarvis, and guard services were inactive on the main
  production host during discovery.

## Test And CI Baseline

- Root package has no authoritative `test`, `lint`, or `typecheck` scripts.
- Broad Jest discovery enters nested `guard-v2` copies and reports module-name collisions.
- A custom test suite calls `process.exit(0)`, which can mask failures.
- Isolated Node tests: 63 of 63 passed.
- Isolated Jest tests: 121 of 127 passed. Six security regression tests failed around anti-raid
  snapshots, lockdown restore behavior, metrics auth, rank calculation, and synchronous rank
  persistence.
- Enterprise services suite: 22 passed, one failed because `recordAttempt` is missing.
- Multi-server smoke test failed because the `msm_announcements` table is missing.
- Finalization suite self-reported 54 passes but explicitly did not exercise live database or
  production configuration behavior.
- There is no bot or dashboard CI workflow. Existing workflows focus on Ridgeline Windows and
  release publishing.
- Local runtime observed Node 24 and npm 11. Production uses Node 20 and npm 10. Docker uses
  Node 18. This version drift is unsupported.

## Locked Surfaces And Deployment Constraints

- Do not change the appearance of `/platform/ridgeline`.
- Do not change the appearance or content of the `/platform` sitemap section.
- Do not alter customer dashboard navigation hierarchy.
- Ridgeline backend remains Pi-owned and must not be deployed on the main Darklock host.
- No production deployment is authorized during the overhaul. Deployment work ends at a
  verified dry run.
