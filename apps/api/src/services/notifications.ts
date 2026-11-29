/**
 * In-app notifications (replaces NoraMedi notificationService for inventory
 * events). Payloads must never contain patient/subject data.
 */
import type { Prisma } from '@prisma/client';
import prisma, { type Tx } from '../db.js';

export type NotificationInput = {
  organizationId: string;
  siteId?: string | null;
  userId: string;
  type: string; // e.g. inventory.low_stock, custody.assigned, custody.handover_pending
  title: string;
  body?: string | null;
  data?: Prisma.InputJsonValue;
};

export async function createNotification(input: NotificationInput, tx?: Tx): Promise<void> {
  const db = tx ?? prisma;
  await db.notification.create({
    data: {
      organizationId: input.organizationId,
      siteId: input.siteId ?? null,
      userId: input.userId,
      type: input.type,
      title: input.title,
      body: input.body ?? null,
      data: input.data,
    },
  });
}

/** Notify every ACTIVE member holding one of `roles` at `siteId` (org-wide roles included). */
export async function notifySiteRoles(
  input: Omit<NotificationInput, 'userId'> & { siteId: string; roles: ReadonlyArray<string> },
  tx?: Tx,
): Promise<number> {
  const db = tx ?? prisma;
  const memberships = await db.membership.findMany({
    where: { organizationId: input.organizationId, status: 'ACTIVE' },
    include: { siteAccess: { where: { siteId: input.siteId } } },
  });
  const userIds = new Set<string>();
  for (const m of memberships) {
    const orgWide = m.role === 'OWNER' || m.role === 'ORG_ADMIN' || m.allSites;
    const role = orgWide ? m.role : m.siteAccess[0]?.role;
    if (role && input.roles.includes(role)) userIds.add(m.userId);
  }
  for (const userId of userIds) await createNotification({ ...input, userId }, tx);
  return userIds.size;
}
