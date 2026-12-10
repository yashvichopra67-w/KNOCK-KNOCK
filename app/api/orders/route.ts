import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const engine = getEngine();
    const existingActive = await engine.getMyActiveOrder(
      String(body.device_id ?? '')
    );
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
      device_id: body.device_id,
      items: body.items,
      delivery_type: body.delivery_type,
      consumer_room: body.consumer_room ?? null,
    });
    return NextResponse.json(
      { order_view: orderView, server_time: new Date().toISOString() },
      { status: 201 }
    );
  } catch (err) {
    return jsonError(err);
  }
}
