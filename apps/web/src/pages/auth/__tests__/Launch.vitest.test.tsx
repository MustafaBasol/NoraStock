import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen, waitFor } from '@testing-library/react';

const session = { adoptSession: vi.fn(), selectOrganization: vi.fn(), selectSite: vi.fn() };
vi.mock('../../../context/SessionContext', () => ({ useSession: () => session }));
const post = vi.fn();
vi.mock('../../../lib/api', () => ({ api: { post: (...a: unknown[]) => post(...a) }, setTenantSelection: vi.fn() }));

import Launch from '../Launch';
import { apiError, renderAt } from '../../../components/platform/__tests__/testUtils';

const tokens = { accessToken: 'tok', expiresIn: 900, user: { id: 'u1', email: 'a@b.c', name: 'A', locale: 'en', isPlatformAdmin: false, federated: true } };

describe('Launch', () => {
  beforeEach(() => {
    post.mockReset();
    session.adoptSession = vi.fn().mockResolvedValue(undefined);
    session.selectOrganization = vi.fn().mockResolvedValue(undefined);
    session.selectSite = vi.fn();
  });

  it('exchanges the code, selects org/site and navigates to returnPath', async () => {
    post.mockResolvedValue({ data: { ...tokens, organizationId: 'org1', siteId: 'site1', returnPath: '/inventory/items' } });
    renderAt(<Launch />, { path: '/launch?code=abc123', route: '/launch' });
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toBe('/inventory/items'));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/auth/launch', { code: 'abc123' });
    expect(session.adoptSession).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'tok' }));
    expect(session.selectOrganization).toHaveBeenCalledWith('org1');
    expect(session.selectSite).toHaveBeenCalledWith('site1');
  });

  it('refuses an unsafe returnPath and goes to /', async () => {
    post.mockResolvedValue({ data: { ...tokens, organizationId: 'org1', siteId: null, returnPath: '//evil.example/x' } });
    renderAt(<Launch />, { path: '/launch?code=abc', route: '/launch' });
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toBe('/'));
  });

  it('shows a friendly message when the code is expired', async () => {
    post.mockRejectedValue(apiError('LAUNCH_CODE_INVALID', 'expired', 400));
    renderAt(<Launch />, { path: '/launch?code=old', route: '/launch' });
    expect(await screen.findByRole('alert')).toHaveTextContent('expired or was already used');
    expect(session.adoptSession).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back to sign in' })).toHaveAttribute('href', '/login');
  });

  it('does not call the API without a code', async () => {
    renderAt(<Launch />, { path: '/launch', route: '/launch' });
    expect(await screen.findByRole('alert')).toHaveTextContent('missing its code');
    expect(post).not.toHaveBeenCalled();
  });
});
