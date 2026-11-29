import type { z } from 'zod';

/** Parse with a zod schema; ZodError is mapped to 400 by errorHandler. */
export function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  return schema.parse(value);
}

export function getParam(req: { params: Record<string, string | string[] | undefined> }, key: string): string {
  const v = req.params[key];
  return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
}

export function queryString(value: unknown): string | undefined {
  if (Array.isArray(value)) return queryString(value[0]);
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
