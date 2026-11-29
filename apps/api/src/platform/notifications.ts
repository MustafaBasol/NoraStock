/** In-app notifications of the CURRENT user only (every query filters on userId). */
import { Router } from 'express';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { notFound } from '../http/errors.js';
import { getParam, queryString } from '../http/validate.js';
import { clampLimit, decodeCursor, encodeCursor } from './helpers.js';

const router = Router();

router.get('/notifications', async (req: AuthRequest, res) => {
  const userId = req.user!.id;
  const limit = clampLimit(req.query.limit, 30, 100);
  const unreadOnly = queryString(req.query.unread) === 'true';
  const cursor = decodeCursor(queryString(req.query.cursor));
  const where = {
    userId,
    ...(unreadOnly ? { readAt: null } : {}),
    ...(cursor?.id && cursor.createdAt
      ? { OR: [{ createdAt: { lt: new Date(cursor.createdAt) } }, { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } }] }
      : {}),
  };
  const [rows, unreadCount] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 }),
    prisma.notification.count({ where: { userId, readAt: null } }),
  ]);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  res.json({
    items: page,
    unreadCount,
    nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id, createdAt: last.createdAt.toISOString() }) : null,
  });
});

router.post('/notifications/read-all', async (req: AuthRequest, res) => {
  const r = await prisma.notification.updateMany({ where: { userId: req.user!.id, readAt: null }, data: { readAt: new Date() } });
  res.json({ updated: r.count });
});

router.post('/notifications/:id/read', async (req: AuthRequest, res) => {
  const id = getParam(req, 'id');
  const userId = req.user!.id;
  const existing = await prisma.notification.findFirst({ where: { id, userId }, select: { id: true } });
  if (!existing) throw notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
  await prisma.notification.updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } });
  res.status(204).end();
});

export default router;
