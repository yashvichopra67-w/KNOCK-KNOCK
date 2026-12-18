import { NextRequest, NextResponse } from 'next/server';
import { EngineError, normalizeRoomNumber } from '@/lib/engine';
import { jsonError } from '@/lib/server/api-response';
import { getEngine } from '@/lib/server/engine-instance';
import {
  buildLoginRateLimitKeys,
  clearRetailerLoginAttempts,
  enforceRetailerLoginRateLimit,
  getClientIp,
  isRetailerAuthConfigured,
  recordRetailerLoginFailure,
  RETAILER_COOKIE_NAME,
  RETAILER_REALTIME_TTL_SECONDS,
  RETAILER_SESSION_TTL_SECONDS,
  signRetailerToken,
} from '@/lib/server/retailer-auth';

export async function POST(req: NextRequest) {
  try {
    if (!isRetailerAuthConfigured()) {
      return NextResponse.json(
        {
          error: 'RETAILER_JWT_SECRET is not configured on the server.',
          code: 'NOT_CONFIGURED',
        },
        { status: 503 }
      );
    }

    let body: { room_number?: unknown; pin?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const rawRoom = String(body.room_number ?? '').trim();
    const pin = String(body.pin ?? '').trim();
    if (!rawRoom || !pin) {
      throw new EngineError(
        'INVALID_INPUT',
        'room_number and pin are required.'
      );
    }
    const roomNumber = normalizeRoomNumber(rawRoom);

    const ip = getClientIp(req);
    const rateKeys = buildLoginRateLimitKeys(roomNumber, ip);

    await enforceRetailerLoginRateLimit(rateKeys);

    let retailer;
    try {
      retailer = await getEngine().authenticateRetailer(roomNumber, pin);
    } catch (err) {
      if (err instanceof EngineError && err.code === 'INVALID_CREDENTIALS') {
        await recordRetailerLoginFailure(rateKeys);
      }
      throw err;
    }

    await clearRetailerLoginAttempts(rateKeys);

    const [sessionToken, realtimeToken] = await Promise.all([
      signRetailerToken(
        retailer.room_number,
        RETAILER_SESSION_TTL_SECONDS,
        retailer.phone_number
      ),
      signRetailerToken(
        retailer.room_number,
        RETAILER_REALTIME_TTL_SECONDS,
        retailer.phone_number
      ),
    ]);

    const res = NextResponse.json({
      retailer,
      realtime_token: realtimeToken,
    });
    res.cookies.set(RETAILER_COOKIE_NAME, sessionToken, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: RETAILER_SESSION_TTL_SECONDS,
    });
    return res;
  } catch (err) {
    return jsonError(err);
  }
}
