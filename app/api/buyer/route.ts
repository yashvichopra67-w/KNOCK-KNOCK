import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';

export async function GET(req: NextRequest) {
  try {
    const deviceId = req.nextUrl.searchParams.get('device_id') ?? '';
    const engine = getEngine();
    const data = await engine.getBuyerDashboardData(deviceId);
    return NextResponse.json({
      ...data,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    return jsonError(err);
  }
}
