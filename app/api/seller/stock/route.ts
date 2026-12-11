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
    const patch: { price_inr?: number | null; image_url?: string | null } = {};
    if (body.price_inr !== undefined) {
      patch.price_inr =
        body.price_inr === null ? null : Number(body.price_inr);
    }
    if (body.image_url !== undefined) {
      patch.image_url =
        body.image_url === null ? null : String(body.image_url);
    }

    const stock = await getEngine().updateRetailerStock(
      roomNumber,
      body.product_id,
      Number(body.quantity),
      Object.keys(patch).length > 0 ? patch : undefined
    );
    return NextResponse.json({ stock });
  } catch (err) {
    return jsonError(err);
  }
}
