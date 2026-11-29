/** Only same-origin absolute paths are allowed as post-login redirects. */
export function safeNextPath(next: string | null | undefined, fallback = '/'): string {
  if (!next || !next.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return fallback;
  if (/^\/(login|signup|forgot-password|reset-password)(\/|\?|$)/.test(next)) return fallback;
  return next;
}
