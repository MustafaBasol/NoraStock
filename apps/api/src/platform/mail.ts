/**
 * Mail provider abstraction. Business code never sends mail directly: it enqueues into the
 * durable `EmailOutbox` (see emailOutbox.ts); the worker renders (mailTemplates.ts) and hands a
 * `RenderedEmail` to the configured provider (smtp | memory | log, see mailProviders.ts).
 */
import { config } from '../config.js';
import { createMailProvider } from './mailProviders.js';

export type RenderedEmail = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
};

export type MailSendResult = { messageId?: string };

export interface MailProvider {
  readonly name: 'smtp' | 'memory' | 'log';
  send(message: RenderedEmail): Promise<MailSendResult>;
}

let provider: MailProvider | null = null;

/** Lazily built from config (throws on unusable config, e.g. log provider in production). */
export function getMailProvider(): MailProvider {
  provider ??= createMailProvider({
    provider: config.MAIL_PROVIDER,
    nodeEnv: config.NODE_ENV,
    smtp:
      config.MAIL_PROVIDER === 'smtp'
        ? {
            host: config.SMTP_HOST!,
            port: config.SMTP_PORT,
            secure: config.SMTP_SECURE === 'true',
            allowInsecure: config.SMTP_ALLOW_INSECURE === 'true',
            user: config.SMTP_USER,
            password: config.SMTP_PASSWORD,
          }
        : undefined,
  });
  return provider;
}

/** Test / bootstrap hook. `null` resets to the configured provider. */
export function setMailProvider(p: MailProvider | null): void {
  provider = p;
}
