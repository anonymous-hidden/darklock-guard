# Internal Key Bootstrap

Generate each key on the target host. Store values in a root-owned environment file with mode `0600`. Never put values in Git, process arguments, logs, or chat.

```bash
node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64') + '\n')"
```

Generate a different value for each variable:

- `PASSKEY_ENCRYPTION_KEY`
- `DARKLOCK_DATA_MASTER_KEY_B64`
- `DARKLOCK_PASSWORD_PEPPER_B64`

Restart through the deployment health gate. Verify passkey registration and one encrypted-data round trip. Keep the previous key offline until the rotation backfill is complete, then destroy it according to the retention policy.

The password pepper must be backed up separately from password hashes. Losing it makes existing
password hashes unverifiable. Rotate it through a staged password reset because old hashes cannot
be verified after a direct replacement.
