/**
 * Durable e-mail outbox.
 *
 *  - `enqueueEmail(tx, …)` is called INSIDE the business transaction (invite created, reset
 *    requested, signup …): either both the business row and the message exist, or neither.
 *  - One message per business event: `dedupeKey` is unique (`invitation:<id>`,
 *    `password_reset:<tokenId>`, …); re-enqueueing the same event is a no-op.
 *  - `processEmailOutbox()` (worker loop, plus a best-effort kick after the request) claims due rows
 *    with FOR UPDATE SKIP LOCKED + a lease, renders at send time, sends via the configured provider and
 *    records SENT, or retries with exponential backoff, or marks DEAD after `maxAttempts` / expiry.
 *  - Secrets: the action URL carries a bearer token that is only stored hashed in the business
 *    table and so cannot be re-derived. It is stored in `urlEnc`, encrypted with
 *    NORASTOCK_SECRETS_KEY (AES-256-GCM), and nulled the moment the row becomes SENT or DEAD
 *    (or its token expired). Rows (incl. the recipient address) are deleted after MAIL_RETENTION_DAYS.
 *    The URL is never logged and never put in `lastError`.
 */
import { isRecoveryPending } from '../recovery/state.js';
import prisma from '../db.js';
import type { Tx } from '../db.js';
import { config } from '../config.js';
import { decryptSecret, encryptSecret } from '../lib/crypto.js';
import { logger } from '../logger.js';
import { getMailProvider, type MailProvider } from './mail.js';
import { renderEmail, type MailTemplate } from './mailTemplates.js';

const SECURITY_TEMPLATES: readonly MailTemplate[] = ['password_reset', 'email_verification', 'invitation'];
const HOUR = 3_600_000;
export const EMAIL_LEASE_MS = 5 * 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_CAP_MS = 3 * HOUR;

export function emailBackoffMs(attempts: number, random: () => number = Math.random): number {
  const exp = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(exp * (0.8 + 0.4 * random()));
}

export type EnqueueEmail = {
  dedupeKey: string;
  template: MailTemplate;
  to: string;
  locale?: string | null;
  /** Secret-bearing action URL; encrypted at rest. */
  url?: string | null;
  /** NON-secret template variables only. */
  context?: Record<string, string>;
  organizationId?: string | null;
  /** The message is not worth sending after this instant (the token it carries expired). */
  expiresAt: Date;
  now?: Date;
};

export type EnqueueResult = { queued: boolean; reason?: 'duplicate' | 'rate_limited' };

/**
 * true while `to` is still under the per-recipient security-mail budget. Callers that invalidate existing tokens when they issue a
 * new one MUST check this BEFORE touching the old tokens: a rate-limited (not enqueued) mail must neither burn the user's
 * still-valid token nor mint a new one (otherwise a third party can lock a victim out of reset / verification by spamming requests).
 */
export async function securityMailBudgetAvailable(tx: Tx, to: string, now: Date = new Date()): Promise<boolean> {
  const recent = await tx.emailOutbox.count({
    where: { toEmail: to.trim().toLowerCase(), template: { in: [...SECURITY_TEMPLATES] }, createdAt: { gt: new Date(now.getTime() - HOUR) } },
  });
  return recent < config.MAIL_RATE_PER_RECIPIENT_HOUR;
}

/** Thrown inside a business transaction to roll it back when its mail turned out rate-limited. */
export class MailRateLimitedError extends Error {
  constructor() {
    super('mail rate limited');
    this.name = 'MailRateLimitedError';
  }
}

/** Call inside the business transaction. Never throws for duplicates / rate limits. */
export async function enqueueEmail(tx: Tx, msg: EnqueueEmail): Promise<EnqueueResult> {
  const now = msg.now ?? new Date();
  const to = msg.to.trim().toLowerCase();
  if (SECURITY_TEMPLATES.includes(msg.template) && !(await securityMailBudgetAvailable(tx, to, now))) return { queued: false, reason: 'rate_limited' };
  const res = await tx.emailOutbox.createMany({
    data: [
      {
        dedupeKey: msg.dedupeKey,
        template: msg.template,
        toEmail: to,
        locale: msg.locale ?? 'en',
        context: msg.context ?? undefined,
        urlEnc: msg.url ? encryptSecret(msg.url) : null,
        organizationId: msg.organizationId ?? null,
        maxAttempts: config.MAIL_MAX_ATTEMPTS,
        nextAttemptAt: now,
        expiresAt: msg.expiresAt,
      },
    ],
    skipDuplicates: true,
  });
  return res.count === 1 ? { queued: true } : { queued: false, reason: 'duplicate' };
}

/** Cancel not-yet-sent messages of superseded / revoked business events (drops their encrypted URL). */
export async function cancelPendingEmails(tx: Tx, dedupeKeys: string[], reason: string): Promise<number> {
  if (dedupeKeys.length === 0) return 0;
  const r = await tx.emailOutbox.updateMany({ where: { dedupeKey: { in: dedupeKeys }, status: 'PENDING' }, data: { status: 'DEAD', urlEnc: null, lastError: reason } });
  return r.count;
}

export type ProcessResult = { claimed: number; sent: number; retried: number; dead: number };

async function claim(limit: number, now: Date) {
  return prisma.$transaction(async (tx) => {
    const ids = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "EmailOutbox"
      WHERE status = 'PENDING' AND "nextAttemptAt" <= ${now}
      ORDER BY "createdAt" ASC, id ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED`;
    if (ids.length === 0) return [];
    const list = ids.map((r) => r.id);
    await tx.emailOutbox.updateMany({ where: { id: { in: list } }, data: { nextAttemptAt: new Date(now.getTime() + EMAIL_LEASE_MS) } });
    return tx.emailOutbox.findMany({ where: { id: { in: list } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  });
}

/** Short, secret-free error description (no URLs, no addresses). */
export function sanitizeMailError(err: unknown): string {
  const e = err as { code?: unknown; responseCode?: unknown; message?: unknown; name?: unknown };
  const head = [e.code, e.responseCode].filter((v) => typeof v === 'string' || typeof v === 'number').join('/');
  const msg = typeof e.message === 'string' ? e.message : String(e.name ?? 'error');
  return `${head ? `${head}: ` : ''}${msg}`
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[^\s<>"']+@[^\s<>"']+/g, '[email]')
    .slice(0, 300);
}

export async function processEmailOutbox(opts: { limit?: number; now?: Date; provider?: MailProvider } = {}): Promise<ProcessResult> {
  // Restore fence: a restored database may hold rows that were already sent after the restore point; send nothing until the restore is verified.
  if (isRecoveryPending()) return { claimed: 0, sent: 0, retried: 0, dead: 0 };
  const now = opts.now ?? new Date();
  const provider = opts.provider ?? getMailProvider();
  const rows = await claim(opts.limit ?? 25, now);
  const result: ProcessResult = { claimed: rows.length, sent: 0, retried: 0, dead: 0 };
  for (const row of rows) {
    const dead = async (error: string) => {
      await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'DEAD', urlEnc: null, lastError: error, attempts: row.attempts + 1 } });
      result.dead += 1;
    };
    if (row.expiresAt <= now) {
      await dead('expired');
      continue;
    }
    let url: string | null = null;
    if (row.urlEnc) {
      try {
        url = decryptSecret(row.urlEnc);
      } catch {
        await dead('url_undecryptable');
        continue;
      }
    }
    try {
      const rendered = renderEmail({
        template: row.template as MailTemplate,
        locale: row.locale,
        url,
        context: (row.context ?? {}) as Record<string, string>,
      });
      const sent = await provider.send({ from: config.MAIL_FROM, to: row.toEmail, subject: rendered.subject, text: rendered.text, html: rendered.html });
      await prisma.emailOutbox.update({
        where: { id: row.id },
        data: { status: 'SENT', sentAt: new Date(), urlEnc: null, lastError: null, attempts: row.attempts + 1, providerMessageId: sent.messageId ?? null },
      });
      result.sent += 1;
    } catch (err) {
      const attempts = row.attempts + 1;
      const error = sanitizeMailError(err);
      if (attempts >= row.maxAttempts) {
        await prisma.emailOutbox.update({ where: { id: row.id }, data: { status: 'DEAD', urlEnc: null, lastError: error, attempts } });
        result.dead += 1;
        logger.error({ template: row.template, emailId: row.id, attempts }, 'e-mail moved to dead letter');
      } else {
        await prisma.emailOutbox.update({
          where: { id: row.id },
          data: { attempts, lastError: error, nextAttemptAt: new Date(now.getTime() + emailBackoffMs(attempts)) },
        });
        result.retried += 1;
        logger.warn({ template: row.template, emailId: row.id, attempts }, 'e-mail delivery failed; will retry');
      }
    }
  }
  return result;
}

/** Best-effort immediate delivery after the request committed (the worker is the safety net). */
export function kickEmailOutbox(): void {
  if (config.NODE_ENV === 'test') return;
  void processEmailOutbox({ limit: 10 }).catch((err) => logger.warn({ err: (err as Error).message }, 'e-mail kick failed'));
}

export type PurgeResult = { deleted: number; scrubbed: number };

/** Delete finished rows past retention (drops the recipient address) and scrub URLs of expired messages. */
export async function purgeEmailOutbox(now: Date = new Date()): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - config.MAIL_RETENTION_DAYS * 24 * HOUR);
  const scrubbed = await prisma.emailOutbox.updateMany({ where: { urlEnc: { not: null }, expiresAt: { lt: now } }, data: { urlEnc: null } });
  const deleted = await prisma.emailOutbox.deleteMany({ where: { status: { in: ['SENT', 'DEAD'] }, createdAt: { lt: cutoff } } });
  return { deleted: deleted.count, scrubbed: scrubbed.count };
}
