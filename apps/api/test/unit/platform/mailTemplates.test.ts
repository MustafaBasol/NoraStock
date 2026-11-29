import { describe, expect, it } from 'vitest';
import { escapeHtml, MAIL_LOCALES, MAIL_TEMPLATES, renderEmail, resolveMailLocale, sanitizeOrganizationName } from '../../../src/platform/mailTemplates.js';

const URL_ = 'https://stock.example.com/invite/abc_DEF-123';
const CTX = { organizationName: 'Acme & Sons', integrationName: 'NoraMedi', role: 'WAREHOUSE_MANAGER' };

describe('mail templates', () => {
  for (const template of MAIL_TEMPLATES) {
    for (const locale of MAIL_LOCALES) {
      it(`${template} / ${locale}: subject, text and html carry the link and branding`, () => {
        const out = renderEmail({ template, locale, url: URL_, context: CTX });
        expect(out.locale).toBe(locale);
        expect(out.subject.length).toBeGreaterThan(5);
        expect(out.subject).not.toMatch(/[\r\n]/);
        expect(out.text).toContain(URL_);
        expect(out.html).toContain(`href="${URL_}"`);
        expect(out.html).toContain(`<html lang="${locale}">`);
        expect(out.text).toContain('Peaknova');
        expect(out.html).toContain('NoraStock');
      });
    }
  }

  it('locales differ (no accidental fallback to English)', () => {
    const subjects = MAIL_LOCALES.map((l) => renderEmail({ template: 'password_reset', locale: l, url: URL_ }).subject);
    expect(new Set(subjects).size).toBe(4);
  });

  it('resolves region tags and falls back to en', () => {
    expect(resolveMailLocale('tr-TR')).toBe('tr');
    expect(resolveMailLocale('DE_at')).toBe('de');
    expect(resolveMailLocale('ja')).toBe('en');
    expect(resolveMailLocale(null)).toBe('en');
  });

  it('escapes every interpolated value in HTML and keeps the subject on one line', () => {
    const evil = '<script>alert(1)</script>"\'&\r\nBcc: attacker@evil.test';
    for (const locale of MAIL_LOCALES) {
      const out = renderEmail({ template: 'invitation', locale, url: URL_, context: { organizationName: evil, role: 'OWNER' } });
      // The organization name is caller-controlled: markup characters never survive (M1), the template adds its own quotes.
      expect(out.html).not.toContain('<script>');
      expect(out.html).not.toContain('&lt;script&gt;');
      expect(out.html).toContain('&amp;'); // the remaining '&' of the name is escaped
      expect(out.subject).not.toMatch(/[\r\n]/);
      const sus = renderEmail({ template: 'integration_suspended', locale, context: { organizationName: evil, integrationName: evil } });
      expect(sus.html).not.toContain('<script>');
      expect(sus.html).toContain('&lt;script&gt;');
    }
  });

  it('escapes the URL in HTML and rejects non-http(s) URLs', () => {
    const out = renderEmail({ template: 'password_reset', locale: 'en', url: 'https://x.test/a?b=1&c="2"' });
    expect(out.html).toContain('b=1&amp;c=%222%22');
    const bad = renderEmail({ template: 'password_reset', locale: 'en', url: 'javascript:alert(1)' });
    expect(bad.html).not.toContain('javascript:');
    expect(bad.text).not.toContain('javascript:');
  });

  it('translates known roles', () => {
    expect(renderEmail({ template: 'invitation', locale: 'de', url: URL_, context: { organizationName: 'X', role: 'OWNER' } }).text).toContain('Inhaber');
    expect(renderEmail({ template: 'invitation', locale: 'tr', url: URL_, context: { organizationName: 'X', role: 'OWNER' } }).text).toContain('Sahip');
  });

  it('escapeHtml', () => {
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;');
  });
});

describe('sanitizeOrganizationName / invitation phishing hardening (M1)', () => {
  it('strips control, bidi and quote characters, URL-looking text and caps the length', () => {
    expect(sanitizeOrganizationName('Evil\u202eBank\u0000 \r\n"Support"')).toBe('Evil Bank Support');
    expect(sanitizeOrganizationName('Sign in at https://evil.test/login now')).not.toMatch(/[:/]/);
    expect(sanitizeOrganizationName('security@bank.test')).not.toContain('@');
    expect(sanitizeOrganizationName('evil.com login')).not.toMatch(/\w\.\w/);
    expect(sanitizeOrganizationName("Dr. O'Brien Klinik")).toBe("Dr. O'Brien Klinik");
    expect(sanitizeOrganizationName('A'.repeat(500)).length).toBe(60);
  });

  it('renders the organization name in quotes, never as a link, and flags it as unverified, in every locale', () => {
    for (const locale of MAIL_LOCALES) {
      const out = renderEmail({ template: 'invitation', locale, url: URL_, context: { organizationName: 'Bank Support https://evil.test/x', role: 'VIEWER' } });
      expect(out.subject).toMatch(/["«„]\s?Bank Support https evil\. test x\s?["»“]/);
      expect(out.text).toContain('Bank Support https evil. test x');
      // The only anchor in the mail is the action button.
      expect(out.html.match(/<a /g)?.length).toBe(1);
      expect(out.html).not.toContain('evil.test/x');
      expect(out.text.split('\n')[0]).toMatch(/["«„]/);
    }
  });
});
