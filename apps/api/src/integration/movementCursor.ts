/** Opaque movement-feed cursor: base64url JSON `[createdAt ISO, movementId]` (exclusive keyset position). Shared by the feed route and the recovery verification gate. */
export function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify([createdAt.toISOString(), id])).toString('base64url');
}
export function decodeCursor(c: string): { createdAt: Date; id: string } | null {
  try {
    const [iso, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as [string, string];
    const d = new Date(iso);
    if (Number.isNaN(d.getTime()) || typeof id !== 'string' || id.length === 0 || id.length > 100) return null;
    return { createdAt: d, id };
  } catch {
    return null;
  }
}
