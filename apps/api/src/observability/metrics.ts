/**
 * Minimal Prometheus text-format metrics (no extra dependency).
 * Labels are bounded (method, route template, status class) — never ids,
 * tenant names or any personal data.
 */
import type { Request, Response } from 'express';
import prisma from '../db.js';
import { config } from '../config.js';
import { safeEqual } from '../lib/crypto.js';
import { renderRetentionMetrics } from './retentionMetrics.js';

const counters = new Map<string, number>();
const durations = new Map<string, { sum: number; count: number }>();
const startedAt = Date.now();

export function recordRequest(method: string, route: string, status: number, ms: number): void {
  const statusClass = `${Math.floor(status / 100)}xx`;
  const key = `method="${method}",route="${route.replace(/"/g, '')}",status="${statusClass}"`;
  counters.set(key, (counters.get(key) ?? 0) + 1);
  const d = durations.get(key) ?? { sum: 0, count: 0 };
  d.sum += ms / 1000;
  d.count += 1;
  durations.set(key, d);
}

export async function metricsHandler(req: Request, res: Response): Promise<void> {
  if (config.METRICS_TOKEN) {
    const h = req.headers.authorization ?? '';
    if (!safeEqual(h, `Bearer ${config.METRICS_TOKEN}`)) {
      res.status(401).end();
      return;
    }
  }
  const lines: string[] = [];
  lines.push('# TYPE norastock_http_requests_total counter');
  for (const [k, v] of counters) lines.push(`norastock_http_requests_total{${k}} ${v}`);
  lines.push('# TYPE norastock_http_request_duration_seconds summary');
  for (const [k, d] of durations) {
    lines.push(`norastock_http_request_duration_seconds_sum{${k}} ${d.sum.toFixed(6)}`);
    lines.push(`norastock_http_request_duration_seconds_count{${k}} ${d.count}`);
  }
  lines.push('# TYPE norastock_process_uptime_seconds gauge');
  lines.push(`norastock_process_uptime_seconds ${Math.round((Date.now() - startedAt) / 1000)}`);
  try {
    const outbox = await prisma.outboxEvent.groupBy({ by: ['status'], _count: { _all: true } });
    lines.push('# TYPE norastock_outbox_events gauge');
    for (const row of outbox) lines.push(`norastock_outbox_events{status="${row.status}"} ${row._count._all}`);
    const activeReservations = await prisma.stockReservation.count({ where: { status: 'ACTIVE' } });
    lines.push('# TYPE norastock_active_reservations gauge');
    lines.push(`norastock_active_reservations ${activeReservations}`);
    lines.push('norastock_db_up 1');
  } catch {
    lines.push('norastock_db_up 0');
  }
  lines.push(...(await renderRetentionMetrics()));
  res.setHeader('Content-Type', 'text/plain; version=0.0.4');
  res.send(lines.join('\n') + '\n');
}
