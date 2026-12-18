import { NextRequest, NextResponse } from 'next/server';
import { normalizeRoomNumber } from '@/lib/engine';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { dispatchOtpSms } from '@/lib/server/sms-provider';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const role =
      body.role === 'retailer'
        ? 'retailer'
        : body.role === 'buyer'
          ? 'buyer'
          : null;
    if (!role) {
      return NextResponse.json(
        { error: 'role must be buyer or retailer.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const phone = String(body.phone_number ?? '').trim();
    const roomNumber =
      typeof body.room_number === 'string' && body.room_number.trim()
        ? normalizeRoomNumber(body.room_number)
        : undefined;
    const mode = body.mode === 'register' ? 'register' : 'signin';

    const result = await getEngine().requestPhoneOtp(role, phone, {
      room_number: roomNumber,
      mode,
    });

    const smsResult = await dispatchOtpSms({
      to: result.phone_number,
      from: result.sender_number,
      otp: result.otp,
      roomNumber: result.room_number,
    });

    return NextResponse.json({
      challenge_id: result.challenge_id,
      phone_number: result.phone_number,
      room_number: result.room_number,
      sender_number: smsResult.from,
      expires_at: result.expires_at,
      resend_available_at: result.resend_available_at,
      sms_sent: smsResult.smsSent,
      provider: smsResult.provider,
    });
  } catch (err) {
    return jsonError(err);
  }
}
