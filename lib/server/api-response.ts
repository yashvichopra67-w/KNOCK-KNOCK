import { NextResponse } from 'next/server';
import { EngineError } from '@/lib/engine';

export function jsonError(err: unknown) {
  if (err instanceof EngineError) {
    const statusMap: Record<EngineError['code'], number> = {
      INVALID_INPUT: 400,
      PRODUCT_NOT_FOUND: 404,
      PRODUCT_INACTIVE: 400,
      CONSUMER_FROZEN: 403,
      NO_ELIGIBLE_RETAILER: 409,
      ACTIVE_ORDER_EXISTS: 409,
      ORDER_NOT_FOUND: 404,
      ORDER_NOT_ACTIVE: 409,
      ORDER_EXPIRED: 409,
      FORBIDDEN: 403,
      KEYPAD_LOCKED: 423,
      TOO_EARLY: 425,
      INSUFFICIENT_STREAK: 400,
      REWARD_CLAIM_NOT_FOUND: 404,
      REWARD_ALREADY_FULFILLED: 409,
      RETAILER_NOT_FOUND: 404,
      PIN_SETUP_REQUIRED: 403,
      INVALID_CREDENTIALS: 401,
      UNAUTHORIZED: 401,
      RATE_LIMITED: 429,
      NOT_CONFIGURED: 503,
    };

    const headers: HeadersInit = {};
    if (
      err.code === 'RATE_LIMITED' &&
      typeof err.retryAfterSeconds === 'number' &&
      err.retryAfterSeconds > 0
    ) {
      headers['Retry-After'] = String(err.retryAfterSeconds);
    }

    return NextResponse.json(
      {
        error: err.message,
        code: err.code,
        diagnostics: err.diagnostics ?? null,
        retry_after_seconds: err.retryAfterSeconds ?? null,
      },
      { status: statusMap[err.code] ?? 400, headers }
    );
  }

  const message =
    err instanceof Error ? err.message : 'Unexpected server error.';
  return NextResponse.json(
    { error: message, code: 'INTERNAL_ERROR' },
    { status: 500 }
  );
}
