import { NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';

export async function GET() {
  try {
    const engine = getEngine();
    const summary = await engine.getPublicCatalogSummary();
    return NextResponse.json({
      ...summary,
      server_time: new Date().toISOString(),
    });
  } catch (err) {
    return jsonError(err);
  }
}
