# DarkLock Logging Staging Checklist

Use a private staging server with a dedicated log channel for each category. Configure all logging from `/setup/notifications`.

## Setup

- Give DarkLock View Audit Log, View Channel, Send Messages, and Embed Links permissions.
- Configure the default channel and each category channel.
- Save, reload the page, and confirm every selection persists.
- Send one test card for every category.
- Verify message and voice logging are off by default for a new configuration.

## Category Controls

- Disable the master logging switch and confirm no real event sends a card.
- Re-enable the master switch, disable one category, and confirm only that category is silent.
- Delete or hide a configured channel and confirm the bot remains online and uses the default channel when available.
- Remove both the category and default channel and confirm the event fails gracefully.
- Check compact, standard, and detailed card styles.

## Moderation

- Run ban, unban, kick, timeout, timeout removal, warn, purge, slowmode, lock, and unlock actions.
- Confirm target, moderator, reason, duration, case ID, channel, and timestamp appear when available.
- Confirm a kick creates one moderation card rather than a kick card plus a member-leave card.

## Messages And Privacy

- Delete, edit, bulk delete, pin, and unpin messages in a normal channel.
- Trigger AutoMod, anti-spam, anti-phishing, link filter, word filter, and emoji-spam removals.
- Confirm each automated removal names the responsible module and appears only once.
- Turn message content logging off and confirm only metadata appears.
- Turn it on and confirm previews are short and redact tokens, credentials, and webhook URLs.
- Delete and edit messages in an active private ticket and confirm no content enters normal message logs.
- Confirm direct messages never create guild logs.

## Server Audit And Members

- Create, update, and delete a channel and a role, including permission changes.
- Assign and remove a member role and change a nickname.
- Change the server name, icon, verification level, and content filter.
- Create, update, and delete threads, emoji, stickers, and Discord AutoMod rules where supported.
- Join and leave with a test user; confirm account age, account type, member count, and invite attribution.
- Change the test user's username or global name and confirm member logs update.

## Invites, Webhooks, And Voice

- Create and delete an invite, then join through a tracked invite.
- Create, update, and delete a webhook; confirm no URL or token appears.
- Join, leave, and move between voice channels.
- Toggle self/server mute and deafen states.
- Confirm invite, webhook, and voice events use their dedicated channels before the fallback channel.

## Dashboard Changes

- Save notification, security, punishment, raid, spam, nuke, phishing, verification, ticket, welcome, autorole, and access settings.
- Confirm unchanged values are omitted.
- Confirm a multi-setting save creates one grouped card.
- Confirm the admin, old value, new value, source, server, and timestamp are present.
- Enter a temporary test secret in a non-production field and confirm Discord cards, dashboard audit rows, and bot log rows contain `[redacted]`, then remove it.

## Sign-Off

- Review bot warnings for missing permissions, missing channels, and rate-limit suppression.
- Confirm no duplicate cards were observed during the run.
- Confirm no secret, DM content, private ticket content, or full raw JSON appeared.
- Record the DarkLock version, discord.js version, staging guild ID, tester, and test date.
