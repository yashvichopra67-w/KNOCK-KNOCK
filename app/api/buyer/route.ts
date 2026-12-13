import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { getAuthenticatedBuyerFromRequest } from '@/lib/server/retailer-auth';
import { sanitizeBuyerOrderViewForClient } from '@/lib/server/blind-seller';

export async function GET(req: NextRequest) {
  try {
    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const queryDeviceId = req.nextUrl.searchParams.get('device_id') ?? '';
    const deviceId = authBuyer?.device_id || queryDeviceId;
    const engine = getEngine();
    if (!deviceId) {
      const spinSettings = await engine.getSpinRewardSettings();
      return NextResponse.json({
        authenticated: false,
        consumer: null,
        active_order: null,
        recent_orders: [],
        reward_claims: [],
        spin_settings: spinSettings,
        spin_claims: [],
        server_time: new Date().toISOString(),
      });
    }

    const data = await engine.getBuyerDashboardData(deviceId);
    const isVerified = Boolean(
      authBuyer || (data.consumer?.phone_number && data.consumer?.phone_verified_at)
    );
    return NextResponse.json(
      {
        ...data,
        active_order: sanitizeBuyerOrderViewForClient(data.active_order),
        recent_orders: data.recent_orders
          .map((v) => sanitizeBuyerOrderViewForClient(v))
          .filter((v): v is NonNullable<typeof v> => v !== null),
        authenticated: isVerified,
        server_time: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    return jsonError(err);
  }
}
