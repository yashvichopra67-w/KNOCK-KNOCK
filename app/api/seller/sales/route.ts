import { NextRequest, NextResponse } from 'next/server';
import { getEngine } from '@/lib/server/engine-instance';
import { jsonError } from '@/lib/server/api-response';
import { requireAuthenticatedRetailerRoom } from '@/lib/server/retailer-auth';
import { isSupabaseConfigured } from '@/lib/supabase/config';
import { getSupabaseAdminClient } from '@/lib/supabase/server';

export interface CompletedSaleRow {
  id: string;
  retailer_room: string;
  consumer_room: string | null;
  delivery_type: 'pickup' | 'delivery';
  total_payable_inr: number;
  status: string;
  created_at: string;
  completed_at: string | null;
}

export async function GET(req: NextRequest) {
  try {
    const claimedRoom = req.nextUrl.searchParams.get('room_number');
    const roomNumber = await requireAuthenticatedRetailerRoom(req, claimedRoom);

    if (isSupabaseConfigured()) {
      const supabase = getSupabaseAdminClient();
      const { data, error } = await supabase
        .from('orders')
        .select(
          'id, retailer_room, consumer_room, delivery_type, total_payable_inr, status, created_at, completed_at'
        )
        .eq('retailer_room', roomNumber)
        .in('status', ['completed', 'delivered'])
        .order('completed_at', { ascending: false, nullsFirst: false })
        .order('created_at', { ascending: false });

      if (error) {
        throw new Error(error.message);
      }

      return NextResponse.json(
        {
          sales: (data ?? []) as CompletedSaleRow[],
          server_time: new Date().toISOString(),
        },
        { headers: { 'Cache-Control': 'no-store, max-age=0' } }
      );
    }

    const dashboard = await getEngine().getSellerDashboardData(roomNumber);
    const sales: CompletedSaleRow[] = dashboard.recent_orders
      .filter(
        (v) =>
          v.order.status === 'completed' ||
          (v.order.status as string) === 'delivered'
      )
      .map((v) => ({
        id: v.order.id,
        retailer_room: v.order.retailer_room,
        consumer_room: v.order.consumer_room,
        delivery_type: v.order.delivery_type,
        total_payable_inr: v.order.total_payable_inr,
        status: v.order.status,
        created_at: v.order.created_at,
        completed_at: v.order.completed_at,
      }));

    return NextResponse.json(
      {
        sales,
        server_time: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  } catch (err) {
    return jsonError(err);
  }
}
