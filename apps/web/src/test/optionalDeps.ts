import { createRequire } from 'node:module';

const req = createRequire(`${process.cwd()}/package.json`);
const has = (name: string) => { try { req.resolve(name); return true; } catch { return false; } };

/** `jsqr` (iOS QR fallback decoder) is a pending dependency request; suites that need the real decoder skip without it. */
export const hasJsqr = has('jsqr');
