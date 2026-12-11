import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { getAuthenticatedBuyerFromRequest } from '@/lib/server/retailer-auth';
import { matchSameSellerBundle } from '@/lib/server/blind-seller';
import type { BagLineInput, DeliveryType } from '@/lib/engine/types';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const items: BagLineInput[] = Array.isArray(body.items) ? body.items : [];
    const deliveryType: DeliveryType =
      body.delivery_type === 'delivery' ? 'delivery' : 'pickup';
    const consumerRoom =
      typeof body.consumer_room === 'string' ? body.consumer_room : null;
    const candidateToken =
      typeof body.candidate_token === 'string' ? body.candidate_token : null;

    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const deviceId =
      authBuyer?.device_id ||
      (typeof body.device_id === 'string' ? body.device_id.trim() : '');

    const engine = getEngine();
    const [summary, buyerDash] = await Promise.all([
      engine.getPublicCatalogSummary(),
      deviceId
        ? engine.getBuyerDashboardData(deviceId).catch(() => null)
        : Promise.resolve(null),
    ]);

    const result = matchSameSellerBundle({
      listings: summary.listings,
      items,
      deliveryType,
      consumerRoom,
      candidateToken,
      recentSellerRooms: buyerDash?.consumer?.recent_seller_rooms ?? [],
    });

    return NextResponse.json(result);
  } catch (err) {
    return jsonError(err);
  }
}
