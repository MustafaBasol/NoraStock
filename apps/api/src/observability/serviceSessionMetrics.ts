/**
 * NORASTOCK-012 in-process counters of the SERVICE token exchange (per API process; Prometheus counter semantics: they reset on
 * restart and `rate()` handles that). Reuse rate = reused / (reused + created). Bounded labels only.
 */
export type ExchangeOutcome = 'session_created' | 'session_reused' | 'session_fallback';

const exchanges: Record<ExchangeOutcome, number> = { session_created: 0, session_reused: 0, session_fallback: 0 };
let serviceRequests = 0;

export function recordServiceExchange(outcome: ExchangeOutcome): void {
  exchanges[outcome] += 1;
}

/** One authenticated request made with a SERVICE session (the work a session/token amortizes). */
export function recordServiceRequest(): void {
  serviceRequests += 1;
}

export function renderServiceSessionCounters(): string[] {
  const lines = ['# TYPE norastock_service_token_exchanges_total counter'];
  for (const [outcome, n] of Object.entries(exchanges)) lines.push(`norastock_service_token_exchanges_total{outcome="${outcome}"} ${n}`);
  lines.push('# TYPE norastock_service_requests_total counter');
  lines.push(`norastock_service_requests_total ${serviceRequests}`);
  return lines;
}

/** Test hook. */
export function resetServiceSessionCounters(): void {
  exchanges.session_created = 0;
  exchanges.session_reused = 0;
  exchanges.session_fallback = 0;
  serviceRequests = 0;
}
