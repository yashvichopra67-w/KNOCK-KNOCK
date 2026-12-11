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
    const price = Number(body.price_inr ?? body.uniform_price_inr);
    const quantity =
      body.quantity !== undefined ? Number(body.quantity) : 1;
    const imageUrl =
      typeof body.image_url === 'string' ? body.image_url.trim() : undefined;

    if (!VALID_CATEGORIES.has(category)) {
      return NextResponse.json(
        { error: 'Invalid category.' },
        { status: 400 }
      );
    }

    const engine = getEngine();
    const created = await engine.createRetailerProduct(roomNumber, {
      name,
      category,
      price_inr: price,
      quantity,
      image_url: imageUrl,
    });

    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    return jsonError(err);
  }
}
