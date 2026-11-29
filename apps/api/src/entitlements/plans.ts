/**
 * Plan catalogue = DEFAULT feature sets only. It is configuration, not a
 * pricing policy: no prices, no payment provider. Per-organization
 * OrganizationEntitlement rows always override these defaults.
 */
export const FEATURE_KEYS = [
  'inventory',
  'inventory.pro',
  'procurement',
  'api.access',
  'integration.noramedi',
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export const PLAN_FEATURES: Readonly<Record<string, readonly FeatureKey[]>> = Object.freeze({
  trial: ['inventory', 'inventory.pro', 'procurement', 'api.access'],
  starter: ['inventory', 'procurement'],
  professional: ['inventory', 'inventory.pro', 'procurement', 'api.access'],
  enterprise: ['inventory', 'inventory.pro', 'procurement', 'api.access'],
  /** Organizations provisioned through the NoraMedi integration. */
  noramedi: ['inventory', 'procurement', 'integration.noramedi'],
});

export function isFeatureKey(v: unknown): v is FeatureKey {
  return typeof v === 'string' && (FEATURE_KEYS as readonly string[]).includes(v);
}
