import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json();
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      body.room_number
    );
    const stock = await getEngine().updateRetailerStock(
      roomNumber,
      body.product_id,
      Number(body.quantity)
    );
    return NextResponse.json({ stock });
  } catch (err) {
    return jsonError(err);
  }
}
