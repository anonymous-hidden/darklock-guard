# Staging Command Sign-Off Checklist

Use this checklist during manual guild verification of the cleaned DarkLock command surface.

- Environment: Staging guild only
- Scope: Slash command behavior, permissions, and denial paths
- Instructions: Mark each test, record pass/fail, and add notes for any deviations

## 1. Pre-checks

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Verify bot is online in staging guild | Bot appears online and responds to slash command autocomplete | ___ | ___ |
| [ ] | Verify bot role position in server settings | Bot role is above all roles it must assign/manage | ___ | ___ |
| [ ] | Verify bot permissions | Bot has required permissions (Manage Roles, Manage Channels, Send Messages, Read Message History, etc.) | ___ | ___ |
| [ ] | Confirm test data readiness | Staff test user, normal user, and test roles/channels are available | ___ | ___ |

## 2. Slash command registration

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Open slash picker and search canonical commands | Canonical commands are visible: setup, invite, ticket, autorole, reactionroles, selfrole, help | ___ | ___ |
| [ ] | Search for disabled/deprecated commands | Disabled/deprecated commands (serversetup, invites, ticket-manage, voicemonitor) are not visible | ___ | ___ |
| [ ] | Check duplicate command names | No duplicate slash command names appear in picker | ___ | ___ |

## 3. /setup template apply

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/setup template apply` with safe staging options | Command executes successfully and applies template flow without errors | ___ | ___ |
| [ ] | Verify created/updated channels and roles | Resources created or updated as expected for selected template | ___ | ___ |
| [ ] | Verify no admin/staff lockout | Admin/staff maintain access after template apply | ___ | ___ |

## 4. /ticket create/claim/close/stats

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/ticket create` as normal user | Ticket is created with expected channel/thread and permissions | ___ | ___ |
| [ ] | Run `/ticket claim` as staff user | Ticket claim succeeds and updates assigned staff state | ___ | ___ |
| [ ] | Run `/ticket close` as authorized user/staff | Ticket closes successfully with expected close workflow | ___ | ___ |
| [ ] | Run `/ticket stats` as staff user | Stats output is shown to authorized staff user | ___ | ___ |
| [ ] | Run `/ticket claim` as non-staff user | Access denied with safe/clear permission message | ___ | ___ |
| [ ] | Run `/ticket stats` as non-staff user | Access denied with safe/clear permission message | ___ | ___ |

## 5. /invite bot/support/dashboard/tracking/leaderboard/user

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/invite bot` | Returns bot invite link successfully | ___ | ___ |
| [ ] | Run `/invite support` | Returns support server link successfully | ___ | ___ |
| [ ] | Run `/invite dashboard` | Returns dashboard/status links successfully | ___ | ___ |
| [ ] | Run `/invite tracking` | Shows tracker status or safe fallback message | ___ | ___ |
| [ ] | Run `/invite leaderboard` | Shows leaderboard when enabled, or safe guidance if unavailable | ___ | ___ |
| [ ] | Run `/invite user` | Shows invite stats for target user or safe fallback | ___ | ___ |

## 6. /autorole

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/autorole add role:<test role>` | Role is added to autorole configuration | ___ | ___ |
| [ ] | Run `/autorole list` | Added role appears in autorole list | ___ | ___ |
| [ ] | Trigger member join test | Joined member receives configured autorole (if manageable) | ___ | ___ |
| [ ] | Run `/autorole remove role:<test role>` | Role is removed from autorole configuration | ___ | ___ |

## 7. /reactionroles

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/reactionroles setup` to create panel | Panel setup succeeds and panel metadata is saved | ___ | ___ |
| [ ] | Run `/reactionroles add` with valid role | Role mapping is added and panel updates correctly | ___ | ___ |
| [ ] | Click reaction-role button as normal user | User role toggles correctly per panel mode | ___ | ___ |
| [ ] | Attempt add with high/dangerous role | Command denies unsafe role assignment with clear message | ___ | ___ |

## 8. /selfrole

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/selfrole add` with test role | Selfrole is stored successfully | ___ | ___ |
| [ ] | Run `/selfrole panel` | Panel message with selfrole buttons is created | ___ | ___ |
| [ ] | Click selfrole button as normal user | Role toggles add/remove correctly | ___ | ___ |
| [ ] | Validate stale or unauthorized selfrole button path | Denied safely if role removed/not allowed/not manageable | ___ | ___ |

## 9. /help

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run `/help` | Help menu opens successfully | ___ | ___ |
| [ ] | Open Setup/Tickets/Utility categories | Categories render and include active command references | ___ | ___ |
| [ ] | Verify no dead command references | No inactive or disabled command entries are shown | ___ | ___ |
| [ ] | Compare `/help` as a normal member and manager | Each user sees only commands allowed by Discord permissions, command policy, feature state, and the server's current plan | ___ | ___ |

## 10. Permission/denial checks

| Done | Command/Action | Expected Result | Pass/Fail | Notes |
| --- | --- | --- | --- | --- |
| [ ] | Run admin/staff command as normal user (e.g., setup/autorole/reactionroles config) | Access denied cleanly; no unintended state changes | ___ | ___ |
| [ ] | Run role assignment action above bot hierarchy | Action denied with hierarchy-safe error | ___ | ___ |
| [ ] | Run action requiring missing bot permission | Action fails safely with actionable error message | ___ | ___ |
| [ ] | Confirm no permission bypass via buttons/interactions | Interaction handlers enforce expected permission boundaries | ___ | ___ |
| [ ] | Run `/selfrole` on Free, then Pro | Free is denied without mutation; Pro can configure the panel | ___ | ___ |

## 11. Final sign-off

### Final Decision

- [ ] Approved for staging only
- [ ] Approved for production deploy
- [ ] Blocked: needs fixes

### Reviewer Details

- Reviewer name: ______________________________
- Date: ______________________________
- Commit/branch tested: ______________________________

### Blocking Issues / Follow-ups

- Issue 1: ____________________________________________
- Issue 2: ____________________________________________
- Issue 3: ____________________________________________
