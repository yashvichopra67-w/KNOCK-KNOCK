import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { createSeededRepository, HostelDropEngine } from '@/lib/engine';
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
    expect(data1.candidate_token).not.toContain('101');
    expect(decryptCandidateRoom(data1.candidate_token)).toBe('101');

    // Zero seller identifiers in payload
    const serialized = JSON.stringify(data1);
    expect(serialized).not.toContain('Aarav');
    expect(serialized).not.toContain('retailer_room');
    expect(serialized).not.toContain('seller_name');
    expect(serialized).not.toContain('upi_id');

    // Same-seller shelf includes Lotte Chocopie & Amul Kool (held by 101), not Red Bull (only 204/308)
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
    expect(decryptCandidateRoom(data2.candidate_token)).toBe('101');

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

    // Pre-acceptance: room, name, UPI, secret_letter must all be hidden
    expect(orderJson.order_view.order.status).toBe('pending_acceptance');
    expect(orderJson.order_view.order.retailer_room).toBe('');
    expect(orderJson.order_view.retailer_name).toBe('');
    expect(orderJson.order_view.retailer_upi_id).toBe('');
    expect(orderJson.order_view.secret_letter).toBeNull();

    // /api/buyer also keeps details hidden while pending_acceptance
    const buyerPendingRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer?device_id=dev-blind-reveal')
    );
    const buyerPending = await buyerPendingRes.json();
    expect(buyerPending.active_order.order.retailer_room).toBe('');
    expect(buyerPending.active_order.retailer_name).toBe('');
    expect(buyerPending.active_order.retailer_upi_id).toBe('');
    expect(buyerPending.active_order.secret_letter).toBeNull();

    // Seller accepts -> order becomes active -> full details & code revealed
    const engine = globalThis.__hosteldropEngine!;
    await engine.acceptOrderBySeller(orderId, '101');

    const buyerActiveRes = await buyerGet(
      new NextRequest('http://localhost:3000/api/buyer?device_id=dev-blind-reveal')
    );
    const buyerActive = await buyerActiveRes.json();
    expect(buyerActive.active_order.order.status).toBe('active');
    expect(buyerActive.active_order.order.retailer_room).toBe('101');
    expect(buyerActive.active_order.retailer_name).toBe('Aarav');
    expect(buyerActive.active_order.retailer_upi_id).toBe('aarav101@upi');
    expect(['A', 'K', 'P', 'T']).toContain(buyerActive.active_order.secret_letter);
  });
});
