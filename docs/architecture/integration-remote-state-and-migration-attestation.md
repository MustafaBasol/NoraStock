# Integration remote state and migration attestation (NORASTOCK-011, contract 1.4.0)

Two additive features of the NoraMedi integration. Both are scoped to the calling integration (verified `iss`), fail closed, and never touch the
NoraStock owner's own controls.

## 1. NoraMedi-managed access state

### Why
Before 1.4.0 NoraMedi could stop *using* a clinic or a user locally, but NoraStock sessions issued earlier kept working until they expired:
SERVICE about 15 min, DELEGATED 30 min, FEDERATED (browser) up to 12 h. That is a release blocker for a managed (NoraMedi-owned) clinic. NoraMedi is
authoritative for whether ITS clinics and ITS users may use NoraStock through the integration, so it now tells NoraStock, and NoraStock enforces the
decision on every request (no grace until expiry).

### What is stored
`IntegrationRemoteState (integrationId, kind, externalRef)` is unique per integration:

| kind | externalRef | state | extra |
| --- | --- | --- | --- |
| `SITE` | NoraMedi clinic id (`IntegrationSiteLink.externalSiteId`) | `ACTIVE` / `SUSPENDED` | `externalOrganizationId` bound on first write |
| `SUBJECT` | NoraMedi user id (`ExternalIdentity.externalSubject`) | `ACTIVE` / `DISABLED` | none |

`version` is a per-target monotonically increasing integer supplied by NoraMedi; `reasonCode` is a closed code (`SITE_STATE_REASONS`,
`SUBJECT_STATE_REASONS`). A site without a site link may be recorded (pre-provision suspension); it is honoured as soon as the site is provisioned.

### Endpoints (`Authorization: Assertion <provision assertion>`, same abuse guard as `/provision` and `/events`)
* `POST /api/integration/v1/state` (body `RemoteStateRequest`): version CAS in ONE transaction (insert-if-absent, then `SELECT ... FOR UPDATE`).
  * higher version or new row -> `APPLIED`; same version + same state -> `DUPLICATE`; lower version -> `STALE` (the response carries the STORED state);
    same version, different state -> `409 STATE_VERSION_CONFLICT`. So a late, stale reactivation can never undo a newer suspension.
  * a site that is already linked to another NoraMedi organization, or whose stored row is bound to another one -> `403 SITE_ORGANIZATION_MISMATCH`, nothing written.
  * On `APPLIED`: SITE -> `SUSPENDED` revokes every SERVICE session of this integration that contains the site; SUBJECT -> `DISABLED` (or `revokeSessions: true`)
    revokes every FEDERATED/DELEGATED session of the subject's user; one audit row (`integration.site.state` / `integration.subject.state`, ids and codes only).
* `GET /api/integration/v1/state?externalOrganizationId=` -> every linked site of that tenant link (default `ACTIVE`/version 0) plus unlinked SITE rows
  of that organization; `403 TENANT_NOT_LINKED` for an organization the integration has not linked. Used by NoraMedi to reconcile.

### Enforcement points (`src/integration/remoteState.ts` helpers)
Every one is evaluated live on the request; revocation of issued sessions is belt and braces.

| Where | Effect |
| --- | --- |
| `auth/authenticate.ts` | FEDERATED/DELEGATED session of a disabled subject -> `401 SESSION_INVALID` |
| `integration/federation.ts` `authenticateAssertion` (token + launch) | disabled subject -> `403 USER_DISABLED` before `ensureUser` writes anything; a suspended `claims.site` is not selected |
| `integration/launch.ts` `redeemLaunchCode` | a code issued before the disable is dead; a suspended site is not preselected |
| `integration/serviceIdentity.ts` | any asserted site suspended -> `403 SITE_SUSPENDED` (no token) |
| `integration/integrationRoutes.ts` `resolveSite` / `resolveServiceSite` | suspended site -> `403 SITE_SUSPENDED` on every call |
| `integrationRoutes.ts` feeds (`/movements`, `/batches`, `/procurement`) | suspended sites drop out of the readable set (answered like an unlinked site) |
| `tenancy/context.ts` `resolveSiteRole`, `accessibleSites` | a user federated through the integration is denied at / does not see its suspended sites |
| `platform/organizations.ts` `GET /organizations/:id/audit-logs` | per-site rows of a suspended site are not listed to a user federated through the integration |
| `services/inventory/custodyService.ts`, `routes/siteDirectory.ts` | a disabled subject / a user federated through an integration that suspended the site is not accepted as custodian nor listed as site staff |
| `auth/sessions.ts` `rotateRefreshToken` | a FEDERATED session of a disabled subject is not rotated |

Not gated, on purpose: `/events` (subject.erased privacy erasure), `/state` itself, `/provision` (provisioning a suspended site does NOT resume it; only a
higher-version `ACTIVE` does) and webhook dispatch.

### What it never changes
`IntegrationTenantLink.status` (the NoraStock owner's suspension), `Organization.status`, subscriptions and entitlements, native memberships, native
sessions, API keys, another integration's rows or another clinic of the same organization. Native users (no `ExternalIdentity`) and native OWNERs keep
full access to a site NoraMedi suspended: that is the NoraStock owner's decision to make, not NoraMedi's.

### Exposure window and failure modes
* Between the NoraMedi decision and delivery of the state request the old access is still valid. NoraMedi delivers durably (outbox with retry) and
  reconciles with `GET /state`; until acknowledged, NoraMedi keeps the operation pending (alert). The window is the delivery latency, not the session lifetime.
* Out-of-order / duplicate delivery is safe (version CAS; STALE/DUPLICATE are successful outcomes).
* If a site row is bound to organization X and the site is later provisioned under organization Y, the suspension still applies (fail closed, keyed by the
  external site id) and a resume is refused with `SITE_ORGANIZATION_MISMATCH` until the operator corrects the binding.
* Suspension is strictly PER SITE: it never cuts organization-level access or the user's native / unlinked sites (`isFederationBlocked` only knows the link-status checks that predate 1.4.0).
* A SITE row bound to organization X before the site was linked, later linked under organization Y: the first request for Y rebinds the row to the live link (audited as `integration.site.state.rebound`); the version CAS still decides the state.
* `/state` and `/migrations/attestation` verify the assertion before parsing the body / query (401 before 400).
* Version poisoning: a leaked provision key can post a huge `version` (up to 2^31-1) and thereby freeze a target at that state. The damage is confined to that
  integration's own rows; recovery = rotate the integration key, then correct the row with operator SQL (see runbook section 17.6).
* Enforcement adds a few indexed lookups per request for integration-issued sessions only; native requests are unchanged.

## 2. Machine-verifiable migration attestation

### Why
The cutover evidence "this clinic was migrated and reconciled" used to be an operator attestation (`MIGRATED_RECONCILED` plus a free-text marker). It is now
derived from a durable record the importer writes, signed by NoraStock, and re-checked by NoraMedi against its own data.

### Run record
`scripts/migration/lib/importer.ts --apply` inserts one `MigrationImportRun` INSIDE the import transaction, immediately before COMMIT, only when the run is
clean (no problems and the reconciliation passed). A clean NO-OP re-import (bundle already present) inserts the run when absent
(`ON CONFLICT (integrationId, manifestSha256) DO NOTHING`), so already-migrated organizations obtain one by re-running `import.ts --apply` on the same bundle
(`--post-live` is recorded as `reconcileMode: post-live`). Never on dry-run, never on failure (the transaction rolls back).

The run stores per clinic and per probe table (`InventoryItem`, `InventoryTransaction`, `InventoryBatch`, `InventoryLocation`, `InventoryCustodyRecord`,
`InventoryCountSession`, `Supplier`, `PurchaseInvoice`) the row count and `idsSha256` = sha256 of the ids sorted by JS string comparison, joined with LF
(empty set = sha256 of the empty string), computed from the BUNDLE rows of that clinic. The digest function is `scripts/migration/lib/digest.ts`; NoraMedi
copies it and both repositories pin `['b','a','c'] -> ea7fb08b...d0cc`.

### Attestation endpoint
`GET /api/integration/v1/migrations/attestation?externalOrganizationId&externalSiteId[&runId]` (provision assertion). Selects, among the runs of THIS
integration for that NoraMedi organization that cover the site, the given `runId` or the latest by `importedAt`; `404 MIGRATION_RUN_NOT_FOUND` otherwise
(another integration's or organization's runs are invisible). The response is `{ payload, signature }`: `payload` is canonical JSON (fixed key order, no
whitespace; see `MigrationAttestationPayload`) and `signature = signWebhook(<the integration's webhook secret>, payload)` (`t=<unix>,v1=<hmac of "t.payload">`).
`409 ATTESTATION_KEY_MISSING` when the integration has no webhook secret. Revoked runs are returned with `status: REVOKED`; `supersededByLaterRun` is true when a
later COMPLETED run of the same integration and organization covers the same site; `siteLinkMatches` is false when the site link no longer points at the site
and tenant link the run imported into (NoraMedi must refuse).

### Revoke
`scripts/migration/revoke-run.ts --run <id> --reason DATA_ERROR|RE_MIGRATION_REQUIRED|OPERATOR_REQUEST|SUPERSEDED` (loopback target or `--allow-remote-target`).
Idempotent (an already revoked run keeps its first reason), audited once as `migration.noramedi.run_revoked`.

### Trust and limits
The per-table `idsSha256` values are computed from the BUNDLE, not from NoraStock's tables at import time (the importer's reconciliation proves the target equals the bundle). NoraMedi
cross-checks them against its own local digests at export time, so a wrong attestation cannot pass unnoticed.
The signature proves that THIS NoraStock database recorded a clean import of that bundle; it does not prove NoraMedi data was untouched afterwards.
NoraMedi therefore also compares the attested counts/digests and the post-export write window with its own rows (cutover evidence verification). A shared
HMAC secret means NoraMedi (the verifier) could in principle forge an attestation; the threat model is a mistaken or negligent operator, not a malicious
NoraMedi. Moving to an asymmetric NoraStock signing key is a possible later hardening (additive).
