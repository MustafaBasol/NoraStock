import { config } from '../../config.js';
import { badRequest } from '../../http/errors.js';
import { DEFAULT_EGRESS_POLICY, DnsResolutionError, EgressBlockedError, resolveVetted, systemResolver, validateWebhookUrlSyntax, type EgressPolicy, type Resolver } from './safeOutbound.js';

/**
 * Egress policy from validated configuration. It never sets `allowPrivateNetworks` (only the narrower, non-production `allowLoopbackOnly` E2E seam):
 * no environment variable can open private address space (the seam exists only as a code option for tests).
 */
export function egressPolicyFromConfig(): EgressPolicy {
  // Local E2E seam: loopback only, any port, never in production (config refuses it at startup as well).
  const loopbackE2e = config.NODE_ENV !== 'production' && config.OUTBOUND_WEBHOOK_ALLOW_LOOPBACK_FOR_LOCAL_E2E === 'true';
  return {
    ...DEFAULT_EGRESS_POLICY,
    allowHttp: config.NODE_ENV !== 'production' && config.OUTBOUND_WEBHOOK_ALLOW_HTTP === 'true',
    allowedPorts: loopbackE2e ? 'any' : config.OUTBOUND_WEBHOOK_ALLOWED_PORTS.split(',').map((x) => x.trim()).filter(Boolean).map(Number),
    ...(loopbackE2e ? { allowLoopbackOnly: true } : {}),
    connectTimeoutMs: config.OUTBOUND_WEBHOOK_CONNECT_TIMEOUT_MS,
    totalTimeoutMs: config.OUTBOUND_WEBHOOK_TIMEOUT_MS,
  };
}

/**
 * Registration-time check (platform admin). Syntax + literal IP always; DNS check when enabled:
 * a hostname that resolves to a non-public address is rejected, an unresolvable one is accepted
 * (it may not exist yet) — delivery re-validates every time and is authoritative.
 */
export async function assertWebhookUrlAllowed(
  raw: string,
  opts: { policy?: EgressPolicy; resolver?: Resolver; dnsCheck?: boolean } = {},
): Promise<void> {
  const policy = opts.policy ?? egressPolicyFromConfig();
  try {
    const v = validateWebhookUrlSyntax(raw, policy);
    if (opts.dnsCheck ?? config.OUTBOUND_WEBHOOK_REGISTRATION_DNS_CHECK === 'true') {
      await resolveVetted(v, policy, (h) => withTimeout((opts.resolver ?? systemResolver)(h), 3_000));
    }
  } catch (e) {
    if (e instanceof EgressBlockedError) {
      const invalid = e.code === 'url_invalid' || e.code === 'url_host_empty';
      throw badRequest(invalid ? 'WEBHOOK_URL_INVALID' : 'WEBHOOK_URL_BLOCKED', 'webhookUrl is not an acceptable destination', { reason: e.code, ...(e.detail ? { detail: e.detail } : {}) });
    }
    if (e instanceof DnsResolutionError) return; // unresolvable now; delivery-time check is authoritative
    throw e;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' })), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}
