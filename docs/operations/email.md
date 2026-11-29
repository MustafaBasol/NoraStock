# E-mail (transactional)

NoraStock sends four kinds of e-mail: **organization invitation**, **password reset**, **e-mail verification** and
**operational notices** (e.g. "integration suspended"). Templates exist in `tr`, `en`, `fr`, `de` (subject, plain
text and HTML; every interpolated value is HTML-escaped, subjects are single-line). Product name *NoraStock*,
company *Peaknova*. Code: `apps/api/src/platform/{mail,mailProviders,mailTemplates,emailOutbox}.ts`.

## Architecture

```
business transaction ──► EmailOutbox row (same tx) ──► worker loop / post-request kick
(invite, reset, signup)   dedupeKey, urlEnc, status         │ claim FOR UPDATE SKIP LOCKED + lease
                                                            ▼ render at send time → provider.send()
                                              SENT  |  retry (exp. backoff, jitter)  |  DEAD
```

* The outbox row is written in the **same transaction** as the business action, so a message exists iff the
  invitation/token exists. Idempotency: `dedupeKey` is unique (`invitation:<id>`, `password_reset:<tokenId>`,
  `email_verification:<tokenId>`); re-enqueueing a business event is a no-op.
* The worker (`src/worker.ts`, loop `email`, every `OUTBOX_POLL_MS`) and a best-effort kick after the HTTP request
  (not in tests) process due rows. Several workers are safe (`SKIP LOCKED` + 5 minute lease; a crashed worker's rows
  become due again).
* Retry: delay `30 s * 2^(attempt-1)` with ±20 % jitter, capped at 3 h; after `MAIL_MAX_ATTEMPTS` (default 8) the row is
  `DEAD` (dead letter, visible in the table; investigate `lastError`). A message whose token expired
  (`expiresAt`) is dead-lettered unsent. Superseded/revoked invitations and superseded reset/verification links
  cancel their pending message.
* The HTTP request never fails because of mail delivery; unknown-account responses are identical to known ones.

### Secret handling (design decision)

Reset/invitation/verification tokens are stored **only as sha256 hashes** in their business tables, so the link cannot be
re-derived at send time. The rendered link is therefore stored in `EmailOutbox.urlEnc`, **encrypted with
`encryptSecret` (AES-256-GCM, `NORASTOCK_SECRETS_KEY`)**, and:

* is set to `NULL` the moment the row becomes `SENT` or `DEAD` (and by the purge job once the message expired);
* is never logged and never copied into `lastError` (errors are sanitized: URLs and addresses are redacted);
* rows (including the recipient address) are **deleted after `MAIL_RETENTION_DAYS`** (default 14) by the worker's
  maintenance loop (`purgeEmailOutbox`).

Only non-secret template variables (organization name, role) are stored in plain JSON (`context`).

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `MAIL_PROVIDER` | dev: `log`, test: `memory`, **production: must be `smtp`** | `log`/`memory` are refused at startup in production; the log provider additionally throws in its constructor when `NODE_ENV=production`, so the code path that prints secret-bearing URLs cannot run there |
| `MAIL_FROM` | `NoraStock <no-reply@norastock.invalid>` | production refuses placeholder / `localhost` / `example.*` senders |
| `SMTP_HOST`, `SMTP_PORT` | – / `587` | |
| `SMTP_SECURE` | `false` | `true` = implicit TLS (port 465); `false` = **STARTTLS is required** (connection fails if the server does not offer it) |
| `SMTP_ALLOW_INSECURE` | `false` | local development only (Mailpit); **refused in production** |
| `SMTP_USER`, `SMTP_PASSWORD` | – | set together; the password is a secret (secret manager / orchestrator secret, never in the image or repo, never logged or echoed in config errors) |
| `MAIL_RATE_PER_RECIPIENT_HOUR` | `5` | max reset/verification/invitation mails per address per hour; excess is silently not queued |
| `MAIL_RATE_PER_IP_HOUR` | `20` | verification resend per client IP (password-reset requests keep their 10/h per IP limiter) |
| `MAIL_MAX_ATTEMPTS` | `8` | |
| `MAIL_RETENTION_DAYS` | `14` | sent/dead rows and recipient addresses are deleted afterwards |
| `REQUIRE_VERIFIED_EMAIL` | `false` | `true`: creating invitations requires the inviter's verified e-mail (native sessions) |

TLS: the connection uses Node's default trust store with `rejectUnauthorized: true` and TLS >= 1.2.

## Provider setup (SMTP)

Any transactional SMTP relay works (Amazon SES SMTP, Postmark, Mailgun, Brevo, Google Workspace relay …). Typical:

```
MAIL_PROVIDER=smtp
MAIL_FROM="NoraStock <no-reply@mail.your-domain.com>"
SMTP_HOST=smtp.provider.example
SMTP_PORT=587          # STARTTLS (or 465 + SMTP_SECURE=true)
SMTP_USER=...
SMTP_PASSWORD=...      # from the secret manager
```

Use a dedicated sending sub-domain and a provider API-style credential scoped to sending only. Rotate by updating the
secret and restarting api + worker (the provider is built at startup; a bad configuration stops the process).

### DNS (deliverability)

* **SPF**: `TXT mail.your-domain.com  "v=spf1 include:<provider-spf> -all"` (use the include the provider documents).
* **DKIM**: publish the provider's CNAME/TXT selector records; verify signing in the provider console.
* **DMARC**: start with `_dmarc.your-domain.com TXT "v=DMARC1; p=none; rua=mailto:dmarc@your-domain.com"`, review the
  aggregate reports, then move to `quarantine`/`reject`.
* Set a matching `MAIL_FROM` domain (alignment), reverse DNS / return-path per provider guidance, and monitor bounces
  and complaints in the provider (NoraStock does not process bounces yet — see follow-ups).

## Local development

* `MAIL_PROVIDER=log` prints the message **including its links** to the API log (never allowed in production).
* Or run a catcher: `docker compose up mailpit` (SMTP `mailpit:1025`, UI http://localhost:8025); the compose file sets
  `MAIL_PROVIDER=smtp`, `SMTP_ALLOW_INSECURE=true`. Tests never depend on it.
* Tests use the `memory` provider; `test/db/platform/emailSmtp.test.ts` runs the real nodemailer provider against an
  in-process `smtp-server` on `127.0.0.1:4325`.

## E-mail verification and token lifecycle

| Token | Storage | Lifetime | Single use | Invalidated by |
|---|---|---|---|---|
| Password reset | sha256 in `PasswordResetToken` | 1 h | yes (claimed atomically) | use, a newer request, **password change**, completed reset (all other open links) |
| Invitation | sha256 in `Invitation` | 7 d | yes | accept, revoke, a newer invitation for the same address |
| E-mail verification | sha256 in `EmailVerificationToken` | 24 h | yes | use, a newer request (resend) |

* Sign-up queues a verification mail (in the sign-up transaction). `POST /auth/email-verification/request`
  (authenticated) resends it: always `202`, no mail when already verified, limited per user and per IP (`429`
  `RATE_LIMITED`). `POST /auth/email-verification/confirm {token}` is public; invalid/expired/used → `400
  EMAIL_VERIFICATION_TOKEN_INVALID`. Web route: `/verify-email/:token`.
* `User.emailVerifiedAt` is also set by accepting an invitation (the invitee proved the mailbox) and by completing a
  password reset. `SessionUser.emailVerified` is exposed on session/`/auth/me`.
* **Which actions require a verified e-mail:** by default none (existing flows are unchanged). With
  `REQUIRE_VERIFIED_EMAIL=true`, creating invitations requires it (`403 EMAIL_NOT_VERIFIED`). FEDERATED/DELEGATED
  sessions are always treated as verified (asserted by the integrated product) and never receive verification mail;
  invitations are native-session only anyway.
* Enumeration: password-reset requests always return `202`; per-recipient suppression is silent. Sign-up still
  returns `409 EMAIL_TAKEN` (accepted, rate limited per IP; see the security review).

## Operations

* Backlog / failures: `SELECT status, count(*) FROM "EmailOutbox" GROUP BY 1;` and
  `SELECT id, template, attempts, "lastError" FROM "EmailOutbox" WHERE status='DEAD' ORDER BY "createdAt" DESC;`
  (never select `toEmail` in shared logs/tickets unnecessarily — it is personal data).
* Re-send a dead message: not supported by design for token mails (the user can request a new link); for operational
  notices insert a new row with a new `dedupeKey`.
* Troubleshooting: *nothing is sent* → is the worker running (`npm run start:worker`)? *startup refuses* → read the
  error: `MAIL_PROVIDER=smtp`, `SMTP_HOST`, `MAIL_FROM`. *`ECONNECTION`/`EAUTH`/`ESOCKET`* in `lastError` →
  network egress to the relay, credentials, or the relay not offering STARTTLS on that port. Mail in spam → SPF/DKIM/DMARC.
* Privacy: the outbox holds recipient addresses for at most the retention period; reduce `MAIL_RETENTION_DAYS` if your
  policy requires.

## Follow-ups (not implemented)

Bounce/complaint webhooks and a suppression list; an admin UI for dead letters; shared (DB/Redis) IP limiters when
the API scales beyond one process (current IP limiters are in-memory per process; the per-recipient limit is DB-backed);
operational templates are available (`integration_suspended`) but no producer enqueues them yet.
