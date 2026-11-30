# Inventory audit ownership (NoraStock owns the inventory audit trail)

Since the extraction, audit records of inventory activity belong to NoraStock, not NoraMedi. NoraMedi keeps its own audit log for its own events
(e.g. link management); inventory events performed through NoraStock are recorded here. This page states what exists today, verified against the code.

## Where it lives

- Table `AuditLog` (PostgreSQL, `apps/api/prisma/schema.prisma`), written through `apps/api/src/audit/auditLog.ts` (`writeAuditLogInTx` inside the business transaction, `writeAuditLog` best-effort for security events).
- Append-only: a trigger (`ns_append_only_audit`, migration `20261129070000_integrity_guards`) rejects UPDATE/DELETE. The only exception is the audited tenant purge (`norastock.ledger_purge`).
- Fields: `organizationId`, `siteId` (nullable), `actorUserId`, `actorType` (USER | INTEGRATION | INTEGRATION_SERVICE | SYSTEM | PLATFORM_ADMIN | API_KEY), `integrationId`, `action`, `entityType`, `entityId`, `metadata` (JSON), `ip`, `userAgent`, `requestId`, `createdAt` (server time).
- The stock ledger itself (`InventoryTransaction`, `InventoryCustodyEvent`) is a second, separately immutable record of every movement with performer, time, site, unit, batch and, for NoraMedi-written rows, `externalActorRef`/external refs.

## Events (action names found in code)

Inventory: `inventory_unit_created`, `inventory_location_created`, `inventory_location_default_changed`, `inventory_item_identity_mapped`, `inventory_import`,
`inventory_batch_quarantined`, `inventory_batch_released`, `inventory_recall_registered`, `inventory_count_started|submitted|approved|cancelled`,
`inventory_custody_labels_generated`, `inventory_custody_units_materialized`, `inventory_custody_override`, `purchase_invoice.create|update|approve|cancel`,
`supplier.create|update`, `site.created|updated`.
NoraMedi-driven stock: `stock.consumed`, `stock.movement.reversed`, `stock.reserved`, `stock.reservation.committed|released` (actor `INTEGRATION_SERVICE`; the originating NoraMedi user is the opaque `act` reference, stored in `metadata`, never resolved to a NoraStock user).
Tenant/integration: `integration.tenant.provisioned|linked`, `integration.link.suspended|resumed`, `integration.service.token.exchange`, `integration.token.exchange`, `integration.subject_erased`, and (demo tooling) `demo_tenant.*`.

## Scope

Every row carries `organizationId`; site-level events also carry `siteId`. Reads are filtered by `organizationId` only (no site filter).

## How authorized NoraMedi users see it

Verified path: a NoraMedi user enters NoraStock through the federated launch (browser) session. In NoraStock the page `Settings > Audit log` (web route `audit-log`) calls
`GET /api/v1/organizations/:id/audit-logs` (`apps/api/src/platform/organizations.ts`): cursor pagination, filters `action` and `entityType`, newest first, 50-200 per page.
Access: org-wide `OWNER` or `ORG_ADMIN` only (NoraMedi `OWNER`/`ORG_ADMIN` roles map to these via the signed assertion; other NoraMedi roles, e.g. clinic manager, do not get it).
This endpoint is not blocked for federated sessions (`requireNativeSession` is not applied to it).

## Gaps (do not assume otherwise)

1. There is NO NoraMedi-facing audit/history endpoint in the integration API (`/api/integration/v1`). The integration read feeds are `/movements` (ledger rows incl. `actorExternalSubject`, `externalSiteId`), `/batches` and `/procurement`; none returns `AuditLog`. NoraMedi therefore cannot embed the audit trail natively or query it with its service identity today; it is visible only inside NoraStock's UI/API for org-wide admins.
2. Actor names (resolved): the audit-logs response keeps the raw row fields (`actorUserId`, `ip`, `userAgent`, metadata) and adds `actorName` / `actorEmail`, resolved ONLY for users who are members of this organization (federated NoraMedi users are members through their `ExternalIdentity` link); any other actor (platform admin, system, integration service) stays `null` and the page shows "system". Regression: `test/db/platform/organizations.test.ts` "actor name / e-mail resolved only for members". Mapping a federated actor back to the NoraMedi subject is not in this response.
3. No site-scoped audit view: site managers cannot see their site's audit rows; only org-wide admins can, across all sites.
4. Standard filters are `action` and `entityType`; there is no date range, site or entity-id filter on the endpoint.
5. Actions use mixed naming styles (`inventory_count_started` vs `purchase_invoice.create`), which affects filtering and any downstream mapping.

Closing gap 1 would need a new service-scope read feed (additive contract change); that is a product decision and is not implemented here.
