import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

interface OrderWebhookPayload {
  type?: string;
  table?: string;
  record?: {
    id?: string;
    retailer_room?: string;
    consumer_room?: string | null;
    consumer_phone?: string | null;
    delivery_type?: string;
    total_payable_inr?: number;
    status?: string;
  };
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject =
    Deno.env.get('VAPID_SUBJECT') || 'mailto:alerts@knockknock.app';

  if (!supabaseUrl || !serviceRoleKey || !vapidPublicKey || !vapidPrivateKey) {
    return new Response(
      JSON.stringify({
        error: 'Missing Supabase or VAPID environment variables.',
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }

  let payload: OrderWebhookPayload;
  try {
    payload = (await req.json()) as OrderWebhookPayload;
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON payload' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const record = payload.record;
  if (!record?.retailer_room) {
    return new Response(
      JSON.stringify({ skipped: true, reason: 'No retailer_room on record' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: subRow, error: subError } = await supabase
    .from('push_subscriptions')
    .select('subscription')
    .eq('user_id', record.retailer_room)
    .maybeSingle();

  if (subError) {
    return new Response(JSON.stringify({ error: subError.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  if (!subRow?.subscription) {
    return new Response(
      JSON.stringify({
        skipped: true,
        reason: `No push subscription found for room ${record.retailer_room}`,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  const deliveryLabel =
    record.delivery_type === 'delivery'
      ? record.consumer_room
        ? `Room-to-Room (Room ${record.consumer_room})`
        : 'Room-to-Room'
      : 'Self-Pickup';
  const amountLabel =
    typeof record.total_payable_inr === 'number'
      ? `₹${record.total_payable_inr} • `
      : '';

  let itemsSummary = '';
  if (record.id) {
    const { data: orderItems } = await supabase
      .from('order_items')
      .select('product_name, quantity')
      .eq('order_id', record.id)
      .order('id', { ascending: true });
    if (orderItems && orderItems.length > 0) {
      itemsSummary = orderItems
        .map(
          (i: { product_name: string; quantity: number }) =>
            `${i.quantity}x ${i.product_name}`
        )
        .join(', ');
    }
  }

  const rawPhone = record.consumer_phone?.trim() || '';
  const phoneDigits = rawPhone.replace(/\D/g, '');
  const formattedPhone =
    phoneDigits.length === 10
      ? `+91 ${phoneDigits}`
      : phoneDigits.length === 12 && phoneDigits.startsWith('91')
        ? `+91 ${phoneDigits.slice(2)}`
        : rawPhone || null;

  const detailsPart = itemsSummary
    ? `${amountLabel}${deliveryLabel} • ${itemsSummary}`
    : `${amountLabel}${deliveryLabel}`;

  const notificationPayload = JSON.stringify({
    title: formattedPhone
      ? `KNOCK-KNOCK: New order from ${formattedPhone}`
      : 'KNOCK-KNOCK: Incoming Request!',
    body: formattedPhone
      ? `Phone: ${formattedPhone} • ${detailsPart} — Tap to Accept or Decline.`
      : `${detailsPart} — Tap to Accept or Decline.`,
    url: '/retailer',
    order_id: record.id ?? null,
    consumer_phone: rawPhone || null,
    tag: `order-${record.id ?? Date.now()}`,
  });

  try {
    await webpush.sendNotification(
      subRow.subscription as webpush.PushSubscription,
      notificationPayload
    );
    return new Response(JSON.stringify({ sent: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const statusCode =
      typeof err === 'object' && err !== null && 'statusCode' in err
        ? Number((err as { statusCode: number }).statusCode)
        : 500;

    // Remove expired/unsubscribed endpoints automatically
    if (statusCode === 404 || statusCode === 410) {
      await supabase
        .from('push_subscriptions')
        .delete()
        .eq('user_id', record.retailer_room);
    }

    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : 'Push delivery failed',
        statusCode,
      }),
      { status: 502, headers: { 'Content-Type': 'application/json' } }
    );
  }
});
