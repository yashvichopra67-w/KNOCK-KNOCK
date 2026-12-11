import { NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { buildBlindStorefrontProducts } from '@/lib/server/blind-seller';

export async function GET() {
  try {
    const engine = getEngine();
    const summary = await engine.getPublicCatalogSummary();
    const products = buildBlindStorefrontProducts(summary);
    return NextResponse.json({
      products,
      online_sellers_count: summary.online_sellers_count,
      eligible_sellers_count: summary.eligible_sellers_count,
      delivery_sellers_count: summary.delivery_sellers_count,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    return jsonError(err);
  }
}
