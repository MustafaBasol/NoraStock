/**
 * E-mail templates: subject / plain text / HTML for tr, en, fr, de. Pure functions (no I/O),
 * unit-tested for every locale. Every interpolated value is escaped in HTML and stripped of
 * line breaks in the subject (header-injection hardening). Product: NoraStock, company: Peaknova.
 */
export const MAIL_LOCALES = ['tr', 'en', 'fr', 'de'] as const;
export type MailLocale = (typeof MAIL_LOCALES)[number];
export const MAIL_TEMPLATES = ['invitation', 'password_reset', 'email_verification', 'integration_suspended'] as const;
export type MailTemplate = (typeof MAIL_TEMPLATES)[number];

export type TemplateInput = {
  template: MailTemplate;
  locale?: string | null;
  /** Secret-bearing / action URL (http/https only). */
  url?: string | null;
  context?: Record<string, string> | null;
};
export type TemplateOutput = { subject: string; text: string; html: string; locale: MailLocale };

export const PRODUCT_NAME = 'NoraStock';
export const COMPANY_NAME = 'Peaknova';

export function resolveMailLocale(locale?: string | null): MailLocale {
  const base = (locale ?? '').toLowerCase().split(/[-_]/)[0];
  return (MAIL_LOCALES as readonly string[]).includes(base) ? (base as MailLocale) : 'en';
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * Caller-controlled organization name, made safe to embed in a security-adjacent mail: no control / format / bidi characters,
 * no quote characters (the templates add their own quotes), no `/ \\ @ :` (no URL- or address-looking text) and no domain-looking
 * dots (clients auto-link `evil.com`), capped at 60 characters. Never rendered as a link.
 */
export function sanitizeOrganizationName(raw: string): string {
  return raw
    .replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/["`“”„«»‹›<>/\\@:]+/g, ' ')
    .replace(/(\p{L}|\p{N})\.(?=\p{L})/gu, '$1. ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .trim();
}

const oneLine = (v: string) => v.replace(/[\r\n\u2028\u2029]+/g, ' ').trim().slice(0, 200);

function safeUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

const ROLE_LABELS: Record<string, Record<MailLocale, string>> = {
  OWNER: { tr: 'Sahip', en: 'Owner', fr: 'Propriétaire', de: 'Inhaber' },
  ORG_ADMIN: { tr: 'Organizasyon yöneticisi', en: 'Organization admin', fr: "Administrateur de l'organisation", de: 'Organisationsadministrator' },
  SITE_MANAGER: { tr: 'Şube yöneticisi', en: 'Site manager', fr: 'Responsable de site', de: 'Standortleiter' },
  WAREHOUSE_MANAGER: { tr: 'Depo yöneticisi', en: 'Warehouse manager', fr: "Responsable d'entrepôt", de: 'Lagerleiter' },
  WAREHOUSE_STAFF: { tr: 'Depo personeli', en: 'Warehouse staff', fr: "Personnel d'entrepôt", de: 'Lagermitarbeiter' },
  PRACTITIONER: { tr: 'Uygulayıcı', en: 'Practitioner', fr: 'Praticien', de: 'Behandler' },
  ASSISTANT: { tr: 'Asistan', en: 'Assistant', fr: 'Assistant', de: 'Assistent' },
  FRONT_DESK: { tr: 'Ön büro', en: 'Front desk', fr: 'Accueil', de: 'Empfang' },
  FINANCE: { tr: 'Finans', en: 'Finance', fr: 'Finance', de: 'Finanzen' },
  VIEWER: { tr: 'Görüntüleyici', en: 'Viewer', fr: 'Lecteur', de: 'Betrachter' },
};

type Copy = {
  subject: (v: Record<string, string>) => string;
  intro: (v: Record<string, string>) => string;
  action?: string;
  outro: string;
};

const COPY: Record<MailTemplate, Record<MailLocale, Copy>> = {
  invitation: {
    tr: {
      subject: (v) => `"${v.organizationName}" organizasyonuna davet edildiniz`,
      intro: (v) => `"${v.organizationName}" organizasyonu sizi ${PRODUCT_NAME} üzerinde "${v.role}" rolüyle davet etti. Organizasyon adını davet eden kişi girmiştir; ${PRODUCT_NAME} tarafından doğrulanmamıştır.`,
      action: 'Daveti kabul et',
      outro: 'Bu davet 7 gün geçerlidir. Beklemiyorsanız bu e-postayı yok sayabilirsiniz.',
    },
    en: {
      subject: (v) => `You have been invited to "${v.organizationName}"`,
      intro: (v) => `The organization "${v.organizationName}" has invited you to ${PRODUCT_NAME} with the role "${v.role}". The organization name was typed by the person who invited you and is not verified by ${PRODUCT_NAME}.`,
      action: 'Accept the invitation',
      outro: 'This invitation is valid for 7 days. If you did not expect it, you can ignore this e-mail.',
    },
    fr: {
      subject: (v) => `Vous êtes invité(e) à rejoindre « ${v.organizationName} »`,
      intro: (v) => `L'organisation « ${v.organizationName} » vous invite sur ${PRODUCT_NAME} avec le rôle « ${v.role} ». Le nom de l'organisation a été saisi par la personne qui vous invite et n'est pas vérifié par ${PRODUCT_NAME}.`,
      action: "Accepter l'invitation",
      outro: "Cette invitation est valable 7 jours. Si vous ne l'attendiez pas, ignorez simplement cet e-mail.",
    },
    de: {
      subject: (v) => `Einladung zu „${v.organizationName}“`,
      intro: (v) => `Die Organisation „${v.organizationName}“ hat Sie als „${v.role}“ zu ${PRODUCT_NAME} eingeladen. Der Organisationsname wurde von der einladenden Person eingegeben und von ${PRODUCT_NAME} nicht geprüft.`,
      action: 'Einladung annehmen',
      outro: 'Diese Einladung ist 7 Tage gültig. Falls Sie sie nicht erwartet haben, ignorieren Sie diese E-Mail.',
    },
  },
  password_reset: {
    tr: {
      subject: () => `${PRODUCT_NAME} şifre sıfırlama`,
      intro: () => `${PRODUCT_NAME} hesabınız için şifre sıfırlama talebi aldık.`,
      action: 'Şifreyi sıfırla',
      outro: 'Bağlantı 1 saat geçerlidir ve yalnızca bir kez kullanılabilir. Talebi siz yapmadıysanız bu e-postayı yok sayın; şifreniz değişmez.',
    },
    en: {
      subject: () => `Reset your ${PRODUCT_NAME} password`,
      intro: () => `We received a request to reset the password of your ${PRODUCT_NAME} account.`,
      action: 'Reset password',
      outro: 'The link is valid for 1 hour and can be used once. If you did not request this, ignore this e-mail; your password stays unchanged.',
    },
    fr: {
      subject: () => `Réinitialisation de votre mot de passe ${PRODUCT_NAME}`,
      intro: () => `Nous avons reçu une demande de réinitialisation du mot de passe de votre compte ${PRODUCT_NAME}.`,
      action: 'Réinitialiser le mot de passe',
      outro: "Le lien est valable 1 heure et n'est utilisable qu'une fois. Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail ; votre mot de passe reste inchangé.",
    },
    de: {
      subject: () => `${PRODUCT_NAME}-Passwort zurücksetzen`,
      intro: () => `Wir haben eine Anfrage zum Zurücksetzen des Passworts Ihres ${PRODUCT_NAME}-Kontos erhalten.`,
      action: 'Passwort zurücksetzen',
      outro: 'Der Link ist 1 Stunde gültig und nur einmal verwendbar. Wenn Sie dies nicht angefordert haben, ignorieren Sie diese E-Mail; Ihr Passwort bleibt unverändert.',
    },
  },
  email_verification: {
    tr: {
      subject: () => `${PRODUCT_NAME} e-posta adresinizi doğrulayın`,
      intro: () => `${PRODUCT_NAME} hesabınızın e-posta adresini doğrulamak için aşağıdaki bağlantıyı kullanın.`,
      action: 'E-postayı doğrula',
      outro: 'Bağlantı 24 saat geçerlidir ve yalnızca bir kez kullanılabilir. Hesabı siz açmadıysanız bu e-postayı yok sayın.',
    },
    en: {
      subject: () => `Verify your ${PRODUCT_NAME} e-mail address`,
      intro: () => `Use the link below to verify the e-mail address of your ${PRODUCT_NAME} account.`,
      action: 'Verify e-mail',
      outro: 'The link is valid for 24 hours and can be used once. If you did not create this account, ignore this e-mail.',
    },
    fr: {
      subject: () => `Confirmez votre adresse e-mail ${PRODUCT_NAME}`,
      intro: () => `Utilisez le lien ci-dessous pour confirmer l'adresse e-mail de votre compte ${PRODUCT_NAME}.`,
      action: "Confirmer l'e-mail",
      outro: "Le lien est valable 24 heures et n'est utilisable qu'une fois. Si vous n'avez pas créé ce compte, ignorez cet e-mail.",
    },
    de: {
      subject: () => `${PRODUCT_NAME}: E-Mail-Adresse bestätigen`,
      intro: () => `Bestätigen Sie mit dem folgenden Link die E-Mail-Adresse Ihres ${PRODUCT_NAME}-Kontos.`,
      action: 'E-Mail bestätigen',
      outro: 'Der Link ist 24 Stunden gültig und nur einmal verwendbar. Wenn Sie dieses Konto nicht erstellt haben, ignorieren Sie diese E-Mail.',
    },
  },
  integration_suspended: {
    tr: {
      subject: (v) => `${PRODUCT_NAME}: "${v.integrationName}" entegrasyonu askıya alındı`,
      intro: (v) => `${v.organizationName} organizasyonundaki "${v.integrationName}" entegrasyonu askıya alındı. Webhook teslimatı ve oturum açma durdurulmuştur.`,
      action: 'Entegrasyon ayarlarını aç',
      outro: 'Bunu beklemiyorsanız lütfen organizasyon yöneticisiyle iletişime geçin.',
    },
    en: {
      subject: (v) => `${PRODUCT_NAME}: integration "${v.integrationName}" was suspended`,
      intro: (v) => `The integration "${v.integrationName}" of ${v.organizationName} has been suspended. Webhook delivery and sign-in through it are stopped.`,
      action: 'Open integration settings',
      outro: 'If you did not expect this, contact your organization administrator.',
    },
    fr: {
      subject: (v) => `${PRODUCT_NAME} : l'intégration « ${v.integrationName} » a été suspendue`,
      intro: (v) => `L'intégration « ${v.integrationName} » de ${v.organizationName} a été suspendue. L'envoi des webhooks et la connexion via celle-ci sont arrêtés.`,
      action: "Ouvrir les paramètres d'intégration",
      outro: "Si vous ne vous y attendiez pas, contactez l'administrateur de votre organisation.",
    },
    de: {
      subject: (v) => `${PRODUCT_NAME}: Integration „${v.integrationName}“ wurde gesperrt`,
      intro: (v) => `Die Integration „${v.integrationName}“ von ${v.organizationName} wurde gesperrt. Webhook-Zustellung und Anmeldung darüber sind gestoppt.`,
      action: 'Integrationseinstellungen öffnen',
      outro: 'Falls Sie damit nicht gerechnet haben, wenden Sie sich an Ihren Organisationsadministrator.',
    },
  },
};

const FOOTER: Record<MailLocale, string> = {
  tr: `${PRODUCT_NAME} — ${COMPANY_NAME}. Bu otomatik bir iletidir, lütfen yanıtlamayın.`,
  en: `${PRODUCT_NAME} by ${COMPANY_NAME}. This is an automated message, please do not reply.`,
  fr: `${PRODUCT_NAME} par ${COMPANY_NAME}. Message automatique, merci de ne pas répondre.`,
  de: `${PRODUCT_NAME} von ${COMPANY_NAME}. Dies ist eine automatische Nachricht, bitte nicht antworten.`,
};
const LINK_FALLBACK: Record<MailLocale, string> = {
  tr: 'Düğme çalışmazsa bu adresi tarayıcınıza yapıştırın:',
  en: 'If the button does not work, paste this address into your browser:',
  fr: "Si le bouton ne fonctionne pas, copiez cette adresse dans votre navigateur :",
  de: 'Funktioniert der Button nicht, kopieren Sie diese Adresse in Ihren Browser:',
};

export function renderEmail(input: TemplateInput): TemplateOutput {
  const locale = resolveMailLocale(input.locale);
  const copy = COPY[input.template][locale];
  const ctx = input.context ?? {};
  const roleLabel = ctx.role ? (ROLE_LABELS[ctx.role]?.[locale] ?? ctx.role) : '';
  // Raw (unescaped) single-line values; escaped once at HTML emission.
  const vars: Record<string, string> = {
    organizationName: sanitizeOrganizationName(ctx.organizationName ?? ''),
    integrationName: oneLine(ctx.integrationName ?? ''),
    role: oneLine(roleLabel),
  };
  const url = safeUrl(input.url);
  const subject = oneLine(copy.subject(vars));
  const intro = copy.intro(vars);
  const text = [
    intro,
    '',
    ...(url && copy.action ? [`${copy.action}: ${url}`, ''] : []),
    copy.outro,
    '',
    '--',
    FOOTER[locale],
  ].join('\n');
  const html = `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2430">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:28px">
<tr><td style="font-size:18px;font-weight:bold;padding-bottom:16px">${PRODUCT_NAME}</td></tr>
<tr><td style="font-size:15px;line-height:1.5;padding-bottom:20px">${escapeHtml(intro)}</td></tr>
${
  url && copy.action
    ? `<tr><td style="padding-bottom:20px"><a href="${escapeHtml(url)}" style="display:inline-block;background:#2457d6;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:6px;font-size:15px">${escapeHtml(copy.action)}</a></td></tr>
<tr><td style="font-size:12px;color:#5b6270;padding-bottom:20px;word-break:break-all">${escapeHtml(LINK_FALLBACK[locale])}<br>${escapeHtml(url)}</td></tr>`
    : ''
}
<tr><td style="font-size:13px;line-height:1.5;color:#5b6270;padding-bottom:20px">${escapeHtml(copy.outro)}</td></tr>
<tr><td style="font-size:12px;color:#8a909c;border-top:1px solid #e3e5ea;padding-top:14px">${escapeHtml(FOOTER[locale])}</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html, locale };
}
