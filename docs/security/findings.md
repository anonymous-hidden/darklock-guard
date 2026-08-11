# Security Findings

| Finding | Severity | Status | Fix commit |
|---|---|---|---|
| Tracked credentials and credential-shaped values | Critical | Scanner and rotation runbook added. External rotation and history purge blocked on owner action. | Pending |
| Sensitive application data stored without tenant envelope encryption | Critical | Per-tenant encryption primitive and crypto-shred path added. Store integration and production backfill pending. | Pending |
| Owner RFID can act as an alternative login factor | Critical | Open | Pending |
| Passkey encryption can fall back to the JWT secret | High | Closed. A dedicated 32-byte key is required and JWT reuse is rejected. | Pending |
| Sessions can use memory storage or a development secret | High | Open | Pending |
| Output encoding and CSP are inconsistent | High | Open | Pending |
| CSRF, rate limits, endpoint capabilities, and upload sniffing are inconsistent | High | CSRF comparison and upload sniffing hardened. Route coverage, capability declarations, and distributed rate limits remain open. | Pending |
| Ridgeline metadata encryption is incomplete | High | Tracked separately on the Pi-owned Ridgeline service. No main-host deployment is permitted. | Pending |
