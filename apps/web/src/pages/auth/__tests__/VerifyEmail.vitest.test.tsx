import { describe, expect, it, vi, beforeEach } from 'vitest';
import { screen } from '@testing-library/react';

const post = vi.fn();
vi.mock('../../../lib/api', () => ({ api: { post: (...a: unknown[]) => post(...a) } }));

import VerifyEmail from '../VerifyEmail';
import { renderAt } from '../../../components/platform/__tests__/testUtils';

describe('VerifyEmail', () => {
  beforeEach(() => post.mockReset());

  it('confirms the token from the path exactly once and shows success', async () => {
    post.mockResolvedValue({ data: {} });
    renderAt(<VerifyEmail />, { path: '/verify-email/tok_abcdefghij', route: '/verify-email/:token' });
    expect(await screen.findByText(/e-mail address is verified/)).toBeInTheDocument();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/auth/email-verification/confirm', { token: 'tok_abcdefghij' });
  });
});
