# DarkLock Verification Staging Checklist

Use a staging server with disposable test accounts. Keep the DarkLock role above both verification roles and grant it View Channel, Send Messages, Embed Links, Manage Roles, and Moderate Members when timeout actions are tested.

## Configuration

- [ ] Save settings from `/setup/verification`, refresh, and confirm every value persists.
- [ ] Run `/verification configure`, `/verification status`, and `/verification panel`; confirm no removed setup/test/approve/deny/reset-user commands appear.
- [ ] In `/verification configure`, provide the required verification channel, verified role, unverified role, method, staff role, and staff channel; confirm invalid or cross-guild references are rejected.
- [ ] Confirm enabling fails when the verified role is missing, dangerous, managed, or above DarkLock.
- [ ] Confirm the dashboard warns when verification logging is enabled without a usable notification channel.
- [ ] Change the method or roles and confirm existing pending challenges expire.
- [ ] Set the deadline to `0` and confirm no automatic expiry action runs.
- [ ] Restart the bot with a pending deadline/cooldown and confirm the persisted state is still enforced.
- [ ] Enable Clear success response and confirm only the member's private confirmation disappears; the shared panel remains.

## Methods

- [ ] Button: one click grants Verified and removes Unverified.
- [ ] Code: DM contains a six-character code; correct entry verifies; the challenge is stored as a one-way digest rather than plaintext.
- [ ] Code: with DMs disabled, the panel's Verify Here action opens the in-channel private challenge flow without exposing the code to other members.
- [ ] Code: wrong entries increment attempts, enforce cooldown, and lock at the configured limit.
- [ ] Staff: request appears in the configured staff channel; configured staff role can approve or deny.
- [ ] Staff: click an older approval card after creating a newer request and confirm it is rejected as expired.
- [ ] Rules: acceptance verifies; cancel leaves the member unverified.
- [ ] Web: personal token opens the public page and completes through the shared role-safety path.
- [ ] Web: with DMs disabled, the panel's Verify Here action opens the configured web flow and does not produce an unknown-interaction error.
- [ ] Web: a request without a token or with only guild/user IDs is rejected.

## Safety And Failure Cases

- [ ] Duplicate button clicks do not duplicate roles or verification history.
- [ ] A member leaving during verification produces a safe error and no role action.
- [ ] Expired and old interaction buttons cannot verify a member.
- [ ] Old code modals and rules buttons cannot act on a newer session.
- [ ] Missing Manage Roles and role hierarchy failures produce clear setup/runtime errors.
- [ ] Missing unverified role does not crash verification.
- [ ] Bot and configured bypasses follow policy and produce an audit event.
- [ ] Timeout action `none`, `timeout`, and `kick` each behave as configured.
- [ ] Staff deny action `none`, `timeout`, and `kick` each behave as configured.

## Logging

- [ ] Security logs include started, failed, cooldown/lockout, denied, expired, bypass, and config changes.
- [ ] Member logs include completed verification and role changes.
- [ ] Disable Security logs in `/setup/notifications` and confirm verification security cards stop.
- [ ] Disable Member logs and confirm member verification cards stop.
- [ ] Confirm codes, tokens, DMs, and raw request payloads never appear in logs.

## Presentation

- [ ] Panel embed is readable on Discord desktop and mobile.
- [ ] Dashboard is usable at desktop, tablet, and mobile widths with no horizontal overflow.
- [ ] Staff request cards have readable user, account age, join time, and risk summary fields.
