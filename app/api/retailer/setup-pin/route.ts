import { NextRequest, NextResponse } from 'next/server';
import { jsonError } from '@/lib/server/api-response';
import { getEngine } from '@/lib/server/engine-instance';
import {
  isRetailerAuthConfigured,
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

    let body: { room_number?: unknown; pin?: unknown; upi_id?: unknown };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const retailer = await getEngine().setupFirstAccessPin({
      room_number: String(body.room_number ?? ''),
      pin: String(body.pin ?? ''),
      upi_id: typeof body.upi_id === 'string' ? body.upi_id : undefined,
    });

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
