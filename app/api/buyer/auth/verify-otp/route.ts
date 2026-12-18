import { NextRequest, NextResponse } from 'next/server';
import { normalizeRoomNumber } from '@/lib/engine';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import {
  BUYER_COOKIE_NAME,
  BUYER_SESSION_TTL_SECONDS,
  signBuyerToken,
} from '@/lib/server/retailer-auth';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const challengeId = String(body.challenge_id ?? '').trim();
    const phoneNumber = String(body.phone_number ?? '').trim();
    const roomNumber =
      typeof body.room_number === 'string' && body.room_number.trim()
        ? normalizeRoomNumber(body.room_number)
        : undefined;
    const displayName =
      typeof body.name === 'string'
        ? body.name.trim()
        : typeof body.display_name === 'string'
          ? body.display_name.trim()
          : undefined;
    const otp = String(body.otp ?? '').trim();
    const preferredDeviceId =
      typeof body.preferred_device_id === 'string'
        ? body.preferred_device_id.trim()
        : undefined;

    const engine = getEngine();
    const verified = await engine.verifyPhoneOtp({
      challenge_id: challengeId,
      role: 'buyer',
      phone_number: phoneNumber,
      otp,
      room_number: roomNumber,
    });

    const consumer = await engine.registerBuyerWithPhone({
      phone_number: verified.phone_number,
      room_number: verified.room_number ?? roomNumber,
      display_name: displayName,
      preferred_device_id: preferredDeviceId,
    });

    const token = await signBuyerToken(
      consumer.device_id,
      verified.phone_number,
      BUYER_SESSION_TTL_SECONDS,
      consumer.room_number
    );

    const res = NextResponse.json({
      authenticated: true,
      consumer,
    });
    res.cookies.set(BUYER_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      path: '/',
      maxAge: BUYER_SESSION_TTL_SECONDS,
    });
    return res;
  } catch (err) {
    return jsonError(err);
  }
}
