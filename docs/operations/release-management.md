# Release management and version compatibility

NoraStock is released **independently** of NoraMedi (and of any other integrated product). Nothing here requires a
NoraMedi deployment, and NoraMedi never needs a NoraStock database or code checkout.

## Versioning

| Thing | Scheme | Where |
|---|---|---|
| NoraStock release | semver `vMAJOR.MINOR.PATCH` git tag on `main` (annotated, signed when keys are available) | git tag; image tags `norastock-api:<tag>` / `norastock-web:<tag>` (+ `:<git-sha>` alias) |
| Image identity | `BUILD_VERSION` (= tag, falls back to SHA) and `GIT_SHA` build args; OCI labels; reported by `GET /healthz` and `GET /readyz` (`version`) | `docker/Dockerfile.*` |
| Integration contract | `INTEGRATION_CONTRACT_VERSION` (`packages/contracts/src/integration.ts`, currently `1.0.0`) and URL prefix `/api/integration/v1` | independent of the product version |
| Database schema | forward-only Prisma migrations (`apps/api/prisma/migrations/<timestamp>_<name>`) | `_prisma_migrations` |

Bumps: PATCH = fixes, no contract/schema-breaking changes; MINOR = additive features, additive migrations, additive
contract fields; MAJOR = breaking API/contract change or a *contract* (non-additive) migration. The web SPA and API ship
together in one release (same tag); the SPA only talks to its own origin's `/api`.

### INTEGRATION_CONTRACT_VERSION policy

* `MAJOR` = the URL generation (`/api/integration/v1`). A breaking change introduces `/api/integration/v2` **alongside** v1;
  v1 stays served for a deprecation window of at least two minor NoraStock releases and 90 days, announced in the changelog.
* `MINOR` (1.x.0) = additive: new optional request/response fields, new event types, new endpoints. Consumers MUST ignore
  unknown fields/events (NoraMedi's adapter does). Never change the meaning or type of an existing field within v1.
* `PATCH` (1.0.x) = clarifications and bug fixes of documented behaviour only.
* Every webhook envelope carries `contractVersion`; receivers log it and must not reject a higher MINOR of the same MAJOR.
* The contract package is the single source of truth; a change to `packages/contracts/src/integration.ts` requires a
  changelog entry and, for MINOR/MAJOR, an update of the matrix below.

## NoraStock <-> NoraMedi adapter compatibility matrix

| NoraStock release | Contract | NoraMedi adapter (integration branch) | Status |
|---|---|---|---|
| 0.1.x (this baseline) | 1.0.0 (`/api/integration/v1`) | `claude/inspiring-newton-vi59tv` @ `517557b9` and later 1.0.x-compatible adapters | supported |
| 0.2+ (additive MINORs) | 1.x | adapters built against 1.0.0 keep working; new features need the adapter to opt in | supported |
| any with a v2 contract | 2.0.0 (`/api/integration/v2`) | adapter must be upgraded; v1 remains for the deprecation window | planned policy |

Rules: (1) a NoraStock release may only drop support for contract MAJOR N after N+1 has been served for the window;
(2) an adapter must declare the contract MAJOR it speaks and must keep working against any NoraStock that serves it;
(3) the matrix is updated in the same PR that changes either side; (4) the integration flag on the NoraMedi side
(`NORASTOCK_INTEGRATION_ENABLED`) is the kill switch if a pair is found incompatible - legacy behaviour resumes.

Compatibility checklist before deploying either side: contract MAJOR equal; webhook `contractVersion` MINOR >= what the
receiver needs; `kid` of the NoraMedi signing key is ACTIVE in NoraStock; webhook secret matches (see
runbook "Credential rotation"); `NORASTOCK_SUBJECT_REF_KEY` unchanged.

## Changelog

`CHANGELOG.md` at the repository root (Keep a Changelog format; sections Added / Changed / Fixed / Security /
Migrations / Contract). Every PR that changes behaviour adds a line under `## [Unreleased]`; the release commit renames it
to the version and date. A migration entry states whether it is *expand* or *contract* (below).

## Migration compatibility rules (forward-only, expand/contract)

Migrations are **never edited or reversed** after merge. The previous release must be able to run against the schema of
the next one for one release cycle, so that rollback = "deploy the previous image tag" without touching the database
(readiness deliberately allows a database that is *ahead* of the image; it refuses a database that is *behind*).

1. **Expand** (release N): add nullable columns / columns with defaults, new tables, new indexes (`CONCURRENTLY` for large
   tables), new enum values appended. Old code ignores them. Safe to roll back the application.
2. **Migrate data** (release N or a job): backfill in batches; keep both representations readable.
3. **Contract** (release N+1 or later, only after N is proven and the backup/rollback window has passed): drop old
   columns/tables, add NOT NULL, tighten constraints. A contract migration is a **one-way door**: the previous image
   cannot run against it. It ships alone, is labelled `contract` in the changelog, requires a verified fresh backup and an
   explicit approval, and its rollback is "restore the pre-release backup" (data written since must be reconciled).
4. Never rename in place: add new, dual-write, switch reads, drop old (three releases).
5. CI enforces drift (`prisma migrate diff` empty) and that a database migrated from empty matches the schema; the
   rollback rehearsal in `staging-rehearsal-2026-11.md` shows the previous image running on the newer schema.

## Release checklist

1. `main` green in CI (typecheck, unit, PostgreSQL suites, drift check, web build, audit, container build + compose smoke).
2. Changelog finalised; contract version / compatibility matrix reviewed; migrations classified expand/contract.
3. Tag: `git tag -a vX.Y.Z -m "NoraStock vX.Y.Z" && git push origin vX.Y.Z` (done by the maintainer, never by an agent).
4. Build immutable images from the tag (`BUILD_VERSION=vX.Y.Z GIT_SHA=$(git rev-parse HEAD)`); record image digests.
5. Staging: backup -> `migrate` job -> roll api/worker -> `deploy/smoke.sh` (with `EXPECT_VERSION=vX.Y.Z`) -> 24h soak
   for MINOR/MAJOR; check outbox DEAD=0 and error ratio.
6. Production only with explicit authorization: same steps, plus a fresh verified backup and a stated rollback decision
   point (expand-only = redeploy previous tag; contract = restore backup).
7. Announce contract-relevant changes to integrators (NoraMedi) with the matrix row; update the NoraMedi adapter pin.
8. Post-release: record the release in the runbook log; keep the previous images for at least two releases.

Hotfix: branch from the tag, PATCH bump, same checklist minus soak; never include a contract migration in a hotfix.
