import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { buildBlindStorefrontProducts } from '@/lib/server/blind-seller';
import {
  extractRetailerTokenFromRequest,
  verifyRetailerToken,
} from '@/lib/server/retailer-auth';

export async function GET(req?: NextRequest) {
  try {
    const engine = getEngine();
    const [summary, authRetailer] = await Promise.all([
      engine.getPublicCatalogSummary(),
      req
        ? verifyRetailerToken(extractRetailerTokenFromRequest(req))
        : Promise.resolve(null),
    ]);

    const excludedRoom = authRetailer?.room_number?.trim().toLowerCase() || null;
    const filteredSummary = excludedRoom
      ? {
          ...summary,
          listings: summary.listings.filter(
            (l) => l.retailer_room.trim().toLowerCase() !== excludedRoom
          ),
        }
      : summary;

    const products = buildBlindStorefrontProducts(filteredSummary);
    return NextResponse.json(
      {
        products,
        online_sellers_count: summary.online_sellers_count,
        eligible_sellers_count: summary.eligible_sellers_count,
        delivery_sellers_count: summary.delivery_sellers_count,
        server_time: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    return jsonError(err);
  }
}
