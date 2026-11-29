# Synthetic NoraMedi export (test fixture)

**Every value in this directory is fake.** There is no real patient, staff, supplier, clinic or organization data here.

* `org1`, `org2`, `org3`: export bundles (`manifest.json` + NDJSON, bundle format v1) of three synthetic NoraMedi organizations
  (2, 3 and 1 clinics) produced by the NoraMedi synthetic generator and the NoraMedi read-only exporter
  (`scripts/norastock-export/synthetic/generate.ts`, `scripts/norastock-export/export.ts`; NoraMedi integration branch, base 517557b9).
* `sensitive-values.json`: the FAKE patient ids / names / phones / e-mails / identity-number shapes / appointment ids / free-text markers /
  password-hash placeholders of the generating database. It is the "must never appear" list of the privacy scan
  (`apps/api/scripts/migration/privacy-scan.ts`); the bundles contain none of them (asserted by `test/db/migration/syntheticExport.test.ts`).
* The subjectRef HMAC key used for the export is the fake `synthetic-e2e-subject-ref-key-0123456789`.

Regenerate (NoraMedi checkout, disposable database with the NoraMedi schema applied):

```bash
export NORAMEDI_SYNTHETIC_DATABASE_URL=postgresql://user:pw@127.0.0.1:5432/noramedi_migration_src NORAMEDI_EXPORT_DATABASE_URL=$NORAMEDI_SYNTHETIC_DATABASE_URL
export NORASTOCK_SUBJECT_REF_KEY=synthetic-e2e-subject-ref-key-0123456789
server/node_modules/.bin/tsx scripts/norastock-export/synthetic/generate.ts --i-understand-synthetic-only --reset --seed 20261201 --scale 0.12 \
  --summary /tmp/summary.json --sensitive-out <this dir>/sensitive-values.json
# then, for every organization id in the summary (in order): export.ts --organization-id <id> --out <this dir>/org<N> --i-understand-this-is-read-only
```

The generator is deterministic for a given seed and scale, but `manifest.exportedAt` and the exporter snapshot differ per run, so a
regenerated fixture has different manifest hashes. Replace all of `org1`..`org3` and `sensitive-values.json` together.
