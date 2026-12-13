import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';

export async function GET(req: NextRequest) {
  try {
    const claimedRoom = req.nextUrl.searchParams.get('room_number');
    const roomNumber = await requireAuthenticatedRetailerRoom(req, claimedRoom);
    const data = await getEngine().getSellerDashboardData(roomNumber);
    return NextResponse.json(
      {
        ...data,
        admin_upi_id: process.env.ADMIN_UPI_ID || 'hosteldrop.admin@upi',
        server_time: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    return jsonError(err);
  }
}
