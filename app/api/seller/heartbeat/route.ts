import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      body.room_number
    );
    const retailer = await getEngine().heartbeatRetailer(roomNumber);
    return NextResponse.json({ retailer });
  } catch (err) {
    return jsonError(err);
  }
}
