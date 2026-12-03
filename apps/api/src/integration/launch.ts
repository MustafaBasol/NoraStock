/** One-time launch codes: server-to-server launch → browser session without tokens in URLs. */
import { randomBytes } from 'node:crypto';
import prisma from '../db.js';
import { config } from '../config.js';
import { sha256 } from '../lib/crypto.js';
import type { FederatedResolution } from './federation.js';
import { isSiteSuspendedForIntegration, isSubjectDisabled } from './remoteState.js';

export const LAUNCH_CODE_TTL_SECONDS = 60;

export async function createLaunchCode(r: FederatedResolution, returnPath?: string): Promise<{ launchUrl: string; expiresIn: number }> {
  const code = randomBytes(32).toString('base64url');
  await prisma.launchCode.create({
    data: {
      codeHash: sha256(code),
      integrationId: r.client.id,
      userId: r.userId,
      organizationId: r.organizationId,
      siteId: r.siteId,
      returnPath: returnPath ?? null,
      expiresAt: new Date(Date.now() + LAUNCH_CODE_TTL_SECONDS * 1000),
    },
  });
  return { launchUrl: `${config.PUBLIC_BASE_URL.replace(/\/+$/, '')}/launch?code=${encodeURIComponent(code)}`, expiresIn: LAUNCH_CODE_TTL_SECONDS };
}

/** Atomic single-use redemption (used by POST /auth/launch). Null for unknown, used or expired codes. */
export async function redeemLaunchCode(
  code: string,
): Promise<{ userId: string; organizationId: string; siteId: string | null; integrationId: string; returnPath: string | null } | null> {
  if (typeof code !== 'string' || code.length < 16 || code.length > 200) return null;
  const codeHash = sha256(code);
  const now = new Date();
  const claimed = await prisma.launchCode.updateMany({ where: { codeHash, usedAt: null, expiresAt: { gt: now } }, data: { usedAt: now } });
  if (claimed.count !== 1) return null;
  const row = await prisma.launchCode.findUnique({ where: { codeHash } });
  if (!row) return null;
  // Suspended link / disabled integration after issuance → refuse.
  const [client, tenant] = await Promise.all([
    prisma.integrationClient.findUnique({ where: { id: row.integrationId } }),
    prisma.integrationTenantLink.findFirst({ where: { integrationId: row.integrationId, organizationId: row.organizationId } }),
  ]);
  if (!client || client.status !== 'ACTIVE' || !tenant || tenant.status !== 'ACTIVE') return null;
  // NoraMedi-managed state (contract 1.4.0): a code issued before the subject was disabled is dead; a site suspended since issuance is not preselected.
  if (await isSubjectDisabled(row.integrationId, row.userId)) return null;
  const siteId = row.siteId && !(await isSiteSuspendedForIntegration(row.integrationId, row.siteId)) ? row.siteId : null;
  return { userId: row.userId, organizationId: row.organizationId, siteId, integrationId: row.integrationId, returnPath: row.returnPath };
}
