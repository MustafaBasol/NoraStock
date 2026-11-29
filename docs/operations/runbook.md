# Runbook

## Outbox / webhooks
- `DEAD` events: inspect `SELECT id, "eventType", attempts, "lastError" FROM "OutboxEvent" WHERE status='DEAD'`.
  After fixing the receiver: `UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "nextAttemptAt"=now() WHERE id=…`.
  Receivers de-duplicate by event id, so re-delivery is safe.
- Webhook secret rotation: see "Credential rotation" section 2 below.

## Credential rotation

General rules: rotate on a schedule (at least yearly, immediately on suspected exposure or when someone with access
leaves); change one credential at a time; record each rotation in the audit/ops log (never the value); verify with
`deploy/smoke.sh`. Secrets live in the secret store / `deploy/staging.env` (mode 600), never in git or chat.

### 1. NoraMedi integration keys (ES256 assertion signing keys; `IntegrationKey`, rotated by `kid`) - zero downtime
1. NoraMedi generates a new ES256 (P-256) key pair and picks a new `kid` (e.g. `nm-2026-12`).
2. Platform admin registers the new public key *while the old one stays ACTIVE*:
   `POST /api/v1/platform/integrations/:id/keys {kid, publicKeyPem}` (SPKI PEM; validated; audit `platform.integration_key_added`).
3. NoraMedi switches `NORASTOCK_KEY_ID` + `NORASTOCK_SIGNING_KEY_PEM|FILE` and restarts. Assertions live <= 120 s, so
   in-flight assertions signed by the old key remain valid until they expire because the old key is still ACTIVE.
4. After >= 5 minutes and a successful launch/commit on the new `kid`: `POST .../keys/<old-kid>/retire`.
5. Verify: `SELECT kid, status FROM "IntegrationKey" WHERE "integrationId"=...`; NoraMedi launch works; no
   `assertion` rejections in the API logs. Rollback before step 4: switch NoraMedi back to the old `kid`.
Compromised key: retire it first (assertions with it stop immediately), then add and activate a new one.

### 2. Webhook secret (NoraStock -> NoraMedi, `x-norastock-signature` HMAC)
There is a single secret per integration client (no overlap window in the verifier), so there is a short window in which
events signed with the old secret fail verification at the receiver; the outbox retries them, so nothing is lost.
1. `POST /api/v1/platform/integrations/:id/webhook-secret/rotate` (platform admin) -> returns the new `whsec_...` ONCE
   (stored AES-256-GCM encrypted; audit `platform.integration_webhook_secret_rotated`).
2. Immediately set it as `NORASTOCK_WEBHOOK_SECRET` on NoraMedi and restart/reload.
3. Check `norastock_outbox_events{status="DEAD"}` stays 0 and `PENDING` drains; requeue any DEAD rows (section above).

### 3. METRICS_TOKEN
Scrapers and the API both hold it. Generate `openssl rand -hex 24`, update the secret store, update the scraper config,
then roll api (`docker compose up -d api`). Between the API restart and the scraper update scrapes get 401 (alert noise
only). `/metrics` is never exposed through the web/TLS proxy; verify with `deploy/smoke.sh`.

### 4. JWT secret (`NORASTOCK_JWT_SECRET`) - dual-key window supported
Access tokens (HS256, <= `ACCESS_TOKEN_TTL_SECONDS`, default 15 min) are signed with the current secret and verified
against the current **and** `NORASTOCK_JWT_SECRET_PREVIOUS`.
1. Set `NORASTOCK_JWT_SECRET_PREVIOUS=<old>` and `NORASTOCK_JWT_SECRET=<new>` (`openssl rand -base64 48`); roll api
   (`docker compose up -d api`). Existing tokens keep working; new tokens use the new secret. No user is logged out;
   refresh tokens are opaque DB rows and are unaffected either way.
2. After `ACCESS_TOKEN_TTL_SECONDS` + margin (>= 20 min) clear `NORASTOCK_JWT_SECRET_PREVIOUS` and roll api again.
Without a previous value (emergency rotation after exposure) all access tokens are invalid at once and clients silently
refresh. Production refuses a PREVIOUS value that equals the current one or has the development prefix.

### 5. NORASTOCK_SECRETS_KEY (AES-256-GCM key for stored webhook secrets)
No dual-key support: changing the env value alone makes every stored `IntegrationClient.webhookSecretEnc` undecryptable
(deliveries then fail as `DEAD`). Procedure: stop worker+api; run a maintenance script that decrypts every
`webhookSecretEnc` with the old key and re-encrypts with the new one in one transaction (never logging values); deploy
the new key; start api+worker. If the old key is lost, rotate each integration's webhook secret (section 2) after
deploying the new key instead. Plan a maintenance window; take a backup first.

### 6. Database password
Change in PostgreSQL (`ALTER ROLE ... PASSWORD`), update `POSTGRES_PASSWORD`/`DATABASE_URL` in the secret store and roll
migrate-less: `docker compose up -d api worker`. Brief connection errors during the roll; readiness recovers.

### 7. Subject reference key (`NORASTOCK_SUBJECT_REF_KEY`, owned by NoraMedi)
`subjectRef = 'nm1_' + HMAC-SHA256(key, organizationId:patientId)[:40]` is a stable pseudonym stored by NoraStock in
movement/consumption records. **It cannot be rotated in place**: a new key yields different references and orphans all
history. Treat the key as long-lived (store in a secret manager, restrict to the exporter and the NoraMedi server).
Rotation is a *re-pseudonymisation project*, not a runbook step: (a) NoraMedi computes old->new mapping for every
patient referenced, (b) a reviewed migration/maintenance job rewrites `subjectRef` columns in NoraStock transactionally
with both keys known, (c) NoraMedi switches the key, (d) the old key is destroyed after verification. Requires approval,
backup, and a freeze of movement writes. On suspected exposure: the HMAC is not reversible without patient ids, but an
attacker with the key and patient lists could confirm membership - escalate to the privacy officer (KVKK) before acting.

### 8. Platform admin / user passwords
Users reset via the password-reset flow (requires the e-mail transport); a platform admin's password can be changed with
`POST /auth/me/password` while logged in. Bootstrap account: create a second admin, then deactivate the first.

## Suspicious session / token theft
Refresh-token reuse automatically revokes all sessions of that user. Manual: `UPDATE "AuthSession" SET "revokedAt"=now() WHERE "userId"=…`.

## Stock discrepancy report
1. Identify the item/site. 2. Compare `currentStock` with the ledger:
   `SELECT type, sum(quantity) FROM "InventoryTransaction" WHERE "itemId"=… GROUP BY type`.
3. Custody view: `SELECT location, sum(quantity) FROM "InventoryCustodyRecord" WHERE "itemId"=… AND "isActive" GROUP BY location`.
4. Correct ONLY through an audited adjustment or a physical count approval — ledgers are append-only by design.

## Tenant suspension / closure / purge
Suspend or reactivate via platform admin. Closure by the OWNER. Purge only after the retention period and written
approval: `tsx scripts/tenant/purgeOrganization.ts --org <id>` (dry run) then `--confirm <slug>`.
