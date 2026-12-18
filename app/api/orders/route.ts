import { NextRequest, NextResponse } from 'next/server';
import {
  EngineError,
  normalizeConsumerOrderPhone,
  normalizeRoomNumber,
} from '@/lib/engine';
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

    const retailerToken = extractRetailerTokenFromRequest(req);
    const authRetailer = await verifyRetailerToken(retailerToken);
    const loggedInRetailerRoom = authRetailer?.room_number?.trim() || null;

    const engine = getEngine();
    const rawConsumerRoom: string | null =
      typeof body.consumer_room === 'string' && body.consumer_room.trim()
        ? body.consumer_room.trim()
        : loggedInRetailerRoom;

    if (body.delivery_type === 'delivery' && !rawConsumerRoom) {
      return NextResponse.json(
        {
          error: 'Room number is required for Room-to-Room Service.',
          code: 'INVALID_INPUT',
        },
        { status: 400 }
      );
    }

    const effectiveConsumerRoom: string | null = rawConsumerRoom
      ? normalizeRoomNumber(rawConsumerRoom)
      : null;

    const rawConsumerPhone =
      typeof body.consumer_phone === 'string' && body.consumer_phone.trim()
        ? body.consumer_phone.trim()
        : typeof body.phone_number === 'string' && body.phone_number.trim()
          ? body.phone_number.trim()
          : '';
    const effectiveConsumerPhone = normalizeConsumerOrderPhone(rawConsumerPhone);

    const excludedRooms = loggedInRetailerRoom ? [loggedInRetailerRoom] : [];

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
        ? normalizeRoomNumber(body.target_retailer_room)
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
        consumer_room: effectiveConsumerRoom,
        consumer_phone: effectiveConsumerPhone,
        excluded_rooms: excludedRooms,
        target_retailer_room: explicitTarget ?? candidateRoom,
      });
    } catch (err) {
      // If a silent candidate seller went offline or out-of-stock right before checkout,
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
          consumer_room: effectiveConsumerRoom,
          consumer_phone: effectiveConsumerPhone,
          excluded_rooms: excludedRooms,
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
