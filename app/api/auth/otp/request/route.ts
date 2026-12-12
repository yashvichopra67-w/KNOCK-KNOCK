import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
<<<<<<< HEAD
import { dispatchOtpSms } from '@/lib/server/sms-provider';
=======

async function sendSmsIfConfigured(
  phoneNumber: string,
  otp: string
): Promise<boolean> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_FROM_NUMBER?.trim();
  if (sid && token && from) {
    const body = new URLSearchParams({
      To: phoneNumber,
      From: from,
      Body: `Your KNOCK-KNOCK verification OTP is ${otp}. Valid for 10 minutes.`,
    });
    const authHeader = Buffer.from(`${sid}:${token}`).toString('base64');
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${authHeader}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      }
    );
    if (!res.ok) {
      throw new Error(`SMS provider returned ${res.status}`);
    }
    return true;
  }

  const webhookUrl = process.env.SMS_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone_number: phoneNumber,
        message: `Your KNOCK-KNOCK verification OTP is ${otp}. Valid for 10 minutes.`,
        otp,
      }),
    });
    if (!res.ok) {
      throw new Error(`SMS webhook returned ${res.status}`);
    }
    return true;
  }

  return false;
}
>>>>>>> c7fe0fb (update otp route, layout, manifest, app components)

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
      typeof body.room_number === 'string' ? body.room_number.trim() : undefined;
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
