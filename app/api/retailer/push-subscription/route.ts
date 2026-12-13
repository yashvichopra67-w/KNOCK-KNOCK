import { NextRequest, NextResponse } from 'next/server';
import { EngineError } from '@/lib/engine';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import { getSupabaseAdminClient } from '@/lib/supabase/server';

export async function POST(req: NextRequest) {
  try {
    const roomNumber = await requireAuthenticatedRetailerRoom(req);

    let body: { subscription?: unknown };
    try {
      body = (await req.json()) as { subscription?: unknown };
    } catch {
      throw new EngineError('INVALID_INPUT', 'Invalid JSON payload.');
    }

    if (
      !body.subscription ||
      typeof body.subscription !== 'object' ||
      !('endpoint' in body.subscription)
    ) {
      throw new EngineError(
        'INVALID_INPUT',
        'Valid Web Push subscription JSON is required.'
      );
    }

    if (!isSupabaseConfigured()) {
      return NextResponse.json({
        saved: true,
        user_id: roomNumber,
        mode: 'in-memory',
      });
    }

    const supabase = getSupabaseAdminClient();
    const { error } = await supabase.from('push_subscriptions').upsert(
      {
        user_id: roomNumber,
        subscription: body.subscription,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' }
    );

    if (error) {
      throw new Error(error.message);
    }

    return NextResponse.json({
      saved: true,
      user_id: roomNumber,
    });
  } catch (err) {
    return jsonError(err);
  }
}
