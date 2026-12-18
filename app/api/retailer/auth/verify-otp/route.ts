import { NextRequest, NextResponse } from 'next/server';
import { EngineError, normalizeRoomNumber } from '@/lib/engine';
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

    const body = await req.json();
    const challengeId = String(body.challenge_id ?? '').trim();
    const phoneNumber = String(body.phone_number ?? '').trim();
    const rawRoomNumber = String(body.room_number ?? '').trim();
    const otp = String(body.otp ?? '').trim();

    if (!challengeId || !phoneNumber || !rawRoomNumber || !otp) {
      throw new EngineError(
        'INVALID_INPUT',
        'room_number, phone_number, challenge_id, and 6-digit otp are required.'
      );
    }
    const roomNumber = normalizeRoomNumber(rawRoomNumber);

    const engine = getEngine();
    const verified = await engine.verifyPhoneOtp({
      challenge_id: challengeId,
      role: 'retailer',
      phone_number: phoneNumber,
      otp,
      room_number: roomNumber,
    });

    const retailer = await engine.authenticateRetailerByPhoneAndRoom(
      verified.room_number ?? roomNumber,
      verified.phone_number
    );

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
