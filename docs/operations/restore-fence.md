# Restore-time authorization fence

Status: implemented (NORASTOCK-011), including the cross-system verification gate (section 7). Code: `apps/api/src/recovery/*`, CLI `apps/api/scripts/recovery/fence.ts` (`npm run recovery:fence`).
Tests: `apps/api/test/db/ops/restoreFence.test.ts` and `apps/api/test/db/ops/recoveryVerify.test.ts` (real PostgreSQL, real tokens), `apps/api/test/unit/ops/recoveryFence.test.ts`.

## 1. The problem

A database restored to an OLDER point (PITR, `pg_restore`) brings back everything that was revoked later: revoked sessions, retired signing
keys, deactivated service identities, disabled entitlements, suspended links / disabled service access, a SUSPENDED/CLOSED organization, the
consumed-assertion rows (`IntegrationReplayGuard`) and DELEGATED sessions. The restore itself must not make a revoked credential work again, and
the only evidence of the revocation cannot live in the database that is being restored. If authoritative revocation history is unavailable the
procedure fails closed.

## 2. How it works

1. **Independent boot ledger** - a small JSON file (`RECOVERY_STATE_FILE`, default `/var/lib/norastock-state/boot-ledger.json`) on the
   named volume `norastock_state`, which is NOT part of pgdata / pgBackRest. It holds: the database identity (`pg_database.oid`,
   `pg_control_system().system_identifier`, timeline id), the AuditLog watermark (row count and max `createdAt`), `status`
   (`OK` | `PENDING_VERIFICATION`), `assertionNotBefore`, `fenceEpoch`, `lastAckAt`, `lastHeartbeatAt`. No secrets. Written atomically
   (temp file + fsync + rename). The **worker** is the periodic writer (heartbeat every `RECOVERY_HEARTBEAT_SECONDS`, default 15); the CLI writes
   it on `init` and `ack`.
2. **Detection** - the AuditLog is append-only (`ns_reject_ledger_mutation`) and every revocation writes a protected AuditLog row, so its
   (max createdAt, count) only grows. A database with a lower watermark than the ledger, or a different database oid / system identifier /
   timeline, is a restored or foreign database.
3. **Startup refusal** (api AND worker, before listening / scheduling any job; `RECOVERY_FENCE_MODE=enforce`, the production default):
   - ledger missing and the database already holds data (AuditLog rows or an IntegrationClient): `[FATAL] ... RECOVERY_LEDGER_MISSING`;
     only a completely empty database is initialised automatically (trust on first use);
   - ledger unreadable / corrupt / wrong shape: `RECOVERY_LEDGER_UNREADABLE` (never silently re-initialised);
   - identity, timeline or watermark mismatch, or an unfinished acknowledgement: `[FATAL] ... RESTORE_DETECTED` with the reasons.
   Exit code 1, nothing listens, no job runs. The worker also re-checks on every heartbeat and exits if the database is swapped under it.
4. **Acknowledgement** (`recovery:fence ack`, run on the RESTORED database with api and worker stopped), idempotent and resumable:
   0. an unfinished-ack marker (`ackInProgress`) plus `assertionNotBefore = now` and `fenceEpoch + 1` are written to the ledger first
      (this is what keeps the processes refusing to start if the CLI dies half way, even when the CLI's own audit rows have already lifted the
      database watermark above the ledger's);
   1. every `AuthSession` of every kind is revoked;
   2. WITH `--manifest`: the tighten-only manifest is applied (section 4, "What the manifest enforces"). WITHOUT: QUARANTINE (section 5);
   3. one protected AuditLog row `recovery.fence.acknowledged` (reason, mode, counts; exactly one per acknowledgement id);
   4. the ledger is rewritten for the restored database and set to `PENDING_VERIFICATION`; `ackInProgress` is cleared.
5. **PENDING_VERIFICATION**: every mutating request (POST/PUT/PATCH/DELETE; sessions, API keys, DELEGATED and SERVICE callers, and unauthenticated
   mutating endpoints alike) answers `423 {code:'RECOVERY_VERIFICATION_REQUIRED'}`. Reads, `/healthz`, `/readyz`, `/metrics` and the sign-in paths
   (`/api/v1/auth/login|logout|refresh`) and the assertion exchange (`/api/integration/v1/token`) stay available, so integrated products keep read
   access (same semantics as an organization SUSPENDED: reads 200, writes 423). The outbox (webhook) dispatcher and the e-mail outbox
   deliver nothing in this state. `/readyz` reports `recovery: "ok" | "pending_verification" | "ledger_unavailable" | "off"`.
   An unreadable ledger at runtime is treated as pending (fail closed).
6. **Assertions issued before the acknowledgement are refused** (`iat < assertionNotBefore`, reason `ISSUED_BEFORE_FENCE`, generic 401 on the wire).
   A restore loses the replay-guard rows of every assertion consumed after the restore point; assertions live at most 120 s, so a captured
   assertion cannot be replayed after the acknowledgement. An unreadable ledger refuses every assertion (`FENCE_UNAVAILABLE`).
7. Leaving the state: ONLY `recovery:fence verify` (section 7) - the cross-system verification gate. It checks NoraStock itself and cross-checks a
   peer report generated by NoraMedi, and only when every check passes does it audit `recovery.fence.verified` and call the internal `markVerified()`
   (which still refuses while the database does not match the ledger, while an acknowledgement is unfinished, or when a newer acknowledgement replaced the
   verified one). There is no other command and no flag that leaves PENDING_VERIFICATION.

## 3. One-time setup (before the fence can be enforced)

- The stack mounts the named volume `norastock_state` (rw) at `/var/lib/norastock-state` in `api` and `worker`
  (`deploy/prod-cohost/compose.prod-cohost.yml`). The image creates the directory owned by `node` (`docker/Dockerfile.api`), so a fresh volume is writable
  by the unprivileged runtime user although the root filesystem is read-only.
- **First deployment on a database that already holds data** (the case for an existing production database): run `init` ONCE on a known-good state,
  before (or right after) the first start with this version - until then api and worker refuse to start in `enforce` mode:
  ```bash
  docker compose -p norastock --env-file /etc/norastock/prod.env -f deploy/prod-cohost/compose.prod-cohost.yml run --rm --no-deps api \
    ../../node_modules/.bin/tsx scripts/recovery/fence.ts init
  ```
  (a brand-new empty database is initialised by the first start by itself). `init` writes the protected AuditLog row `recovery.ledger.initialized`.
- Back up the volume content with the host backups if you like (it is tiny and contains no secrets), but never restore an OLD copy of it over a
  newer one: the ledger's job is to be newer than the database.
- Do not delete the volume (`down -v`, `volume rm`): with data present and no ledger the stack refuses to start by design (recovery: `ack`, below).

## 4. Restore runbook (mandatory order)

1. **Stop all writers**: `norastock-stack` (api, worker, proxy) and anything else that writes to the database.
2. **Export the manifest from the authoritative database BEFORE it is destroyed** (the live database, or a scratch PITR to a LATER point than the one
   you will restore to):
   ```bash
   ... run --rm api ../../node_modules/.bin/tsx scripts/recovery/fence.ts export-manifest --out /tmp/restore-manifest.json   # (path inside a volume you keep)
   ```
   Record the printed `sha256` out of band (ticket / paper). The manifest contains ids and states only (no tokens, keys, hashes).
3. **Restore** (new database or `pg_restore --clean` / PITR). Do not start api or worker.
4. **Acknowledge on the restored database**:
   ```bash
   ... run --rm api ../../node_modules/.bin/tsx scripts/recovery/fence.ts ack --manifest /tmp/restore-manifest.json --manifest-sha256 <recorded sha256> \
        --reason "PITR to 2026-12-05T10:00Z after incident INC-123"
   ```
   The CLI prints which mode ran. Refusals: `MANIFEST_STALE` (the manifest is older than the ledger), `MANIFEST_FROM_RESTORED_DATABASE` (exported from the
   restored database itself), `MANIFEST_NOT_NEWER`, integrity / pinned-digest failures, `ACK_IN_PROGRESS_MISMATCH`. Nothing is changed when it refuses.
   If the CLI is interrupted, run the SAME command again (it resumes; one audit row, one epoch increment). Use `--restart` only to change the parameters.
5. **Start** api and worker. They start (`PENDING_VERIFICATION`): reads work, writes answer 423.
6. **Verification gate** (section 7, mandatory): generate the peer report on NoraMedi, then `recovery:fence verify`. Until it succeeds production writes stay closed
   (423 `RECOVERY_VERIFICATION_REQUIRED`) and the outbox / e-mail dispatchers are paused.
7. Verify the restored state: `recovery:fence status` prints the ledger, the database identity and the comparison without changing anything.

### What the manifest enforces (tighten-only, never loosens)

IntegrationClient not ACTIVE; IntegrationKey RETIRED; inactive users (service identities and members); IntegrationTenantLink not ACTIVE or service access
disabled; IntegrationSiteLink removed (restored site links of known tenant links that the authoritative database no longer has are deleted);
effective entitlement denials per organization and CANCELED subscriptions; Organization SUSPENDED / CLOSED and organizations purged by `tenant.purged`
(applied as CLOSED - **the purge itself must be re-run**, the restored rows are personal data that was deliberately erased); NoraMedi-managed remote state
(SITE SUSPENDED / SUBJECT DISABLED); revoked, unexpired sessions; revoked API keys; DISABLED memberships. Entities that do not exist in the restored
database are reported as `unmatched` (a manifest cannot re-create them) and are not errors. Every statement matches only rows that are still in the more
permissive state, so a re-run changes nothing further.

## 5. No manifest = QUARANTINE (fail closed default)

If the authoritative database is gone and nobody exported a manifest, `ack` WITHOUT `--manifest` sets **every tenant link to SUSPENDED and
`serviceAccessEnabled=false`**. Federation / launch / token exchange (DELEGATED and SERVICE) then refuse every organization, so nothing reaches NoraStock
through an integration until an owner / operator resumes each link AFTER verifying it, with the existing paths
(`POST /organizations/:id/integrations/:integrationId/resume` and `.../service-access`). Reads that need an integration session stay closed too.
Native users: sessions are all revoked and writes are 423 until verification, but a native login (and API key) can still READ while pending; a user or API key
that was deactivated after the restore point is not known without the manifest. Treat quarantine as "verify every principal before `markVerified()`".

## 6. Threat model and limits

- A revocation made within one heartbeat (`RECOVERY_HEARTBEAT_SECONDS`, default 15 s) of the crash may not be in the ledger watermark. If the restore point is
  even older than that remaining gap the database can look "not behind"; the identity / timeline checks still catch every PITR (it promotes a new timeline)
  and every `pg_restore` into a new database (different oid). A `pg_restore --clean` into the SAME database with data written only within the last heartbeat
  and no audit row after the restore point is not detectable from the ledger - take a manifest anyway.
- The watermark proves "older", not "complete": the manifest is what brings back the revocations. Without it only the quarantine protects you.
- A volume loss with data present refuses to start (by design). Recovery: `ack` (with a manifest if one exists, otherwise quarantine); it rebuilds the ledger
  without baseline checks. A corrupt ledger needs `--force-ledger-reset`.
- `init --force` and `--force-ledger-reset` are administrator bypasses; they are meant for exactly the cases above and are visible in the AuditLog only for
  `init`/`ack`.
- Assertions are compared with `assertionNotBefore` at millisecond precision: an assertion minted by a product in the same second as the acknowledgement may be
  refused once; the product simply mints a new one. Product clocks running more than 30 s ahead are bounded by the verifier's existing `iat <= now + 30 s` rule.
- The watermark query is a sequential scan of `AuditLog` every heartbeat (no global `createdAt` index exists); cheap while the AuditLog stays small, revisit
  with an index if it grows large.
- `RECOVERY_FENCE_MODE=off` disables everything (default outside production). Do not use it in production.
- The staging compose keeps `RECOVERY_FENCE_MODE=off` (no ledger volume there).

## 7. Cross-system verification gate (NoraStock <-> NoraMedi) - MANDATORY after any restore of either side

NoraStock is the authoritative stock ledger, NoraMedi holds the projection and the pending operations (an operation is an idempotent call NoraMedi owes NoraStock).
There is no atomic cross-system snapshot, so after a restore the two halves may describe different points in time. The gate makes that observable and keeps NoraStock
read-only until a human-run, code-checked comparison passes. Full operator procedure: NoraMedi `docs/integrations/norastock/recovery-gate-011.md`.

### 7.1 Mandatory sequence

1. **Stop writers on BOTH sides** (NoraStock api / worker / proxy; NoraMedi api / worker, so no operation is created or completed meanwhile).
2. **Export the manifest** from the authoritative NoraStock database before it is destroyed (`export-manifest`, section 4 step 2) and record its sha256.
3. **Restore** NoraStock and / or NoraMedi (do not start either).
4. **NoraStock `ack`** on the restored database (section 4 step 4): revokes every session, applies the tighten-only manifest (or QUARANTINE), ledger -> PENDING_VERIFICATION.
5. **Start NoraStock** (reads only; writes 423; dispatchers paused). **Start NoraMedi** (its start-up guard `evaluateCutoverGuard` is offline and still applies; clinical services are unaffected).
6. **Generate the peer report on NoraMedi** (read-only, no NoraStock call): `cd server && npm run norastock:recovery-peer-report -- --out <file>`. Record the printed sha256.
7. **`verify` on NoraStock**:
   ```bash
   ... run --rm api ../../node_modules/.bin/tsx scripts/recovery/fence.ts verify --peer-report <file> --peer-report-sha256 <sha256> --reason "<incident / restore point / operator>" [--dry-run]
   ```
   `--dry-run` runs every check and writes nothing. Exit 0 = verified; exit 1 = refused or blocked, **nothing changed**, the printed findings say why.
8. **Writes reopen** when `verify` succeeds. Links that the acknowledgement suspended (QUARANTINE, or a manifest that listed them) stay suspended until an owner resumes them
   (`POST /organizations/:id/integrations/:integrationId/resume` and `.../service-access`).
9. **Re-drive the worklist** on NoraMedi (section 7.4) and let NoraMedi re-sync its projection (`norastockProjectionSync.ts --clinic <id> [--rebootstrap]`).

### 7.2 What `verify` checks (all read-only; BLOCKING findings stop it, INFO findings are printed)

Preconditions (refused with a precise code, nothing read beyond the ledger / database identity): ledger status `PENDING_VERIFICATION`; no unfinished acknowledgement; database matches the ledger;
peer report integrity (strict versioned schema, sha256 pinned on the CLI - **required**, stricter than the manifest's optional pin - no secret-like key or value, <= 64 MiB); the report must be
generated strictly AFTER the ledger's `lastAckAt` (it describes the peer after the restore), not in the future (5 min tolerance) and not older than 24 h (`--max-report-age-hours`).

| Check | BLOCKING | INFO |
|---|---|---|
| NoraStock migrations at the bundled head (same comparison as `/readyz`) | pending / failed migration | applied migrations unknown to this image |
| Sessions | an un-revoked session created before the acknowledgement | - |
| Outbox sanity | unknown status; DISPATCHED without a timestamp; PENDING above the attempt cap; next attempt further out than a lease / the backoff cap allows | the number of restored PENDING events (delivered at-least-once after reopening; receivers deduplicate by event id) |
| Link mapping, peer -> NoraStock | a managed peer clinic (linking / active) without a NoraStock site link; mismatching externalOrganizationId / NoraStock organization id / site id; peer released the clinic while the NoraStock link is ACTIVE | a SUSPENDED peer clinic without a link; NoraStock link not active while the peer is active (resume after verification) |
| Link mapping, NoraStock -> peer | an ACTIVE NoraStock link whose clinic the peer report does not list; an empty peer report while NoraStock holds ACTIVE links | a suspended / quarantined link the peer does not list |
| Evidence runs | a VALID peer evidence run NoraStock does not have, that is not COMPLETED (revoked), belongs to another organization or does not cover the clinic | NO_LEGACY_INVENTORY (no run); evidence without a run id (pre-attestation) |
| Peer operations in state DONE | **DONE_IN_PEER_MISSING_IN_NORASTOCK**: a recorded movement id absent from the NoraStock ledger (or belonging to another site), or - with no movement recorded - none of its idempotency keys present in `IdempotencyRecord`. Printed as an exact worklist (operation id, clinic, kind, key, missing ids) | movements present but the request-level idempotency record expired / purged (the ledger key `consume:<key>:<item>` still blocks a second deduction) |
| Peer operations PENDING | - (a pending op whose key NoraStock lacks is simply still owed) | key already present in NoraStock: a re-drive answers `replayed: true` and deducts nothing more |
| Peer feed cursor | cursor AHEAD of NoraStock's newest movement of the site (the peer saw movements NoraStock no longer has); cursor undecodable; cursor points at a movement the ledger does not hold | - |
| Report completeness | `operationsTruncated` (the peer cut the report at its bound) | non-stock operation kinds (site / subject state, erasure) are listed, not cross-checked |

On success: one protected AuditLog row `recovery.fence.verified` (fenceEpoch, peer report sha256, reason, counts only - no ids of operations, no secrets; exactly one per epoch + report even
when the command is re-run), then the ledger leaves PENDING_VERIFICATION. On failure: exit 1 and **no audit row, no ledger change**.

### 7.3 Interruption and re-runs

All checks are read-only, so an interruption before the end leaves PENDING_VERIFICATION (writes stay 423). The only writes are the audit row and the ledger switch: if the command dies between them
the ledger is still PENDING_VERIFICATION and the re-run finds the audit row (same epoch and report) instead of writing a second one. A re-run after success is refused
(`NOT_PENDING_VERIFICATION`). The report can be regenerated and re-verified any number of times; every attempt is independent.

### 7.4 DONE_IN_PEER_MISSING_IN_NORASTOCK: NoraStock was restored OLDER than NoraMedi

NoraMedi recorded an operation as done, but the restored NoraStock has neither its movements nor its idempotency record (the stock deduction was lost with the restore). NoraMedi's own
reconcile cannot see this (it compares with NoraMedi's projection only). Resolution, per operation of the printed worklist, on NoraMedi (exact SQL and commands: NoraMedi `docs/integrations/norastock/recovery-gate-011.md` section 5): move the operation
from `done` to `parked` (clear `resultJson` and `completedAt`; the **same idempotency key** and request stay), re-queue it with the supported `norastockOperations.ts retry <id>`
(sets it `pending`, publishes a fresh outbox event, audits), regenerate the peer report and run `verify` again. After `verify` succeeds, driving the same key executes exactly once in NoraStock
(the key is absent there); a second drive answers `replayed: true`. Never edit the append-only ledger and never invent a new key (that would deduct twice if the original ever reappears).
The `done -> parked` step is an SQL operator procedure under a ticket (there is no CLI for it).
NoraMedi must afterwards rebuild its projection of the clinic (`--rebootstrap`) so that movement ids that no longer exist in NoraStock disappear from it.

### 7.5 Enforced by code vs operator procedure

Enforced by code: the startup refusal on a restored / foreign NoraStock database; `ack` (session revocation, tighten-only manifest or quarantine, assertion floor); 423 on every mutation and the paused
dispatchers while PENDING_VERIFICATION; the single exit (`verify`) with all checks above, the required pinned digest, freshness against the acknowledgement, the audit row and the epoch compare-and-set;
the read-only peer report (read-only transaction, no secrets); the NoraMedi start-up guard (unchanged; refuses start without valid migrated evidence).
Operator procedure (NOT enforced by code): stopping writers on both sides before the restore; exporting the manifest before the authoritative database is destroyed and recording its digest out of band;
generating the report AFTER NoraStock's `ack` and on the restored NoraMedi (the freshness rule rejects a report generated before the ack, but not a report generated from a NoraMedi that is itself stale);
transporting the report and digest; resuming suspended links; resetting the worklist operations on NoraMedi and re-driving them; the projection rebootstrap; clock agreement between the two hosts
(the report's `generatedAt` is NoraMedi's clock, compared with NoraStock's `lastAckAt`).

### 7.6 Limits

- The gate compares what NoraMedi remembers (operation results, cursor, evidence) with what NoraStock holds; it cannot prove that NoraMedi itself is not older than its own users' view. A restored-older
  NoraMedi is caught by NoraMedi's start-up guard (UNLINKED_INVENTORY where evidence is missing) and by the replay semantics (NoraStock already holds the key -> INFO, `replayed: true`).
- Procurement-feed cursors, non-stock operations (state / erasure) and the NoraMedi-side projection content are not cross-checked by `verify`; the projection sync (`--rebootstrap`) and the lifecycle / erasure
  re-drive paths are the controls there.
- The 24 h report age bound and the 5 min future tolerance assume the two hosts' clocks agree to within minutes.
