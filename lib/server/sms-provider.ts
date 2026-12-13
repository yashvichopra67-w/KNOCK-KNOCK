export interface DispatchedSmsRecord {
  to: string;
  from: string;
  message: string;
  otp: string;
  provider: 'twilio' | 'webhook' | 'test-hook' | 'server-log';
  sent_at: string;
}

declare global {
  var __hosteldropSmsHook: ((record: DispatchedSmsRecord) => void) | undefined;
}

export function setSmsDispatchTestHook(
  hook?: (record: DispatchedSmsRecord) => void
): void {
  globalThis.__hosteldropSmsHook = hook;
}

export async function dispatchOtpSms(options: {
  to: string;
  from: string | null;
  otp: string;
  roomNumber?: string | null;
}): Promise<{ smsSent: boolean; provider: DispatchedSmsRecord['provider']; from: string }> {
  const senderNumber =
    options.from?.trim() ||
    process.env.TWILIO_FROM_NUMBER?.trim() ||
    '+15005550006';
  const roomTag = options.roomNumber ? ` for Room ${options.roomNumber}` : '';
  const message = `Your Knock Knock OTP${roomTag} is ${options.otp}. Valid for 10 minutes.`;

  if (globalThis.__hosteldropSmsHook) {
    globalThis.__hosteldropSmsHook({
      to: options.to,
      from: senderNumber,
      message,
      otp: options.otp,
      provider: 'test-hook',
      sent_at: new Date().toISOString(),
    });
    return { smsSent: true, provider: 'test-hook', from: senderNumber };
  }

  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const token = process.env.TWILIO_AUTH_TOKEN?.trim();
  if (sid && token && senderNumber) {
    const body = new URLSearchParams({
      To: options.to,
      From: senderNumber,
      Body: message,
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
    return { smsSent: true, provider: 'twilio', from: senderNumber };
  }

  const webhookUrl = process.env.SMS_WEBHOOK_URL?.trim();
  if (webhookUrl) {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: options.to,
        from: senderNumber,
        sender_number: senderNumber,
        phone_number: options.to,
        room_number: options.roomNumber ?? null,
        message,
        otp: options.otp,
      }),
    });
    if (!res.ok) {
      throw new Error(`SMS webhook returned ${res.status}`);
    }
    return { smsSent: true, provider: 'webhook', from: senderNumber };
  }

  if (process.env.NODE_ENV !== 'production') {
    console.info(
      `[Knock Knock SMS] From ${senderNumber} -> To ${options.to}${roomTag}: OTP ${options.otp}`
    );
  }

  return { smsSent: false, provider: 'server-log', from: senderNumber };
}
