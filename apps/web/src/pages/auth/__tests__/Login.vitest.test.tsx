import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';

const session = { status: 'anonymous', login: vi.fn() };
vi.mock('../../../context/SessionContext', () => ({ useSession: () => session }));

import Login from '../Login';
import { apiError, renderAt } from '../../../components/platform/__tests__/testUtils';

const fill = () => {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: '  ada@example.com ' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
};

describe('Login', () => {
  beforeEach(() => { session.status = 'anonymous'; session.login = vi.fn(); });

  it('submits trimmed credentials and redirects to the safe next path', async () => {
    session.login.mockResolvedValue(undefined);
    renderAt(<Login />, { path: '/login?next=%2Fsettings%2Fmembers', route: '/login' });
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(session.login).toHaveBeenCalledWith('ada@example.com', 'correct horse battery'));
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toBe('/settings/members'));
  });

  it('ignores off-origin next values', async () => {
    session.login.mockResolvedValue(undefined);
    renderAt(<Login />, { path: '/login?next=%2F%2Fevil.example', route: '/login' });
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.getAllByTestId('location')[0]!.textContent).toBe('/'));
  });

  it('shows a localized message for a known error code and stays on the page', async () => {
    session.login.mockRejectedValue(apiError('INVALID_CREDENTIALS', 'Bad credentials', 401));
    renderAt(<Login />, { path: '/login', route: '/login' });
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Incorrect email or password.');
    expect(screen.getByLabelText('Email')).toBeInTheDocument();
  });

  it('falls back to the server text for unknown codes and a network message without a response', async () => {
    session.login.mockRejectedValueOnce(apiError('SOMETHING_NEW', 'Server says no'));
    renderAt(<Login />, { path: '/login', route: '/login' });
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Server says no');
    session.login.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Cannot reach the server'));
  });

  it('links to forgot-password and sign-up', () => {
    renderAt(<Login />, { path: '/login', route: '/login' });
    expect(screen.getByRole('link', { name: 'Forgot password?' })).toHaveAttribute('href', '/forgot-password');
    expect(screen.getByRole('link', { name: 'Create an account' })).toHaveAttribute('href', '/signup');
  });
});
