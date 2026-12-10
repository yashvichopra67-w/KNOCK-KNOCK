import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';
import type { ProductCategory } from '@/lib/engine/types';

const VALID_CATEGORIES = new Set<ProductCategory>([
  'noodles',
  'snacks',
  'drinks',
  'stationery',
]);

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const roomNumber = await requireAuthenticatedRetailerRoom(
      req,
      body.room_number
    );
    const name = String(body.name ?? '').trim();
    const category = String(body.category ?? '').trim() as ProductCategory;
    const price = Number(body.uniform_price_inr);

    if (!VALID_CATEGORIES.has(category)) {
      return NextResponse.json(
        { error: 'Invalid category.' },
        { status: 400 }
      );
    }

    const engine = getEngine();
    // Ensure the room exists before accepting a suggestion.
    await engine.heartbeatRetailer(roomNumber);

    const product = await engine.addProductForAudit({
      name,
      category,
      uniform_price_inr: price,
      is_active: false,
    });

    return NextResponse.json({ product }, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
