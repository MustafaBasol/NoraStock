# NoraStock architecture

## 1. Shape

A **modular monolith** with an independent runtime, database and release lifecycle:

```
apps/web  (React SPA, tr/en/fr/de)  ──HTTPS──►  apps/api  (/api/v1, /api/integration/v1)  ──►  PostgreSQL (NoraStock-owned)
                                                   ▲   │
NoraMedi server ── signed assertions / REST ───────┘   └── worker: outbox webhooks (HMAC), expiry & pruning jobs
NoraMedi server ◄── signed webhooks ───────────────────────┘
Partner systems ── API keys (nsk_…) ──► /api/v1
```

- `apps/api` — Express 5, Prisma 7 (adapter-pg), zod, pino. Domain modules mirror the NoraMedi layout
  (`routes/*`, `services/inventory/*`) to keep provenance and reviewability of the port.
- `apps/web` — React 18, react-router 7, Tailwind, i18next. Standalone app; also the UI NoraMedi users are launched into.
- `packages/contracts` — the versioned integration contract (`INTEGRATION_CONTRACT_VERSION`) and session shapes.
- One image runs API or worker. No dependency on NoraMedi code, database, credentials, CI or deployment.

## 2. Tenancy and authorization

`Organization` (tenant) → `Site` (branch / clinic / store / warehouse) → `InventoryLocation` (shelf, room, depot).

- `Membership(organization, user, role, allSites)`; `OWNER`/`ORG_ADMIN` or `allSites` apply to all sites, otherwise
  `SiteAccess(site, role)` rows define per-site roles (NoraMedi's per-clinic role model).
- Every request re-derives access from these rows (`tenancy/context.ts`); ids in headers/query/body are selectors only.
- Inventory permissions are the NoraMedi EPIC-05 matrix (29 verbs) projected from the role
  (`permissions/inventoryPermissions.ts`), with industry-neutral role names and a new read-only `VIEWER`.
- Feature gates (`entitlements/`): `inventory` (core), `inventory.pro` (custody, lots/QR, scanning, counts, analytics),
  `procurement`, `api.access`, `integration.noramedi`. Plan catalogue = defaults only; per-org rows override.
- Organization lifecycle: `ACTIVE` → `SUSPENDED` (read-only, writes 423) → `CLOSED` (403) → purge (CLI, dry-run first).

Defence in depth in PostgreSQL (`prisma/migrations/*_integrity_guards`): same-site triggers on every inventory
reference, tenant-coherence triggers (site ↔ organization ↔ membership ↔ integration link), append-only
`AuditLog`, `InventoryTransaction`, `InventoryCustodyEvent`, non-negative lot/custody quantities.

## 3. Inventory accounting (preserved from NoraMedi)

- `InventoryItem.currentStock` = total owned stock in the consumption unit. Written only by canonical movements
  (in/out/adjustment, CONSUME, approved loss, purchase approval/cancel, count approval, external consumption). Every
  write is a guarded atomic `UPDATE … WHERE currentStock >= qty` (or a row lock) inside a transaction that also appends
  the immutable `InventoryTransaction` row.
- Custody chain (`WAREHOUSE → STAFF → PRACTITIONER → CONSUMED`, return, handover acceptance, location transfer) only
  moves *where* owned quantity sits; it never changes `currentStock` except on CONSUME/loss. Parcels are locked
  `FOR UPDATE`; `(custodyRecordId, requestId)` is unique for idempotent replays.
- `warn` insufficient-stock mode deliberately allows quantity-tracked stock below zero (NoraMedi parity); lots and
  custody parcels can never be negative (CHECK constraints).
- Reservations (`StockReservation`) are NoraStock-new: they lower availability for integration reserve/consume calls
  and are fulfilled/released/expired exactly once; native operations keep NoraMedi semantics.

## 4. Data ownership

| Data | Authoritative owner | Other side |
|---|---|---|
| Items, units, locations, lots/serials, balances, movements, custody, counts, suppliers, purchase invoices, kits, reservations | **NoraStock** | NoraMedi reads via API / movement feed / webhooks; local tables become a read-only projection |
| Organization & clinic master data, users, roles | NoraMedi for integrated tenants (asserted per login); NoraStock for standalone tenants | NoraStock keeps links (`IntegrationTenantLink`, `IntegrationSiteLink`, `ExternalIdentity`) |
| Patients, appointments, treatments, recipes (service → materials), clinical policy (`block`/`warn`) | **NoraMedi** | NoraStock stores only opaque refs (`external*`, `subjectRef`) |
| Treatment costing / profitability, VEM exports, DHBS packages 102/302, ÜTS data use, e-invoice links | **NoraMedi** | consumes NoraStock movement/cost data |
| Entitlement for NoraMedi tenants | NoraMedi (module purchase) | asserted → `OrganizationEntitlement(source=INTEGRATION)` |

There is never more than one writable balance: after cutover, NoraMedi code paths that wrote inventory are guarded
(`assertLocalInventoryWritable`) and its tables are fed only by the projection sync.

## 5. NoraMedi integration model

- **Trust**: NoraMedi signs short-lived (≤ 60–120 s), single-use (`jti`) ES256/RS256 assertions server-side for the
  authenticated user; NoraStock verifies against registered public keys (`IntegrationKey`, rotatable by `kid`).
  Tenant and site are resolved through link records bound to the verified issuer — caller-supplied ids alone never grant
  access. Roles come from NoraMedi's authoritative role resolver and are mapped through a fixed table
  (unknown → no access).
- **Service identity (contract 1.1)**: durable background work (outbox commit/consume/reverse, projection sync) does **not**
  assert a human. The product signs a `norastock.service-assertion+v1` (`sub:'service'`, `org`, `sites[]`, `scopes[]`,
  optional `act` = opaque originating-user reference, ≤ 120 s, single-use `jti`, same `IntegrationKey`/kid rotation) and
  exchanges it at the existing `POST /api/integration/v1/token` for a **SERVICE** session: bound to exactly one
  `IntegrationClient` + one `IntegrationTenantLink` (ACTIVE, per-link `serviceAccessEnabled` — opt-in, default off; enabled explicitly for NoraMedi links at provisioning / link-code redemption; `IntegrationClient.scopes` is an explicit allowlist, empty = none except the deprecated NORAMEDI legacy case) + the asserted sites that carry an
  `IntegrationSiteLink` of that link (any unlinked/foreign site rejects the exchange); ≤ 15 min, never refreshable; granted
  scopes = requested ∩ the fixed set `stock.commit|consume|release|reverse|read|cost.read` (∩ `IntegrationClient.scopes` when
  set). It resolves to a per-(client, organization) **non-login service user** (`IntegrationServiceUser`: no password,
  synthetic `@service.norastock.invalid` e-mail, no membership → not listable, no role assignable), used only because ledger
  rows need a `performedById`. Reservation creation, every native route, admin, members, exports and API keys are
  unreachable (`authenticate` refuses SERVICE sessions outside `/api/integration/v1/`; per-route scope gate inside it).
  Every request re-validates live state: client ACTIVE, link ACTIVE, service access enabled, site still linked and asserted,
  organization not CLOSED, and writes on a SUSPENDED organization answer **423** (callers park and retry; reads keep working).
  Attribution: `InventoryTransaction.externalActorRef` and audit `actorType=INTEGRATION_SERVICE` with
  `metadata.onBehalfOf=<act>` ("NoraMedi service on behalf of <ref>"); the movement feed reports it as
  `performedByExternalSubject` (own-source rows only) and, additively (contract 1.2), as `actorExternalSubject` for every row that is
  not another integration's (native rows: the performer's ExternalIdentity subject of the calling integration, e.g. the NoraMedi
  user id; null for NoraStock-only users). The feed also carries each row's `notes` (null for another integration's row), `unitId`
  and `quantityInBaseUnit`, so a consumer's projection keeps the movement's own attribution, text and unit. The native history list
  (`GET /api/v1/inventory/transactions`) accepts, additively and only from a session issued by an integration, filters in that
  integration's vocabulary: `reasons` (IN list), `ownIntegrationReasons` / `excludeOwnIntegrationReasons` (`reason[:externalRefType]`
  entries matched only on rows written by the calling integration - its source AND its identity) and `actorSubject` (rows the subject's
  user performed, except the integration's service rows, plus the integration's rows written on the subject's behalf). Owners can switch the whole path off per link
  (`POST /organizations/:id/integrations/:integrationId/service-access {enabled}`, revokes live service sessions, audited);
  suspending a link or disabling the client revokes them too. DELEGATED/FEDERATED/launch flows are unchanged and remain the
  path for interactive (user-in-the-loop) calls such as block-mode reserve.
- **Batch lookup (contract 1.2, additive)**: the movement feed carries only `batchId`, so regulatory readers (DHBS 102/302) that need
  lot/serial/expiry resolve batches with `GET /api/integration/v1/batches?ids=<comma list, max 200>` (rejected 400 `TOO_MANY_IDS` above
  that). Chosen over widening every feed row: batches change (status, recall) independently of movements and one batch is referenced by
  many rows, so a lookup keyed by id lets the consumer cache/upsert each batch once. Auth/scope are identical to the movement feed
  (shared `resolveFeedScope`): SERVICE needs `stock.read` and sees only the asserted, still-linked sites; DELEGATED sees linked and
  accessible sites. Ids outside that scope or unknown are silently absent (no existence oracle); `unitCost` is null without
  `stock.cost.read` / `inventory.cost.read`. Returns id, itemId, siteId/externalSiteId, lotNo, serialNo, expiryDate, manufactureDate,
  status, manufacturerBarcode, itemGtin, unitCost, createdAt/updatedAt. Batches carry no subject, so erasure does not apply.
- **Procurement feed (contract 1.3, additive)**: `GET /api/integration/v1/procurement?siteRef=&entity=suppliers|locations|purchaseInvoices|units|countSessions|custodyRecords`
  projects the procurement / stock master data NoraMedi's VEM views read after the cutover (vem_firma, vem_depo, vem_stok_fis,
  vem_stok_hareket, vem_stok_durum, vem_referans_kodlar, vem_sterilizasyon_paket_detay). Same guard, `stock.read` scope and
  `resolveFeedScope` as the movement feed, but per site: `siteRef` must be one of the caller's readable linked sites (else 403
  `SITE_NOT_LINKED`). Keyset on (changedAt, id), exclusive opaque cursor + `overlapSeconds` (0..300), `limit` 1..200 (400 outside);
  for invoices and count sessions changedAt = GREATEST(header.updatedAt, max(line.updatedAt)) so a line change re-surfaces the
  header; invoice drafts are never projected, count sessions only once `approved` (terminal, the only state with adjustment
  movements); custody records include inactive ones. No NoraStock-owned free text (notes, documentKey, cancellationReason,
  reconciliationReason, count line note); invoice money fields null without cost permission. Indexes `(siteId, updatedAt, …)` on the
  seven tables (migrations `20261212140000_procurement_feed_indexes`, `20261212150000_procurement_feed_stock_indexes`).
- **Seamless UI**: "Stok" in NoraMedi → `POST /api/norastock/launch` → NoraStock one-time code (60 s) → browser lands
  in the NoraStock app already signed in (federated session, 12 h). No password, no tokens in URLs beyond the
  single-use code.
- **Clinical consumption**: reserve → commit saga. `block` mode reserves before the NoraMedi transaction (shortage →
  same 409 as today); the NoraMedi transaction records completion and enqueues a durable commit; failures release or
  let the reservation expire. `warn` mode enqueues a consume. Corrections enqueue reversals (compensating `in`).
  Deterministic idempotency keys (`noramedi:<clinic>:procedure:<id>:completion`) make retries safe; NoraStock also
  rejects key reuse with a different payload. Reports/ABC/dashboard/exports are NET of reversals via
  `services/inventory/netConsumption.ts` (explicit `reversesTransactionId` FK; netted against the original's period; decisions row 20).
- **Events**: NoraStock transactional outbox → HMAC-signed webhooks (at-least-once, de-duplicated by event id);
  NoraMedi pulls the ordered movement feed for its regulatory projections (VEM, DHBS 102/302 — movement ids preserved).
- **Degraded operation**: NoraStock unavailable → reserve fails fast with `NORASTOCK_UNAVAILABLE` (NoraMedi decides per
  clinical policy); commits/consumes wait in NoraMedi's durable queue and replay idempotently.

## 6. Commercial usage models

1. Standalone SaaS — self-service signup, invitations, roles, sites, entitlements, data export.
2. NoraMedi add-on — provisioned/linked organizations, federated users, asserted entitlements.
3. API / partners — organization API keys bound to a role and site set; versioned `/api/v1`; integration clients for
   deeper partner integrations using the same assertion contract.

## 7. Key decisions (ADR summary)

| # | Decision | Rationale |
|---|---|---|
| 1 | Same stack as NoraMedi (Express/Prisma/Postgres/React) | Port proven code with minimal semantic risk |
| 2 | Modular monolith, one DB, worker process | Operational simplicity; boundaries are code-level |
| 3 | Quantities / costs / money are `NUMERIC(p,s)` (Prisma `Decimal`), JS `number` at the API | Exact fixed-precision storage and DB-side arithmetic (increments, guarded decrements, SUMs) without float drift; `src/db.ts` converts results to `number`, so contracts and `quantityPrecision` semantics are unchanged. Scales: `docs/engineering/numeric-precision.md` |
| 4 | Asymmetric signed assertions + link records | No shared secrets for identity; tenant never inferred from caller claims |
| 5 | Opaque clinical references only | KVKK data minimisation; patient identity stays in NoraMedi |
| 6 | Reserve/commit saga + outbox/inbox | No distributed transactions; safe retries |
| 7 | Movement ids preserved in migration | DHBS 302 and VEM reference movement ids |
| 8 | Basic *and* Pro inventory move to NoraStock | Both write the same `currentStock`; splitting would create two writable balances |
| 9 | API runs via `tsx` in production | Same pattern as NoraMedi; contracts package consumed from source |
