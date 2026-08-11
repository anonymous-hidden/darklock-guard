# Rotate External Credentials

Complete these rotations before the next production deployment. Never paste replacement values into Git, chat, shell history, or process arguments.

## Cloudflare

1. Create a scoped tunnel token or API token in Cloudflare.
2. Store it in a root-owned environment file readable only by the service account.
3. Reference the environment file from the systemd unit. Do not place the token in `ExecStart`.
4. Restart the tunnel and verify every public hostname.
5. Revoke the exposed token and confirm it no longer authenticates.

## Discord

1. Reset the bot token in the Discord Developer Portal.
2. Put the replacement in the production secret store or protected environment file.
3. Restart the bot and verify login, command registration, and one read-only command.
4. Revoke active sessions that used the old token where the provider supports it.

## OAuth, Payment, And Email Providers

1. Create replacement client secrets, webhook secrets, API keys, and SMTP credentials in each provider console.
2. Update the production secret store without logging the values.
3. Verify OAuth callbacks, signed webhooks, one test payment event, and one test email.
4. Revoke each old credential only after the replacement is healthy.

## Repository History

1. Take an offline backup of the repository and document its custody.
2. Use `git filter-repo` with an exact path and replacement map prepared outside the repository.
3. Review the rewritten history with the tracked secret scanner.
4. Coordinate the force push and require every contributor to make a fresh clone.
5. Treat all removed values as compromised even after history is rewritten.
