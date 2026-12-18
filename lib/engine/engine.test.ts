import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  getEngine,
  isUsingSupabaseBackend,
} from '@/lib/server/engine-instance';
import { assertValidSupabaseConfig } from '@/lib/supabase/config';
import { SupabaseHostelDropService } from '@/lib/supabase/service';
import {
  PRODUCT_CATEGORIES,
  isValidProductCategory,
  normalizeProductCategory,
} from './constants';
import type { ProductCategory } from './types';
import {
  createDemoSeedData,
  createInitialProducts,
  createSeededRepository,
  EngineError,
  HostelDropEngine,
  InMemoryRepository,
  isRetailerFrozen,
  MASTER_CATALOG,
} from './index';

const BASE_TIME = new Date('2026-12-10T10:00:00.000Z').getTime();

function createClock(startMs = BASE_TIME) {
  let current = startMs;
  return {
    now: () => current,
    advanceMinutes: (minutes: number) => {
      current += minutes * 60 * 1000;
    },
    advanceHours: (hours: number) => {
      current += hours * 60 * 60 * 1000;
    },
  };
}

describe('Master Catalog & Seed Data', () => {
  it('pre-loads exactly 15 master catalog items with exact spelling and default retailer stock = 0', async () => {
    expect(MASTER_CATALOG).toHaveLength(15);

    const tedhe = MASTER_CATALOG.find((p) => p.id === 'tedhe-medhe');
    expect(tedhe).toMatchObject({
      name: 'Tedhe Medhe',
      uniform_price_inr: 10,
      category: 'snacks',
      needs_admin_audit: false,
    });

    const products = createInitialProducts();
    const repo = new InMemoryRepository({
      products,
      retailers: [
        {
          room_number: '101A',
          seller_name: 'Test',
          upi_id: 'test@upi',
          is_open: true,
          offers_delivery: true,
          unpaid_dues_inr: 0,
          credit_balance_inr: 0,
          billing_cycle_started_at: new Date(BASE_TIME).toISOString(),
          closed_until: null,
          last_seen: new Date(BASE_TIME).toISOString(),
          last_assigned_at: null,
          completed_orders_count: 0,
        },
      ],
    });
    for (const p of products) {
      expect(await repo.getStockItem('101A', p.id)).toBe(0);
    }
  });

  it('derives is_frozen dynamically from 7-day weekly Khata cycle or admin block', () => {
    const eightDaysAgo = new Date(BASE_TIME - 8 * 24 * 60 * 60 * 1000).toISOString();
    const twoDaysAgo = new Date(BASE_TIME - 2 * 24 * 60 * 60 * 1000).toISOString();
    expect(
      isRetailerFrozen(
        { unpaid_dues_inr: 0, billing_cycle_started_at: eightDaysAgo, is_blocked: false },
        BASE_TIME
      )
    ).toBe(false);
    expect(
      isRetailerFrozen(
        { unpaid_dues_inr: 19, billing_cycle_started_at: twoDaysAgo, is_blocked: false },
        BASE_TIME
      )
    ).toBe(false);
    expect(
      isRetailerFrozen(
        { unpaid_dues_inr: 20, billing_cycle_started_at: twoDaysAgo, is_blocked: false },
        BASE_TIME
      )
    ).toBe(true);
    expect(
      isRetailerFrozen(
        { unpaid_dues_inr: 1, billing_cycle_started_at: eightDaysAgo, is_blocked: false },
        BASE_TIME
      )
    ).toBe(true);
    expect(
      isRetailerFrozen(
        { unpaid_dues_inr: 0, billing_cycle_started_at: twoDaysAgo, is_blocked: true },
        BASE_TIME
      )
    ).toBe(true);
  });

  it('seeds demo retailers with credentials never exposed in public catalog/seller views', async () => {
    const seed = createDemoSeedData(new Date(BASE_TIME).toISOString());
    expect(seed.retailers.length).toBeGreaterThanOrEqual(3);
    expect(seed.credentials.length).toBe(seed.retailers.length);
  });
});

describe('Single-Seller Multi-Item Routing & Dual Lock', () => {
  it('routes a multi-item bag to ONE seller holding all quantities, decrements stock, and sets last_assigned_at without charging ₹1 or incrementing streak', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Room 101 has Maggi (8) + Amul Kool (3); Room 204 & 308 do not have both with delivery.
    const view = await engine.placeOrder({
      device_id: 'dev-1',
      consumer_phone: '9876543210',
      delivery_type: 'delivery',
      consumer_room: '505A',
      items: [
        { product_id: 'maggi-2-min-masala', quantity: 2 },
        { product_id: 'amul-kool-milk', quantity: 1 },
      ],
    });

    expect(view.order.retailer_room).toBe('101A');
    expect(view.order.delivery_fee_inr).toBe(5);
    expect(view.order.subtotal_inr).toBe(75);
    expect(view.order.total_payable_inr).toBe(80);
    expect(view.order.commission_inr).toBe(3); // ₹1 per unit (2 Maggi + 1 Amul Kool)
    expect(view.order.status).toBe('pending_confirmation');
    expect(view.secret_letter).toBeNull();

    // Seller accepts -> becomes active and secret letter is revealed to buyer
    await engine.acceptOrderBySeller(view.order.id, '101A');
    const buyerDash = await engine.getBuyerDashboardData('dev-1');
    expect(buyerDash.active_order?.order.status).toBe('active');
    expect(['A', 'K', 'P', 'T']).toContain(buyerDash.active_order?.secret_letter);

    // Stock decremented atomically
    expect(await repo.getStockItem('101A', 'maggi-2-min-masala')).toBe(6);
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(2);

    // Commission NOT charged on placement; streak NOT incremented on placement
    const r101 = await repo.getRetailerByRoom('101A');
    expect(r101?.unpaid_dues_inr).toBe(0);
    expect(r101?.last_assigned_at).toBe(new Date(BASE_TIME).toISOString());
    const dev = await repo.getConsumerDevice('dev-1');
    expect(dev?.current_streak).toBe(0);
    expect(dev?.recent_seller_rooms).toEqual([]);
  });

  it('allows concurrent orders in the same open room and stays online even after >3m without heartbeat until manually closed or frozen', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Place an active order in Room 101A (amul-kool-milk stock starts > 1)
    const orderA = await engine.placeOrder({
      device_id: 'dev-a',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    await engine.acceptOrderBySeller(orderA.order.id, '101A');

    // Room 101A is NOT locked by an active order; a second buyer can also order from Room 101A
    const orderB = await engine.placeOrder({
      device_id: 'dev-b',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(orderB.order.retailer_room).toBe('101A');

    // For Maggi, Room 204B has oldest last_assigned_at (null) so round-robin picks Room 204B
    const second = await engine.placeOrder({
      device_id: 'dev-b2',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      consumer_room: '888A',
      items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
    });
    expect(second.order.retailer_room).toBe('204B');

    // Consumer in room 308C cannot be routed to room 308C
    await engine.updateRetailerStock('101A', 'red-bull-250ml', 2);
    // Complete 101A order via seller handover code verification
    clock.advanceMinutes(3);
    const devADash = await engine.getBuyerDashboardData('dev-a');
    await engine.verifyHandover(
      devADash.active_order!.order.id,
      '101A',
      devADash.active_order!.secret_letter!
    );

    const redBullOrder = await engine.placeOrder({
      device_id: 'dev-c',
      consumer_phone: '9876543210',
      delivery_type: 'delivery',
      consumer_room: '308C',
      items: [{ product_id: 'red-bull-250ml', quantity: 1 }],
    });
    expect(redBullOrder.order.retailer_room).toBe('101A');

    // Advance 2 hours with ZERO heartbeats (tab closed): stores MUST remain Online & orderable!
    clock.advanceMinutes(120);
    const catalogAfterTabClosed = await engine.getPublicCatalogSummary();
    expect(catalogAfterTabClosed.online_sellers_count).toBeGreaterThanOrEqual(3);

    const lateOrder = await engine.placeOrder({
      device_id: 'dev-late',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'oreo-biscuit-pack', quantity: 1 }],
    });
    expect(['101A', '308C']).toContain(lateOrder.order.retailer_room);

    // Retailer reopening dashboard immediately sees the pending order that arrived while tab was closed
    const reopenDash = await engine.getSellerDashboardData(
      lateOrder.order.retailer_room
    );
    expect(
      reopenDash.active_orders.some((o) => o.order.id === lateOrder.order.id)
    ).toBe(true);

    // Only manual closure (is_open: false) takes a room offline
    await engine.updateRetailerSettings('101A', { is_open: false });
    await engine.updateRetailerSettings('204B', { is_open: false });
    await engine.updateRetailerSettings('308C', { is_open: false });
    await expect(
      engine.placeOrder({
        device_id: 'dev-d',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'oreo-biscuit-pack', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });
  });

  it('reports blocking item(s) when bag items are split across rooms and reminds buyer to place a second order', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Room 101 has Amul Kool (not Red Bull); Room 204 & 308 have Red Bull (not Amul Kool)
    try {
      await engine.placeOrder({
        device_id: 'dev-split',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [
          { product_id: 'amul-kool-milk', quantity: 1 },
          { product_id: 'red-bull-250ml', quantity: 1 },
        ],
      });
      expect.unreachable('Should have failed single-room routing');
    } catch (err) {
      expect(err).toBeInstanceOf(EngineError);
      const engineErr = err as EngineError;
      expect(engineErr.code).toBe('NO_ELIGIBLE_RETAILER');
      expect(engineErr.diagnostics?.blocking_items.length).toBeGreaterThan(0);
      expect(engineErr.message.toLowerCase()).toContain('second order');
    }
  });

  it('excludes recent_seller_rooms (last 3) and falls back to oldest last_assigned_at when none remain outside', async () => {
    const clock = createClock();
    const repo = new InMemoryRepository({
      products: createInitialProducts(),
      retailers: ['101A', '102B', '103C'].map((room) => ({
        room_number: room,
        seller_name: `Seller ${room}`,
        upi_id: `${room}@upi`,
        is_open: true,
        offers_delivery: true,
        unpaid_dues_inr: 0,
        credit_balance_inr: 0,
        billing_cycle_started_at: new Date(clock.now()).toISOString(),
        closed_until: null,
        last_seen: new Date(clock.now()).toISOString(),
        last_assigned_at: null,
        completed_orders_count: 0,
      })),
      stock: ['101A', '102B', '103C'].map((room) => ({
        retailer_room: room,
        product_id: 'tedhe-medhe',
        quantity: 10,
      })),
      consumerDevices: [
        {
          device_id: 'dev-rot',
          current_streak: 0,
          strikes_count: 0,
          last_strike_at: null,
          frozen_until: null,
          recent_seller_rooms: ['101A', '102B'],
          refusal_timestamps: [],
        },
      ],
    });
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Only 103 is outside recent_seller_rooms -> must pick 103
    const o1 = await engine.placeOrder({
      device_id: 'dev-rot',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
    });
    expect(o1.order.retailer_room).toBe('103C');
    await engine.acceptOrderBySeller(o1.order.id, '103C');
    const o1Dash = await engine.getBuyerDashboardData('dev-rot');
    await engine.verifyHandover(
      o1.order.id,
      '103C',
      o1Dash.active_order!.secret_letter!
    );

    // Now recent_seller_rooms is ['101A', '102B', '103C'].
    // Make 102 have the oldest last_assigned_at (null) vs 101 (t+1s) and 103 (t).
    const r101 = await repo.getRetailerByRoom('101A');
    await repo.upsertRetailer({
      ...r101!,
      last_assigned_at: new Date(clock.now() + 1000).toISOString(),
    });

    const o2 = await engine.placeOrder({
      device_id: 'dev-rot',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
    });
    // Fallback picks oldest last_assigned_at -> 102 (null)
    expect(o2.order.retailer_room).toBe('102B');
  });
});

describe('Handover Verification, Fallbacks & Expiry', () => {
  it('completes order on valid secret letter, increments streak (+1), updates recent_seller_rooms, and applies ₹1 commission (credit first, then dues)', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Room 308 starts with credit_balance_inr = 2, unpaid_dues_inr = 0 (204 has offers_delivery = false)
    const view = await engine.placeOrder({
      device_id: 'dev-handover',
      consumer_phone: '9876543210',
      delivery_type: 'delivery',
      consumer_room: '501A',
      items: [{ product_id: 'single-line-notebook', quantity: 1 }],
    });
    expect(view.order.retailer_room).toBe('308C');
    await engine.acceptOrderBySeller(view.order.id, '308C');
    const dash = await engine.getBuyerDashboardData('dev-handover');
    const secret = dash.active_order!.secret_letter!;

    const result = await engine.verifyHandover(view.order.id, '308C', secret);
    expect(result.verified).toBe(true);
    expect(result.order.status).toBe('completed');
    expect(result.consumer?.current_streak).toBe(1);
    expect(result.consumer?.recent_seller_rooms).toEqual(['308C']);

    const r308 = await repo.getRetailerByRoom('308C');
    expect(r308?.completed_orders_count).toBe(1);
    expect(r308?.credit_balance_inr).toBe(1);
    expect(r308?.unpaid_dues_inr).toBe(0);
  });

  it('locks keypad and sets is_flagged=true on 2nd wrong letter tap', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const view = await engine.placeOrder({
      device_id: 'dev-wrong',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    await engine.acceptOrderBySeller(view.order.id, '101A');
    const dash = await engine.getBuyerDashboardData('dev-wrong');
    const secret = dash.active_order!.secret_letter!;
    const wrongLetter = secret === 'A' ? 'K' : 'A';

    const tap1 = await engine.verifyHandover(view.order.id, '101A', wrongLetter);
    expect(tap1.verified).toBe(false);
    expect(tap1.wrong_attempts).toBe(1);
    expect(tap1.is_flagged).toBe(false);
    expect(tap1.remaining_attempts).toBe(1);

    const tap2 = await engine.verifyHandover(view.order.id, '101A', wrongLetter);
    expect(tap2.verified).toBe(false);
    expect(tap2.wrong_attempts).toBe(2);
    expect(tap2.is_flagged).toBe(true);
    expect(tap2.remaining_attempts).toBe(0);

    // 3rd attempt (even with correct letter) is blocked
    await expect(
      engine.verifyHandover(view.order.id, '101A', secret)
    ).rejects.toMatchObject({ code: 'KEYPAD_LOCKED' });
  });

  it('disables receiver-side "I received it" confirmation and completes orders via seller handover verification with ₹1 commission and +1 streak', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const view = await engine.placeOrder({
      device_id: 'dev-buyer-complete',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    await engine.acceptOrderBySeller(view.order.id, '101A');

    clock.advanceMinutes(4);
    await expect(
      engine.completeOrderByBuyer(view.order.id, 'dev-buyer-complete')
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const buyerDash = await engine.getBuyerDashboardData('dev-buyer-complete');
    const res = await engine.verifyHandover(
      view.order.id,
      '101A',
      buyerDash.active_order!.secret_letter!
    );
    expect(res.verified).toBe(true);
    expect(res.order.status).toBe('completed');
    expect(res.consumer?.current_streak).toBe(1);
    expect(res.consumer?.recent_seller_rooms).toEqual(['101A']);

    const r101 = await repo.getRetailerByRoom('101A');
    expect(r101?.unpaid_dues_inr).toBe(1);
    expect(r101?.completed_orders_count).toBe(1);

    const buyerUi = readFileSync(
      resolve(process.cwd(), 'components/BuyerApp.tsx'),
      'utf8'
    );
    expect(buyerUi).not.toContain('I received it');
    expect(buyerUi).not.toContain('I got the product');
  });

  it('auto-expires orders after 20 minutes, restores stock, releases lock, and charges ₹0 / no streak change', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    await engine.placeOrder({
      device_id: 'dev-exp',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 2 }],
    });
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(1);

    clock.advanceMinutes(20);
    const expired = await engine.expireStaleOrders();
    expect(expired).toHaveLength(1);
    expect(expired[0].status).toBe('expired');

    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(3);
    const r101 = await repo.getRetailerByRoom('101A');
    expect(r101?.unpaid_dues_inr).toBe(0);
    const dev = await repo.getConsumerDevice('dev-exp');
    expect(dev?.current_streak).toBe(0);
  });

  it('keeps pending_acceptance requests visible for 5 minutes (300s) and cancels cleanly on consumer withdrawal', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const req1 = await engine.placeOrder({
      device_id: 'dev-pending-5m',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(req1.order.status).toBe('pending_confirmation');
    const createdMs = new Date(req1.order.created_at).getTime();
    const expiresMs = new Date(req1.order.expires_at).getTime();
    expect(expiresMs - createdMs).toBe(5 * 60 * 1000);

    // Still visible and actionable at 4m59s
    clock.advanceMinutes(4);
    await engine.heartbeatRetailer('101A');
    const sellerBeforeExpiry = await engine.getSellerDashboardData('101A');
    expect(sellerBeforeExpiry.active_order?.order.id).toBe(req1.order.id);
    expect(sellerBeforeExpiry.active_order?.order.status).toBe(
      'pending_confirmation'
    );

    // Consumer cancels while pending -> immediately cleared on seller dashboard, 0 strikes, stock restored
    const cancelled = await engine.cancelOrderByBuyer(
      req1.order.id,
      'dev-pending-5m'
    );
    expect(cancelled.order.status).toBe('cancelled_buyer');
    expect(cancelled.consumer.strikes_count).toBe(0);
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(3);

    const sellerAfterCancel = await engine.getSellerDashboardData('101A');
    expect(sellerAfterCancel.active_order).toBeNull();
    expect(sellerAfterCancel.recent_orders[0]?.order.status).toBe(
      'cancelled_buyer'
    );

    // Second request expires after 5 minutes (300s) if unaccepted
    const req2 = await engine.placeOrder({
      device_id: 'dev-pending-5m',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(req2.order.status).toBe('pending_confirmation');
    clock.advanceMinutes(5);
    const expired = await engine.expireStaleOrders();
    expect(expired.some((o) => o.id === req2.order.id)).toBe(true);
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(3);
  });
});

describe('Refusals, Rerouting & Buyer Cancellations', () => {
  it('zeros failing seller stock, logs refusal, charges flat ₹10 penalty (without ₹1 commission), and auto-reroutes when seller taps "Can\'t fulfil"', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Give buyer an initial streak of 3 to verify no streak penalty on buyer
    await repo.upsertConsumerDevice({
      device_id: 'dev-reroute',
      current_streak: 3,
      strikes_count: 0,
      last_strike_at: null,
      frozen_until: null,
      recent_seller_rooms: [],
      refusal_timestamps: [],
    });

    // Both 101 and 204 have Maggi + Tedhe Medhe; give 101 older/null last_assigned_at -> picks 101 first
    const first = await engine.placeOrder({
      device_id: 'dev-reroute',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [
        { product_id: 'maggi-2-min-masala', quantity: 1 },
        { product_id: 'tedhe-medhe', quantity: 1 },
      ],
    });
    expect(first.order.retailer_room).toBe('101A');
    await engine.acceptOrderBySeller(first.order.id, '101A');

    const refusal = await engine.refuseOrderBySeller(first.order.id, '101A');
    expect(refusal.refused_order.status).toBe('refused_seller');
    expect(refusal.penalty_applied_inr).toBe(10);
    // Stock set to 0 on failing seller (never restore phantom stock)
    expect(await repo.getStockItem('101A', 'maggi-2-min-masala')).toBe(0);
    expect(await repo.getStockItem('101A', 'tedhe-medhe')).toBe(0);

    // Flat ₹10 penalty added to unpaid_dues_inr; ₹0 commission and completed_orders_count stays 0
    const r101 = await repo.getRetailerByRoom('101A');
    expect(r101?.unpaid_dues_inr).toBe(10);
    expect(r101?.credit_balance_inr).toBe(0);
    expect(r101?.completed_orders_count).toBe(0);
    expect(refusal.retailer?.unpaid_dues_inr).toBe(10);

    // Rerouted to 204 with rerouted_from_order_id link and no buyer streak penalty
    expect(refusal.rerouted_order?.order.retailer_room).toBe('204B');
    expect(refusal.rerouted_order?.order.rerouted_from_order_id).toBe(
      first.order.id
    );
    const dev = await repo.getConsumerDevice('dev-reroute');
    expect(dev?.current_streak).toBe(3);

    const logs = await repo.listSellerRefusalLogs('101A');
    expect(logs).toHaveLength(1);
    expect(logs[0].penalty_inr).toBe(10);
    expect(logs[0].reason).toBe('out_of_stock');
  });

  it('deducts ₹10 out-of-stock penalty from credit_balance_inr first, freezes seller at unpaid_dues_inr >= 20, and charges ₹0 on pending decline', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // 1. Declining while pending_acceptance restores stock and charges ₹0 penalty
    const pendingOrder = await engine.placeOrder({
      device_id: 'dev-pending-decline',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(pendingOrder.order.retailer_room).toBe('101A');
    const pendingDecline = await engine.refuseOrderBySeller(
      pendingOrder.order.id,
      '101A'
    );
    expect(pendingDecline.penalty_applied_inr).toBe(0);
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(3);
    expect((await repo.getRetailerByRoom('101A'))?.unpaid_dues_inr).toBe(0);

    // 2. Room 308 starts with credit_balance_inr = 2, unpaid_dues_inr = 0.
    // After accepting and refusing as out-of-stock: ₹2 deducted from credit -> 0, remaining ₹8 added to dues -> 8.
    const o308 = await engine.placeOrder({
      device_id: 'dev-credit-penalty',
      consumer_phone: '9876543210',
      delivery_type: 'delivery',
      consumer_room: '501A',
      items: [{ product_id: 'single-line-notebook', quantity: 1 }],
    });
    expect(o308.order.retailer_room).toBe('308C');
    await engine.acceptOrderBySeller(o308.order.id, '308C');
    const ref308 = await engine.refuseOrderBySeller(o308.order.id, '308C');
    expect(ref308.penalty_applied_inr).toBe(10);
    expect(ref308.retailer?.credit_balance_inr).toBe(0);
    expect(ref308.retailer?.unpaid_dues_inr).toBe(8);
    expect(ref308.retailer?.is_frozen).toBe(false);

    // 3. Room 204 starts with unpaid_dues_inr = 5; bump to 10 so one ₹10 penalty pushes dues to 20 -> frozen!
    const r204Init = await repo.getRetailerByRoom('204B');
    await repo.upsertRetailer({ ...r204Init!, unpaid_dues_inr: 10 });
    await engine.updateRetailerSettings('101A', { is_open: false });
    await engine.updateRetailerSettings('308C', { is_open: false });

    const o204 = await engine.placeOrder({
      device_id: 'dev-freeze-penalty',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'red-bull-250ml', quantity: 1 }],
    });
    expect(o204.order.retailer_room).toBe('204B');
    await engine.acceptOrderBySeller(o204.order.id, '204B');

    const ref204 = await engine.refuseOrderBySeller(o204.order.id, '204B');
    expect(ref204.penalty_applied_inr).toBe(10);
    expect(ref204.retailer?.unpaid_dues_inr).toBe(20);
    expect(ref204.retailer?.is_frozen).toBe(true);

    // Room 204 is now frozen and excluded from future place_order routing even with fresh stock
    await engine.updateRetailerStock('204B', 'red-bull-250ml', 5);
    await expect(
      engine.placeOrder({
        device_id: 'dev-after-freeze',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'red-bull-250ml', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });

    // Settling dues in /admin unfreezes Room 204
    const settled204 = await engine.settleRetailerDues('204B');
    expect(settled204.unpaid_dues_inr).toBe(0);
    expect(settled204.is_frozen).toBe(false);
  });

  it('enforces 5-minute wait on "Seller not responding", reroutes first time, and treats 2nd use within 24h as buyer cancellation', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Make 308 also have Maggi + Tedhe Medhe so there are 3 rooms
    await engine.updateRetailerStock('308C', 'maggi-2-min-masala', 5);
    await engine.updateRetailerStock('308C', 'tedhe-medhe', 5);

    const order1 = await engine.placeOrder({
      device_id: 'dev-silent',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [
        { product_id: 'maggi-2-min-masala', quantity: 1 },
        { product_id: 'tedhe-medhe', quantity: 1 },
      ],
    });
    await engine.acceptOrderBySeller(order1.order.id, order1.order.retailer_room);

    clock.advanceMinutes(4);
    await expect(
      engine.reportSellerNotResponding(order1.order.id, 'dev-silent')
    ).rejects.toMatchObject({ code: 'TOO_EARLY' });

    clock.advanceMinutes(1); // 5 minutes elapsed; refresh heartbeats for other rooms
    await engine.heartbeatRetailer('204B');
    await engine.heartbeatRetailer('308C');

    const res1 = await engine.reportSellerNotResponding(
      order1.order.id,
      'dev-silent'
    );
    expect(res1.treated_as_cancellation).toBe(false);
    expect(res1.order.status).toBe('refused_seller');
    expect(res1.rerouted_order).not.toBeNull();
    expect(res1.consumer.strikes_count).toBe(0);

    // Complete a quick order later or test 2nd trigger within 24h directly on the rerouted order
    await engine.acceptOrderBySeller(
      res1.rerouted_order!.order.id,
      res1.rerouted_order!.order.retailer_room
    );
    clock.advanceMinutes(5);
    const res2 = await engine.reportSellerNotResponding(
      res1.rerouted_order!.order.id,
      'dev-silent'
    );
    expect(res2.treated_as_cancellation).toBe(true);
    expect(res2.order.status).toBe('cancelled_buyer');
    expect(res2.rerouted_order).toBeNull();
    expect(res2.consumer.current_streak).toBe(0);
    expect(res2.consumer.strikes_count).toBe(1);
  });

  it('cancelling resets streak, restores stock, charges ₹0, expires strikes >24h, and freezes device for 24h on 2 strikes within 24h', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Give device an initial streak of 5
    await repo.upsertConsumerDevice({
      device_id: 'dev-cancel',
      current_streak: 5,
      strikes_count: 0,
      last_strike_at: null,
      frozen_until: null,
      recent_seller_rooms: [],
      refusal_timestamps: [],
    });

    const o1 = await engine.placeOrder({
      device_id: 'dev-cancel',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 2 }],
    });
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(1);
    await engine.acceptOrderBySeller(o1.order.id, '101A');

    const c1 = await engine.cancelOrderByBuyer(o1.order.id, 'dev-cancel');
    expect(c1.order.status).toBe('cancelled_buyer');
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(3);
    expect(c1.consumer.current_streak).toBe(0);
    expect(c1.consumer.strikes_count).toBe(1);
    expect(c1.consumer.frozen_until).toBeNull();

    // Advance 25 hours -> old strike expires
    clock.advanceHours(25);
    await engine.heartbeatRetailer('101A');

    const o2 = await engine.placeOrder({
      device_id: 'dev-cancel',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    await engine.acceptOrderBySeller(o2.order.id, '101A');
    const c2 = await engine.cancelOrderByBuyer(o2.order.id, 'dev-cancel');
    expect(c2.consumer.strikes_count).toBe(1);
    expect(c2.consumer.frozen_until).toBeNull();

    // Second strike within 24h freezes device for 24h
    clock.advanceHours(2);
    await engine.heartbeatRetailer('101A');
    const o3 = await engine.placeOrder({
      device_id: 'dev-cancel',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    await engine.acceptOrderBySeller(o3.order.id, '101A');
    const c3 = await engine.cancelOrderByBuyer(o3.order.id, 'dev-cancel');
    expect(c3.consumer.strikes_count).toBe(2);
    expect(c3.consumer.frozen_until).not.toBeNull();

    await expect(
      engine.placeOrder({
        device_id: 'dev-cancel',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'CONSUMER_FROZEN' });
  });
});

describe('20-Order Streak Rewards & Seller ₹10 Credit', () => {
  it('claims Tedhe Medhe reward at streak >= 20, resets streak, and grants ₹10 credit (dues first, surplus to credit, ₹0 commission)', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    await repo.upsertConsumerDevice({
      device_id: 'dev-reward',
      current_streak: 20,
      strikes_count: 0,
      last_strike_at: null,
      frozen_until: null,
      recent_seller_rooms: [],
      refusal_timestamps: [],
    });

    // Only keep room 204 open (204 has unpaid_dues_inr = 5, credit_balance_inr = 0, and Tedhe Medhe in stock)
    await engine.updateRetailerSettings('101A', { is_open: false });
    await engine.updateRetailerSettings('308C', { is_open: false });

    const { claim, consumer } = await engine.claimStreakReward(
      'dev-reward',
      'Tedhe Medhe'
    );
    expect(consumer.current_streak).toBe(0);
    expect(claim.gift_type).toBe('Tedhe Medhe');
    expect(claim.assigned_retailer_room).toBe('204B');
    expect(claim.status).toBe('pending');
    expect(claim.fulfilled_at).toBeNull();

    const fulfilled = await engine.fulfillRewardClaim(claim.id, '204B');
    expect(fulfilled.claim.status).toBe('fulfilled');
    expect(fulfilled.claim.fulfilled_at).not.toBeNull();
    // Dues were ₹5 -> reduced to ₹0, remaining ₹5 added to credit_balance_inr
    expect(fulfilled.retailer.unpaid_dues_inr).toBe(0);
    expect(fulfilled.retailer.credit_balance_inr).toBe(5);
  });
});

describe('Admin Controls, Refusal Flagging & Seller Auth', () => {
  it('flags seller in admin when 3+ refusals occur within 24h and respects closed_until temporary closure', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Authenticate seller 101 with valid vs invalid PIN
    await expect(engine.authenticateRetailer('101A', '0000')).rejects.toMatchObject({
      code: 'INVALID_CREDENTIALS',
    });
    const authOk = await engine.authenticateRetailer('101A', '1111');
    expect(authOk.room_number).toBe('101A');
    expect(authOk.is_frozen).toBe(false);

    // Log 3 refusals for room 204 across 3 orders (close 308 temporarily so all 3 route to 204;
    // settle dues if 204 hits the ₹20 freeze cap after the 2nd ₹10 penalty)
    await engine.updateRetailerSettings('308C', { is_open: false });
    for (let i = 0; i < 3; i++) {
      await engine.updateRetailerStock('204B', 'red-bull-250ml', 2);
      const o = await engine.placeOrder({
        device_id: `dev-ref-${i}`,
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'red-bull-250ml', quantity: 1 }],
      });
      expect(o.order.retailer_room).toBe('204B');
      await engine.acceptOrderBySeller(o.order.id, '204B');
      const refRes = await engine.refuseOrderBySeller(o.order.id, '204B');
      if (refRes.retailer?.is_frozen) {
        await engine.settleRetailerDues('204B');
      }
    }
    await engine.updateRetailerSettings('308C', { is_open: true });

    // Also test explicit closed_until blocks routing until timestamp passes
    await engine.updateRetailerStock('101A', 'amul-kool-milk', 5);
    await engine.setRetailerClosedUntil(
      '101A',
      new Date(clock.now() + 60 * 60 * 1000).toISOString()
    );
    await expect(
      engine.placeOrder({
        device_id: 'dev-closed-check',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });

    clock.advanceHours(2);
    await engine.heartbeatRetailer('101A');
    const reopened = await engine.placeOrder({
      device_id: 'dev-closed-check',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(reopened.order.retailer_room).toBe('101A');

    // Verify admin flags seller 204 with >=3 refusals in 24h
    const admin = await engine.getAdminDashboardData();
    const r204 = admin.retailers.find((r) => r.room_number === '204B');
    expect(r204?.refusals_last_24h).toBe(3);
    expect(r204?.is_flagged_high_refusals).toBe(true);
  });

  it('allows self-serve retailer items to go live immediately and lets admin moderate or remove them', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const summaryBefore = await engine.getPublicCatalogSummary();
    expect(summaryBefore.online_sellers_count).toBe(3);

    const selfServe = await engine.addProductForAudit({
      name: 'Cup Noodles Veg',
      category: 'snacks',
      uniform_price_inr: 45,
      created_by_room: '101A',
    });
    expect(selfServe.is_active).toBe(true);
    expect(selfServe.needs_admin_audit).toBe(false);

    const summaryWhileLive = await engine.getPublicCatalogSummary();
    expect(
      summaryWhileLive.products.some((p) => p.id === selfServe.id)
    ).toBe(true);

    const moderated = await engine.auditProduct(selfServe.id, {
      is_removed: true,
    });
    expect(moderated.is_removed).toBe(true);

    const summaryAfter = await engine.getPublicCatalogSummary();
    expect(summaryAfter.products.some((p) => p.id === selfServe.id)).toBe(false);
  });

  it('registers a new seller account with 0-stock inventory, hashed PIN auth, and duplicate-room guard', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const created = await engine.registerRetailer({
      room_number: '502B',
      seller_name: 'Ananya',
      upi_id: 'ananya502@upi',
      pin: '5678',
      offers_delivery: true,
    });
    expect(created.room_number).toBe('502B');
    expect(created.offers_delivery).toBe(true);
    expect(created.unpaid_dues_inr).toBe(0);

    // Authenticates cleanly across devices using Room + PIN
    const authed = await engine.authenticateRetailer('502B', '5678');
    expect(authed.seller_name).toBe('Ananya');

    // Initial stock has all master catalog items at 0
    const dash = await engine.getSellerDashboardData('502B');
    expect(dash.products.length).toBeGreaterThanOrEqual(15);
    expect(dash.products.every((p) => p.quantity === 0)).toBe(true);

    // Duplicate room registration is rejected
    await expect(
      engine.registerRetailer({
        room_number: '502B',
        seller_name: 'Duplicate',
        upi_id: 'dup@upi',
        pin: '9999',
      })
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('Critical Edge Cases: Concurrency, Frozen Unlock, Self-Routing & RLS Isolation', () => {
  it('allows only one buyer to win simultaneous last-1-unit multi-item orders and blocks concurrent same-device orders', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Set Room 101 stock of amul-kool-milk to 1 (only Room 101 stocks amul-kool-milk among open sellers)
    await engine.updateRetailerStock('101A', 'amul-kool-milk', 1);

    const [r1, r2] = await Promise.allSettled([
      engine.placeOrder({
        device_id: 'dev-race-1',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [
          { product_id: 'amul-kool-milk', quantity: 1 },
          { product_id: 'maggi-2-min-masala', quantity: 1 },
        ],
      }),
      engine.placeOrder({
        device_id: 'dev-race-2',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [
          { product_id: 'amul-kool-milk', quantity: 1 },
          { product_id: 'maggi-2-min-masala', quantity: 1 },
        ],
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(0);

    // Concurrent same-device orders across different rooms must also reject the second
    const [s1, s2] = await Promise.allSettled([
      engine.placeOrder({
        device_id: 'dev-same-device',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      }),
      engine.placeOrder({
        device_id: 'dev-same-device',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      }),
    ]);
    expect([s1, s2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const sameDeviceRejected = [s1, s2].find(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(sameDeviceRejected?.reason).toMatchObject({
      code: 'ACTIVE_ORDER_EXISTS',
    });
  });

  it('excludes frozen seller (dues >= 20) until settled in admin and prevents self-routing on pickup or delivery', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Only Room 412 (frozen, dues = 20) is open with cadbury-dairy-milk-10 if we close 101
    await engine.updateRetailerSettings('101A', { is_open: false });
    await engine.updateRetailerSettings('412D', { is_open: true });

    await expect(
      engine.placeOrder({
        device_id: 'dev-frozen-check',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'cadbury-dairy-milk-10', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });

    // Settle dues in admin -> Room 412 unfreezes and becomes eligible
    const settled = await engine.settleRetailerDues('412D');
    expect(settled.is_frozen).toBe(false);
    expect(settled.unpaid_dues_inr).toBe(0);

    // Even when open & unfrozen, buyer in room 412 must never be self-routed (even on pickup)
    await expect(
      engine.placeOrder({
        device_id: 'dev-self-412',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        consumer_room: ' 412d ',
        items: [{ product_id: 'cadbury-dairy-milk-10', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });

    // Different buyer room succeeds and routes to 412
    const order = await engine.placeOrder({
      device_id: 'dev-other-room',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      consumer_room: '505A',
      items: [{ product_id: 'cadbury-dairy-milk-10', quantity: 1 }],
    });
    expect(order.order.retailer_room).toBe('412D');
  });

  it('isolates pin_hash, order_secrets.letter, and consumer_devices from anon & authenticated direct access in SQL schema & RPCs', () => {
    const rlsSql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/0001_hosteldrop_schema_and_rls.sql'),
      'utf8'
    );
    const rpcSql = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/0002_hosteldrop_rpcs.sql'),
      'utf8'
    );

    // Sensitive tables completely revoked from PUBLIC, anon, authenticated
    expect(rlsSql).toContain(
      'REVOKE ALL ON TABLE public.retailer_credentials FROM PUBLIC, anon, authenticated;'
    );
    expect(rlsSql).toContain(
      'REVOKE ALL ON TABLE public.order_secrets FROM PUBLIC, anon, authenticated;'
    );
    expect(rlsSql).toContain(
      'REVOKE ALL ON TABLE public.consumer_devices FROM PUBLIC, anon, authenticated;'
    );
    expect(rlsSql).toContain('REVOKE ALL ON TABLE public.orders FROM PUBLIC, anon;');

    // Device-scoped & secret-returning RPCs must not be executable by anon or authenticated
    expect(rpcSql).toContain(
      'REVOKE ALL ON FUNCTION public.get_my_active_order(text) FROM PUBLIC, anon, authenticated;'
    );
    expect(rpcSql).toContain(
      'REVOKE ALL ON FUNCTION public.get_buyer_dashboard(text) FROM PUBLIC, anon, authenticated;'
    );
    expect(rpcSql).toContain(
      'REVOKE ALL ON FUNCTION public.place_order(text, jsonb, text, text, text[], text) FROM PUBLIC, anon, authenticated;'
    );
  });

  it('restricts all products and writes strictly to snacks, others, and desserts', async () => {
    expect([...PRODUCT_CATEGORIES]).toEqual(['snacks', 'others', 'desserts']);
    const allowed = new Set<string>(PRODUCT_CATEGORIES);
    const seen = new Set<string>();

    for (const item of MASTER_CATALOG) {
      expect(allowed.has(item.category)).toBe(true);
      seen.add(item.category);
    }
    expect(seen).toEqual(allowed);

    const seedSql = readFileSync(
      resolve(process.cwd(), 'supabase/seed.sql'),
      'utf8'
    );
    expect(seedSql).not.toMatch(
      /'[^']+',\s*'[^']+',\s*'(noodles|drinks|stationery)'/
    );

    const migrationSql = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0010_restrict_product_categories.sql'
      ),
      'utf8'
    );
    expect(migrationSql).toContain(
      "CHECK (category IN ('snacks', 'others', 'desserts'))"
    );

    expect(isValidProductCategory('snacks')).toBe(true);
    expect(isValidProductCategory('others')).toBe(true);
    expect(isValidProductCategory('desserts')).toBe(true);
    expect(isValidProductCategory('noodles')).toBe(false);
    expect(isValidProductCategory('drinks')).toBe(false);
    expect(isValidProductCategory('stationery')).toBe(false);

    expect(normalizeProductCategory('noodles', 'maggi')).toBe('snacks');
    expect(normalizeProductCategory('drinks', 'coca-cola')).toBe('others');
    expect(normalizeProductCategory('stationery', 'pen')).toBe('others');
    expect(normalizeProductCategory('snacks', 'lotte-chocopie')).toBe('snacks');
    expect(normalizeProductCategory('', 'lotte-chocopie')).toBe('desserts');

    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    await expect(
      engine.createRetailerProduct('101A', {
        name: 'Legacy Drink',
        category: 'drinks' as unknown as ProductCategory,
        price_inr: 25,
      })
    ).rejects.toThrow(/snacks, others, desserts/i);

    await expect(
      engine.addProductForAudit({
        name: 'Legacy Pen',
        category: 'stationery' as unknown as ProductCategory,
        uniform_price_inr: 15,
      })
    ).rejects.toThrow(/snacks, others, desserts/i);

    const createdDessert = await engine.createRetailerProduct('101A', {
      name: 'Brownie Bite',
      category: 'desserts',
      price_inr: 35,
      quantity: 3,
    });
    expect(createdDessert.product.category).toBe('desserts');

    const updatedCat = await engine.auditProduct(createdDessert.product.id, {
      category: 'others',
    });
    expect(updatedCat.category).toBe('others');
  });

  it('disables silent in-memory fallback when Supabase env vars are set or partial, and tracks last_login_at', async () => {
    const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const origService = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origRepo = globalThis.__hosteldropRepository;
    const origEngine = globalThis.__hosteldropEngine;
    const origSupa = globalThis.__hosteldropSupabaseService;

    try {
      // Partial configuration must throw instead of silently falling back to RAM
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://live-ref.supabase.co';
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      expect(() => assertValidSupabaseConfig()).toThrow(
        /Incomplete Supabase configuration/i
      );
      expect(() => getEngine()).toThrow(/Incomplete Supabase configuration/i);

      // Placeholder configuration must also throw
      process.env.NEXT_PUBLIC_SUPABASE_URL =
        'https://your-project-ref.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'your-supabase-service-role-key';
      expect(() => getEngine()).toThrow(/Incomplete Supabase configuration/i);

      // Full configuration selects SupabaseHostelDropService and clears cached RAM globals
      process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://live-ref.supabase.co';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'live-service-role-secret';
      globalThis.__hosteldropSupabaseService = undefined;
      expect(isUsingSupabaseBackend()).toBe(true);
      const backend = getEngine();
      expect(backend).toBeInstanceOf(SupabaseHostelDropService);
      expect(globalThis.__hosteldropRepository).toBeUndefined();
      expect(globalThis.__hosteldropEngine).toBeUndefined();
    } finally {
      if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
      if (origAnon === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
      if (origService === undefined)
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origService;
      globalThis.__hosteldropRepository = origRepo;
      globalThis.__hosteldropEngine = origEngine;
      globalThis.__hosteldropSupabaseService = origSupa;
    }

    // Verify last_login_at is recorded for both retailers and consumers
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });
    clock.advanceMinutes(7);

    const loggedRetailer = await engine.authenticateRetailer('101A', '1111');
    expect(loggedRetailer.last_login_at).toBe(
      new Date(clock.now()).toISOString()
    );

    const loggedConsumer = await engine.registerBuyerWithPhone({
      phone_number: '9123456789',
      room_number: '515A',
    });
    expect(loggedConsumer.last_login_at).toBe(
      new Date(clock.now()).toISOString()
    );

    // Verify 0012 SQL migration adds last_login_at & 5-minute pending_acceptance window
    const migration0001 = readFileSync(
      resolve(process.cwd(), 'supabase/migrations/0001_hosteldrop_schema_and_rls.sql'),
      'utf8'
    );
    expect(migration0001).toContain('last_login_at timestamptz NULL');

    const migration0012 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0012_supabase_persistence_and_last_login.sql'
      ),
      'utf8'
    );
    expect(migration0012).toContain('ADD COLUMN IF NOT EXISTS last_login_at');

    const serviceSource = readFileSync(
      resolve(process.cwd(), 'lib/supabase/service.ts'),
      'utf8'
    );
    expect(serviceSource).toContain('PGRST204');
    expect(serviceSource).toContain("isMissingColumnError(updErr, 'last_login_at')");
    expect(migration0012).toContain("interval '5 minutes'");
  });

  it('never auto-seeds default products or dummy rooms on startup and performs real product delete', async () => {
    const origUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const origAnon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    const origService = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const origNodeEnv = process.env.NODE_ENV;
    const origAllowMem = process.env.ALLOW_IN_MEMORY_FALLBACK;
    const origRepo = globalThis.__hosteldropRepository;
    const origEngine = globalThis.__hosteldropEngine;
    const origSupa = globalThis.__hosteldropSupabaseService;

    try {
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.ALLOW_IN_MEMORY_FALLBACK;
      globalThis.__hosteldropRepository = undefined;
      globalThis.__hosteldropEngine = undefined;
      globalThis.__hosteldropSupabaseService = undefined;

      // In dev/prod runtime without Supabase credentials, refuse silent RAM fallback
      (process.env as Record<string, string | undefined>).NODE_ENV = 'development';
      expect(() => getEngine()).toThrow(/not configured in \.env\.local/i);

      // Even when explicitly allowed in memory, startup repository is strictly empty (zero auto-seeded items/rooms)
      process.env.ALLOW_IN_MEMORY_FALLBACK = 'true';
      const emptyEngine = getEngine() as HostelDropEngine;
      const summary = await emptyEngine.getPublicCatalogSummary();
      expect(summary.products).toHaveLength(0);
      expect(summary.online_sellers_count).toBe(0);
    } finally {
      if (origUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      else process.env.NEXT_PUBLIC_SUPABASE_URL = origUrl;
      if (origAnon === undefined)
        delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = origAnon;
      if (origService === undefined)
        delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = origService;
      if (origNodeEnv === undefined)
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
      if (origAllowMem === undefined)
        delete process.env.ALLOW_IN_MEMORY_FALLBACK;
      else process.env.ALLOW_IN_MEMORY_FALLBACK = origAllowMem;
      globalThis.__hosteldropRepository = origRepo;
      globalThis.__hosteldropEngine = origEngine;
      globalThis.__hosteldropSupabaseService = origSupa;
    }

    // Hard delete removes unreferenced products; ordered products remain soft-deleted
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    const added = await engine.addProductForAudit({
      name: 'maggie',
      category: 'snacks',
      uniform_price_inr: 24,
      is_active: true,
    });
    await engine.removeProductByAdmin('tedhe-medhe');
    expect(await repo.getProductById('tedhe-medhe')).toBeNull();

    await engine.updateRetailerStock('101A', added.id, 3);
    await engine.placeOrder({
      device_id: 'dev-delete-check',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: added.id, quantity: 1 }],
    });
    const softRemoved = await engine.removeProductByAdmin(added.id);
    expect(softRemoved.is_removed).toBe(true);
    expect(softRemoved.is_active).toBe(false);
    const adminAfter = await engine.getAdminDashboardData();
    expect(adminAfter.products.some((p) => p.id === added.id)).toBe(false);

    const serviceSource = readFileSync(
      resolve(process.cwd(), 'lib/supabase/service.ts'),
      'utf8'
    );
    expect(serviceSource).toMatch(/\.from\('products'\)\s*\.delete\(\)/);
    expect(serviceSource).not.toContain('createInitialSmsSenderNumbers');
    expect(serviceSource).not.toContain("from('sms_sender_numbers')");
    expect(serviceSource).not.toContain('admin_set_active_sms_sender');
  });

  it('uses Knock Knock copy instead of HostelDrop in Spin Wheel defaults and SMS/migration text', () => {
    const constantsSource = readFileSync(
      resolve(process.cwd(), 'lib/engine/constants.ts'),
      'utf8'
    );
    expect(constantsSource).not.toContain('HostelDrop');
    expect(constantsSource).toContain('Knock Knock');

    const migration0013 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0013_fix_spin_and_request_permissions.sql'
      ),
      'utf8'
    );
    expect(migration0013).toContain(
      'Admin-fulfilled Knock Knock 20-order streak spin reward.'
    );
  });

  it('supports concurrent active/pending orders per retailer, item-level stock availability, and orderId-scoped handover verification', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Room 101 exclusively holds amul-kool-milk; give it stock 2 and maggi stock 3
    await engine.updateRetailerStock('101A', 'amul-kool-milk', 2);
    await engine.updateRetailerStock('101A', 'maggi-2-min-masala', 3);
    // Take Room 204 offline so all maggi/amul-kool orders route to Room 101
    await engine.updateRetailerSettings('204B', { is_open: false });

    // Order 1: Buyer A orders 1 Amul Kool -> Room 101 accepts it (status = active)
    const order1 = await engine.placeOrder({
      device_id: 'dev-concurrent-1',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(order1.order.retailer_room).toBe('101A');
    await engine.acceptOrderBySeller(order1.order.id, '101A');
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(1);

    // Catalog must NOT mark Room 101 busy while Order 1 is active
    const catalogWhileActive = await engine.getPublicCatalogSummary();
    const amulListing = catalogWhileActive.listings.find(
      (l) => l.retailer_room === '101A' && l.product_id === 'amul-kool-milk'
    );
    expect(amulListing?.is_busy).toBe(false);
    expect(amulListing?.quantity).toBe(1);

    // Order 2: Buyer B orders remaining 1 Amul Kool from Room 101 while Order 1 is active
    const order2 = await engine.placeOrder({
      device_id: 'dev-concurrent-2',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(order2.order.retailer_room).toBe('101A');
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(0);

    // Now Amul Kool stock is 0 -> unavailable for Order 3, even though Room 101 is open
    await expect(
      engine.placeOrder({
        device_id: 'dev-concurrent-3',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });

    // Meanwhile, Maggi still has stock 3 in Room 101 -> Order 3 for Maggi succeeds concurrently!
    const order3 = await engine.placeOrder({
      device_id: 'dev-concurrent-3',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
    });
    expect(order3.order.retailer_room).toBe('101A');

    // Seller dashboard lists all 3 concurrent open orders (1 active + 2 pending_acceptance)
    const sellerDash = await engine.getSellerDashboardData('101A');
    expect(sellerDash.active_orders).toHaveLength(3);
    expect(sellerDash.active_orders.map((o) => o.order.id).sort()).toEqual(
      [order1.order.id, order2.order.id, order3.order.id].sort()
    );

    // Declining pending Order 2 restores Amul Kool stock to 1 so a new order can buy it
    await engine.refuseOrderBySeller(order2.order.id, '101A');
    expect(await repo.getStockItem('101A', 'amul-kool-milk')).toBe(1);

    const order4 = await engine.placeOrder({
      device_id: 'dev-concurrent-4',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'amul-kool-milk', quantity: 1 }],
    });
    expect(order4.order.retailer_room).toBe('101A');
    await engine.acceptOrderBySeller(order4.order.id, '101A');

    // Scoped handover verification: 2 wrong taps on order1 lock ONLY order1, not order4
    const dev1Dash = await engine.getBuyerDashboardData('dev-concurrent-1');
    const dev4Dash = await engine.getBuyerDashboardData('dev-concurrent-4');
    const wrongLetter1 = (['A', 'K', 'P', 'T'] as const).find(
      (l) => l !== dev1Dash.active_order!.secret_letter
    )!;
    await engine.verifyHandover(order1.order.id, '101A', wrongLetter1);
    const lockRes = await engine.verifyHandover(
      order1.order.id,
      '101A',
      wrongLetter1
    );
    expect(lockRes.is_flagged).toBe(true);

    // Order 4 still verifies cleanly with its own secret_letter
    const okRes = await engine.verifyHandover(
      order4.order.id,
      '101A',
      dev4Dash.active_order!.secret_letter!
    );
    expect(okRes.verified).toBe(true);
    expect(okRes.order.status).toBe('completed');

    // Manually taking Room 101 offline hides it from new orders
    await engine.updateRetailerSettings('101A', { is_open: false });
    await expect(
      engine.placeOrder({
        device_id: 'dev-concurrent-5',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 1 }],
      })
    ).rejects.toMatchObject({ code: 'NO_ELIGIBLE_RETAILER' });
  });

  it('keeps independent 5m/3m/20m timers, stock restoration on partial expiry, and delivery WhatsApp handoff across concurrent orders', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Only Room 101 open, with 3 Tedhe Medhe in stock
    await engine.updateRetailerSettings('204B', { is_open: false });
    await engine.updateRetailerStock('101A', 'tedhe-medhe', 3);

    // At T=0: Order A (Room-to-Room delivery, qty 1) arrives
    const orderA = await engine.placeOrder({
      device_id: 'dev-timer-a',
      consumer_phone: '9876543210',
      delivery_type: 'delivery',
      consumer_room: '501A',
      items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
    });
    expect(await repo.getStockItem('101A', 'tedhe-medhe')).toBe(2);

    // Advance 2m: Retailer accepts Order A (its 20m active timer starts at T+2m -> T+22m)
    clock.advanceMinutes(2);
    const acceptedA = await engine.acceptOrderBySeller(orderA.order.id, '101A');
    expect(acceptedA.order.status).toBe('active');
    expect(
      new Date(acceptedA.order.expires_at).getTime() -
        new Date(acceptedA.order.accepted_at!).getTime()
    ).toBe(20 * 60 * 1000);

    // At T+2m: Order B (Self-Pickup, qty 2) arrives concurrently while Order A is active
    const orderB = await engine.placeOrder({
      device_id: 'dev-timer-b',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'tedhe-medhe', quantity: 2 }],
    });
    expect(orderB.order.retailer_room).toBe('101A');
    // Stock is now 0 -> Order C requesting 1 more cannot over-commit and returns clear reservation message
    expect(await repo.getStockItem('101A', 'tedhe-medhe')).toBe(0);
    await expect(
      engine.placeOrder({
        device_id: 'dev-timer-c',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
      })
    ).rejects.toMatchObject({
      code: 'NO_ELIGIBLE_RETAILER',
      message: expect.stringContaining('Out of stock / reserved by another order'),
    });

    // Buyer A dashboard reveals retailer_phone for Room-to-Room delivery; Buyer B is still pending (hidden)
    const buyerADash = await engine.getBuyerDashboardData('dev-timer-a');
    expect(buyerADash.active_order?.order.status).toBe('active');
    expect(buyerADash.active_order?.retailer_phone).toBe('+919800000101');
    const buyerBDashPending = await engine.getBuyerDashboardData('dev-timer-b');
    expect(buyerBDashPending.active_order?.retailer_phone).toBeNull();
    expect(buyerBDashPending.active_order?.retailer_name).toBe('');

    // Receiver-side confirmation is disabled; Order A stays active across 5m without buyer confirmation
    clock.advanceMinutes(2);
    await expect(
      engine.completeOrderByBuyer(orderA.order.id, 'dev-timer-a')
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    // At T+7m (5m since Order B placed, 5m since Order A accepted):
    // Order B expires after 5m and restores ONLY its 2 units; Order A stays active!
    clock.advanceMinutes(3);
    const sellerDash = await engine.getSellerDashboardData('101A');
    expect(sellerDash.active_orders).toHaveLength(1);
    expect(sellerDash.active_orders[0].order.id).toBe(orderA.order.id);
    expect(await repo.getStockItem('101A', 'tedhe-medhe')).toBe(2);

    // Seller completes Order A via handover verification cleanly
    const completedA = await engine.verifyHandover(
      orderA.order.id,
      '101A',
      buyerADash.active_order!.secret_letter!
    );
    expect(completedA.order.status).toBe('completed');

    // Verify SellerApp UI exposes multi-order Incoming Order Requests & Active Orders In Progress
    const sellerUiSource = readFileSync(
      resolve(process.cwd(), 'components/SellerApp.tsx'),
      'utf8'
    );
    expect(sellerUiSource).toContain('Incoming Order Requests');
    expect(sellerUiSource).toContain('Incoming Requests (');
    expect(sellerUiSource).toContain('Active Orders In Progress');
    expect(sellerUiSource).toContain('alertedOrderIdsRef');
    expect(sellerUiSource).toContain('arrivalToasts');
    expect(sellerUiSource).toContain('dashboardFetchSeqRef');
    expect(sellerUiSource).toContain('Incoming Order Alert');
    expect(sellerUiSource).not.toContain('lastAlertedOrderIdRef');
    expect(sellerUiSource).not.toContain('primaryPendingOrder');

    // Accepting 2nd order while 1st order is active leaves BOTH active independently,
    // and simultaneous Promise.all arrivals for multiple consumers all persist in active_orders.
    await engine.updateRetailerStock('101A', 'tedhe-medhe', 6);
    const [sim1, sim2, sim3] = await Promise.all([
      engine.placeOrder({
        device_id: 'dev-sim-1',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
      }),
      engine.placeOrder({
        device_id: 'dev-sim-2',
        consumer_phone: '9876543210',
        delivery_type: 'delivery',
        consumer_room: '502B',
        items: [{ product_id: 'tedhe-medhe', quantity: 2 }],
      }),
      engine.placeOrder({
        device_id: 'dev-sim-3',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'tedhe-medhe', quantity: 1 }],
      }),
    ]);
    expect(await repo.getStockItem('101A', 'tedhe-medhe')).toBe(2);

    const dashAllPending = await engine.getSellerDashboardData('101A');
    const pendingSimIds = dashAllPending.active_orders
      .filter((v) => v.order.status === 'pending_confirmation')
      .map((v) => v.order.id);
    expect(pendingSimIds).toEqual(
      expect.arrayContaining([sim1.order.id, sim2.order.id, sim3.order.id])
    );

    await engine.acceptOrderBySeller(sim1.order.id, '101A');
    await engine.acceptOrderBySeller(sim2.order.id, '101A');
    const dashBothActive = await engine.getSellerDashboardData('101A');
    const activeIds = dashBothActive.active_orders
      .filter((v) => v.order.status === 'active')
      .map((v) => v.order.id);
    expect(activeIds).toContain(sim1.order.id);
    expect(activeIds).toContain(sim2.order.id);
    // Order #3 remains untouched in pending state until accepted or rejected
    expect(
      dashBothActive.active_orders.find((v) => v.order.id === sim3.order.id)
        ?.order.status
    ).toBe('pending_confirmation');

    const migration0016 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0016_multi_order_accept_and_popup_fix.sql'
      ),
      'utf8'
    );
    expect(migration0016).toContain('DROP INDEX IF EXISTS public.idx_orders_one_active_per_retailer');
    expect(migration0016).toContain('accept_order_seller');
    expect(migration0016).toContain('get_seller_dashboard');
    expect(migration0016).toContain('_place_order_core');
    expect(migration0016).toContain('v_bag_product_ids');
  });

  it('allows unlimited different consumers to order the exact same product from one seller until available_qty is exhausted, then reports "Only X left in stock"', async () => {
    const clock = createClock();
    const repo = createSeededRepository(new Date(clock.now()).toISOString());
    const engine = new HostelDropEngine({ repository: repo, now: clock.now });

    // Take Room 204 offline and give Room 101 stock = 10 of Maggi 2-Min Masala
    await engine.updateRetailerSettings('204B', { is_open: false });
    await engine.updateRetailerStock('101A', 'maggi-2-min-masala', 10);

    // 4 different consumers simultaneously order 2 units each of the exact same product (total = 8)
    const batch = await Promise.all([
      engine.placeOrder({
        device_id: 'dev-same-sku-1',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
      }),
      engine.placeOrder({
        device_id: 'dev-same-sku-2',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
      }),
      engine.placeOrder({
        device_id: 'dev-same-sku-3',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
      }),
      engine.placeOrder({
        device_id: 'dev-same-sku-4',
        consumer_phone: '9876543210',
        delivery_type: 'delivery',
        consumer_room: '509A',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 2 }],
      }),
    ]);

    expect(batch).toHaveLength(4);
    for (const view of batch) {
      expect(view.order.retailer_room).toBe('101A');
    }
    expect(await repo.getStockItem('101A', 'maggi-2-min-masala')).toBe(2);

    // Catalog still shows Room 101 eligible with 2 left in stock (never blocked as busy)
    const summary = await engine.getPublicCatalogSummary();
    const maggiProduct = summary.products.find(
      (p) => p.id === 'maggi-2-min-masala'
    );
    expect(maggiProduct?.available_in_eligible_rooms).toBe(1);
    expect(maggiProduct?.max_single_room_quantity).toBe(2);

    // Consumer 5 asking for 3 units gets clear item-level "Only 2 left in stock" error (not seller unavailable)
    await expect(
      engine.placeOrder({
        device_id: 'dev-same-sku-5',
        consumer_phone: '9876543210',
        delivery_type: 'pickup',
        target_retailer_room: '101A',
        items: [{ product_id: 'maggi-2-min-masala', quantity: 3 }],
      })
    ).rejects.toMatchObject({
      code: 'NO_ELIGIBLE_RETAILER',
      message: expect.stringContaining('Only 2 left in stock'),
    });

    // Cancelling Consumer 1's pending order releases its 2 units back (2 -> 4), so Consumer 5's 3-unit order now succeeds
    await engine.cancelOrderByBuyer(batch[0].order.id, 'dev-same-sku-1');
    expect(await repo.getStockItem('101A', 'maggi-2-min-masala')).toBe(4);

    const fifthOrder = await engine.placeOrder({
      device_id: 'dev-same-sku-5',
      consumer_phone: '9876543210',
      delivery_type: 'pickup',
      items: [{ product_id: 'maggi-2-min-masala', quantity: 3 }],
    });
    expect(fifthOrder.order.retailer_room).toBe('101A');
    expect(await repo.getStockItem('101A', 'maggi-2-min-masala')).toBe(1);

    const migration0017 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0017_same_product_concurrent_stock_and_expiry.sql'
      ),
      'utf8'
    );
    expect(migration0017).toContain('DROP INDEX IF EXISTS public.idx_orders_one_active_per_retailer');
    expect(migration0017).toContain('Only %s left in stock');
    expect(migration0017).toContain('pending_confirmation');
  });

  it('enforces strict 101A–930D uppercase room numbers everywhere and verifies 0018/0019 SQL migrations', async () => {
    const { normalizeRoomNumber, isValidRoomNumber } = await import('./crypto');
    expect(normalizeRoomNumber(' 714d ')).toBe('714D');
    expect(normalizeRoomNumber('101a')).toBe('101A');
    expect(normalizeRoomNumber('930d')).toBe('930D');
    expect(isValidRoomNumber('714D')).toBe(true);
    expect(isValidRoomNumber('101A')).toBe(true);
    expect(isValidRoomNumber('930D')).toBe(true);

    for (const invalid of ['714', '714E', '014A', '100A', '931B', '999D', '12A', '7141A']) {
      expect(isValidRoomNumber(invalid)).toBe(false);
      expect(() => normalizeRoomNumber(invalid)).toThrow(
        'Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).'
      );
    }

    const migration0018 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0018_strict_room_number_101_930_abcd.sql'
      ),
      'utf8'
    );
    expect(migration0018).toContain('_is_valid_room_number');
    expect(migration0018).toContain('retailers_room_number_check');
    expect(migration0018).toContain('UPPER(btrim(room_number))'.toLowerCase());

    const migration0019 = readFileSync(
      resolve(
        process.cwd(),
        'supabase/migrations/0019_persistent_online_no_heartbeat_expiry.sql'
      ),
      'utf8'
    );
    expect(migration0019).toContain('get_catalog_availability');
    expect(migration0019).toContain('_place_order_core');
    expect(migration0019).toContain('claim_streak_reward');
    expect(migration0019).not.toContain("interval '3 minutes'");
  });
});
