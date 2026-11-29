# Runbook

## Outbox / webhooks
- `DEAD` events: inspect `SELECT id, "eventType", attempts, "lastError" FROM "OutboxEvent" WHERE status='DEAD'`.
  After fixing the receiver: `UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "nextAttemptAt"=now() WHERE id=…`.
  Receivers de-duplicate by event id, so re-delivery is safe.
- Webhook secret rotation: platform admin → integrations → rotate (new secret shown once); update the receiver; old
  deliveries in flight fail verification and are retried with the new secret.

## Integration keys (NoraMedi → NoraStock assertions)
1. NoraMedi generates a new ES256 key pair, registers the public key with a new `kid` (`POST /platform/integrations/:id/keys`).
2. NoraMedi switches `NORASTOCK_KEY_ID`/signing key. 3. Retire the old `kid` (`…/keys/:kid/retire`).
Assertions live ≤ 120 s, so no overlap window beyond minutes is needed.

## NORASTOCK_SECRETS_KEY rotation
Decrypt all `IntegrationClient.webhookSecretEnc` with the old key and re-encrypt with the new one in one transaction
(maintenance script), then deploy the new key. Never log decrypted secrets.

## JWT secret rotation
Deploy a new `NORASTOCK_JWT_SECRET`: access tokens (≤ 15 min) become invalid; clients refresh transparently (refresh
tokens are opaque DB rows and unaffected).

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
