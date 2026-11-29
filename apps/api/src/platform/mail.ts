/**
 * Outbound mail abstraction. NoraStock has NO mail provider configured yet:
 * the default transport only logs, and only outside production (the URL
 * contains a bearer secret). To enable real delivery, implement `MailTransport`
 * (SMTP / SES / Resend …) and call `setMailTransport()` during startup.
 */
import { config } from '../config.js';
import { logger } from '../logger.js';

export type MailMessage = {
  to: string;
  template: 'password_reset' | 'invitation';
  /** Secret-bearing action URL (reset / accept). */
  url: string;
  locale?: string;
  context?: Record<string, string>;
};

export interface MailTransport {
  send(message: MailMessage): Promise<void>;
}

class LogMailTransport implements MailTransport {
  async send(message: MailMessage): Promise<void> {
    if (config.NODE_ENV === 'production') {
      logger.warn({ template: message.template }, 'no mail transport configured; message not delivered');
      return;
    }
    logger.info({ template: message.template, to: message.to, url: message.url }, '[dev-mail] message (no transport configured)');
  }
}

let transport: MailTransport = new LogMailTransport();

export function setMailTransport(t: MailTransport | null): void {
  transport = t ?? new LogMailTransport();
}

/** Never throws: delivery problems must not change API behaviour (or leak existence). */
export async function sendMail(message: MailMessage): Promise<void> {
  try {
    await transport.send(message);
  } catch (err) {
    logger.error({ err: (err as Error).message, template: message.template }, 'mail delivery failed');
  }
}
