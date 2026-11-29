# Extraction decisions log

Autonomous decisions taken during the NoraMedi → NoraStock extraction (source baseline `35fe2b53`).
"Product decision" = should be confirmed by the product owner; the current behaviour is safe either way.

| # | Area | Decision | Why / evidence | Product decision? |
|---|---|---|---|---|
| 1 | Repository | Independent repo `MustafaBasol/NoraStock`, own history, own CI | Mission §8 | — |
| 2 | Stack | Same stack as NoraMedi (Express 5, Prisma 7.9.1 + adapter-pg, PostgreSQL 16, React 18/Vite/Tailwind/i18next) | Port proven code with minimal semantic risk | — |
| 3 | Tenancy | Organization → Site (NoraMedi clinic) → InventoryLocation; per-site roles via SiteAccess | Mirrors NoraMedi per-clinic roles; industry neutral | — |
| 4 | Roles | CLINIC_MANAGER→SITE_MANAGER, DENTIST→PRACTITIONER, RECEPTIONIST→FRONT_DESK, BILLING→FINANCE; new VIEWER (read-only); permission sets unchanged | Matrix test asserts every allow/deny | — |
| 5 | Scope of extraction | BOTH basic and Pro inventory move to NoraStock | Both write `InventoryItem.currentStock`; splitting would create two writable balances | — |
| 6 | Feature gates | `inventory` (basic, NoraMedi's entitlement-free routes), `inventory.pro` (NoraMedi `inventory` module), `procurement` | Preserves NoraMedi's two entitlement tiers | Plan contents are configurable |
| 7 | Quantities | `Float` kept (not Decimal) | Preserve `quantityPrecision` rounding semantics; Decimal is a separate measured change | Follow-up |
| 8 | Negative stock | `warn` mode may drive quantity stock below zero; lot/custody quantities CHECK ≥ 0 | NoraMedi `treatmentStockDeduction.ts` semantics | — |
| 9 | Item creation | Only OWNER/ORG_ADMIN/SITE_MANAGER may create items (WAREHOUSE_MANAGER may update) | NoraMedi `CREATE_ALLOWED_ROLES` preserved; no privilege expansion | Yes — may allow WAREHOUSE_MANAGER for standalone customers |
| 10 | Direct WAREHOUSE consume | A role holding `inventory.consume` (PRACTITIONER) may consume a WAREHOUSE parcel directly; nobody may consume another person's custody | NoraMedi state machine behaviour (holder check only for individually-held locations); the matrix *comment* says "own custody only" | Yes — stricter "own custody only" is a one-line change |
| 11 | Clinical references | Opaque `external*` fields + `subjectRef` (HMAC pseudonym, NoraMedi-held key) only on custody CONSUME; quantity movements never store a subject | KVKK minimisation; NoraMedi movements never held patientId | — |
| 12 | Clinical validation | Removed from NoraStock; NoraMedi validates before calling | NoraStock cannot see clinical tables | — |
| 13 | Treatment costing / profitability | Stays in NoraMedi | Needs revenue data; NoraStock exposes cost data | — |
| 14 | Patient consumption report | Removed; grouping by opaque `externalGroupRef` only for roles with subject-linkage visibility | Data minimisation | — |
| 15 | Integration trust | ES256/RS256 assertions ≤120 s, single-use jti, tenant via link records; DELEGATED (token-exchange) sessions are the only ones allowed on consumption endpoints; browser launch sessions are FEDERATED | Prevents a launched user from bypassing NoraMedi clinical authorization | — |
| 16 | Consumption permission | Integration consumption requires `inventory.read` at the site; clinical authorization is NoraMedi's | NoraMedi gated treatment deduction by `treatment.edit`, not inventory verbs | — |
| 17 | Cross-system consistency | Reserve (block mode) before NoraMedi tx → durable commit via NoraMedi outbox; warn → consume; corrections → reversal | No distributed transactions; idempotency keys `noramedi:<clinic>:procedure:<id>:completion` | — |
| 18 | Regulatory readers | VEM / DHBS 102/302 keep reading NoraMedi tables, which become a read-only projection fed by the movement feed; movement ids preserved | DHBS 302 references movement ids | Long-term: rewrite readers against the API |
| 19 | Reservations | NoraStock-new; affect only integration reserve/consume availability | NoraMedi had none; native semantics unchanged | — |
| 20 | Reversed consumption in reports | **Applied (product owner, 2026-11):** cancelled or fully reversed consumption never inflates net consumption, ABC, dashboard, risk analytics or exports; partial reversals report the remainder. One shared primitive `services/inventory/netConsumption.ts`; linkage is the explicit FK `InventoryTransaction.reversesTransactionId` (compensating `in` row → original `out`, same site/item, DB-enforced); reversal is netted against the ORIGINAL's period; netted cost uses the original's unit-cost snapshot; ledger stays append-only (raw transaction history still lists both rows) | Product owner reversed the NoraMedi-parity choice | No — closed |
| 21 | Count CATEGORY scope | Added (lines restricted to the category) | Extension of NoraMedi's category filter | Confirm semantics |
| 22 | Subject erasure | Recorded as inbox event; readers redact via `redactSubjectRef` | Ledgers are append-only | — |
| 23 | Production runtime | API/worker run via `tsx` | Same as NoraMedi; contracts consumed from source | — |
| 24 | Data migration | Read-only exporter in NoraMedi repo; importer in NoraStock; dry-run default; ids preserved; reconciliation gate | Mission §13 | Production run needs authorization |
| 25 | Integrity guards | DB triggers for same-site/tenant references and append-only ledgers | Defence in depth | — |
