/**
 * Route conformance: every `api.<method>('<path>')` call in apps/web/src must have a matching route in the Express
 * app (createApp()). Calls are collected statically (template params normalised to `:p`), routes are enumerated from
 * the live router stack. Guards against the web UI calling endpoints that only existed in NoraMedi (or were renamed).
 *
 * Only literal / template-literal first arguments are checked; calls whose URL is a variable are invisible to a static
 * scan (the helpers in services/reportExportApi.ts that take a path are covered by their literal callers).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';

const here = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(here, '../../../web/src');
const API_PREFIX = '/api/v1';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
export type WebCall = { method: Method; path: string; file: string; raw: string };
export type RouteEntry = { method: Method | 'all'; pattern: RegExp; path: string };

// ── static collection of web calls ──────────────────────────────────────────
const CALL_RE = /\bapi\.(get|post|put|patch|delete)\(\s*(`[^`]*`|'[^'\n]*'|"[^"\n]*")/g;

export function normaliseWebPath(literal: string): string {
  const body = literal.slice(1, -1);
  // `${...}` may contain nested braces/parens; balance them.
  let out = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '$' && body[i + 1] === '{') {
      let depth = 1;
      i += 2;
      while (i < body.length && depth > 0) {
        if (body[i] === '{') depth++;
        else if (body[i] === '}') depth--;
        i++;
      }
      i--;
      out += ':p';
    } else {
      out += body[i];
    }
  }
  return out.split('?')[0]!;
}

export function collectWebCalls(file: string, source: string): WebCall[] {
  const calls: WebCall[] = [];
  for (const m of source.matchAll(CALL_RE)) {
    const path = normaliseWebPath(m[2]!);
    if (!path.startsWith('/')) continue; // not a URL path (e.g. a variable-like literal)
    calls.push({ method: m[1] as Method, path, file, raw: m[2]! });
  }
  return calls;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules') continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

function collectAllWebCalls(): WebCall[] {
  return walk(WEB_SRC).flatMap((f) => collectWebCalls(relative(WEB_SRC, f), readFileSync(f, 'utf8')));
}

// ── route table from createApp() ────────────────────────────────────────────
function patternFor(path: string): RegExp {
  const src = path
    .split('/')
    .map((seg) => (seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('/');
  return new RegExp(`^${src}/?$`);
}

/** Mount prefix of a router layer: probe its matcher with known prefixes (Express 5 keeps no path string). */
function mountPrefix(layer: any): string | null {
  if (layer.slash) return ''; // router.use(subRouter): no mount path
  const matcher = layer.matchers?.[0];
  if (typeof matcher !== 'function') return null;
  for (const probe of [`${API_PREFIX}/__probe__`, '/api/integration/v1/__probe__']) {
    const r = matcher(probe);
    if (r) return String(r.path === '/' ? '' : r.path);
  }
  return matcher('/__probe__') ? '' : null;
}

function enumerate(stack: any[], prefix: string, out: RouteEntry[]): void {
  for (const layer of stack) {
    if (layer.route) {
      const paths: unknown[] = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') continue;
        const methods = Object.keys(layer.route.methods ?? {}).filter((m) => layer.route.methods[m]);
        const full = `${prefix}${p}`.replace(/\/+$/, '') || '/';
        for (const method of methods) out.push({ method: method as RouteEntry['method'], path: full, pattern: patternFor(full) });
      }
    } else if (Array.isArray(layer.handle?.stack)) {
      const sub = mountPrefix(layer);
      if (sub === null) continue;
      enumerate(layer.handle.stack, `${prefix}${sub}`, out);
    }
  }
}

export function routeTable(): RouteEntry[] {
  const app = createApp() as any;
  const out: RouteEntry[] = [];
  enumerate((app.router ?? app._router).stack, '', out);
  return out;
}

export function findUnmatched(calls: WebCall[], routes: RouteEntry[]): WebCall[] {
  return calls.filter((c) => {
    const full = `${API_PREFIX}${c.path}`;
    return !routes.some((r) => (r.method === c.method || r.method === 'all') && r.pattern.test(full));
  });
}

const describeCall = (c: WebCall) => `${c.method.toUpperCase()} ${c.path}  (${c.file})`;

describe('web ↔ API route conformance', () => {
  const routes = routeTable();

  it('enumerates the live route table (sanity)', () => {
    expect(routes.length).toBeGreaterThan(100);
    expect(routes.some((r) => r.method === 'get' && r.path === `${API_PREFIX}/inventory`)).toBe(true);
    expect(routes.some((r) => r.method === 'patch' && r.pattern.test(`${API_PREFIX}/organizations/o1/sites/s1`))).toBe(true);
  });

  it('every api.<method>(path) call in apps/web/src has a matching backend route', () => {
    const calls = collectAllWebCalls();
    expect(calls.length).toBeGreaterThan(100);
    const unmatched = findUnmatched(calls, routes);
    expect(unmatched.map(describeCall)).toEqual([]);
  });

  it('fails for a call with no route (fixture, not part of the app)', () => {
    const fixture = [
      "api.get('/treatment-costing/profitability', { params })",
      'api.patch(`/sites/${draft.id}`, body)',
      "api.get('/inventory')",
      'api.post(`/inventory/kits/${kit.id}/consume`, data)',
    ].join('\n');
    const unmatched = findUnmatched(collectWebCalls('fixture.ts', fixture), routes);
    expect(unmatched.map((c) => `${c.method} ${c.path}`)).toEqual(['get /treatment-costing/profitability', 'patch /sites/:p']);
  });

  it('normalises template parameters and drops query strings', () => {
    const [c] = collectWebCalls('f.ts', 'api.get(`/inventory/${id}/transactions?x=${y}`)');
    expect(c).toMatchObject({ method: 'get', path: '/inventory/:p/transactions' });
  });
});
