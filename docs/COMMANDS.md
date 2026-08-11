# Command Compatibility

## Canonical Registration

Darklock loads commands through the side-effect-free shared loader in
`src/commands/load-active-commands.js`; `SecurityBot.loadCommands()` delegates
to that same implementation. Registration audits therefore exercise production
ownership rules without starting the bot, SMTP, hardware, or security services.
Commands load in deterministic order:

1. Root command files in `src/commands/`.
2. Category files in `admin`, `moderation`, `security`, and `utility`.

An active command name may have only one owner. Duplicate owners now fail command loading instead of being silently skipped. Use `node scripts/smoke-load-commands.js` for the production-equivalent registration check.

## 2026-08-07 Consolidation

`/setup` is owned by `src/commands/setup.js`. The previously unreachable admin definition was consolidated into that command before quarantine. The canonical command now includes:

- `/setup wizard start|restart|cancel|status`
- `/setup onboarding enable|disable|status|channel|message|test`
- `/setup permissions set-group|set-command|list|clear`
- `/setup template apply`

The duplicate `/security` definition was quarantined. `src/commands/security.js` remains the sole owner.

Autocomplete interactions now use the active dispatcher and the same command objects as normal interactions.

## One-Release Aliases

These aliases remain registered for one public release from this consolidation. They execute their existing action and then identify the canonical replacement. Removal requires a separate documented compatibility change.

| Compatibility command | Canonical replacement |
|---|---|
| `/ban` | `/mod ban` |
| `/kick` | `/mod kick` |
| `/timeout` | `/mod timeout` |
| `/warn` | `/mod warn` |
| `/purge` | `/mod purge` |
| `/slowmode` | `/mod slowmode` |
| `/lock` | `/mod lock` |
| `/unlock` | `/mod unlock` |
| `/unban` | `/mod unban` |
| `/setup start` | `/setup wizard start` |
| `/setup language` | `/language set` |
| `/setup roles` | `/autorole add` |

`/setup roles on_join:false` removes the selected role from automatic join
assignment; omitting the option or setting it to `true` adds the assignment.
The canonical `/mod` surface performs permission checks per action so members
who have the relevant Ban, Kick, Manage Messages, Manage Channels, or Moderate
Members permission can use the matching replacement without needing unrelated
moderation permissions.

Compatibility mappings that pointed to nonexistent or behaviorally different paths were removed. Independent commands such as `/verification`, `/reactionroles`, `/selfrole`, `/antinuke`, and `/webhookprotect` no longer display incorrect migration notices.

## Locale Contract

Command success, failure, cooldown, feature-gate, permission, context-menu, autocomplete, component, and modal interactions receive the guild locale through the authoritative language service. Fully supported locales are `en`, `es`, `fr`, `de`, and `pt`; an individual missing key falls back to English.
