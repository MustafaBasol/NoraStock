import bcrypt from 'bcryptjs';

const ROUNDS = 12;

export function validatePasswordStrength(password: string): string[] {
  const errors: string[] = [];
  if (password.length < 10) errors.push('PASSWORD_TOO_SHORT');
  if (password.length > 200) errors.push('PASSWORD_TOO_LONG');
  if (!/[a-zA-ZğüşöçıİĞÜŞÖÇ]/.test(password)) errors.push('PASSWORD_NEEDS_LETTER');
  if (!/[0-9]/.test(password)) errors.push('PASSWORD_NEEDS_DIGIT');
  return errors;
}

export const hashPassword = (password: string) => bcrypt.hash(password, ROUNDS);
export const verifyPassword = (password: string, hash: string) => bcrypt.compare(password, hash);
