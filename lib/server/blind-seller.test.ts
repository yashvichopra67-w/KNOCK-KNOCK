import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSeededRepository, HostelDropEngine } from '@/lib/engine';
import {
  BUYER_COOKIE_NAME,
  signBuyerToken,
} from '@/lib/server/retailer-auth';
import {
  buildRoomDeliveryWhatsAppMessage,
  buildRoomDeliveryWhatsAppUrl,
  normalizeWhatsAppPhoneDigits,
} from '@/lib/whatsapp';
import { GET as catalogGet } from '@/app/api/catalog/route';
import { POST as sameSellerPost } from '@/app/api/catalog/same-seller/route';
import { POST as placeOrderPost } from '@/app/api/orders/route';
import { GET as buyerGet } from '@/app/api/buyer/route';
import { decryptCandidateRoom } from './blind-seller';

function resetGlobalInMemoryEngine() {
  const repo = createSeededRepository(new Date().toISOString());
  globalThis.__hosteldropRepository = repo;
  globalThis.__hosteldropEngine = new HostelDropEngine({ repository: repo });
  return { repo, engine: globalThis.__hosteldropEngine };
}

function makeJsonRequest(url: string, body: unknown): NextRequest {
  return new NextRequest(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('Blind Storefront, Same-Seller Bundling & Post-Acceptance Reveal', () => {
  beforeEach(() => {
    resetGlobalInMemoryEngine();
  });

  it('never leaks seller room_number, seller_name, or upi_id on /api/catalog', async () => {
    const res = await catalogGet();
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(json.listings).toBeUndefined();
    expect(Array.isArray(json.products)).toBe(true);
    expect(json.products.length).toBe(15);

    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain('Aarav');
    expect(serialized).not.toContain('Kabir');
    expect(serialized).not.toContain('Meera');
    expect(serialized).not.toContain('aarav101@upi');
    expect(serialized).not.toContain('retailer_room');
    expect(serialized).not.toContain('seller_name');
  });

  it('silently locks a candidate seller via opaque token on /api/catalog/same-seller and exposes only same-room items without seller IDs', async () => {
    // First item: maggi-2-min-masala (held by 101 and 204; alphabetical picks 101)
    const req1 = makeJsonRequest('http://localhost:3000/api/catalog/same-seller', {
      items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      delivery_type: 'pickup',
    });
    const res1 = await sameSellerPost(req1);
    expect(res1.status).toBe(200);
    const data1 = await res1.json();

    expect(data1.matched).toBe(true);
    expect(typeof data1.candidate_token).toBe('string');
    expect(data1.candidate_token).not.toContain('101A');
    expect(decryptCandidateRoom(data1.candidate_token)).toBe('101A');

    // Zero seller identifiers in payload
    const serialized = JSON.stringify(data1);
    expect(serialized).not.toContain('Aarav');
    expect(serialized).not.toContain('retailer_room');
    expect(serialized).not.toContain('seller_name');
    expect(serialized).not.toContain('upi_id');

    // Same-seller shelf includes Lotte Chocopie & Amul Kool (held by 101A), not Red Bull (only 204B/308C)
    const sameIds = data1.same_seller_items.map(
      (i: { product_id: string }) => i.product_id
    );
    expect(sameIds).toContain('lotte-chocopie');
    expect(sameIds).toContain('amul-kool-milk');
    expect(sameIds).not.toContain('red-bull-250ml');

    // Adding a second item from that shelf keeps the exact same opaque seller locked
    const req2 = makeJsonRequest('http://localhost:3000/api/catalog/same-seller', {
      items: [
        { product_id: 'maggi-2-min-masala', quantity: 1 },
        { product_id: 'lotte-chocopie', quantity: 2 },
      ],
      delivery_type: 'pickup',
      candidate_token: data1.candidate_token,
    });
    const res2 = await sameSellerPost(req2);
    const data2 = await res2.json();
    expect(data2.matched).toBe(true);
    expect(decryptCandidateRoom(data2.candidate_token)).toBe('101A');

    // Emptying the cart releases the match
    const emptyReq = makeJsonRequest(
      'http://localhost:3000/api/catalog/same-seller',
      { items: [], delivery_type: 'pickup', candidate_token: data2.candidate_token }
    );
    const emptyRes = await sameSellerPost(emptyReq);
    const emptyData = await emptyRes.json();
    expect(emptyData.matched).toBe(false);
    expect(emptyData.candidate_token).toBeNull();
    expect(emptyData.same_seller_items).toEqual([]);
  });

  it('hides seller room, UPI, and handover code while pending_acceptance and reveals all only when order becomes active', async () => {
    const bundleRes = await sameSellerPost(
      makeJsonRequest('http://localhost:3000/api/catalog/same-seller', {
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
        delivery_type: 'pickup',
      })
    );
    const bundle = await bundleRes.json();

    const orderRes = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-blind-reveal',
        delivery_type: 'pickup',
        consumer_phone: '9876543210',
        candidate_token: bundle.candidate_token,
        items: [
          { product_id: 'maggi-2-min-masala', quantity: 1 },
          { product_id: 'lotte-chocopie', quantity: 1 },
        ],
      })
    );
    expect(orderRes.status).toBe(201);
    const orderJson = await orderRes.json();
    const orderId = orderJson.order_view.order.id as string;

    // Pre-acceptance: room, phone, name, UPI, secret_letter must all be hidden
    expect(orderJson.order_view.order.status).toBe('pending_confirmation');
    expect(orderJson.order_view.order.retailer_room).toBe('');
    expect(orderJson.order_view.retailer_phone).toBeNull();
    expect(orderJson.order_view.retailer_name).toBe('');
    expect(orderJson.order_view.retailer_upi_id).toBe('');
    expect(orderJson.order_view.secret_letter).toBeNull();

    // /api/buyer also keeps details hidden while pending_acceptance
    const buyerPendingRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer?device_id=dev-blind-reveal')
    );
    const buyerPending = await buyerPendingRes.json();
    expect(buyerPending.active_order.order.retailer_room).toBe('');
    expect(buyerPending.active_order.retailer_phone).toBeNull();
    expect(buyerPending.active_order.retailer_name).toBe('');
    expect(buyerPending.active_order.retailer_upi_id).toBe('');
    expect(buyerPending.active_order.secret_letter).toBeNull();

    // Seller accepts -> order becomes active -> full pickup details & code revealed (room shown for Self-Pickup)
    const engine = globalThis.__hosteldropEngine!;
    await engine.acceptOrderBySeller(orderId, '101A');

    const buyerActiveRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer?device_id=dev-blind-reveal')
    );
    const buyerActive = await buyerActiveRes.json();
    expect(buyerActive.active_order.order.status).toBe('active');
    expect(buyerActive.active_order.order.retailer_room).toBe('101A');
    expect(buyerActive.active_order.retailer_phone).toBeNull();
    expect(buyerActive.active_order.retailer_name).toBe('Aarav');
    expect(buyerActive.active_order.retailer_upi_id).toBe('aarav101@upi');
    expect(['A', 'K', 'P', 'T']).toContain(buyerActive.active_order.secret_letter);
  });

  it('reveals retailer phone (hiding room_number) on accepted Room-to-Room delivery orders and builds normalized wa.me links', async () => {
    const engine = globalThis.__hosteldropEngine!;
    const consumer = await engine.registerBuyerWithPhone({
      phone_number: '9111222444',
      room_number: '615A',
    });
    const buyerToken = await signBuyerToken(
      consumer.device_id,
      '+919111222444',
      undefined,
      '615A'
    );

    // Place a Room-to-Room delivery order matching Room 101A (offers_delivery: true, phone +919800000101)
    const placeRes = await placeOrderPost(
      new NextRequest('http://localhost:3000/api/orders', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `${BUYER_COOKIE_NAME}=${buyerToken}`,
        },
        body: JSON.stringify({
          delivery_type: 'delivery',
          consumer_room: '615A',
          consumer_phone: '9111222444',
          items: [
            { product_id: 'maggi-2-min-masala', quantity: 1 },
            { product_id: 'lotte-chocopie', quantity: 2 },
          ],
        }),
      })
    );
    expect(placeRes.status).toBe(201);
    const placedJson = await placeRes.json();
    const orderId = placedJson.order_view.order.id as string;

    // Pre-acceptance: zero retailer room or phone leaked
    expect(placedJson.order_view.order.retailer_room).toBe('');
    expect(placedJson.order_view.retailer_phone).toBeNull();
    expect(placedJson.order_view.retailer_name).toBe('');

    // Accept order -> Room-to-Room reveals retailer_phone instead of retailer_room
    await engine.acceptOrderBySeller(orderId, '101A');
    const activeRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer', {
        headers: { cookie: `${BUYER_COOKIE_NAME}=${buyerToken}` },
      })
    );
    expect(activeRes.status).toBe(200);
    const activeJson = await activeRes.json();
    const activeView = activeJson.active_order;

    expect(activeView.order.status).toBe('active');
    expect(activeView.order.delivery_type).toBe('delivery');
    expect(activeView.order.retailer_room).toBe('');
    expect(activeView.retailer_phone).toBe('+919800000101');
    expect(activeView.retailer_name).toBe('Aarav');

    // Phone normalization handles 10-digit, 0-prefixed, and +91 formats to digits-only 91XXXXXXXXXX
    expect(normalizeWhatsAppPhoneDigits('9800000101')).toBe('919800000101');
    expect(normalizeWhatsAppPhoneDigits('09800000101')).toBe('919800000101');
    expect(normalizeWhatsAppPhoneDigits('+91 98000-00101')).toBe('919800000101');

    // Pre-filled message + wa.me URL include order ID, items/quantities, delivery room, and total incl. ₹5 fee
    const message = buildRoomDeliveryWhatsAppMessage(activeView);
    expect(message).toContain(orderId);
    expect(message).toContain('Maggi 2-Min Masala x 1');
    expect(message).toContain('Lotte Chocopie x 2');
    expect(message).toContain('Room 615A');
    expect(message).toContain(`₹${activeView.order.total_payable_inr}`);

    const waUrl = buildRoomDeliveryWhatsAppUrl(activeView);
    expect(waUrl).toBeTruthy();
    expect(waUrl!.startsWith('https://wa.me/919800000101?text=')).toBe(true);
    expect(decodeURIComponent(waUrl!.split('?text=')[1])).toBe(message);

    // Verify 0008 migration SQL matches behavior
    const migration0008 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0008_whatsapp_handoff_phone_reveal.sql'
      ),
      'utf8'
    );
    expect(migration0008).toContain("'retailer_phone'");
    expect(migration0008).toContain('SECURITY DEFINER');
  });

  it('allows two distinct consumers to place concurrent POST /api/orders requests with the same single online retailer while reserving per-item stock', async () => {
    const engine = globalThis.__hosteldropEngine!;
    await engine.updateRetailerSettings('204B', { is_open: false });
    await engine.updateRetailerStock('101A', 'amul-kool-milk', 1);
    await engine.updateRetailerStock('101A', 'maggi-2-min-masala', 3);

    // Both consumers inspect same-seller bundle pointing to Room 101A
    const bundleResA = await sameSellerPost(
      makeJsonRequest('http://localhost:3000/api/catalog/same-seller', {
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
        delivery_type: 'pickup',
        device_id: 'dev-api-consumer-a',
      })
    );
    const bundleA = await bundleResA.json();
    expect(bundleA.matched).toBe(true);

    const bundleResB = await sameSellerPost(
      makeJsonRequest('http://localhost:3000/api/catalog/same-seller', {
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
        delivery_type: 'pickup',
        device_id: 'dev-api-consumer-b',
      })
    );
    const bundleB = await bundleResB.json();
    expect(bundleB.matched).toBe(true);

    // Consumer A places order for the last Amul Kool (pending acceptance)
    const orderResA = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-api-consumer-a',
        delivery_type: 'pickup',
        consumer_phone: '9876500001',
        candidate_token: bundleA.candidate_token,
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
      })
    );
    expect(orderResA.status).toBe(201);
    const orderJsonA = await orderResA.json();

    // Consumer B concurrently places order for Maggi with the SAME online retailer while Order A is pending
    const orderResB = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-api-consumer-b',
        delivery_type: 'pickup',
        consumer_phone: '9876500002',
        candidate_token: bundleB.candidate_token,
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
      })
    );
    expect(orderResB.status).toBe(201);
    const orderJsonB = await orderResB.json();

    // Consumer C trying to order the already-reserved Amul Kool gets an explicit item-level reservation error
    const orderResC = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-api-consumer-c',
        delivery_type: 'pickup',
        consumer_phone: '9876500003',
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
      })
    );
    expect(orderResC.status).toBe(409);
    const orderJsonC = await orderResC.json();
    expect(orderJsonC.code).toBe('NO_ELIGIBLE_RETAILER');
    expect(orderJsonC.error).toContain('Out of stock / reserved by another order');

    // Retailer dashboard simultaneously lists both pending orders
    const sellerDash = await engine.getSellerDashboardData('101A');
    expect(sellerDash.active_orders).toHaveLength(2);
    expect(sellerDash.active_orders.map((o) => o.order.id).sort()).toEqual(
      [orderJsonA.order_view.order.id, orderJsonB.order_view.order.id].sort()
    );
  });

  it('requires valid 10-digit consumer_phone at order placement and reveals it immediately to the matched retailer on pending and active orders while keeping storefront and other retailers isolated', async () => {
    const engine = globalThis.__hosteldropEngine!;
    await engine.updateRetailerSettings('204B', { is_open: false });

    const missingPhoneRes = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-phone-missing',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(missingPhoneRes.status).toBe(400);
    const missingJson = await missingPhoneRes.json();
    expect(missingJson.code).toBe('INVALID_INPUT');
    expect(missingJson.error).toContain('Enter a valid 10-digit mobile number');

    const invalidPhoneRes = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-phone-invalid',
        delivery_type: 'pickup',
        consumer_phone: '12345',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(invalidPhoneRes.status).toBe(400);
    const invalidJson = await invalidPhoneRes.json();
    expect(invalidJson.code).toBe('INVALID_INPUT');

    const okRes = await placeOrderPost(
      makeJsonRequest('http://localhost:3000/api/orders', {
        device_id: 'dev-phone-valid',
        delivery_type: 'pickup',
        consumer_phone: '+91 98765-43210',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    );
    expect(okRes.status).toBe(201);
    const okJson = await okRes.json();
    const orderId = okJson.order_view.order.id as string;

    // Revealed immediately to the matched retailer (101A) on pending incoming request
    const pendingDash = await engine.getSellerDashboardData('101A');
    const pendingOrder = pendingDash.active_orders.find(
      (o) => o.order.id === orderId
    );
    expect(pendingOrder?.order.consumer_phone).toBe('9876543210');

    // Never leaked to other retailers or the public catalog storefront
    const otherDash = await engine.getSellerDashboardData('204B');
    expect(otherDash.active_orders.find((o) => o.order.id === orderId)).toBeUndefined();
    expect(otherDash.recent_orders.find((o) => o.order.id === orderId)).toBeUndefined();

    const catalogRes = await catalogGet(new NextRequest('http://localhost:3000/api/catalog'));
    expect(catalogRes.status).toBe(200);
    const catalogText = await catalogRes.text();
    expect(catalogText).not.toContain('9876543210');

    // Still visible to matched retailer once accepted
    await engine.acceptOrderBySeller(orderId, '101A');
    const activeDash = await engine.getSellerDashboardData('101A');
    const activeOrder = activeDash.active_orders.find(
      (o) => o.order.id === orderId
    );
    expect(activeOrder?.order.consumer_phone).toBe('9876543210');
  });
});
