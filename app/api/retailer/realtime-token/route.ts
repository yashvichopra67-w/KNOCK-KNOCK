import { NextRequest, NextResponse } from 'next/server';
import { jsonError } from '@/lib/server/api-response';
import {
  requireAuthenticatedRetailerRoom,
  RETAILER_REALTIME_TTL_SECONDS,
  signRetailerToken,
} from '@/lib/server/retailer-auth';

export async function GET(req: NextRequest) {
  try {
    const roomNumber = await requireAuthenticatedRetailerRoom(req);
    const token = await signRetailerToken(
      roomNumber,
      RETAILER_REALTIME_TTL_SECONDS
    );
    return NextResponse.json({
      room_number: roomNumber,
      token,
      expires_in_seconds: RETAILER_REALTIME_TTL_SECONDS,
    });
  } catch (err) {
    return jsonError(err);
  }
}
