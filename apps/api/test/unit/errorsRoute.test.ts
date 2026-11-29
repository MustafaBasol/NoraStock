import { describe, expect, it } from 'vitest';
import { routeTemplateOf } from '../../src/http/errors.js';

describe('routeTemplateOf (L12: path tokens never reach the logs)', () => {
  it('returns the route template, not the concrete path', () => {
    expect(routeTemplateOf({ baseUrl: '/api/v1', route: { path: '/invitations/:token/accept' } } as never)).toBe('/api/v1/invitations/:token/accept');
  });
  it('returns a constant for unmatched requests', () => {
    expect(routeTemplateOf({ baseUrl: '/api/v1/invitations/SECRET', route: undefined } as never)).toBe('unmatched');
  });
});

describe('errorHandler logging (L12)', () => {
  it('logs the route template, never the concrete path carrying an invitation / reset token', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const { vi } = await import('vitest');
    const { logger } = await import('../../src/logger.js');
    const { errorHandler } = await import('../../src/http/errors.js');
    const spy = vi.spyOn(logger, 'error').mockImplementation(() => undefined as never);
    const app = express();
    const r = express.Router();
    r.post('/invitations/:token/accept', () => {
      throw new Error('boom');
    });
    app.use('/api/v1', r);
    app.use(errorHandler);
    const res = await request(app).post('/api/v1/invitations/SECRET-TOKEN-abc123/accept').send({});
    expect(res.status).toBe(500);
    const logged = JSON.stringify(spy.mock.calls);
    expect(logged).not.toContain('SECRET-TOKEN-abc123');
    expect(logged).toContain(':token');
    spy.mockRestore();
  });
});
