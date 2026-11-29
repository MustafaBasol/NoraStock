// NoraStock-local replacement for NoraMedi's tenancy/auditedRawSql.ts `runWithAuditedRawSql`. NoraStock has no raw-SQL tenant
// guard / registry (every raw statement pins "siteId" in its own WHERE), so the escape hatch is a pass-through that keeps the
// call-site shape (registryKey + justification) intact — the justification is still mandatory, as in NoraMedi.
export interface AuditedRawSqlScope {
  readonly registryKey: string;
  readonly justification: string;
}

export function runWithAuditedRawSql<T>(scope: AuditedRawSqlScope, fn: () => Promise<T>): Promise<T> {
  if (!scope.justification || scope.justification.trim().length === 0) {
    throw new Error('runWithAuditedRawSql requires a justification describing how the tenant predicate is enforced in this statement.');
  }
  // `async () => fn()` is load-bearing in NoraMedi (lazy PrismaPromise); kept so the statement is always subscribed here.
  return (async () => fn())();
}
