import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { getAuthenticatedBuyerFromRequest } from '@/lib/server/retailer-auth';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const authBuyer = await getAuthenticatedBuyerFromRequest(req);
    const deviceId = authBuyer?.device_id || String(body.device_id ?? '');
    const result = await getEngine().spinStreakWheel(deviceId);
    return NextResponse.json(result);
  } catch (err) {
    return jsonError(err);
  }
}
