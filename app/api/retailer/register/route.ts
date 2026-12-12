import { NextRequest, NextResponse } from 'next/server';
import { EngineError } from '@/lib/engine';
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

    let body: {
      room_number?: unknown;
      seller_name?: unknown;
      upi_id?: unknown;
      pin?: unknown;
      phone_number?: unknown;
      otp?: unknown;
      otp_challenge_id?: unknown;
      offers_delivery?: unknown;
    };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const phoneNumber = String(body.phone_number ?? '').trim();
    const otp = String(body.otp ?? '').trim();
    const otpChallengeId = String(body.otp_challenge_id ?? '').trim();

    if (!phoneNumber || !otp || !otpChallengeId) {
      throw new EngineError(
        'INVALID_INPUT',
        'Phone number and OTP verification are required for registration.'
      );
    }

    const engine = getEngine();
    const verifiedPhone = await engine.verifyPhoneOtp({
      challenge_id: otpChallengeId,
      role: 'retailer',
      phone_number: phoneNumber,
      otp,
    });

    const retailer = await engine.registerRetailer({
      room_number: String(body.room_number ?? ''),
      seller_name:
        typeof body.seller_name === 'string' ? body.seller_name : undefined,
      upi_id: String(body.upi_id ?? ''),
      pin: typeof body.pin === 'string' ? body.pin : undefined,
      phone_number: verifiedPhone.phone_number,
      offers_delivery: Boolean(body.offers_delivery),
    });

    if (!retailer) {
      throw new EngineError('INVALID_INPUT', 'Registration failed.');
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

    const res = NextResponse.json(
      {
        retailer,
        realtime_token: realtimeToken,
      },
      { status: 201 }
    );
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
