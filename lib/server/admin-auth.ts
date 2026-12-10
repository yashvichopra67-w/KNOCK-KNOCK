import { createHmac, timingSafeEqual } from 'crypto';
import { cookies } from 'next/headers';
import type { NextRequest } from 'next/server';

export const ADMIN_COOKIE_NAME = 'hosteldrop_admin_session';
const SESSION_PAYLOAD = 'hosteldrop-admin-session-v1';

export function isAdminKeyConfigured(): boolean {
  return Boolean(process.env.ADMIN_ACCESS_KEY && process.env.ADMIN_ACCESS_KEY.trim().length > 0);
}

function getConfiguredKey(): string | null {
  const raw = process.env.ADMIN_ACCESS_KEY?.trim();
  if (!raw || raw.length === 0) return null;
  return raw;
}

export function computeAdminSessionToken(key: string): string {
  return createHmac('sha256', key.trim()).update(SESSION_PAYLOAD).digest('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function verifyAdminAccessKey(candidate: string): boolean {
  const expected = getConfiguredKey();
  if (!expected) return false;
  return safeEqualStrings(candidate.trim(), expected);
}

export function verifyAdminSessionToken(token: string | undefined): boolean {
  if (!token) return false;
  const expectedKey = getConfiguredKey();
  if (!expectedKey) return false;
  const expectedToken = computeAdminSessionToken(expectedKey);
  return safeEqualStrings(token, expectedToken);
}

export async function isAdminCookieAuthenticated(): Promise<boolean> {
  if (!isAdminKeyConfigured()) return false;
  const cookieStore = await cookies();
  const token = cookieStore.get(ADMIN_COOKIE_NAME)?.value;
  return verifyAdminSessionToken(token);
}

export function isAdminRequestAuthorized(req: NextRequest): {
  configured: boolean;
  authorized: boolean;
} {
  if (!isAdminKeyConfigured()) {
    return { configured: false, authorized: false };
  }
  const cookieToken = req.cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (verifyAdminSessionToken(cookieToken)) {
    return { configured: true, authorized: true };
  }
  const headerKey = req.headers.get('x-admin-key');
  if (headerKey && verifyAdminAccessKey(headerKey)) {
    return { configured: true, authorized: true };
  }
  return { configured: true, authorized: false };
}
