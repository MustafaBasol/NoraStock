import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export type AccessTokenClaims = {
  sub: string;
  sid: string;
  typ: 'access';
  /** pwd = password login, fed = federated (integration) login */
  amr: 'pwd' | 'fed';
};

const ISSUER = 'norastock';
const AUDIENCE = 'norastock-api';

export function signAccessToken(claims: Omit<AccessTokenClaims, 'typ'>, ttlSeconds = config.ACCESS_TOKEN_TTL_SECONDS): string {
  return jwt.sign({ ...claims, typ: 'access' }, config.NORASTOCK_JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: ttlSeconds,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

export function verifyAccessToken(token: string): AccessTokenClaims | null {
  try {
    const payload = jwt.verify(token, config.NORASTOCK_JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: ISSUER,
      audience: AUDIENCE,
    }) as Partial<AccessTokenClaims>;
    if (payload.typ !== 'access' || typeof payload.sub !== 'string' || typeof payload.sid !== 'string') return null;
    return payload as AccessTokenClaims;
  } catch {
    return null;
  }
}
