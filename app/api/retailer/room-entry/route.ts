import { NextRequest, NextResponse } from 'next/server';
import { EngineError } from '@/lib/engine';
import { ROOM_NOT_AVAILABLE_MESSAGE } from '@/lib/engine/constants';
import { jsonError } from '@/lib/server/api-response';
import { getEngine } from '@/lib/server/engine-instance';
import {
  extractRetailerTokenFromRequest,
  getAuthenticatedBuyerFromRequest,
  isRetailerAuthConfigured,
  RETAILER_COOKIE_NAME,
  RETAILER_REALTIME_TTL_SECONDS,
  RETAILER_SESSION_TTL_SECONDS,
  signRetailerToken,
  verifyRetailerToken,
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

    let body: { room_number?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const roomNumber = String(body.room_number ?? '').trim();
    if (!roomNumber) {
      throw new EngineError('INVALID_INPUT', 'room_number is required.');
    }

    const retailer =
      await getEngine().enterRegisteredRetailerByRoom(roomNumber);

    const [authBuyer, authRetailer] = await Promise.all([
      getAuthenticatedBuyerFromRequest(req),
      verifyRetailerToken(extractRetailerTokenFromRequest(req)),
    ]);

    if (
      authBuyer &&
      authBuyer.phone_number !== retailer.phone_number &&
      authBuyer.room_number?.trim().toLowerCase() !==
        retailer.room_number.trim().toLowerCase()
    ) {
      throw new EngineError('FORBIDDEN', ROOM_NOT_AVAILABLE_MESSAGE);
    }

    if (
      authRetailer &&
      authRetailer.room_number.trim().toLowerCase() !==
        retailer.room_number.trim().toLowerCase()
    ) {
      throw new EngineError('FORBIDDEN', ROOM_NOT_AVAILABLE_MESSAGE);
    }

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
      authenticated: true,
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
