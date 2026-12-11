import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { getAuthenticatedBuyerFromRequest } from '@/lib/server/retailer-auth';
import { sanitizeBuyerOrderViewForClient } from '@/lib/server/blind-seller';

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const body = await req.json().catch(() => ({}));
    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const deviceId = authBuyer?.device_id || String(body.device_id ?? '');
    const result = await getEngine().reportSellerNotResponding(id, deviceId);
    return NextResponse.json({
      ...result,
      rerouted_order: sanitizeBuyerOrderViewForClient(result.rerouted_order),
    });
  } catch (err) {
    return jsonError(err);
  }
}
