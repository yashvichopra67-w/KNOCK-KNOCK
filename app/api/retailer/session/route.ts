import { NextRequest, NextResponse } from 'next/server';
import {
  extractRetailerTokenFromRequest,
  verifyRetailerToken,
} from '@/lib/server/retailer-auth';

export async function GET(req: NextRequest) {
  const token = extractRetailerTokenFromRequest(req);
  const verified = await verifyRetailerToken(token);
  if (!verified) {
    return NextResponse.json({ authenticated: false, room_number: null });
  }
  return NextResponse.json({
    authenticated: true,
    room_number: verified.room_number,
  });
}
