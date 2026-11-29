// Compat path for ported code: NoraMedi `CanonicalRole` ≙ NoraStock `StockRole`.
export type { StockRole as CanonicalRole } from '../permissions/roles.js';
export * from '../permissions/roles.js';
