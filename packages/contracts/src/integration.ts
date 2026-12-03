/**
 * NoraStock Integration Contract v1 — shared by NoraStock (server) and
 * integrated products (NoraMedi adapter). Additive changes only within v1;
 * breaking changes require /api/integration/v2.
 *
 * TRUST MODEL
 * - An integrated product holds a private key (ES256 or RS256); NoraStock
 *   stores only the public key (IntegrationKey, rotated by `kid`).
 * - Every user-bound call starts with a signed ASSERTION (JWT) minted
 *   server-side by the product for the authenticated user. Lifetime ≤ 120 s,
 *   single-use `jti`. Browsers never see assertions.
 * - NoraStock never trusts the assertion's organization/site on its own: they
 *   are resolved through IntegrationTenantLink / IntegrationSiteLink records
 *   bound to the verified issuer. Unknown org/site → 403.
 * - Roles in the assertion are the product's server-computed roles; NoraStock
 *   maps them through a fixed table (NoraMedi: CLINIC_MANAGER→SITE_MANAGER,
 *   DENTIST→PRACTITIONER, RECEPTIONIST→FRONT_DESK, BILLING→FINANCE); unknown → denied.
 */
import { z } from 'zod';

export const INTEGRATION_CONTRACT_VERSION = '1.5.0';
export const ASSERTION_AUDIENCE = 'norastock';
export const ASSERTION_MAX_LIFETIME_SECONDS = 120;

export const AssertionTyp = {
  user: 'norastock.user-assertion+v1',
  provision: 'norastock.provision-assertion+v1',
  /** v1.1: service identity for durable background operations (no human user). */
  service: 'norastock.service-assertion+v1',
} as const;

/**
 * SERVICE identity (v1.1, additive). A product's durable background work (outbox consumer, projection sync) authenticates as
 * the product itself instead of asserting a human. The service assertion is exchanged at POST /token for a SERVICE session:
 * bound to ONE IntegrationClient + ONE active IntegrationTenantLink + the explicitly asserted LINKED sites, ≤ 15 minutes,
 * not refreshable, never able to reach native routes, and limited to the fixed scope set below. It does not resolve to any
 * human; ledger rows are written as a non-login per-(integration, organization) service user and carry the originating human
 * as the opaque `act` reference (InventoryTransaction.externalActorRef / audit metadata).
 */
export const SERVICE_SCOPES = {
  /** POST /reservations/:id/commit */
  commit: 'stock.commit',
  /** POST /consume */
  consume: 'stock.consume',
  /** POST /reservations/:id/release */
  release: 'stock.release',
  /** POST /reversals */
  reverse: 'stock.reverse',
  /** GET /items, GET /movements, GET /batches, GET /procurement (no cost data) */
  read: 'stock.read',
  /** Cost fields in reads. */
  costRead: 'stock.cost.read',
} as const;
export type ServiceScope = (typeof SERVICE_SCOPES)[keyof typeof SERVICE_SCOPES];
export const ALL_SERVICE_SCOPES: readonly ServiceScope[] = Object.values(SERVICE_SCOPES);
/** Maximum lifetime of a SERVICE session (minutes). */
export const SERVICE_SESSION_MAX_MINUTES = 15;

/** Claims of a service assertion (JWT header: { alg: ES256|RS256, kid }). */
export const ServiceAssertionClaims = z.object({
  iss: z.string().min(1),
  aud: z.literal(ASSERTION_AUDIENCE),
  typ: z.literal(AssertionTyp.service),
  /** Fixed literal: the acting principal is the product (identified by the verified `iss`), never a person. */
  sub: z.literal('service'),
  jti: z.string().min(16).max(200),
  iat: z.number().int(),
  exp: z.number().int(),
  org: z.string().min(1).max(200), // external organization id
  /** External sites the session may act on (each must be linked to this integration + organization). */
  sites: z.array(z.string().min(1).max(200)).min(1).max(50),
  /** Requested scopes; NoraStock grants the intersection with SERVICE_SCOPES (unknown values are rejected). */
  scopes: z.array(z.enum(['stock.commit', 'stock.consume', 'stock.release', 'stock.reverse', 'stock.read', 'stock.cost.read'])).min(1).max(10),
  /** Opaque reference of the human the work is done on behalf of (e.g. the product's user id). Attribution only. */
  act: z.string().min(1).max(200).optional(),
});
export type ServiceAssertionClaims = z.infer<typeof ServiceAssertionClaims>;

/** Claims of a user assertion (JWT header: { alg: ES256|RS256, kid }). */
export const UserAssertionClaims = z.object({
  iss: z.string().min(1),
  aud: z.literal(ASSERTION_AUDIENCE),
  typ: z.literal(AssertionTyp.user),
  sub: z.string().min(1).max(200), // external user id
  jti: z.string().min(16).max(200),
  iat: z.number().int(),
  exp: z.number().int(),
  org: z.string().min(1).max(200), // external organization id
  /** External site (clinic) the user is acting in, if any. */
  site: z.string().min(1).max(200).optional(),
  /** Per-site product roles (product canonical names). */
  siteRoles: z.array(z.object({ site: z.string().min(1).max(200), role: z.string().min(1).max(64) })).max(500),
  /** Product role for organization-wide access (OWNER/ORG_ADMIN); optional. */
  orgRole: z.string().max(64).optional(),
  name: z.string().min(1).max(200),
  email: z.string().email().max(320).optional(),
  locale: z.enum(['tr', 'en', 'fr', 'de']).optional(),
  /** Product entitlement snapshot, e.g. { inventoryPro: true }. Applied as INTEGRATION-sourced entitlements. */
  entitlements: z.object({ inventoryPro: z.boolean().optional(), procurement: z.boolean().optional() }).optional(),
});
export type UserAssertionClaims = z.infer<typeof UserAssertionClaims>;

/** Claims of a provisioning assertion (system actor). */
export const ProvisionAssertionClaims = z.object({
  iss: z.string().min(1),
  aud: z.literal(ASSERTION_AUDIENCE),
  typ: z.literal(AssertionTyp.provision),
  sub: z.literal('system'),
  jti: z.string().min(16).max(200),
  iat: z.number().int(),
  exp: z.number().int(),
});

// ── POST /api/integration/v1/provision  (Authorization: Assertion <provision jwt>)
export const ProvisionRequest = z.object({
  externalOrganizationId: z.string().min(1).max(200),
  organizationName: z.string().min(1).max(200),
  industry: z.string().max(40).default('DENTAL'),
  defaultLocale: z.enum(['tr', 'en', 'fr', 'de']).default('tr'),
  currency: z.string().length(3).default('TRY'),
  timezone: z.string().max(64).default('Europe/Istanbul'),
  sites: z.array(z.object({ externalSiteId: z.string().min(1).max(200), name: z.string().min(1).max(200) })).min(1).max(500),
  /** Link an EXISTING NoraStock organization: one-time code issued by its OWNER (POST /api/v1/organizations/:id/integration-link-codes). */
  linkCode: z.string().max(200).optional(),
});
export type ProvisionRequest = z.infer<typeof ProvisionRequest>;
export type ProvisionResponse = {
  organizationId: string;
  sites: Array<{ externalSiteId: string; siteId: string }>;
  created: boolean;
};

// ── POST /api/integration/v1/token  { assertion }  (RFC 8693-style exchange)
export const TokenExchangeRequest = z.object({ assertion: z.string().min(20).max(20_000) });
export type TokenExchangeResponse = {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  organizationId: string;
  /** NoraStock site resolved from the assertion's `site`, if any. */
  siteId: string | null;
  userId: string;
  /** v1.1: 'service' when a service assertion was exchanged (userId is then the non-login service user). */
  tokenKind?: 'delegated' | 'service';
  /** v1.1 (service only): granted scopes. */
  scopes?: string[];
};

// ── POST /api/integration/v1/launch  { assertion, returnPath? }
export const LaunchRequest = z.object({
  assertion: z.string().min(20).max(20_000),
  /** App-relative path only (must start with "/" and not "//"). */
  returnPath: z.string().max(500).regex(/^\/(?!\/)/).optional(),
});
export type LaunchResponse = { launchUrl: string; expiresIn: number };
// Browser: GET {PUBLIC_BASE_URL}/launch?code=… → web app POSTs /api/v1/auth/launch { code } (single use, ≤ 60 s).

// ── Consumption (Bearer access token from /token; site = token site or body.siteRef)
export const ExternalContext = z.object({
  source: z.string().min(1).max(40), // e.g. "noramedi"
  refType: z.string().min(1).max(60), // e.g. "treatment_procedure", "package_application", "manual_material"
  refId: z.string().min(1).max(200),
  groupRef: z.string().max(200).optional(), // e.g. treatment case
  serviceRef: z.string().max(200).optional(), // e.g. service / package id
  /** Opaque pseudonymous subject token (never a patient id/name). Persisted ONLY on
   * custody CONSUME events; quantity movements deliberately do not store it
   * (data minimisation — the product reaches the subject through groupRef). */
  subjectRef: z.string().max(200).optional(),
});
export type ExternalContext = z.infer<typeof ExternalContext>;

/** Upper bound for any single stock-movement quantity (server re-checks it on the aggregated/kit-expanded quantity). */
export const MAX_MOVEMENT_QUANTITY = 1e9;
/** Smallest accepted movement quantity: below it a value is float dust/denormal, not a stock movement. */
export const MIN_MOVEMENT_QUANTITY = 1e-6;
/** Quantity of one consumption/reservation line: finite, in [MIN_MOVEMENT_QUANTITY, MAX_MOVEMENT_QUANTITY]. */
const MovementQuantity = z.number().finite().min(MIN_MOVEMENT_QUANTITY).max(MAX_MOVEMENT_QUANTITY);

export const ConsumptionLine = z.object({
  itemId: z.string().uuid(),
  /** In the item's consumption (base) unit. Bounded: MIN_MOVEMENT_QUANTITY..MAX_MOVEMENT_QUANTITY. */
  quantity: MovementQuantity,
});

export const InsufficientStockMode = z.enum(['block', 'warn']);

const linesOrKit = {
  lines: z.array(ConsumptionLine).min(1).max(200).optional(),
  /** ConsumptionKit.externalKey (e.g. NoraMedi service id) — expands to its lines. */
  kitExternalKey: z.string().max(200).optional(),
  /** Multiplier for kit expansion. */
  kitQuantity: MovementQuantity.default(1),
};

export const ReserveRequest = z.object({
  idempotencyKey: z.string().min(8).max(200),
  siteRef: z.string().max(200).optional(), // external site id; defaults to token site
  ...linesOrKit,
  external: ExternalContext,
  insufficientStockMode: InsufficientStockMode.default('block'),
  expiresInSeconds: z.number().int().min(30).max(86_400).default(900),
});
export type ReserveRequest = z.infer<typeof ReserveRequest>;

export type Shortage = { itemId: string; name: string; required: number; available: number; unit: string };

export type ReserveResponse = {
  reservationGroupId: string;
  status: 'ACTIVE' | 'FULFILLED' | 'RELEASED' | 'EXPIRED';
  lines: Array<{ reservationId: string; itemId: string; quantity: number }>;
  shortages: Shortage[];
  /** true when this idempotencyKey was already processed. On a replay `status` is the group's LIVE status
   * (ACTIVE | FULFILLED | RELEASED | EXPIRED); a non-ACTIVE replay means the reservation is dead and the caller
   * must reserve again under a NEW idempotency key — never commit it or fall back to an unchecked consume. */
  replayed: boolean;
};
// 409 { code: 'INSUFFICIENT_STOCK', shortages } in block mode.
// 422 { code: 'TRACKED_ITEM_NOT_AUTO_CONSUMABLE', items } when a LOT/SERIALIZED item is in the request (NoraMedi parity).

export const CommitRequest = z.object({ idempotencyKey: z.string().min(8).max(200) });
export type MovementSummary = {
  movementId: string;
  itemId: string;
  type: 'in' | 'out' | 'adjustment';
  quantity: number;
  unitCost: number | null;
  shortage: boolean;
  createdAt: string;
};
export type CommitResponse = { reservationGroupId: string; movements: MovementSummary[]; replayed: boolean };

export const ConsumeRequest = z.object({
  idempotencyKey: z.string().min(8).max(200),
  siteRef: z.string().max(200).optional(),
  ...linesOrKit,
  external: ExternalContext,
  insufficientStockMode: InsufficientStockMode.default('block'),
  reason: z.string().max(60).default('external_consumption'),
  notes: z.string().max(1000).optional(),
});
export type ConsumeRequest = z.infer<typeof ConsumeRequest>;
export type ConsumeResponse = { movements: MovementSummary[]; shortages: Shortage[]; replayed: boolean };

export const ReversalRequest = z.object({
  idempotencyKey: z.string().min(8).max(200),
  originalMovementId: z.string().uuid(),
  reason: z.string().min(1).max(500),
});
export type ReversalResponse = { reversalMovementId: string; originalMovementId: string; replayed: boolean };
// Reversal = compensating 'in' movement, referenceType 'REVERSAL', referenceId = original. Only 'out' movements
// created by the same integration may be reversed, at most once (409 ALREADY_REVERSED).

// ── GET /api/integration/v1/movements?cursor=&limit=&overlapSeconds=  (projection feed, ordered, at-least-once)
// Page with `nextCursor` while `hasMore`; persist `lastCursor` as the resume point. When resuming a LATER sync,
// pass overlapSeconds (recommended 300): rows are ordered by their transaction start time, so a long-running
// transaction can commit rows behind an already-passed cursor. Consumers must upsert by movementId.
export type MovementFeedResponse = {
  movements: Array<
    MovementSummary & {
      siteId: string;
      externalSiteId: string | null;
      batchId: string | null;
      locationId: string | null;
      reason: string | null;
      referenceType: string | null;
      referenceId: string | null;
      external: Partial<ExternalContext> | null;
      /** Originating human of a row written by THIS integration (`act` reference or the performer's external subject); null otherwise. */
      performedByExternalSubject: string | null;
      /**
       * v1.2 additive (feed actor). The human who performed the movement, as this integration's external subject, for EVERY row
       * that was not written by another integration: own-source service rows -> the `act` reference (externalActorRef); any other
       * own-source or native row -> the performer's ExternalIdentity subject of this integration (e.g. the NoraMedi user id of a
       * federated / migrated user). null when unknown (a NoraStock-only user, a service row without `act`) or when the row belongs
       * to another integration. Consumers older than this field ignore it.
       */
      actorExternalSubject: string | null;
      /** v1.2 additive. The movement's notes (NoraStock-generated or user text); null for another integration's row. */
      notes: string | null;
      /** v1.2 additive. Unit of measure the movement quantity was recorded in (InventoryUnit id), as stored. */
      unitId: string | null;
      /** v1.2 additive. Quantity normalized to the item's base (consumption) unit, as stored; null on rows recorded before conversion. */
      quantityInBaseUnit: number | null;
    }
  >;
  /** Cursor of the next page; null on the last page. */
  nextCursor: string | null;
  /** true when another page is available now. */
  hasMore: boolean;
  /** Resume point for the next sync (last row of this page, or the request cursor when the page is empty). */
  lastCursor: string | null;
};

// ── GET /api/integration/v1/items?siteRef=&q=&ids=  (lookup for clinical UIs)
// v1.3.0 (additive): structural unit / stock-level / identifier fields so a product projection keeps the item's unit link
// (consumption unit = the base unit currentStock is held in; 1 purchase unit = conversionFactor consumption units). Unit ids
// resolve through GET /procurement?entity=units. No free text (notes, legacy supplier text) is exposed.
export type ItemLookupItem = {
  id: string;
  name: string;
  category: string;
  trackingType: 'QUANTITY' | 'LOT' | 'SERIALIZED';
  unit: string;
  currentStock: number;
  availableStock: number; // currentStock - active reservations
  unitCost: number | null; // only when caller role holds inventory.cost.read
  gtin: string | null;
  isActive: boolean;
  /** v1.3.0 */
  purchaseUnitId: string | null;
  /** v1.3.0 — the base unit of currentStock / minimumStock / maximumStock. */
  consumptionUnitId: string | null;
  /** v1.3.0 — 1 purchase unit = conversionFactor consumption units. */
  conversionFactor: number | null;
  /** v1.3.0 */
  minimumStock: number;
  /** v1.3.0 */
  maximumStock: number | null;
  /** v1.3.0 */
  barcode: string | null;
  /** v1.3.0 */
  productIdScheme: string | null;
  /** v1.3.0 */
  productIdValue: string | null;
};
export type ItemLookupResponse = {
  items: ItemLookupItem[];
};

// ── GET /api/integration/v1/batches?ids=a,b,c  (v1.2.0, additive; batch lookup for the projection feed)
// The movement feed carries only `batchId`; this resolves batches to lot/serial/expiry. Max 200 ids; same site scope as the
// movement feed (linked sites of the session only); unknown or out-of-scope ids are simply absent. `unitCost` is null unless the
// caller holds stock.cost.read (SERVICE) / inventory.cost.read (DELEGATED).
export const BATCH_LOOKUP_MAX_IDS = 200;
export type BatchLookupResponse = {
  batches: Array<{
    id: string;
    itemId: string;
    siteId: string;
    externalSiteId: string | null;
    lotNo: string | null;
    serialNo: string | null;
    expiryDate: string | null;
    manufactureDate: string | null;
    status: string;
    manufacturerBarcode: string | null;
    itemGtin: string | null;
    unitCost: number | null;
    createdAt: string;
    updatedAt: string;
  }>;
};

// ── GET /api/integration/v1/procurement?siteRef=&entity=&cursor=&limit=&overlapSeconds=  (v1.3.0, additive)
// Procurement / stock master-data projection feed for ONE linked site (siteRef = the product's external site id). Entities:
// suppliers, locations, purchaseInvoices (with items), units, countSessions (with lines), custodyRecords. Same authentication, token kinds,
// service scope (stock.read) and site scope as GET /movements; a siteRef that is not a linked site the token may read → 403.
// Rows are ordered ascending by (changedAt, id); changedAt = the row's updatedAt, for purchaseInvoices / countSessions
// GREATEST(header.updatedAt, max(line.updatedAt)) so any line change re-surfaces the header. Keyset pagination: the cursor is
// opaque (base64url JSON {"t": changedAt ISO ms, "i": id}) and EXCLUSIVE; `overlapSeconds` moves the lower bound back by that
// many seconds (at-least-once, consumers upsert by id). purchaseInvoices never include drafts (status <> 'draft'); an approved
// invoice is never deleted, only cancelled (re-surfaces with status 'cancelled'). countSessions only with status 'approved' (terminal;
// the only state that writes adjustment movements — line.adjustmentTransactionId). custodyRecords include inactive records.
// Privacy: rows carry NO NoraStock-owned free text (no notes, documentKey, cancellationReason, reconciliationReason, line note).
// Money fields (subtotal / vatAmount / total, line unitPrice / lineTotal) are null unless the caller holds stock.cost.read
// (SERVICE) / inventory.cost.read (DELEGATED) at the site — the same cost projection as the movement feed's unitCost.
export const PROCUREMENT_FEED_ENTITIES = ['suppliers', 'locations', 'purchaseInvoices', 'units', 'countSessions', 'custodyRecords'] as const;
export type ProcurementFeedEntity = (typeof PROCUREMENT_FEED_ENTITIES)[number];
export const PROCUREMENT_FEED_DEFAULT_LIMIT = 100;
export const PROCUREMENT_FEED_MAX_LIMIT = 200;
export const PROCUREMENT_FEED_MAX_OVERLAP_SECONDS = 300;
const intParam = (min: number, max: number) =>
  z.preprocess((v) => (Array.isArray(v) ? v[0] : v), z.coerce.number().int().min(min).max(max));
/** Query of GET /procurement (strings coerced; out-of-range / non-integer values are a 400). */
export const ProcurementFeedQuery = z.object({
  siteRef: z.preprocess((v) => (Array.isArray(v) ? v[0] : v), z.string().min(1).max(200).optional()),
  entity: z.preprocess((v) => (Array.isArray(v) ? v[0] : v), z.enum(PROCUREMENT_FEED_ENTITIES)),
  cursor: z.preprocess((v) => (Array.isArray(v) ? v[0] : v === '' ? undefined : v), z.string().min(1).max(500).optional()),
  limit: intParam(1, PROCUREMENT_FEED_MAX_LIMIT).default(PROCUREMENT_FEED_DEFAULT_LIMIT),
  overlapSeconds: intParam(0, PROCUREMENT_FEED_MAX_OVERLAP_SECONDS).default(0),
});
export type ProcurementFeedQuery = z.infer<typeof ProcurementFeedQuery>;

export type ProcurementSupplierRow = {
  id: string;
  name: string;
  taxNumber: string | null;
  taxOffice: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  paymentTermDays: number | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
};
export type ProcurementLocationRow = {
  id: string;
  name: string;
  normalizedName: string;
  isActive: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
};
export type ProcurementInvoiceItemRow = {
  id: string;
  inventoryItemId: string;
  description: string | null;
  quantity: number;
  unitId: string | null;
  quantityInBaseUnit: number | null;
  /** null without cost permission. */
  unitPrice: number | null;
  vatRate: number;
  /** null without cost permission. */
  lineTotal: number | null;
  batchLotNo: string | null;
  serialNo: string | null;
  serialNumbers: string[];
  expiryDate: string | null;
  manufactureDate: string | null;
  createdAt: string;
  updatedAt: string;
};
export type ProcurementInvoiceRow = {
  id: string;
  supplierId: string;
  invoiceNo: string;
  invoiceDate: string;
  dueDate: string | null;
  /** null without cost permission (subtotal / vatAmount / total). */
  subtotal: number | null;
  vatAmount: number | null;
  total: number | null;
  currency: string;
  /** 'approved' | 'cancelled' (drafts are never projected). */
  status: string;
  approvedAt: string | null;
  approvedById: string | null;
  cancelledAt: string | null;
  cancelledById: string | null;
  createdById: string;
  receivingLocationId: string | null;
  createdAt: string;
  updatedAt: string;
  /** GREATEST(updatedAt, max(items.updatedAt)) — the ordering / cursor key. */
  changedAt: string;
  items: ProcurementInvoiceItemRow[];
};
export type ProcurementUnitRow = {
  id: string;
  name: string;
  abbreviation: string;
  isActive: boolean;
  allowsFractionalQuantity: boolean;
  createdAt: string;
  updatedAt: string;
};
export type ProcurementCountLineRow = {
  id: string;
  itemId: string;
  batchId: string | null;
  expectedQuantity: number;
  countedQuantity: number;
  /** The adjustment movement written at approval (null when the line had no variance). */
  adjustmentTransactionId: string | null;
  createdAt: string;
  updatedAt: string;
};
export type ProcurementCountSessionRow = {
  id: string;
  /** always 'approved' */
  status: string;
  /** SITE | LOCATION | CATEGORY */
  scopeType: string;
  locationId: string | null;
  category: string | null;
  startedById: string;
  submittedAt: string | null;
  approvedAt: string | null;
  approvedById: string | null;
  createdAt: string;
  updatedAt: string;
  /** GREATEST(updatedAt, max(lines.updatedAt)) — the ordering / cursor key. */
  changedAt: string;
  lines: ProcurementCountLineRow[];
};
export type ProcurementCustodyRecordRow = {
  id: string;
  itemId: string;
  batchId: string | null;
  qrCode: string;
  /** WAREHOUSE | STAFF | PRACTITIONER | IN_TRANSIT | RETURN_PENDING | CONSUMED | LOST | DAMAGED | EXPIRED */
  location: string;
  physicalLocationId: string | null;
  custodianUserId: string | null;
  quantity: number;
  isActive: boolean;
  pendingAcceptanceForUserId: string | null;
  lastEventAt: string;
  createdAt: string;
  updatedAt: string;
};
type ProcurementRowByEntity = {
  suppliers: ProcurementSupplierRow;
  locations: ProcurementLocationRow;
  purchaseInvoices: ProcurementInvoiceRow;
  units: ProcurementUnitRow;
  countSessions: ProcurementCountSessionRow;
  custodyRecords: ProcurementCustodyRecordRow;
};
export type ProcurementFeedRow<E extends ProcurementFeedEntity = ProcurementFeedEntity> = ProcurementRowByEntity[E];
export type ProcurementFeedResponse<E extends ProcurementFeedEntity = ProcurementFeedEntity> = {
  entity: E;
  rows: Array<ProcurementFeedRow<E>>;
  /** Cursor of the last row of this page; the request cursor (or null) when the page is empty. Persist it as the resume point. */
  nextCursor: string | null;
  /** true when another page is available now. */
  hasMore: boolean;
};

// ── Webhooks (NoraStock → product)
// POST {webhookUrl}; headers: X-NoraStock-Event-Id, X-NoraStock-Signature: t=<unix>,v1=<hex hmac_sha256(secret, `${t}.${rawBody}`)>
// Receivers MUST verify signature, reject |now - t| > 300 s, and de-duplicate by event id.
export const WEBHOOK_SIGNATURE_HEADER = 'x-norastock-signature';
export const WEBHOOK_EVENT_ID_HEADER = 'x-norastock-event-id';
export const WEBHOOK_TOLERANCE_SECONDS = 300;
export type WebhookEventType =
  | 'stock.movement.recorded'
  | 'stock.low'
  | 'batch.status_changed'
  | 'batch.recalled'
  | 'custody.consumed';
export type WebhookEnvelope<T = Record<string, unknown>> = {
  id: string;
  type: WebhookEventType;
  occurredAt: string;
  contractVersion: typeof INTEGRATION_CONTRACT_VERSION;
  organizationRef: string | null; // external organization id
  siteRef: string | null; // external site id
  data: T;
};

// ── Additive (v1.0.x) ───────────────────────────────────────────────────────
/** Paths below /api/integration/v1 (Bearer access token from /token unless noted). */
export const IntegrationPaths = {
  provision: '/provision', // Authorization: Assertion <provision jwt>
  token: '/token',
  launch: '/launch',
  events: '/events', // Authorization: Assertion <provision jwt> (system actor)
  items: '/items',
  batches: '/batches',
  movements: '/movements',
  /** v1.3.0: GET procurement projection feed (suppliers / locations / purchaseInvoices / units / countSessions / custodyRecords). */
  procurement: '/procurement',
  /** v1.4.0: POST/GET NoraMedi-managed access state (Authorization: Assertion <provision jwt>). */
  state: '/state',
  /** v1.4.0: GET signed migration attestation (Authorization: Assertion <provision jwt>). */
  migrationAttestation: '/migrations/attestation',
  /** v1.5.0: GET signed re-baseline attestation (Authorization: Assertion <provision jwt>). */
  migrationRebaselineAttestation: '/migrations/rebaseline-attestation',
  consume: '/consume',
  reserve: '/reservations',
  commit: (groupId: string) => `/reservations/${groupId}/commit`,
  release: (groupId: string) => `/reservations/${groupId}/release`,
  reverse: '/reversals',
} as const;

export const ReleaseRequest = z.object({ idempotencyKey: z.string().min(8).max(200) });
export type ReleaseResponse = { reservationGroupId: string; status: 'RELEASED' | 'EXPIRED' | 'FULFILLED'; replayed: boolean };

/** POST /events (system assertion). De-duplicated by (integration, eventId). */
export const InboundEventRequest = z.object({
  eventId: z.string().min(8).max(200),
  type: z.enum(['subject.erased']),
  payload: z.record(z.string(), z.unknown()),
});
export type InboundEventRequest = z.infer<typeof InboundEventRequest>;
/** type 'subject.erased': the opaque subjectRef stops being readable in NoraStock (redacted in reads/exports). */
export const SubjectErasedPayload = z.object({
  subjectRef: z.string().min(1).max(200),
  /** Restrict to one external organization; default: every organization linked to the integration. */
  organizationRef: z.string().max(200).optional(),
});
export type InboundEventResponse = { eventId: string; status: 'PROCESSED' | 'DUPLICATE' };
export type ProvisionAssertionClaims = z.infer<typeof ProvisionAssertionClaims>;

// ── v1.4.0 (additive): NoraMedi-managed access state ─────────────────────────
// NoraMedi is authoritative for whether ITS clinics (sites) and ITS users may use NoraStock through the integration. NoraStock records the
// decision per site / subject, scoped to the calling integration, ordered by a per-target monotonic `version`, and enforces it on every request.
export const SITE_STATE_REASONS = ['operator', 'organization_suspended', 'clinic_suspended', 'entitlement_revoked', 'link_retired', 'resumed'] as const;
export const SUBJECT_STATE_REASONS = ['user_deactivated', 'user_reactivated', 'role_changed', 'clinic_access_changed', 'reconcile'] as const;
export const RemoteStateVersion = z.number().int().min(1).max(2_147_483_647);
export const SiteStateRequest = z
  .object({
    kind: z.literal('site'),
    externalOrganizationId: z.string().min(1).max(200),
    externalSiteId: z.string().min(1).max(200),
    state: z.enum(['ACTIVE', 'SUSPENDED']),
    version: RemoteStateVersion,
    reasonCode: z.enum(SITE_STATE_REASONS),
  })
  .strict();
export const SubjectStateRequest = z
  .object({
    kind: z.literal('subject'),
    externalSubject: z.string().min(1).max(200),
    state: z.enum(['ACTIVE', 'DISABLED']),
    version: RemoteStateVersion,
    revokeSessions: z.boolean(),
    reasonCode: z.enum(SUBJECT_STATE_REASONS),
  })
  .strict();
export const RemoteStateRequest = z.discriminatedUnion('kind', [SiteStateRequest, SubjectStateRequest]);
export type SiteStateRequest = z.infer<typeof SiteStateRequest>;
export type SubjectStateRequest = z.infer<typeof SubjectStateRequest>;
export type RemoteStateRequest = z.infer<typeof RemoteStateRequest>;
export type RemoteStateResponse = {
  status: 'APPLIED' | 'STALE' | 'DUPLICATE';
  kind: 'site' | 'subject';
  /** The STORED state after the call (for STALE: the newer stored state). */
  state: string;
  version: number;
  sessionsRevoked: number;
};
export type RemoteSiteStateList = {
  sites: Array<{ externalSiteId: string; state: 'ACTIVE' | 'SUSPENDED'; version: number; linked: boolean }>;
};

// ── v1.4.0 (additive): machine-verifiable migration attestation ──────────────
export const MIGRATION_PROBE_TABLES = [
  'InventoryItem',
  'InventoryTransaction',
  'InventoryBatch',
  'InventoryLocation',
  'InventoryCustodyRecord',
  'InventoryCountSession',
  'Supplier',
  'PurchaseInvoice',
] as const;
export const MIGRATION_REVOKE_REASONS = ['DATA_ERROR', 'RE_MIGRATION_REQUIRED', 'OPERATOR_REQUEST', 'SUPERSEDED'] as const;
export const MigrationAttestationPayload = z.object({
  v: z.literal(1),
  runId: z.string().min(1),
  issuer: z.string().min(1),
  externalOrganizationId: z.string().min(1),
  organizationId: z.string().min(1),
  externalSiteId: z.string().min(1),
  siteId: z.string().min(1),
  siteLinkMatches: z.boolean(),
  manifestSha256: z.string().regex(/^[0-9a-f]{64}$/),
  formatVersion: z.number().int(),
  exporterVersion: z.string(),
  exportedAt: z.string(),
  sourceSnapshot: z.string().nullable(),
  targetSchemaMigration: z.string(),
  reconcileMode: z.enum(['pre-live', 'post-live']),
  reconcileChecks: z.number().int().nonnegative(),
  tables: z.record(z.string(), z.object({ rows: z.number().int().nonnegative(), idsSha256: z.string().regex(/^[0-9a-f]{64}$/) })),
  status: z.enum(['COMPLETED', 'REVOKED']),
  revokedAt: z.string().nullable(),
  revokedReason: z.string().nullable(),
  importedAt: z.string(),
  supersededByLaterRun: z.boolean(),
  issuedAt: z.string(),
});
export type MigrationAttestationPayload = z.infer<typeof MigrationAttestationPayload>;
/** `payload` = canonical JSON of MigrationAttestationPayload (keys in this order, no whitespace); `signature` = signWebhook(<client webhook secret>, payload). */
export type MigrationAttestationResponse = { payload: string; signature: string };

// ── v1.5.0 (additive): verified re-baseline attestation ──────────────────────
/** Closed reason codes of a re-baseline (scripts/migration/rebaseline.ts --reason). */
export const MIGRATION_REBASELINE_REASONS = ['PRE_ATTESTATION_IMPORT', 'ORIGINAL_BUNDLE_LOST', 'RUN_RECORD_MISSING'] as const;
export const MIGRATION_REBASELINE_SOURCE_KINDS = ['HISTORICAL_BACKUP'] as const;
/**
 * Evidence classes of a re-baseline (SPEC-011-CORROBORATED-GAP). HISTORICAL_BACKUP_CORROBORATED_GAP = a historical backup plus a bounded
 * supplement of append-only ledger rows from the backup -> original-export interval, each corroborated by NoraStock's own import copy.
 * ORIGINAL_IMPORT (a MigrationImportRun) is NOT a re-baseline class.
 */
export const MIGRATION_REBASELINE_EVIDENCE_CLASSES = ['HISTORICAL_BACKUP', 'HISTORICAL_BACKUP_CORROBORATED_GAP'] as const;
/** Hard bounds of the gap class (code constants, not configurable; pinned by tests in both repositories). */
export const MIGRATION_REBASELINE_GAP_ALLOWED_TABLES = ['InventoryTransaction'] as const;
export const MIGRATION_REBASELINE_GAP_MAX_ROWS = 20;
export const MIGRATION_REBASELINE_GAP_MAX_INTERVAL_MS = 60 * 60 * 1000;
const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);
const RebaselineGap = z
  .object({
    table: z.enum(MIGRATION_REBASELINE_GAP_ALLOWED_TABLES),
    rows: z.number().int().min(1).max(MIGRATION_REBASELINE_GAP_MAX_ROWS),
    rowIdsSha256: Sha256Hex,
    rowsCanonicalSha256: Sha256Hex,
    intervalStart: z.string(),
    intervalEnd: z.string(),
  })
  .strict();
const ProbeTableDigest = z.object({ rows: z.number().int().nonnegative(), idsSha256: Sha256Hex }).strict();
/**
 * Canonical payload of GET /migrations/rebaseline-attestation. Keys appear in EXACTLY this order in the signed JSON (no whitespace);
 * `tables` lists the probe tables in MIGRATION_PROBE_TABLES order. `tables` digests are of the BASELINE legacy ids (the reconstructed
 * historical bundle), `current.rows` are the live row counts of the same probe tables.
 */
export const MigrationRebaselinePayload = z
  .object({
    v: z.literal(1),
    kind: z.literal('REBASELINE'),
    runId: z.string().min(1),
    issuer: z.string().min(1),
    externalOrganizationId: z.string().min(1),
    organizationId: z.string().min(1),
    externalSiteId: z.string().min(1),
    siteId: z.string().min(1),
    siteLinkMatches: z.boolean(),
    reason: z.enum(MIGRATION_REBASELINE_REASONS),
    operatorRef: z.string().min(1).max(200),
    verifierVersion: z.string().min(1),
    original: z
      .object({ manifestSha256: Sha256Hex, exportedAt: z.string(), importedAt: z.string(), importAuditIds: z.array(z.string().min(1)).min(1) })
      .strict(),
    baseline: z
      .object({
        manifestSha256: Sha256Hex,
        exporterVersion: z.string(),
        sourceKind: z.enum(MIGRATION_REBASELINE_SOURCE_KINDS),
        sourceEvidenceSha256: Sha256Hex,
        asOf: z.string(),
      })
      .strict(),
    /** Key order is pinned: evidenceClass and gap follow baseline. gap is null for HISTORICAL_BACKUP and set for HISTORICAL_BACKUP_CORROBORATED_GAP. */
    evidenceClass: z.enum(MIGRATION_REBASELINE_EVIDENCE_CLASSES),
    gap: RebaselineGap.nullable(),
    tables: z.record(z.string(), ProbeTableDigest),
    current: z
      .object({
        fingerprintSha256: Sha256Hex,
        rows: z.record(z.string(), z.number().int().nonnegative()),
        nativeRows: z.record(z.string(), z.number().int().nonnegative()),
        explainedChanges: z.number().int().nonnegative(),
      })
      .strict(),
    status: z.enum(['COMPLETED', 'REVOKED']),
    revokedAt: z.string().nullable(),
    revokedReason: z.string().nullable(),
    verifiedAt: z.string(),
    supersededByLaterRun: z.boolean(),
    issuedAt: z.string(),
  })
  .strict();
export type MigrationRebaselinePayload = z.infer<typeof MigrationRebaselinePayload>;
/** `payload` = canonical JSON of MigrationRebaselinePayload; `signature` = signWebhook(<client webhook secret>, payload). */
export type MigrationRebaselineAttestationResponse = { payload: string; signature: string };
