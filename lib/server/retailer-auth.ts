import { jwtVerify, SignJWT } from 'jose';
import type { NextRequest } from 'next/server';
import { EngineError } from '@/lib/engine';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import { getSupabaseAdminClient } from '@/lib/supabase/server';

export const RETAILER_COOKIE_NAME = 'hosteldrop_retailer_token';
export const BUYER_COOKIE_NAME = 'hosteldrop_buyer_token';
export const PERMANENT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 365 * 10; // 10 years (permanent login)
export const RETAILER_SESSION_TTL_SECONDS = PERMANENT_SESSION_TTL_SECONDS;
export const BUYER_SESSION_TTL_SECONDS = PERMANENT_SESSION_TTL_SECONDS;
export const RETAILER_REALTIME_TTL_SECONDS = 60 * 15; // 15 minutes
export const RETAILER_LOGIN_MAX_ATTEMPTS = 5;
export const RETAILER_LOGIN_WINDOW_SECONDS = 15 * 60; // 15 minutes

const DEV_FALLBACK_JWT_SECRET = 'hosteldrop-dev-only-retailer-jwt-secret-change-in-prod';

function getJwtSecretBytes(): Uint8Array {
  const configured = process.env.RETAILER_JWT_SECRET?.trim();
  if (configured && configured.length > 0) {
    return new TextEncoder().encode(configured);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new EngineError(
      'NOT_CONFIGURED',
      'RETAILER_JWT_SECRET is not configured on the server.'
    );
  }
  return new TextEncoder().encode(DEV_FALLBACK_JWT_SECRET);
}

export function isRetailerAuthConfigured(): boolean {
  if (process.env.NODE_ENV === 'production') {
    return Boolean(process.env.RETAILER_JWT_SECRET?.trim());
  }
  return true;
}

export async function signRetailerToken(
  roomNumber: string,
  ttlSeconds: number = RETAILER_SESSION_TTL_SECONDS,
  phoneNumber?: string | null
): Promise<string> {
  const cleanRoom = roomNumber.trim();
  if (!cleanRoom) {
    throw new EngineError('INVALID_INPUT', 'room_number is required.');
  }

  const claims: Record<string, unknown> = {
    role: 'authenticated',
    room_number: cleanRoom,
  };
  if (phoneNumber?.trim()) {
    claims.phone_number = phoneNumber.trim();
  }

  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(`retailer:${cleanRoom}`)
    .setAudience('authenticated')
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(getJwtSecretBytes());
}

export async function verifyRetailerToken(
  token: string | undefined | null
): Promise<{ room_number: string; phone_number?: string } | null> {
  if (!token || !token.trim()) {
    return null;
  }
  try {
    const { payload } = await jwtVerify(token.trim(), getJwtSecretBytes(), {
      algorithms: ['HS256'],
    });
    const room =
      typeof payload.room_number === 'string' ? payload.room_number.trim() : '';
    if (!room) {
      return null;
    }
    const phone =
      typeof payload.phone_number === 'string' && payload.phone_number.trim()
        ? payload.phone_number.trim()
        : undefined;
    return phone ? { room_number: room, phone_number: phone } : { room_number: room };
  } catch {
    return null;
  }
}

export function extractRetailerTokenFromRequest(req: NextRequest): string | null {
  const cookieToken = req.cookies.get(RETAILER_COOKIE_NAME)?.value;
  if (cookieToken && cookieToken.trim()) {
    return cookieToken.trim();
  }
  const authHeader = req.headers.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  return null;
}

export async function requireAuthenticatedRetailerRoom(
  req: NextRequest,
  claimedRoom?: string | null
): Promise<string> {
  const token = extractRetailerTokenFromRequest(req);
  const verified = await verifyRetailerToken(token);
  if (!verified) {
    throw new EngineError(
      'UNAUTHORIZED',
      'Retailer authentication required. Please sign in with your room number and PIN.'
    );
  }

  const trimmedClaim = claimedRoom?.trim();
  if (trimmedClaim && trimmedClaim !== verified.room_number) {
    throw new EngineError(
      'FORBIDDEN',
      'Authenticated retailer session does not match requested room.'
    );
  }

  return verified.room_number;
}

export async function signBuyerToken(
  deviceId: string,
  phoneNumber: string,
  ttlSeconds: number = BUYER_SESSION_TTL_SECONDS,
  roomNumber?: string | null
): Promise<string> {
  const cleanDevice = deviceId.trim();
  const cleanPhone = phoneNumber.trim();
  if (!cleanDevice || !cleanPhone) {
    throw new EngineError(
      'INVALID_INPUT',
      'device_id and phone_number are required.'
    );
  }

  const claims: Record<string, unknown> = {
    role: 'buyer',
    device_id: cleanDevice,
    phone_number: cleanPhone,
  };
  if (roomNumber?.trim()) {
    claims.room_number = roomNumber.trim();
  }

  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(`buyer:${cleanDevice}`)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .sign(getJwtSecretBytes());
}

export async function verifyBuyerToken(
  token: string | undefined | null
): Promise<{ device_id: string; phone_number: string; room_number?: string } | null> {
  if (!token || !token.trim()) {
    return null;
  }
  try {
    const { payload } = await jwtVerify(token.trim(), getJwtSecretBytes(), {
      algorithms: ['HS256'],
    });
    if (payload.role !== 'buyer') return null;
    const deviceId =
      typeof payload.device_id === 'string' ? payload.device_id.trim() : '';
    const phone =
      typeof payload.phone_number === 'string'
        ? payload.phone_number.trim()
        : '';
    if (!deviceId || !phone) return null;
    const room =
      typeof payload.room_number === 'string' && payload.room_number.trim()
        ? payload.room_number.trim()
        : undefined;
    return room
      ? { device_id: deviceId, phone_number: phone, room_number: room }
      : { device_id: deviceId, phone_number: phone };
  } catch {
    return null;
  }
}

export async function getAuthenticatedBuyerFromRequest(
  req: NextRequest
): Promise<{ device_id: string; phone_number: string; room_number?: string } | null> {
  const token = req.cookies.get(BUYER_COOKIE_NAME)?.value;
  return verifyBuyerToken(token);
}

// --- Login Rate Limiting (5 attempts per 15 minutes per room / IP) ---

interface AttemptEntry {
  attempts: number;
  windowStartedAtMs: number;
}

declare global {
  var __hosteldropLoginAttempts: Map<string, AttemptEntry> | undefined;
}

function getMemoryAttemptStore(): Map<string, AttemptEntry> {
  if (!globalThis.__hosteldropLoginAttempts) {
    globalThis.__hosteldropLoginAttempts = new Map();
  }
  return globalThis.__hosteldropLoginAttempts;
}

export function resetInMemoryLoginRateLimits(): void {
  getMemoryAttemptStore().clear();
}

export function getClientIp(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

export function buildLoginRateLimitKeys(roomNumber: string, ip: string): string[] {
  const keys = new Set<string>();
  const cleanRoom = roomNumber.trim();
  if (cleanRoom) keys.add(`room:${cleanRoom}`);
  if (ip && ip !== 'unknown') keys.add(`ip:${ip}`);
  if (keys.size === 0) keys.add('ip:unknown');
  return Array.from(keys);
}

export async function enforceRetailerLoginRateLimit(
  keys: string[],
  nowMs: number = Date.now()
): Promise<void> {
  if (isSupabaseConfigured()) {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc(
      'check_retailer_login_rate_limit',
      {
        p_keys: keys,
        p_max_attempts: RETAILER_LOGIN_MAX_ATTEMPTS,
        p_window_seconds: RETAILER_LOGIN_WINDOW_SECONDS,
      }
    );
    if (error) {
      throw new Error(`Rate limit check failed: ${error.message}`);
    }
    if (data && data.allowed === false) {
      const retryAfter = Number(data.retry_after_seconds ?? 60);
      throw new EngineError(
        'RATE_LIMITED',
        `Too many failed login attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).`,
        { retryAfterSeconds: retryAfter }
      );
    }
    return;
  }

  const store = getMemoryAttemptStore();
  const windowMs = RETAILER_LOGIN_WINDOW_SECONDS * 1000;
  let maxRetryAfterSec = 0;
  let blocked = false;

  for (const key of keys) {
    const entry = store.get(key);
    if (!entry) continue;
    const elapsedMs = nowMs - entry.windowStartedAtMs;
    if (elapsedMs >= windowMs) {
      store.delete(key);
      continue;
    }
    if (entry.attempts >= RETAILER_LOGIN_MAX_ATTEMPTS) {
      blocked = true;
      const remainingSec = Math.ceil((windowMs - elapsedMs) / 1000);
      if (remainingSec > maxRetryAfterSec) {
        maxRetryAfterSec = remainingSec;
      }
    }
  }

  if (blocked) {
    throw new EngineError(
      'RATE_LIMITED',
      `Too many failed login attempts. Try again in ${Math.ceil(maxRetryAfterSec / 60)} minute(s).`,
      { retryAfterSeconds: maxRetryAfterSec }
    );
  }
}

export async function recordRetailerLoginFailure(
  keys: string[],
  nowMs: number = Date.now()
): Promise<void> {
  if (isSupabaseConfigured()) {
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase.rpc('record_retailer_login_failure', {
      p_keys: keys,
      p_window_seconds: RETAILER_LOGIN_WINDOW_SECONDS,
    });
    if (error) {
      throw new Error(`Rate limit update failed: ${error.message}`);
    }
    return;
  }

  const store = getMemoryAttemptStore();
  const windowMs = RETAILER_LOGIN_WINDOW_SECONDS * 1000;
  for (const key of keys) {
    const existing = store.get(key);
    if (!existing || nowMs - existing.windowStartedAtMs >= windowMs) {
      store.set(key, { attempts: 1, windowStartedAtMs: nowMs });
    } else {
      store.set(key, {
        attempts: existing.attempts + 1,
        windowStartedAtMs: existing.windowStartedAtMs,
      });
    }
  }
}

export async function clearRetailerLoginAttempts(keys: string[]): Promise<void> {
  if (isSupabaseConfigured()) {
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase.rpc('clear_retailer_login_attempts', {
      p_keys: keys,
    });
    if (error) {
      throw new Error(`Failed to clear login attempts: ${error.message}`);
    }
    return;
  }

  const store = getMemoryAttemptStore();
  for (const key of keys) {
    store.delete(key);
  }
}
