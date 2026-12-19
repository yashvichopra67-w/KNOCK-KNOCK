import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import bcrypt from 'bcryptjs';
import {
  CONSUMER_PHONE_FORMAT_HINT,
  CONSUMER_PHONE_REGEX,
  ROOM_NUMBER_FORMAT_HINT,
  SECRET_LETTERS,
  extractIndian10DigitMobile,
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

export function isValidRoomNumber(raw: string): boolean {
  const normalized = raw.trim().toUpperCase();
  if (!/^[1-9]\d{2}[ABCD]$/.test(normalized)) {
    return false;
  }
  const num = parseInt(normalized.slice(0, 3), 10);
  return num >= 101 && num <= 930;
}

export function normalizeRoomNumber(raw: string): string {
  const normalized = raw.trim().toUpperCase();
  if (!normalized) {
    throw new EngineError('INVALID_INPUT', 'Room number is required.');
  }
  if (!isValidRoomNumber(normalized)) {
    throw new EngineError('INVALID_INPUT', ROOM_NUMBER_FORMAT_HINT);
  }
  return normalized;
}

export function normalizeRetailerApplicationRoom(raw: string): string {
  return normalizeRoomNumber(raw);
}

export function normalizeConsumerOrderPhone(raw: string): string {
  const tenDigits = extractIndian10DigitMobile(raw);
  if (!CONSUMER_PHONE_REGEX.test(tenDigits)) {
    throw new EngineError('INVALID_INPUT', CONSUMER_PHONE_FORMAT_HINT);
  }
  return tenDigits;
}

export function phonesMatch(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  const aDigits = a ? extractIndian10DigitMobile(a) : '';
  const bDigits = b ? extractIndian10DigitMobile(b) : '';
  return aDigits.length > 0 && aDigits === bDigits;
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

const DEV_PIN_KEY_SEED =
  'hosteldrop-dev-only-retailer-jwt-secret-change-in-prod';

function getAdminPinPreviewKey(): Buffer | null {
  const seed =
    process.env.RETAILER_JWT_SECRET?.trim() ||
    (process.env.NODE_ENV === 'production'
      ? process.env.ADMIN_ACCESS_KEY?.trim() || ''
      : DEV_PIN_KEY_SEED);
  if (!seed) {
    return null;
  }
  return createHash('sha256').update(`admin-pin-preview:${seed}`).digest();
}

export function encryptAdminPinPreview(pin: string): string | null {
  const cleanPin = pin.trim();
  if (!/^\d{4}$/.test(cleanPin)) {
    return null;
  }
  const key = getAdminPinPreviewKey();
  if (!key) {
    return null;
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(cleanPin, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `pinv1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptAdminPinPreview(
  encoded: string | null | undefined
): string | null {
  if (!encoded || typeof encoded !== 'string') {
    return null;
  }
  const parts = encoded.trim().split('.');
  if (parts.length !== 4 || parts[0] !== 'pinv1') {
    return null;
  }
  const key = getAdminPinPreviewKey();
  if (!key) {
    return null;
  }
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    return /^\d{4}$/.test(decrypted) ? decrypted : null;
  } catch {
    return null;
  }
}
