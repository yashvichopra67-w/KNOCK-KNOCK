import { NextRequest, NextResponse } from 'next/server';
import { jsonError } from '@/lib/server/api-response';
import { getEngine } from '@/lib/server/engine-instance';

export async function GET(req: NextRequest) {
  try {
    const roomNumber = req.nextUrl.searchParams.get('room_number') ?? '';
    const status = await getEngine().getRetailerRequestStatus(roomNumber);
    return NextResponse.json(status, {
      headers: { 'Cache-Control': 'no-store, max-age=0' },
    });
  } catch (err) {
    return jsonError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    let body: {
      room_number?: unknown;
      seller_name?: unknown;
      phone_number?: unknown;
      reason?: unknown;
    };
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON payload.', code: 'INVALID_INPUT' },
        { status: 400 }
      );
    }

    const request = await getEngine().submitRetailerVerificationRequest({
      room_number: String(body.room_number ?? ''),
      seller_name:
        typeof body.seller_name === 'string' ? body.seller_name : undefined,
      phone_number: String(body.phone_number ?? ''),
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });

    return NextResponse.json({ request }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
