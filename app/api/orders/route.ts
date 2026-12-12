import { NextRequest, NextResponse } from 'next/server';
import { EngineError } from '@/lib/engine';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import {
  extractRetailerTokenFromRequest,
  getAuthenticatedBuyerFromRequest,
  verifyRetailerToken,
} from '@/lib/server/retailer-auth';
import {
  decryptCandidateRoom,
  sanitizeBuyerOrderViewForClient,
} from '@/lib/server/blind-seller';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const deviceId = authBuyer?.device_id || String(body.device_id ?? '');

    const engine = getEngine();
    let verifiedDeliveryRoom: string | null = null;
    if (body.delivery_type === 'delivery') {
      if (authBuyer) {
        verifiedDeliveryRoom = authBuyer.room_number?.trim() || null;
        if (!verifiedDeliveryRoom) {
          const buyerData = await engine.getBuyerDashboardData(
            authBuyer.device_id
          );
          verifiedDeliveryRoom =
            buyerData.consumer?.room_number?.trim() || null;
        }
      } else {
        const retailerToken = extractRetailerTokenFromRequest(req);
        const authRetailer = await verifyRetailerToken(retailerToken);
        verifiedDeliveryRoom = authRetailer?.room_number?.trim() || null;
      }

      if (!verifiedDeliveryRoom) {
        return NextResponse.json(
          {
            error:
              'Room-to-Room Service requires logging in with your room number first.',
            code: 'UNAUTHORIZED',
          },
          { status: 401 }
        );
      }
    }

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

    const explicitTarget =
      typeof body.target_retailer_room === 'string' &&
      body.target_retailer_room.trim()
        ? body.target_retailer_room.trim()
        : null;
    const candidateRoom = explicitTarget
      ? null
      : decryptCandidateRoom(
          typeof body.candidate_token === 'string' ? body.candidate_token : null
        );

    let orderView;
    try {
      orderView = await engine.placeOrder({
        device_id: deviceId,
        items: body.items,
        delivery_type: body.delivery_type,
        consumer_room:
          body.delivery_type === 'delivery'
            ? verifiedDeliveryRoom
            : (body.consumer_room ?? null),
        target_retailer_room: explicitTarget ?? candidateRoom,
      });
    } catch (err) {
      // If a silent candidate seller went busy/out-of-stock right before checkout,
      // fall back to automatic routing across all eligible sellers for the same bag.
      if (
        !explicitTarget &&
        candidateRoom &&
        err instanceof EngineError &&
        err.code === 'NO_ELIGIBLE_RETAILER'
      ) {
        orderView = await engine.placeOrder({
          device_id: deviceId,
          items: body.items,
          delivery_type: body.delivery_type,
          consumer_room:
            body.delivery_type === 'delivery'
              ? verifiedDeliveryRoom
              : (body.consumer_room ?? null),
          target_retailer_room: null,
        });
      } else {
        throw err;
      }
    }

    return NextResponse.json(
      {
        order_view: sanitizeBuyerOrderViewForClient(orderView),
        server_time: new Date().toISOString(),
      },
      { status: 201 }
    );
  } catch (err) {
    return jsonError(err);
  }
}
