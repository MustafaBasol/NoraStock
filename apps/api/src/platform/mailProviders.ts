/**
 * Mail provider implementations.
 *
 *  - `smtp`   nodemailer; TLS is REQUIRED (implicit TLS, or STARTTLS enforced) unless
 *             `allowInsecure` (local development only; config refuses it in production).
 *  - `memory` collects messages (tests).
 *  - `log`    development only: logs the message INCLUDING its secret-bearing action URL.
 *             Its constructor throws when NODE_ENV=production, so that code path cannot run there
 *             even if configuration validation were bypassed.
 */
import nodemailer from 'nodemailer';
import { logger } from '../logger.js';
import type { MailProvider, MailSendResult, RenderedEmail } from './mail.js';

export class MemoryMailProvider implements MailProvider {
  readonly name = 'memory' as const;
  readonly messages: RenderedEmail[] = [];
  /** Test hook: make the next N sends fail (provider outage). */
  failNext = 0;
  constructor(nodeEnv: string = process.env.NODE_ENV ?? '') {
    if (nodeEnv === 'production') throw new Error('The memory mail provider cannot be used in production');
  }
  async send(message: RenderedEmail): Promise<MailSendResult> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('simulated provider outage');
    }
    this.messages.push(message);
    return { messageId: `memory-${this.messages.length}` };
  }
  clear(): void {
    this.messages.length = 0;
    this.failNext = 0;
  }
}

export class LogMailProvider implements MailProvider {
  readonly name = 'log' as const;
  // NODE_ENV is read from BOTH the process and the caller so neither a config bypass nor a
  // wrong argument can construct this class in production.
  constructor(nodeEnv: string = process.env.NODE_ENV ?? '') {
    if (nodeEnv === 'production' || process.env.NODE_ENV === 'production') {
      throw new Error('The log mail provider cannot be used in production (it prints secret-bearing URLs)');
    }
  }
  async send(message: RenderedEmail): Promise<MailSendResult> {
    logger.info({ to: message.to, subject: message.subject, text: message.text }, '[dev-mail] message (log provider, development only)');
    return {};
  }
}

export type SmtpOptions = {
  host: string;
  port: number;
  /** true: implicit TLS. false: STARTTLS is required. */
  secure: boolean;
  /** Plaintext allowed (local dev, e.g. Mailpit / smtp-server in tests). */
  allowInsecure: boolean;
  user?: string;
  password?: string;
};

export class SmtpMailProvider implements MailProvider {
  readonly name = 'smtp' as const;
  private readonly transporter: nodemailer.Transporter;
  constructor(opts: SmtpOptions) {
    this.transporter = nodemailer.createTransport({
      host: opts.host,
      port: opts.port,
      secure: opts.secure,
      requireTLS: !opts.secure && !opts.allowInsecure,
      ignoreTLS: !opts.secure && opts.allowInsecure,
      auth: opts.user && opts.password ? { user: opts.user, pass: opts.password } : undefined,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
  }
  async send(message: RenderedEmail): Promise<MailSendResult> {
    const info = await this.transporter.sendMail({
      from: message.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      headers: { 'Auto-Submitted': 'auto-generated' },
    });
    return { messageId: typeof info.messageId === 'string' ? info.messageId : undefined };
  }
  close(): void {
    this.transporter.close();
  }
}

export function createMailProvider(opts: { provider: 'smtp' | 'memory' | 'log'; nodeEnv: string; smtp?: SmtpOptions }): MailProvider {
  if (opts.nodeEnv === 'production' && opts.provider !== 'smtp') {
    throw new Error('Only the smtp mail provider is allowed in production');
  }
  switch (opts.provider) {
    case 'smtp':
      if (!opts.smtp) throw new Error('SMTP options missing');
      if (opts.nodeEnv === 'production' && opts.smtp.allowInsecure) throw new Error('Insecure SMTP is not allowed in production');
      return new SmtpMailProvider(opts.smtp);
    case 'memory':
      return new MemoryMailProvider(opts.nodeEnv);
    case 'log':
      return new LogMailProvider(opts.nodeEnv);
  }
}
