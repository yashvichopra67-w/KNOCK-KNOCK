import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { SECRET_LETTERS } from './constants';
import type { SecretLetter } from './types';

const BCRYPT_ROUNDS = 10;

export function generateId(prefix?: string): string {
  const id = randomUUID();
  return prefix ? `${prefix}_${id}` : id;
}

export function pickRandomSecretLetter(
  randomFn: () => number = Math.random
): SecretLetter {
  const idx = Math.floor(randomFn() * SECRET_LETTERS.length);
  const clamped = Math.max(0, Math.min(SECRET_LETTERS.length - 1, idx));
  return SECRET_LETTERS[clamped];
}

export function hashPin(pin: string, rounds: number = BCRYPT_ROUNDS): string {
  const salt = bcrypt.genSaltSync(rounds);
  return bcrypt.hashSync(pin, salt);
}

export function verifyPin(pin: string, storedHash: string): boolean {
  if (!pin || !storedHash) {
    return false;
  }
  if (!storedHash.startsWith('$2')) {
    return false;
  }
  return bcrypt.compareSync(pin, storedHash);
}
