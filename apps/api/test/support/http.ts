import request from 'supertest';
import { createApp } from '../../src/app.js';

let app: ReturnType<typeof createApp> | null = null;
export function testApp() {
  app ??= createApp();
  return app;
}

/** Authenticated request helper: api(token).get('/api/v1/...').query({ siteId }) */
export function api(token?: string) {
  const a = request(testApp());
  const wrap = (m: 'get' | 'post' | 'put' | 'patch' | 'delete') => (url: string) => {
    const r = a[m](url);
    return token ? r.set('Authorization', `Bearer ${token}`) : r;
  };
  return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete') };
}
