export type BootstrapInput = { email: string; name: string; password: string; organizationName: string | null; locale: string };

/** Pure parser (unit-tested): explicit env input only; never echoes the password in an error. */
export function parseBootstrapEnv(
  env: NodeJS.ProcessEnv,
  deps: { isReservedEmail: (e: string) => boolean; validatePasswordStrength: (p: string) => string[] },
): BootstrapInput {
  const email = (env.BOOTSTRAP_ADMIN_EMAIL ?? '').trim().toLowerCase();
  const password = env.BOOTSTRAP_ADMIN_PASSWORD ?? '';
  const name = (env.BOOTSTRAP_ADMIN_NAME ?? '').trim() || 'Platform Admin';
  const organizationName = (env.BOOTSTRAP_ORGANIZATION_NAME ?? '').trim() || null;
  const locale = (env.BOOTSTRAP_LOCALE ?? 'en').trim() || 'en';
  const errors: string[] = [];
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) errors.push('BOOTSTRAP_ADMIN_EMAIL must be a valid e-mail address');
  else if (deps.isReservedEmail(email)) errors.push('BOOTSTRAP_ADMIN_EMAIL uses a reserved domain');
  if (!password) errors.push('BOOTSTRAP_ADMIN_PASSWORD is required');
  else {
    const problems = deps.validatePasswordStrength(password);
    if (problems.length > 0) errors.push(`BOOTSTRAP_ADMIN_PASSWORD is too weak (${problems.join(', ')})`);
  }
  if (organizationName !== null && (organizationName.length < 2 || organizationName.length > 120)) errors.push('BOOTSTRAP_ORGANIZATION_NAME must be 2-120 characters');
  if (name.length > 120) errors.push('BOOTSTRAP_ADMIN_NAME must be at most 120 characters');
  if (errors.length > 0) throw new Error(`Invalid bootstrap input: ${errors.join('; ')}`);
  return { email, name, password, organizationName, locale };
}
