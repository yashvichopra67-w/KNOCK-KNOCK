import { randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  RETAILER_ROOM_FORMAT_HINT,
  RETAILER_ROOM_REGEX,
  SECRET_LETTERS,
} from './constants';
import { EngineError } from './errors';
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

export function generateOtpCode(): string {
  return String(randomInt(100000, 1000000));
}

export function normalizeRoomNumber(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!normalized) {
    throw new EngineError('INVALID_INPUT', 'Room number is required.');
  }
  return normalized;
}

export function normalizeRetailerApplicationRoom(raw: string): string {
  const normalized = raw.trim().replace(/\s+/g, '').toUpperCase();
  if (!RETAILER_ROOM_REGEX.test(normalized)) {
    throw new EngineError('INVALID_INPUT', RETAILER_ROOM_FORMAT_HINT);
  }
  return normalized;
}

export function normalizePhoneNumber(raw: string): string {
  const cleaned = raw.replace(/[\s\-().]/g, '').trim();
  if (/^\d{10}$/.test(cleaned)) {
    return `+91${cleaned}`;
  }
  if (/^91\d{10}$/.test(cleaned)) {
    return `+${cleaned}`;
  }
  if (/^\+\d{10,15}$/.test(cleaned)) {
    return cleaned;
  }
  throw new EngineError(
    'INVALID_INPUT',
    'Enter a valid 10-digit mobile number (e.g. 9876543210).'
  );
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
