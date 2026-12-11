import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { getAuthenticatedBuyerFromRequest } from '@/lib/server/retailer-auth';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const deviceId = authBuyer?.device_id || String(body.device_id ?? '');

    const engine = getEngine();
    const existingActive = await engine.getMyActiveOrder(deviceId);
    if (existingActive) {
      return NextResponse.json(
        {
          error:
            'You already have an active order in progress. Complete or cancel it before placing another.',
          code: 'ACTIVE_ORDER_EXISTS',
        },
        { status: 409 }
      );
    }

    const orderView = await engine.placeOrder({
      device_id: deviceId,
      items: body.items,
      delivery_type: body.delivery_type,
      consumer_room: body.consumer_room ?? null,
      target_retailer_room: body.target_retailer_room ?? null,
    });
    return NextResponse.json(
      { order_view: orderView, server_time: new Date().toISOString() },
      { status: 201 }
    );
  } catch (err) {
    return jsonError(err);
  }
}
