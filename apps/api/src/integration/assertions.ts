/**
 * Assertion verification — the ONLY entry point through which an integrated
 * product proves who it is and on behalf of whom it acts.
 *
 * Checks (all must pass; every failure is a generic 401 on the wire, the
 * precise reason goes to the audit/logs only):
 *  - header alg ∈ {ES256, RS256} (never none/HS*), header kid present;
 *  - issuer (`iss`) maps to an ACTIVE IntegrationClient, kid to its ACTIVE key,
 *    key type matches alg (EC P-256 / RSA ≥ 2048);
 *  - signature, aud == 'norastock', typ == expected, exp > now (no tolerance),
 *    exp − iat ≤ 120 s, iat ≤ now + 30 s skew;
 *  - single-use jti (IntegrationReplayGuard insert; duplicate → rejected).
 * The replay guard is written only AFTER the signature verified, so forged
 * tokens cannot burn legitimate jtis.
 */
import jwt from 'jsonwebtoken';
import { createPublicKey } from 'node:crypto';
import type { IntegrationClient } from '@prisma/client';
import {
  ASSERTION_AUDIENCE,
  ASSERTION_MAX_LIFETIME_SECONDS,
  AssertionTyp,
  ProvisionAssertionClaims,
  ServiceAssertionClaims,
  UserAssertionClaims,
} from '@norastock/contracts';
import prisma from '../db.js';
import { HttpError } from '../http/errors.js';
import { assertionFloor } from '../recovery/state.js';

export const ASSERTION_CLOCK_SKEW_SECONDS = 30;
const ALLOWED_ALGS = ['ES256', 'RS256'] as const;
type Alg = (typeof ALLOWED_ALGS)[number];

export type AssertionFailureReason =
  | 'MALFORMED'
  | 'ALG_NOT_ALLOWED'
  | 'MISSING_KID'
  | 'UNKNOWN_ISSUER'
  | 'INTEGRATION_DISABLED'
  | 'UNKNOWN_KEY'
  | 'KEY_ALG_MISMATCH'
  | 'BAD_SIGNATURE'
  | 'BAD_AUDIENCE'
  | 'BAD_TYP'
  | 'BAD_CLAIMS'
  | 'EXPIRED'
  | 'LIFETIME_TOO_LONG'
  | 'IAT_IN_FUTURE'
  | 'ISSUED_BEFORE_FENCE'
  | 'FENCE_UNAVAILABLE'
  | 'REPLAYED';

export class AssertionError extends HttpError {
  /** Set once the `iss` mapped to an IntegrationClient: only then is a rejection attributable (and worth an audit row). */
  public integrationId?: string;
  constructor(public readonly reason: AssertionFailureReason, integrationId?: string) {
    super(401, reason === 'REPLAYED' ? 'ASSERTION_REPLAYED' : 'ASSERTION_INVALID', 'Invalid assertion');
    this.integrationId = integrationId;
  }
}

/** Pure temporal validation of already signature-verified numeric claims. */
export function validateAssertionTiming(claims: { iat: number; exp: number }, nowSeconds: number): AssertionFailureReason | null {
  if (!Number.isInteger(claims.iat) || !Number.isInteger(claims.exp)) return 'BAD_CLAIMS';
  if (claims.exp <= nowSeconds) return 'EXPIRED';
  if (claims.exp - claims.iat > ASSERTION_MAX_LIFETIME_SECONDS) return 'LIFETIME_TOO_LONG';
  if (claims.exp <= claims.iat) return 'BAD_CLAIMS';
  if (claims.iat > nowSeconds + ASSERTION_CLOCK_SKEW_SECONDS) return 'IAT_IN_FUTURE';
  return null;
}

function keyMatchesAlg(pem: string, alg: Alg): boolean {
  try {
    const k = createPublicKey(pem);
    if (alg === 'ES256') return k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails?.namedCurve === 'prime256v1';
    return k.asymmetricKeyType === 'rsa' && (k.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048;
  } catch {
    return false;
  }
}

/** `kid` = the signing key that verified the assertion (recorded on the sessions it creates; a RETIRED key kills them). */
export type VerifiedUserAssertion = { client: IntegrationClient; claims: UserAssertionClaims; kid: string };
export type VerifiedServiceAssertion = { client: IntegrationClient; claims: ServiceAssertionClaims; kid: string };
export type VerifiedProvisionAssertion = { client: IntegrationClient; claims: ProvisionAssertionClaims; kid: string };

async function verifyCommon(token: string, typ: string, now: Date): Promise<{ client: IntegrationClient; payload: Record<string, unknown>; kid: string }> {
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || typeof decoded.payload !== 'object' || decoded.payload === null) throw new AssertionError('MALFORMED');
  const alg = decoded.header.alg;
  if (!(ALLOWED_ALGS as readonly string[]).includes(alg)) throw new AssertionError('ALG_NOT_ALLOWED');
  const kid = decoded.header.kid;
  if (typeof kid !== 'string' || kid.length === 0 || kid.length > 200) throw new AssertionError('MISSING_KID');
  const unverifiedIss = (decoded.payload as Record<string, unknown>).iss;
  if (typeof unverifiedIss !== 'string' || unverifiedIss.length === 0) throw new AssertionError('MALFORMED');

  const client = await prisma.integrationClient.findUnique({ where: { issuer: unverifiedIss } });
  if (!client) throw new AssertionError('UNKNOWN_ISSUER');
  const fail = (reason: AssertionFailureReason) => new AssertionError(reason, client.id);
  if (client.status !== 'ACTIVE') throw fail('INTEGRATION_DISABLED');
  const key = await prisma.integrationKey.findUnique({ where: { integrationId_kid: { integrationId: client.id, kid } } });
  if (!key || key.status !== 'ACTIVE') throw fail('UNKNOWN_KEY');
  if (!keyMatchesAlg(key.publicKeyPem, alg as Alg)) throw fail('KEY_ALG_MISMATCH');

  let payload: Record<string, unknown>;
  try {
    payload = jwt.verify(token, key.publicKeyPem, {
      algorithms: [alg as Alg],
      issuer: client.issuer,
      audience: ASSERTION_AUDIENCE,
      clockTolerance: 0,
      ignoreExpiration: true, // evaluated below with explicit semantics
    }) as Record<string, unknown>;
  } catch (e) {
    const msg = (e as Error).message ?? '';
    throw fail(msg.includes('audience') ? 'BAD_AUDIENCE' : 'BAD_SIGNATURE');
  }
  if (payload.typ !== typ) throw fail('BAD_TYP');
  const timing = validateAssertionTiming({ iat: payload.iat as number, exp: payload.exp as number }, Math.floor(now.getTime() / 1000));
  if (timing) throw fail(timing);
  // Restore fence: an assertion issued before the recovery acknowledgement is refused (a restore loses the replay-guard rows of every
  // assertion consumed after the restore point, so a captured, still-unexpired assertion could otherwise be replayed). Unreadable ledger = refuse.
  const floor = assertionFloor();
  if (floor.kind === 'unavailable') throw fail('FENCE_UNAVAILABLE');
  if (floor.kind === 'floor' && (payload.iat as number) * 1000 < floor.notBeforeMs) throw fail('ISSUED_BEFORE_FENCE');
  return { client, payload, kid };
}

async function consumeJti(integrationId: string, jti: string, exp: number): Promise<void> {
  try {
    await prisma.integrationReplayGuard.create({ data: { jti: `${integrationId}:${jti}`, integrationId, expiresAt: new Date((exp + ASSERTION_CLOCK_SKEW_SECONDS) * 1000) } });
  } catch (e) {
    if ((e as { code?: string }).code === 'P2002') throw new AssertionError('REPLAYED', integrationId);
    throw e;
  }
}

export async function verifyUserAssertion(token: string, now: Date = new Date()): Promise<VerifiedUserAssertion> {
  const { client, payload, kid } = await verifyCommon(token, AssertionTyp.user, now);
  const parsed = UserAssertionClaims.safeParse(payload);
  if (!parsed.success) throw new AssertionError('BAD_CLAIMS', client.id);
  await consumeJti(client.id, parsed.data.jti, parsed.data.exp);
  return { client, claims: parsed.data, kid };
}

export async function verifyProvisionAssertion(token: string, now: Date = new Date()): Promise<VerifiedProvisionAssertion> {
  const { client, payload, kid } = await verifyCommon(token, AssertionTyp.provision, now);
  const parsed = ProvisionAssertionClaims.safeParse(payload);
  if (!parsed.success) throw new AssertionError('BAD_CLAIMS', client.id);
  await consumeJti(client.id, parsed.data.jti, parsed.data.exp);
  return { client, claims: parsed.data, kid };
}

export async function verifyServiceAssertion(token: string, now: Date = new Date()): Promise<VerifiedServiceAssertion> {
  const { client, payload, kid } = await verifyCommon(token, AssertionTyp.service, now);
  const parsed = ServiceAssertionClaims.safeParse(payload);
  if (!parsed.success) throw new AssertionError('BAD_CLAIMS', client.id);
  await consumeJti(client.id, parsed.data.jti, parsed.data.exp);
  return { client, claims: parsed.data, kid };
}

/**
 * UNVERIFIED `typ` of a token — used ONLY to route /token to the user or the service exchange. Every verifier re-checks `typ`
 * after the signature, so a forged value can at worst select the wrong verifier, which then rejects it.
 */
export function peekAssertionTyp(token: string): string | null {
  const decoded = jwt.decode(token);
  if (!decoded || typeof decoded !== 'object') return null;
  const typ = (decoded as Record<string, unknown>).typ;
  return typeof typ === 'string' ? typ : null;
}

/** `Authorization: Assertion <jwt>` → jwt, else null. */
export function assertionFromHeader(header: string | undefined): string | null {
  if (typeof header !== 'string' || !header.startsWith('Assertion ')) return null;
  const t = header.slice('Assertion '.length).trim();
  return t.length >= 20 && t.length <= 20_000 ? t : null;
}
