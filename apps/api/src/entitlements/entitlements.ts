import prisma from '../db.js';
import { FEATURE_KEYS, PLAN_FEATURES, type FeatureKey } from './plans.js';

export type FeatureMap = Record<FeatureKey, boolean>;

export async function resolveFeatures(organizationId: string): Promise<FeatureMap> {
  const [sub, rows] = await Promise.all([
    prisma.organizationSubscription.findUnique({ where: { organizationId } }),
    prisma.organizationEntitlement.findMany({ where: { organizationId } }),
  ]);
  const planDefaults = new Set<string>(PLAN_FEATURES[sub?.planCode ?? 'trial'] ?? []);
  const canceled = sub?.status === 'CANCELED';
  const out = {} as FeatureMap;
  for (const key of FEATURE_KEYS) out[key] = !canceled && planDefaults.has(key);
  for (const row of rows) {
    if ((FEATURE_KEYS as readonly string[]).includes(row.featureKey)) out[row.featureKey as FeatureKey] = row.enabled;
  }
  return out;
}

export async function hasFeature(organizationId: string, key: FeatureKey): Promise<boolean> {
  return (await resolveFeatures(organizationId))[key] === true;
}
