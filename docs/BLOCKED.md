# Blocked

| Item | Why | Required owner action |
|---|---|---|
| External credential rotation | Discord, Cloudflare, OAuth, payment, and email credentials require provider-console access. | Follow `docs/security/runbooks/rotate-external.md`, verify replacements, then revoke every old credential. |
| Repository history purge | Rewriting shared history affects every clone and deployment checkout. | Schedule a maintenance window, run the documented `git filter-repo` procedure, force push, and require fresh clones. |
| Production data encryption backfill | Production deployment is forbidden in this run and the data set requires a verified backup before mutation. | After review, run the additive migration and backfill through the deployment health gate. |
