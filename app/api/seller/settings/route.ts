import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      body.room_number
    );
    const retailer = await getEngine().updateRetailerSettings(roomNumber, {
      is_open: body.is_open,
      offers_delivery: body.offers_delivery,
      seller_name: body.seller_name,
      upi_id: body.upi_id,
    });
    return NextResponse.json({ retailer });
  } catch (err) {
    return jsonError(err);
  }
}
