/**
 * End-to-end delivery through the REAL nodemailer SMTP provider into a local `smtp-server`
 * (127.0.0.1:4325): outbox row -> render -> SmtpMailProvider -> SMTP -> received message.
 * No external network, no real mail.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SMTPServer } from 'smtp-server';
import { resetDatabase, prisma } from '../../support/db.js';
import { enqueueEmail, processEmailOutbox } from '../../../src/platform/emailOutbox.js';
import { SmtpMailProvider } from '../../../src/platform/mailProviders.js';
import { config } from '../../../src/config.js';

const PORT = 4325;
type Received = { from: string; to: string[]; raw: string; user?: string };
const received: Received[] = [];
let server: SMTPServer;
let allowAuth = true;

/** Decode quoted-printable (nodemailer wraps long lines) for substring assertions. */
function qpDecode(s: string): string {
  return s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
}

beforeAll(async () => {
  server = new SMTPServer({
    authOptional: false,
    allowInsecureAuth: true,
    disabledCommands: ['STARTTLS'],
    onAuth(auth, _session, cb) {
      if (allowAuth && auth.username === 'mailer' && auth.password === 'smtp-secret') cb(null, { user: auth.username });
      else cb(new Error('Invalid login'));
    },
    onData(stream, session, cb) {
      const chunks: Buffer[] = [];
      stream.on('data', (c: Buffer) => chunks.push(c));
      stream.on('end', () => {
        received.push({
          from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
          to: session.envelope.rcptTo.map((r) => r.address),
          raw: Buffer.concat(chunks).toString('utf8'),
          user: (session.user as string | undefined) ?? undefined,
        });
        cb();
      });
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(PORT, '127.0.0.1', resolve);
  });
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});
beforeEach(async () => {
  await resetDatabase();
  received.length = 0;
  allowAuth = true;
});

const enqueue = () =>
  prisma.$transaction((tx) =>
    enqueueEmail(tx, {
      dedupeKey: `smtp:${Math.random()}`,
      template: 'invitation',
      to: 'invitee@example.test',
      locale: 'fr',
      url: 'https://stock.example.com/invite/TOKEN_abc-123_very_long_token_value_0123456789abcdef0123456789',
      context: { organizationName: 'Clinique <Soleil>', role: 'WAREHOUSE_MANAGER' },
      expiresAt: new Date(Date.now() + 3_600_000),
    }),
  );

describe('SMTP provider (nodemailer) against a local SMTP server', () => {
  it('delivers an outbox message end to end, authenticated, with localized text + html parts', async () => {
    await enqueue();
    const provider = new SmtpMailProvider({ host: '127.0.0.1', port: PORT, secure: false, allowInsecure: true, user: 'mailer', password: 'smtp-secret' });
    const r = await processEmailOutbox({ provider });
    provider.close();
    expect(r).toMatchObject({ sent: 1, dead: 0 });
    expect(received).toHaveLength(1);
    const m = received[0]!;
    expect(m.to).toEqual(['invitee@example.test']);
    expect(m.from).toBe('no-reply@norastock.invalid');
    expect(m.user).toBe('mailer');
    const body = qpDecode(m.raw);
    expect(body).toMatch(/Subject: .*invit/i);
    expect(body).toContain('Content-Type: text/plain');
    expect(body).toContain('Content-Type: text/html');
    expect(body).toContain('Auto-Submitted: auto-generated');
    expect(body).toContain('https://stock.example.com/invite/TOKEN_abc-123_very_long_token_value_0123456789abcdef0123456789');
    expect(body).toContain('Clinique Soleil'); // markup characters of the caller-controlled organization name are stripped (review 2, M1)
    expect(body).toContain('Responsable d');
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row).toMatchObject({ status: 'SENT', urlEnc: null });
    expect(row.providerMessageId).toMatch(/^<.+>$/);
  });

  it('wrong SMTP credentials fail the attempt without leaking them; the row is retried', async () => {
    await enqueue();
    const provider = new SmtpMailProvider({ host: '127.0.0.1', port: PORT, secure: false, allowInsecure: true, user: 'mailer', password: 'WRONG-pass' });
    const r = await processEmailOutbox({ provider });
    provider.close();
    expect(r).toMatchObject({ sent: 0, retried: 1 });
    expect(received).toHaveLength(0);
    const row = await prisma.emailOutbox.findFirstOrThrow();
    expect(row.status).toBe('PENDING');
    expect(row.lastError).not.toContain('WRONG-pass');
    expect(row.lastError).not.toContain('smtp-secret');
  });

  it('TLS is required by default: a server without STARTTLS is refused, nothing is sent in plaintext', async () => {
    await enqueue();
    const provider = new SmtpMailProvider({ host: '127.0.0.1', port: PORT, secure: false, allowInsecure: false, user: 'mailer', password: 'smtp-secret' });
    const r = await processEmailOutbox({ provider });
    provider.close();
    expect(r).toMatchObject({ sent: 0, retried: 1 });
    expect(received).toHaveLength(0);
  });

  it('the configured From address is used', () => {
    expect(config.MAIL_FROM).toContain('@');
  });
});
