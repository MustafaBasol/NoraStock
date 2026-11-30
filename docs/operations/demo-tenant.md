# Demo tenant provisioning (NoraMedi demo clinic)

`apps/api/scripts/tenant/provisionDemoTenant.ts` (npm script `tenant:demo`) creates, or idempotently verifies, ONE isolated NoraStock
demo organization with ONE site, linked to a NoraMedi demo organization/site, filled with clearly synthetic inventory. It is the
production-safe counterpart of `prisma/seed.ts`, which is dev/staging only (shared-password role accounts, refuses `NODE_ENV=production`).

## What it does and does not do

| It does | It does not |
| --- | --- |
| Creates org + site + `IntegrationTenantLink`/`IntegrationSiteLink` through the integration's own `provisionTenant()` (same rules, entitlements and `integration.tenant.provisioned` audit as `POST /integration/v1/provision`; service access enabled as for any NoraMedi link) | Create any user with a password, any membership, any role account |
| Seeds 8 synthetic items (`DEMO Synthetic ...`, GS1 internal-use GTINs `299...`), 3 units, 1 location, 1 supplier and opening balances, written as the integration's existing NON-LOGIN service user | Mint, store or print any secret; create integration clients; touch any other organization |
| Optionally registers a PEM public key for the existing integration client (stored exactly as `POST /platform/integrations/:id/keys` stores it) | Run dev-seed guards (it works against a production database) |
| Writes audit rows: `demo_tenant.provisioned`, `demo_tenant.data_seeded`, `demo_tenant.integration_key_registered`; `actorType=SYSTEM`, `integrationId`, `metadata.operator` = your `--operator` string | Write anything on a second run (no-op, no audit rows) |

People reach the tenant only through NoraMedi SSO/federation (launch / token exchange), like any tenant; roles come from the NoraMedi assertion.

### Demo marker and refusals

A tenant is a demo tenant only if BOTH hold: slug `demo-nm-<12 hex>` (sha256 of integration client id + NoraMedi org id, deterministic) AND an
append-only audit row `demo_tenant.provisioned` for that organization. `settings.demoTenant` is also written but is informational (org admins can edit
settings). No schema migration is involved.

The script refuses (exit 1, nothing written) when: the integration client does not exist / is not `NORAMEDI` / not `ACTIVE`; the slug exists but is not linked
to this NoraMedi org id; the NoraMedi org id is already linked to a tenant that is not a demo tenant created by this script; the external site id is linked to a
different tenant; the demo org has more than one site, foreign sites or inventory it did not seed; the org is CLOSED; a `--kid` exists with a different key.
Without `--confirm` it is a dry run.

## Prerequisites

1. A `NORAMEDI` integration client is registered and ACTIVE (platform admin, `POST /api/v1/platform/integrations`; see `runbook.md`). The script never creates it, because creation mints a webhook secret that is shown once.
2. Its signing public key is registered (platform admin `POST /platform/integrations/:id/keys`) OR passed here with `--public-key-file` + `--kid` (the PEM is a public key; no private material is ever involved). The dry run warns if no ACTIVE key exists.
3. `DATABASE_URL` of the target database (and the usual API env, as for `bootstrap:admin`). Take a backup first on production (`backup-restore.md`).

## Commands

Run from the repository root inside the API container/checkout. Replace the placeholders; the issuer is the exact `iss` of the registered client.

```bash
# 1. STAGING first - dry run (default, writes nothing)
DATABASE_URL=<staging url> npm run tenant:demo -w apps/api -- \
  --integration-issuer <issuer> \
  --noramedi-organization-id <NoraMedi demo org id> \
  --noramedi-site-id <NoraMedi demo clinic/site id> \
  --operator "<your name/email>"

# 2. STAGING - apply
... same command ... --confirm

# 3. Re-run with --confirm: prints "No changes (already provisioned)", writes nothing.

# Optional key registration in the same run:
... --public-key-file ./noramedi-demo-public.pem --kid <kid>
```

Production only with separate authorization: repeat steps 1-3 with the production `DATABASE_URL`, after the staging run was verified. Always review the dry-run
plan before `--confirm`.

The `--confirm` output (JSON) lists what the NoraMedi operator needs: `organizationId`, `siteId`, `slug`, `integrationClientId`, `tenantLinkId`, plus the
external ids it was mapped to. Configure the NoraMedi demo clinic link with its own organization/site ids (the external ids are the ones passed here).

## Verify

```sql
SELECT o.id, o.slug, o.name FROM "Organization" o WHERE o.slug LIKE 'demo-nm-%';
SELECT action, "actorType", metadata->>'operator' AS operator, "createdAt" FROM "AuditLog" WHERE "organizationId" = '<org id>' ORDER BY "createdAt";
SELECT count(*) FROM "User" WHERE "passwordHash" IS NOT NULL AND email LIKE '%@service.norastock.invalid';  -- must be 0
```

## Recovery and limits

- Interrupted between provisioning and marking: re-run; a half-done tenant (demo name, no members/items, only the provisioning audit row) is completed. Anything else with a mismatched slug is refused, never adopted.
- Seeding is one transaction. Once `demo_tenant.data_seeded` exists it is never re-seeded, even if items were later deleted.
- Removal: use the tenant purge CLI (`scripts/tenant/purgeOrganization.ts`, dry-run first), not manual deletes.
- Not covered: creating the integration client/key pair (platform admin), the NoraMedi-side link configuration, and custody/lot-expiry depth (the seed is deliberately smaller than `prisma/seed.ts`). Expiry dates of the two LOT demo items are anchored at the apply date.
- Tests: `apps/api/test/db/tenant/demoTenant.test.ts` (runs in the CI `db` job).
