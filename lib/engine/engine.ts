import {
  BUYER_FREEZE_DURATION_MS,
  BUYER_FREEZE_STRIKE_THRESHOLD,
  BUYER_NOT_RESPONDING_FALLBACK_MS,
  BUYER_RECEIVED_FALLBACK_MS,
  BUYER_REFUSAL_WINDOW_MS,
  COMMISSION_INR,
  DELIVERY_FEE_INR,
  MAX_WRONG_SECRET_ATTEMPTS,
  ORDER_EXPIRY_MS,
  PICKUP_FEE_INR,
  RECENT_SELLER_ROOMS_LIMIT,
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  RETAILER_HEARTBEAT_TTL_MS,
  REWARD_SELLER_CREDIT_INR,
  SELLER_REFUSAL_FLAG_THRESHOLD,
  SELLER_REFUSAL_FLAG_WINDOW_MS,
  STREAK_REWARD_THRESHOLD,
  STRIKE_WINDOW_MS,
} from './constants';
import { generateId, hashPin, pickRandomSecretLetter, verifyPin } from './crypto';
import { EngineError } from './errors';
import type { EngineRepository, EngineStore } from './repository';
import type {
  BagLineInput,
  BuyerOrderView,
  ConsumerDevice,
  DeliveryType,
  Order,
  OrderItem,
  PlaceOrderInput,
  Product,
  ProductCategory,
  PublicRetailerView,
  Retailer,
  RewardClaim,
  RewardGiftType,
  RoutingBlockingItem,
  RoutingDiagnostics,
  SecretLetter,
  SellerOrderView,
  SellerRefusalLog,
  Timestamp,
} from './types';

function toMs(ts: Timestamp): number {
  return new Date(ts).getTime();
}

function toIso(ms: number): Timestamp {
  return new Date(ms).toISOString();
}

export function isRetailerFrozen(
  retailer: Pick<Retailer, 'unpaid_dues_inr'>
): boolean {
  return retailer.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR;
}

export function toPublicRetailerView(retailer: Retailer): PublicRetailerView {
  return {
    ...retailer,
    is_frozen: isRetailerFrozen(retailer),
  };
}

export interface EngineOptions {
  repository: EngineRepository;
  now?: () => number;
  random?: () => number;
}

export interface CatalogProductView extends Product {
  available_in_eligible_rooms: number;
  max_single_room_quantity: number;
  delivery_available: boolean;
}

export interface VerifyHandoverResult {
  verified: boolean;
  order: Order;
  wrong_attempts: number;
  is_flagged: boolean;
  remaining_attempts: number;
  consumer?: ConsumerDevice;
}

export interface RefusalRerouteResult {
  refused_order: Order;
  rerouted_order: BuyerOrderView | null;
  routing_diagnostics: RoutingDiagnostics | null;
}

export interface BuyerNotRespondingResult {
  treated_as_cancellation: boolean;
  order: Order;
  rerouted_order: BuyerOrderView | null;
  routing_diagnostics: RoutingDiagnostics | null;
  consumer: ConsumerDevice;
}

export interface AdminRetailerSummary extends PublicRetailerView {
  refusals_last_24h: number;
  is_flagged_high_refusals: boolean;
}

export class HostelDropEngine {
  readonly repository: EngineRepository;
  private readonly nowFn: () => number;
  private readonly randomFn: () => number;

  constructor(options: EngineOptions) {
    this.repository = options.repository;
    this.nowFn = options.now ?? (() => Date.now());
    this.randomFn = options.random ?? Math.random;
  }

  private nowMs(): number {
    return this.nowFn();
  }

  private isRetailerBaseAvailable(
    retailer: Retailer,
    nowMs: number,
    options: {
      activeRoomSet: Set<string>;
      excludedRooms: Set<string>;
      consumerRoom: string | null;
      deliveryType: DeliveryType;
    }
  ): boolean {
    if (!retailer.is_open) return false;
    if (isRetailerFrozen(retailer)) return false;
    if (retailer.closed_until !== null && toMs(retailer.closed_until) > nowMs) {
      return false;
    }
    if (nowMs - toMs(retailer.last_seen) > RETAILER_HEARTBEAT_TTL_MS) {
      return false;
    }
    if (options.activeRoomSet.has(retailer.room_number)) {
      return false;
    }
    if (options.excludedRooms.has(retailer.room_number)) {
      return false;
    }
    if (
      options.consumerRoom &&
      retailer.room_number.trim().toLowerCase() ===
        options.consumerRoom.trim().toLowerCase()
    ) {
      return false;
    }
    if (options.deliveryType === 'delivery' && !retailer.offers_delivery) {
      return false;
    }
    return true;
  }

  private async ensureConsumerDevice(
    store: EngineStore,
    deviceId: string
  ): Promise<ConsumerDevice> {
    const trimmed = deviceId.trim();
    if (!trimmed) {
      throw new EngineError('INVALID_INPUT', 'device_id is required.');
    }
    const existing = await store.getConsumerDevice(trimmed);
    if (existing) {
      return existing;
    }
    const created: ConsumerDevice = {
      device_id: trimmed,
      current_streak: 0,
      strikes_count: 0,
      last_strike_at: null,
      frozen_until: null,
      recent_seller_rooms: [],
      refusal_timestamps: [],
    };
    return store.upsertConsumerDevice(created);
  }

  private async expireStaleOrdersInternal(
    store: EngineStore,
    nowMs: number
  ): Promise<Order[]> {
    const activeOrders = await store.listOrders({ status: 'active' });
    const expired: Order[] = [];
    for (const order of activeOrders) {
      if (toMs(order.expires_at) <= nowMs) {
        const updated: Order = { ...order, status: 'expired' };
        await store.updateOrder(updated);
        const items = await store.getOrderItems(order.id);
        if (items.length > 0) {
          await store.adjustStockItems(
            order.retailer_room,
            items.map((item) => ({
              product_id: item.product_id,
              delta: item.quantity,
            }))
          );
        }
        expired.push(updated);
      }
    }
    return expired;
  }

  async expireStaleOrders(): Promise<Order[]> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction((store) =>
      this.expireStaleOrdersInternal(store, nowMs)
    );
  }

  async getOrCreateConsumerDevice(deviceId: string): Promise<ConsumerDevice> {
    return this.repository.runInTransaction((store) =>
      this.ensureConsumerDevice(store, deviceId)
    );
  }

  async getPublicCatalogSnapshot(): Promise<CatalogProductView[]> {
    const summary = await this.getPublicCatalogSummary();
    return summary.products;
  }

  async getPublicCatalogSummary(): Promise<{
    products: CatalogProductView[];
    online_sellers_count: number;
    eligible_sellers_count: number;
    delivery_sellers_count: number;
  }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      const [products, retailers, activeOrders, allStock] = await Promise.all([
        store.listProducts(),
        store.listRetailers(),
        store.listOrders({ status: 'active' }),
        store.listAllStock(),
      ]);

      const activeRoomSet = new Set(activeOrders.map((o) => o.retailer_room));
      const onlineRooms = retailers.filter(
        (r) =>
          r.is_open &&
          !isRetailerFrozen(r) &&
          (r.closed_until === null || toMs(r.closed_until) <= nowMs) &&
          nowMs - toMs(r.last_seen) <= RETAILER_HEARTBEAT_TTL_MS
      );
      const eligibleRooms = retailers.filter((r) =>
        this.isRetailerBaseAvailable(r, nowMs, {
          activeRoomSet,
          excludedRooms: new Set(),
          consumerRoom: null,
          deliveryType: 'pickup',
        })
      );

      const eligibleRoomMap = new Map(
        eligibleRooms.map((r) => [r.room_number, r])
      );
      const stockByRoomProduct = new Map<string, number>();
      for (const s of allStock) {
        stockByRoomProduct.set(`${s.retailer_room}::${s.product_id}`, s.quantity);
      }

      const catalogProducts = products
        .filter((p) => p.is_active)
        .map((product) => {
          let roomsWithStock = 0;
          let maxQty = 0;
          let deliveryAvailable = false;

          for (const room of eligibleRoomMap.values()) {
            const qty =
              stockByRoomProduct.get(`${room.room_number}::${product.id}`) ?? 0;
            if (qty > 0) {
              roomsWithStock += 1;
              if (qty > maxQty) maxQty = qty;
              if (room.offers_delivery) deliveryAvailable = true;
            }
          }

          return {
            ...product,
            available_in_eligible_rooms: roomsWithStock,
            max_single_room_quantity: maxQty,
            delivery_available: deliveryAvailable,
          };
        });

      return {
        products: catalogProducts,
        online_sellers_count: onlineRooms.length,
        eligible_sellers_count: eligibleRooms.length,
        delivery_sellers_count: onlineRooms.filter((r) => r.offers_delivery).length,
      };
    });
  }

  private async normalizeBagLines(
    store: EngineStore,
    rawItems: BagLineInput[]
  ): Promise<Array<{ product: Product; quantity: number }>> {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      throw new EngineError('INVALID_INPUT', 'Bag must contain at least one item.');
    }

    const merged = new Map<string, number>();
    for (const line of rawItems) {
      if (
        !line.product_id ||
        !Number.isInteger(line.quantity) ||
        line.quantity <= 0
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          'Each bag item must have a valid product_id and positive integer quantity.'
        );
      }
      merged.set(line.product_id, (merged.get(line.product_id) ?? 0) + line.quantity);
    }

    const resolved: Array<{ product: Product; quantity: number }> = [];
    for (const [productId, quantity] of merged.entries()) {
      const product = await store.getProductById(productId);
      if (!product) {
        throw new EngineError(
          'PRODUCT_NOT_FOUND',
          `Product '${productId}' does not exist.`
        );
      }
      if (!product.is_active) {
        throw new EngineError(
          'PRODUCT_INACTIVE',
          `Product '${product.name}' is currently inactive.`
        );
      }
      resolved.push({ product, quantity });
    }
    return resolved;
  }

  private async selectEligibleRetailer(
    store: EngineStore,
    params: {
      bagLines: Array<{ product: Product; quantity: number }>;
      deliveryType: DeliveryType;
      consumerRoom: string | null;
      recentSellerRooms: string[];
      excludedRooms: Set<string>;
      nowMs: number;
    }
  ): Promise<
    | { ok: true; retailer: Retailer }
    | { ok: false; diagnostics: RoutingDiagnostics }
  > {
    const [retailers, activeOrders, allStock] = await Promise.all([
      store.listRetailers(),
      store.listOrders({ status: 'active' }),
      store.listAllStock(),
    ]);

    const activeRoomSet = new Set(activeOrders.map((o) => o.retailer_room));
    const stockMap = new Map<string, number>();
    for (const s of allStock) {
      stockMap.set(`${s.retailer_room}::${s.product_id}`, s.quantity);
    }

    const baseEligible = retailers.filter((r) =>
      this.isRetailerBaseAvailable(r, params.nowMs, {
        activeRoomSet,
        excludedRooms: params.excludedRooms,
        consumerRoom: params.consumerRoom,
        deliveryType: params.deliveryType,
      })
    );

    const fullyStocked = baseEligible.filter((retailer) =>
      params.bagLines.every(
        (line) =>
          (stockMap.get(`${retailer.room_number}::${line.product.id}`) ?? 0) >=
          line.quantity
      )
    );

    if (fullyStocked.length > 0) {
      fullyStocked.sort((a, b) => {
        const aTime = a.last_assigned_at ? toMs(a.last_assigned_at) : -Infinity;
        const bTime = b.last_assigned_at ? toMs(b.last_assigned_at) : -Infinity;
        if (aTime !== bTime) return aTime - bTime;
        return a.room_number.localeCompare(b.room_number);
      });

      const recentSet = new Set(params.recentSellerRooms);
      const outsideRecent = fullyStocked.filter(
        (r) => !recentSet.has(r.room_number)
      );
      const chosen =
        outsideRecent.length > 0 ? outsideRecent[0] : fullyStocked[0];
      return { ok: true, retailer: chosen };
    }

    // Build diagnostic details explaining which item(s) prevent single-room fulfillment.
    const maxAvailPerItem = params.bagLines.map((line) => {
      let maxAvail = 0;
      for (const r of baseEligible) {
        const qty = stockMap.get(`${r.room_number}::${line.product.id}`) ?? 0;
        if (qty > maxAvail) maxAvail = qty;
      }
      return { line, maxAvail };
    });

    const insufficientItems: RoutingBlockingItem[] = maxAvailPerItem
      .filter((entry) => entry.maxAvail < entry.line.quantity)
      .map((entry) => ({
        product_id: entry.line.product.id,
        product_name: entry.line.product.name,
        requested_quantity: entry.line.quantity,
        max_available_in_any_eligible_room: entry.maxAvail,
        reason: 'insufficient_stock',
      }));

    let blockingItems: RoutingBlockingItem[] = insufficientItems;

    if (blockingItems.length === 0 && baseEligible.length > 0) {
      // Every item exists individually in some eligible room, but no single room has all of them.
      // Pick the best-matching eligible room and report the remaining items missing from that room.
      let bestRoom = baseEligible[0];
      let bestMatchedCount = -1;
      let bestMatchedQty = -1;

      for (const room of baseEligible) {
        let matchedCount = 0;
        let matchedQty = 0;
        for (const line of params.bagLines) {
          const qty = stockMap.get(`${room.room_number}::${line.product.id}`) ?? 0;
          if (qty >= line.quantity) {
            matchedCount += 1;
            matchedQty += line.quantity;
          }
        }
        if (
          matchedCount > bestMatchedCount ||
          (matchedCount === bestMatchedCount && matchedQty > bestMatchedQty)
        ) {
          bestMatchedCount = matchedCount;
          bestMatchedQty = matchedQty;
          bestRoom = room;
        }
      }

      blockingItems = params.bagLines
        .filter(
          (line) =>
            (stockMap.get(`${bestRoom.room_number}::${line.product.id}`) ?? 0) <
            line.quantity
        )
        .map((line) => ({
          product_id: line.product.id,
          product_name: line.product.name,
          requested_quantity: line.quantity,
          max_available_in_any_eligible_room:
            maxAvailPerItem.find((e) => e.line.product.id === line.product.id)
              ?.maxAvail ?? 0,
          reason: 'split_across_rooms',
        }));
    }

    const blockingNames = blockingItems.map((b) => b.product_name).join(', ');
    const message =
      baseEligible.length === 0
        ? `No eligible seller room is currently available for your bag (${blockingNames}). You can try again shortly or place a second order once an active order completes.`
        : `No single seller room currently holds all requested quantities together. Item(s) preventing single-room fulfillment: ${blockingNames}. Remove or adjust these item(s) now — you can place a second order once the first completes.`;

    return {
      ok: false,
      diagnostics: {
        eligible_rooms_without_stock_count: baseEligible.length,
        blocking_items: blockingItems,
        message,
      },
    };
  }

  private async placeOrderInternal(
    store: EngineStore,
    input: PlaceOrderInput,
    nowMs: number
  ): Promise<BuyerOrderView> {
    const consumer = await this.ensureConsumerDevice(store, input.device_id);
    if (consumer.frozen_until !== null && toMs(consumer.frozen_until) > nowMs) {
      throw new EngineError(
        'CONSUMER_FROZEN',
        `Your device is temporarily frozen until ${consumer.frozen_until} due to repeated cancellations.`
      );
    }

    const existingActiveForDevice = await store.listOrders({
      device_id: consumer.device_id,
      status: 'active',
    });
    if (existingActiveForDevice.length > 0) {
      throw new EngineError(
        'ACTIVE_ORDER_EXISTS',
        'You already have an active order in progress. Complete or cancel it before placing another.'
      );
    }

    const bagLines = await this.normalizeBagLines(store, input.items);

    const normalizedConsumerRoom = input.consumer_room?.trim() || null;
    if (input.delivery_type === 'delivery' && !normalizedConsumerRoom) {
      throw new EngineError(
        'INVALID_INPUT',
        'consumer_room is required when delivery_type is delivery.'
      );
    }

    const excludedSet = new Set(
      (input.excluded_rooms ?? []).map((r) => r.trim()).filter(Boolean)
    );

    const routing = await this.selectEligibleRetailer(store, {
      bagLines,
      deliveryType: input.delivery_type,
      consumerRoom: normalizedConsumerRoom,
      recentSellerRooms: consumer.recent_seller_rooms,
      excludedRooms: excludedSet,
      nowMs,
    });

    if (!routing.ok) {
      throw new EngineError('NO_ELIGIBLE_RETAILER', routing.diagnostics.message, {
        diagnostics: routing.diagnostics,
      });
    }

    const chosenRetailer = routing.retailer;
    const nowIso = toIso(nowMs);
    const expiresIso = toIso(nowMs + ORDER_EXPIRY_MS);
    const orderId = generateId('ord');

    const deliveryFeeInr =
      input.delivery_type === 'delivery' ? DELIVERY_FEE_INR : PICKUP_FEE_INR;
    const subtotalInr = bagLines.reduce(
      (sum, line) => sum + line.product.uniform_price_inr * line.quantity,
      0
    );
    const totalPayableInr = subtotalInr + deliveryFeeInr;

    // Atomically decrement retailer_stock.quantity for every item in the bag.
    await store.adjustStockItems(
      chosenRetailer.room_number,
      bagLines.map((line) => ({
        product_id: line.product.id,
        delta: -line.quantity,
      }))
    );

    const updatedRetailer: Retailer = {
      ...chosenRetailer,
      last_assigned_at: nowIso,
    };
    await store.upsertRetailer(updatedRetailer);

    const order: Order = {
      id: orderId,
      device_id: consumer.device_id,
      retailer_room: chosenRetailer.room_number,
      delivery_type: input.delivery_type,
      delivery_fee_inr: deliveryFeeInr,
      consumer_room: normalizedConsumerRoom,
      subtotal_inr: subtotalInr,
      total_payable_inr: totalPayableInr,
      commission_inr: COMMISSION_INR,
      status: 'active',
      rerouted_from_order_id: input.rerouted_from_order_id ?? null,
      wrong_attempts: 0,
      is_flagged: false,
      created_at: nowIso,
      expires_at: expiresIso,
      completed_at: null,
    };

    const orderItems: OrderItem[] = bagLines.map((line) => ({
      id: generateId('item'),
      order_id: orderId,
      product_id: line.product.id,
      product_name: line.product.name,
      unit_price_inr: line.product.uniform_price_inr,
      quantity: line.quantity,
      line_total_inr: line.product.uniform_price_inr * line.quantity,
    }));

    const secretLetter = pickRandomSecretLetter(this.randomFn);
    await store.createOrder(order, orderItems, {
      order_id: orderId,
      letter: secretLetter,
    });

    return {
      order,
      items: orderItems,
      secret_letter: secretLetter,
      retailer_name: chosenRetailer.seller_name,
      retailer_upi_id: chosenRetailer.upi_id,
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      return this.placeOrderInternal(store, input, nowMs);
    });
  }

  private async completeOrderInternal(
    store: EngineStore,
    order: Order,
    nowIso: Timestamp
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const completedOrder: Order = {
      ...order,
      status: 'completed',
      completed_at: nowIso,
    };
    await store.updateOrder(completedOrder);

    const retailer = await store.getRetailerByRoom(order.retailer_room);
    if (!retailer) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Retailer room ${order.retailer_room} not found.`
      );
    }

    let creditBalance = retailer.credit_balance_inr;
    let unpaidDues = retailer.unpaid_dues_inr;
    if (creditBalance > 0) {
      const deduct = Math.min(creditBalance, COMMISSION_INR);
      creditBalance -= deduct;
      unpaidDues += COMMISSION_INR - deduct;
    } else {
      unpaidDues += COMMISSION_INR;
    }

    await store.upsertRetailer({
      ...retailer,
      completed_orders_count: retailer.completed_orders_count + 1,
      credit_balance_inr: creditBalance,
      unpaid_dues_inr: unpaidDues,
    });

    const consumer = await this.ensureConsumerDevice(store, order.device_id);
    const updatedConsumer: ConsumerDevice = {
      ...consumer,
      current_streak: consumer.current_streak + 1,
      recent_seller_rooms: [
        ...consumer.recent_seller_rooms,
        order.retailer_room,
      ].slice(-RECENT_SELLER_ROOMS_LIMIT),
    };
    await store.upsertConsumerDevice(updatedConsumer);

    return {
      order: completedOrder,
      consumer: updatedConsumer,
    };
  }

  async verifyHandover(
    orderId: string,
    retailerRoom: string,
    tappedLetter: SecretLetter
  ): Promise<VerifyHandoverResult> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.retailer_room !== retailerRoom) {
        throw new EngineError(
          'FORBIDDEN',
          'Order does not belong to this retailer room.'
        );
      }
      if (order.status === 'expired') {
        throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
      }
      if (order.status !== 'active') {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }
      if (
        order.is_flagged ||
        order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS
      ) {
        throw new EngineError(
          'KEYPAD_LOCKED',
          'Verification keypad is locked after maximum wrong attempts. Admin review required.'
        );
      }

      const secret = await store.getOrderSecret(order.id);
      if (!secret) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order secret missing.');
      }

      if (secret.letter === tappedLetter) {
        const { order: completedOrder, consumer } =
          await this.completeOrderInternal(store, order, nowIso);
        return {
          verified: true,
          order: completedOrder,
          wrong_attempts: completedOrder.wrong_attempts,
          is_flagged: completedOrder.is_flagged,
          remaining_attempts:
            MAX_WRONG_SECRET_ATTEMPTS - completedOrder.wrong_attempts,
          consumer,
        };
      }

      const nextWrongAttempts = order.wrong_attempts + 1;
      const shouldFlag = nextWrongAttempts >= MAX_WRONG_SECRET_ATTEMPTS;
      const updatedOrder: Order = {
        ...order,
        wrong_attempts: nextWrongAttempts,
        is_flagged: order.is_flagged || shouldFlag,
      };
      await store.updateOrder(updatedOrder);

      return {
        verified: false,
        order: updatedOrder,
        wrong_attempts: nextWrongAttempts,
        is_flagged: updatedOrder.is_flagged,
        remaining_attempts: Math.max(
          0,
          MAX_WRONG_SECRET_ATTEMPTS - nextWrongAttempts
        ),
      };
    });
  }

  async completeOrderByBuyer(
    orderId: string,
    deviceId: string
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.device_id !== deviceId) {
        throw new EngineError(
          'FORBIDDEN',
          'Order does not belong to this device.'
        );
      }
      if (order.status === 'expired') {
        throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
      }
      if (order.status !== 'active') {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }

      const elapsedMs = nowMs - toMs(order.created_at);
      if (elapsedMs < BUYER_RECEIVED_FALLBACK_MS) {
        const remainingSec = Math.ceil(
          (BUYER_RECEIVED_FALLBACK_MS - elapsedMs) / 1000
        );
        throw new EngineError(
          'TOO_EARLY',
          `"I received it" unlocks after 3 minutes (${remainingSec}s remaining).`,
          { retryAfterSeconds: remainingSec }
        );
      }

      return this.completeOrderInternal(store, order, nowIso);
    });
  }

  private async cancelOrderInternal(
    store: EngineStore,
    order: Order,
    nowMs: number
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const nowIso = toIso(nowMs);
    const cancelledOrder: Order = {
      ...order,
      status: 'cancelled_buyer',
    };
    await store.updateOrder(cancelledOrder);

    const items = await store.getOrderItems(order.id);
    if (items.length > 0) {
      await store.adjustStockItems(
        order.retailer_room,
        items.map((item) => ({
          product_id: item.product_id,
          delta: item.quantity,
        }))
      );
    }

    const consumer = await this.ensureConsumerDevice(store, order.device_id);
    const previousStrikesValid =
      consumer.last_strike_at !== null &&
      nowMs - toMs(consumer.last_strike_at) <= STRIKE_WINDOW_MS;
    const nextStrikes = previousStrikesValid ? consumer.strikes_count + 1 : 1;
    const nextFrozenUntil =
      nextStrikes >= BUYER_FREEZE_STRIKE_THRESHOLD
        ? toIso(nowMs + BUYER_FREEZE_DURATION_MS)
        : null;

    const updatedConsumer: ConsumerDevice = {
      ...consumer,
      current_streak: 0,
      strikes_count: nextStrikes,
      last_strike_at: nowIso,
      frozen_until: nextFrozenUntil,
    };
    await store.upsertConsumerDevice(updatedConsumer);

    return {
      order: cancelledOrder,
      consumer: updatedConsumer,
    };
  }

  async cancelOrderByBuyer(
    orderId: string,
    deviceId: string
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.device_id !== deviceId) {
        throw new EngineError(
          'FORBIDDEN',
          'Order does not belong to this device.'
        );
      }
      if (order.status === 'expired') {
        throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
      }
      if (order.status !== 'active') {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }

      return this.cancelOrderInternal(store, order, nowMs);
    });
  }

  private async collectExcludedRoomsForChain(
    store: EngineStore,
    order: Order
  ): Promise<string[]> {
    const excluded = new Set<string>([order.retailer_room]);
    let cursorId = order.rerouted_from_order_id;
    let guard = 0;
    while (cursorId && guard < 20) {
      const prev = await store.getOrderById(cursorId);
      if (!prev) break;
      excluded.add(prev.retailer_room);
      cursorId = prev.rerouted_from_order_id;
      guard += 1;
    }
    return Array.from(excluded);
  }

  private async refuseAndRerouteInternal(
    store: EngineStore,
    order: Order,
    nowMs: number
  ): Promise<RefusalRerouteResult> {
    const nowIso = toIso(nowMs);
    const refusedOrder: Order = {
      ...order,
      status: 'refused_seller',
    };
    await store.updateOrder(refusedOrder);

    const items = await store.getOrderItems(order.id);
    // Set failing seller's stock to 0 for ordered item(s); never restore phantom stock.
    for (const item of items) {
      await store.setStockItem(order.retailer_room, item.product_id, 0);
    }

    const refusalLog: SellerRefusalLog = {
      id: generateId('ref'),
      retailer_room: order.retailer_room,
      order_id: order.id,
      created_at: nowIso,
    };
    await store.addSellerRefusalLog(refusalLog);

    const excludedRooms = await this.collectExcludedRoomsForChain(store, order);

    try {
      const reroutedOrder = await this.placeOrderInternal(
        store,
        {
          device_id: order.device_id,
          items: items.map((i) => ({
            product_id: i.product_id,
            quantity: i.quantity,
          })),
          delivery_type: order.delivery_type,
          consumer_room: order.consumer_room,
          excluded_rooms: excludedRooms,
          rerouted_from_order_id: order.id,
        },
        nowMs
      );

      return {
        refused_order: refusedOrder,
        rerouted_order: reroutedOrder,
        routing_diagnostics: null,
      };
    } catch (err) {
      if (err instanceof EngineError && err.code === 'NO_ELIGIBLE_RETAILER') {
        return {
          refused_order: refusedOrder,
          rerouted_order: null,
          routing_diagnostics: err.diagnostics ?? null,
        };
      }
      throw err;
    }
  }

  async refuseOrderBySeller(
    orderId: string,
    retailerRoom: string
  ): Promise<RefusalRerouteResult> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.retailer_room !== retailerRoom) {
        throw new EngineError(
          'FORBIDDEN',
          'Order does not belong to this retailer room.'
        );
      }
      if (order.status === 'expired') {
        throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
      }
      if (order.status !== 'active') {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }

      return this.refuseAndRerouteInternal(store, order, nowMs);
    });
  }

  async reportSellerNotResponding(
    orderId: string,
    deviceId: string
  ): Promise<BuyerNotRespondingResult> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      if (order.device_id !== deviceId) {
        throw new EngineError(
          'FORBIDDEN',
          'Order does not belong to this device.'
        );
      }
      if (order.status === 'expired') {
        throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
      }
      if (order.status !== 'active') {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }

      const elapsedMs = nowMs - toMs(order.created_at);
      if (elapsedMs < BUYER_NOT_RESPONDING_FALLBACK_MS) {
        const remainingSec = Math.ceil(
          (BUYER_NOT_RESPONDING_FALLBACK_MS - elapsedMs) / 1000
        );
        throw new EngineError(
          'TOO_EARLY',
          `"Seller not responding" unlocks after 5 minutes (${remainingSec}s remaining).`,
          { retryAfterSeconds: remainingSec }
        );
      }

      const consumer = await this.ensureConsumerDevice(store, deviceId);
      const recentRefusals = consumer.refusal_timestamps.filter(
        (ts) => nowMs - toMs(ts) <= BUYER_REFUSAL_WINDOW_MS
      );

      // Second trigger within 24h is treated as a buyer cancellation (streak reset + strike).
      if (recentRefusals.length >= 1) {
        const consumerWithTimestamp: ConsumerDevice = {
          ...consumer,
          refusal_timestamps: [...recentRefusals, nowIso],
        };
        await store.upsertConsumerDevice(consumerWithTimestamp);
        const cancelled = await this.cancelOrderInternal(store, order, nowMs);
        return {
          treated_as_cancellation: true,
          order: cancelled.order,
          rerouted_order: null,
          routing_diagnostics: null,
          consumer: cancelled.consumer,
        };
      }

      const updatedConsumer: ConsumerDevice = {
        ...consumer,
        refusal_timestamps: [...recentRefusals, nowIso],
      };
      await store.upsertConsumerDevice(updatedConsumer);

      const rerouteResult = await this.refuseAndRerouteInternal(
        store,
        order,
        nowMs
      );
      return {
        treated_as_cancellation: false,
        order: rerouteResult.refused_order,
        rerouted_order: rerouteResult.rerouted_order,
        routing_diagnostics: rerouteResult.routing_diagnostics,
        consumer: updatedConsumer,
      };
    });
  }

  async claimStreakReward(
    deviceId: string,
    giftType: RewardGiftType
  ): Promise<{ claim: RewardClaim; consumer: ConsumerDevice }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const consumer = await this.ensureConsumerDevice(store, deviceId);
      if (consumer.current_streak < STREAK_REWARD_THRESHOLD) {
        throw new EngineError(
          'INSUFFICIENT_STREAK',
          `You need a streak of ${STREAK_REWARD_THRESHOLD} completed orders to claim a reward (current: ${consumer.current_streak}).`
        );
      }

      const [retailers, allStock, activeOrders] = await Promise.all([
        store.listRetailers(),
        store.listAllStock(),
        store.listOrders({ status: 'active' }),
      ]);

      const activeRoomSet = new Set(activeOrders.map((o) => o.retailer_room));
      const openEligible = retailers.filter(
        (r) =>
          r.is_open &&
          !isRetailerFrozen(r) &&
          (r.closed_until === null || toMs(r.closed_until) <= nowMs) &&
          nowMs - toMs(r.last_seen) <= RETAILER_HEARTBEAT_TTL_MS
      );

      if (openEligible.length === 0) {
        throw new EngineError(
          'NO_ELIGIBLE_RETAILER',
          'No eligible open retailer room is currently online to fulfill your reward.'
        );
      }

      const giftProductId =
        giftType === 'Chocopie' ? 'lotte-chocopie' : 'tedhe-medhe';
      const stockMap = new Map<string, number>();
      for (const s of allStock) {
        stockMap.set(`${s.retailer_room}::${s.product_id}`, s.quantity);
      }

      openEligible.sort((a, b) => {
        const aHasGift =
          (stockMap.get(`${a.room_number}::${giftProductId}`) ?? 0) > 0 ? 1 : 0;
        const bHasGift =
          (stockMap.get(`${b.room_number}::${giftProductId}`) ?? 0) > 0 ? 1 : 0;
        if (aHasGift !== bHasGift) return bHasGift - aHasGift;

        const aFree = activeRoomSet.has(a.room_number) ? 0 : 1;
        const bFree = activeRoomSet.has(b.room_number) ? 0 : 1;
        if (aFree !== bFree) return bFree - aFree;

        const aTime = a.last_assigned_at ? toMs(a.last_assigned_at) : -Infinity;
        const bTime = b.last_assigned_at ? toMs(b.last_assigned_at) : -Infinity;
        if (aTime !== bTime) return aTime - bTime;
        return a.room_number.localeCompare(b.room_number);
      });

      const assignedRetailer = openEligible[0];
      const updatedConsumer: ConsumerDevice = {
        ...consumer,
        current_streak: 0,
      };
      await store.upsertConsumerDevice(updatedConsumer);

      const claim: RewardClaim = {
        id: generateId('rew'),
        device_id: consumer.device_id,
        gift_type: giftType,
        assigned_retailer_room: assignedRetailer.room_number,
        status: 'pending',
        fulfilled_at: null,
      };
      await store.createRewardClaim(claim);

      return { claim, consumer: updatedConsumer };
    });
  }

  async fulfillRewardClaim(
    claimId: string,
    retailerRoom: string
  ): Promise<{ claim: RewardClaim; retailer: PublicRetailerView }> {
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const claim = await store.getRewardClaimById(claimId);
      if (!claim) {
        throw new EngineError(
          'REWARD_CLAIM_NOT_FOUND',
          'Reward claim not found.'
        );
      }
      if (claim.assigned_retailer_room !== retailerRoom) {
        throw new EngineError(
          'FORBIDDEN',
          'This reward claim is assigned to a different retailer room.'
        );
      }
      if (claim.status === 'fulfilled') {
        throw new EngineError(
          'REWARD_ALREADY_FULFILLED',
          'Reward claim has already been fulfilled.'
        );
      }

      const retailer = await store.getRetailerByRoom(retailerRoom);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${retailerRoom} not found.`
        );
      }

      const fulfilledClaim: RewardClaim = {
        ...claim,
        status: 'fulfilled',
        fulfilled_at: nowIso,
      };
      await store.updateRewardClaim(fulfilledClaim);

      // Grant ₹10 credit: reduce unpaid_dues_inr first, put surplus in credit_balance_inr, charge ₹0 commission.
      const duesReduction = Math.min(
        retailer.unpaid_dues_inr,
        REWARD_SELLER_CREDIT_INR
      );
      const surplus = REWARD_SELLER_CREDIT_INR - duesReduction;
      const updatedRetailer = await store.upsertRetailer({
        ...retailer,
        unpaid_dues_inr: retailer.unpaid_dues_inr - duesReduction,
        credit_balance_inr: retailer.credit_balance_inr + surplus,
      });

      return {
        claim: fulfilledClaim,
        retailer: toPublicRetailerView(updatedRetailer),
      };
    });
  }

  async registerRetailer(input: {
    room_number: string;
    seller_name: string;
    upi_id: string;
    pin: string;
    offers_delivery?: boolean;
  }): Promise<PublicRetailerView> {
    const roomNumber = input.room_number.trim();
    const sellerName = input.seller_name.trim();
    const upiId = input.upi_id.trim();
    const pin = input.pin.trim();

    if (!roomNumber) {
      throw new EngineError('INVALID_INPUT', 'Room number is required.');
    }
    if (!sellerName) {
      throw new EngineError('INVALID_INPUT', 'Seller name is required.');
    }
    if (!upiId || !upiId.includes('@')) {
      throw new EngineError(
        'INVALID_INPUT',
        'A valid UPI ID (e.g. name@upi) is required.'
      );
    }
    if (!/^\d{4}$/.test(pin)) {
      throw new EngineError(
        'INVALID_INPUT',
        'PIN must be exactly 4 digits.'
      );
    }

    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const existing = await store.getRetailerByRoom(roomNumber);
      if (existing) {
        throw new EngineError(
          'INVALID_INPUT',
          `Room ${roomNumber} already has a seller account. Use Sign In instead.`
        );
      }

      const retailer: Retailer = {
        room_number: roomNumber,
        seller_name: sellerName,
        upi_id: upiId,
        is_open: true,
        offers_delivery: Boolean(input.offers_delivery),
        unpaid_dues_inr: 0,
        credit_balance_inr: 0,
        closed_until: null,
        last_seen: nowIso,
        last_assigned_at: null,
        completed_orders_count: 0,
      };
      const saved = await store.upsertRetailer(retailer);
      await store.setRetailerCredential({
        room_number: roomNumber,
        pin_hash: hashPin(pin),
      });

      const products = await store.listProducts();
      for (const product of products) {
        if (product.is_active) {
          await store.setStockItem(roomNumber, product.id, 0);
        }
      }

      return toPublicRetailerView(saved);
    });
  }

  async authenticateRetailer(
    roomNumber: string,
    pin: string
  ): Promise<PublicRetailerView> {
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber.trim());
      if (!retailer) {
        throw new EngineError(
          'INVALID_CREDENTIALS',
          'Invalid room number or PIN.'
        );
      }
      const cred = await store.getRetailerCredential(retailer.room_number);
      if (!cred || !verifyPin(pin, cred.pin_hash)) {
        throw new EngineError(
          'INVALID_CREDENTIALS',
          'Invalid room number or PIN.'
        );
      }

      const updated = await store.upsertRetailer({
        ...retailer,
        last_seen: nowIso,
      });
      return toPublicRetailerView(updated);
    });
  }

  async heartbeatRetailer(roomNumber: string): Promise<PublicRetailerView> {
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const updated = await store.upsertRetailer({
        ...retailer,
        last_seen: nowIso,
      });
      return toPublicRetailerView(updated);
    });
  }

  async updateRetailerSettings(
    roomNumber: string,
    patch: {
      is_open?: boolean;
      offers_delivery?: boolean;
      seller_name?: string;
      upi_id?: string;
    }
  ): Promise<PublicRetailerView> {
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const updated = await store.upsertRetailer({
        ...retailer,
        is_open: patch.is_open ?? retailer.is_open,
        offers_delivery: patch.offers_delivery ?? retailer.offers_delivery,
        seller_name: patch.seller_name?.trim() || retailer.seller_name,
        upi_id: patch.upi_id?.trim() || retailer.upi_id,
        last_seen: nowIso,
      });
      return toPublicRetailerView(updated);
    });
  }

  async updateRetailerStock(
    roomNumber: string,
    productId: string,
    quantity: number
  ) {
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const product = await store.getProductById(productId);
      if (!product) {
        throw new EngineError(
          'PRODUCT_NOT_FOUND',
          `Product '${productId}' not found.`
        );
      }
      return store.setStockItem(roomNumber, productId, quantity);
    });
  }

  async getMyActiveOrder(deviceId: string): Promise<BuyerOrderView | null> {
    const dashboard = await this.getBuyerDashboardData(deviceId);
    return dashboard.active_order;
  }

  async getBuyerDashboardData(deviceId: string): Promise<{
    consumer: ConsumerDevice;
    active_order: BuyerOrderView | null;
    recent_orders: BuyerOrderView[];
    reward_claims: RewardClaim[];
  }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      const consumer = await this.ensureConsumerDevice(store, deviceId);
      const [orders, rewardClaims, retailers] = await Promise.all([
        store.listOrders({ device_id: consumer.device_id }),
        store.listRewardClaims({ device_id: consumer.device_id }),
        store.listRetailers(),
      ]);
      const retailerMap = new Map(retailers.map((r) => [r.room_number, r]));

      const views: BuyerOrderView[] = [];
      for (const order of orders.slice(0, 10)) {
        const [items, secret] = await Promise.all([
          store.getOrderItems(order.id),
          store.getOrderSecret(order.id),
        ]);
        const retailer = retailerMap.get(order.retailer_room);
        views.push({
          order,
          items,
          secret_letter: secret?.letter ?? 'A',
          retailer_name: retailer?.seller_name ?? 'Seller',
          retailer_upi_id: retailer?.upi_id ?? '',
        });
      }

      const activeOrder =
        views.find((v) => v.order.status === 'active') ?? null;

      return {
        consumer,
        active_order: activeOrder,
        recent_orders: views,
        reward_claims: rewardClaims,
      };
    });
  }

  async getSellerDashboardData(roomNumber: string): Promise<{
    retailer: PublicRetailerView;
    products: Array<Product & { quantity: number }>;
    active_order: SellerOrderView | null;
    recent_orders: SellerOrderView[];
    reward_claims: RewardClaim[];
  }> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }

      const touchedRetailer = await store.upsertRetailer({
        ...retailer,
        last_seen: nowIso,
      });

      const [products, stock, orders, rewardClaims] = await Promise.all([
        store.listProducts(),
        store.getRetailerStock(roomNumber),
        store.listOrders({ retailer_room: roomNumber }),
        store.listRewardClaims({ assigned_retailer_room: roomNumber }),
      ]);

      const stockMap = new Map(stock.map((s) => [s.product_id, s.quantity]));
      const productRows = products.map((p) => ({
        ...p,
        quantity: stockMap.get(p.id) ?? 0,
      }));

      // Intentionally omit order_secrets from all SellerOrderView responses.
      const sellerOrders: SellerOrderView[] = [];
      for (const order of orders.slice(0, 15)) {
        const items = await store.getOrderItems(order.id);
        sellerOrders.push({
          order,
          items,
          keypad_locked:
            order.is_flagged ||
            order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
        });
      }

      const activeOrder =
        sellerOrders.find((o) => o.order.status === 'active') ?? null;

      return {
        retailer: toPublicRetailerView(touchedRetailer),
        products: productRows,
        active_order: activeOrder,
        recent_orders: sellerOrders,
        reward_claims: rewardClaims,
      };
    });
  }

  async getAdminDashboardData(): Promise<{
    retailers: AdminRetailerSummary[];
    flagged_orders: SellerOrderView[];
    recent_orders: SellerOrderView[];
    refusal_logs: SellerRefusalLog[];
    products: Product[];
    reward_claims: RewardClaim[];
  }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const [retailers, orders, refusalLogs, products, rewardClaims] =
        await Promise.all([
          store.listRetailers(),
          store.listOrders(),
          store.listSellerRefusalLogs(),
          store.listProducts(),
          store.listRewardClaims(),
        ]);

      const refusalCount24h = new Map<string, number>();
      for (const log of refusalLogs) {
        if (nowMs - toMs(log.created_at) <= SELLER_REFUSAL_FLAG_WINDOW_MS) {
          refusalCount24h.set(
            log.retailer_room,
            (refusalCount24h.get(log.retailer_room) ?? 0) + 1
          );
        }
      }

      const adminRetailers: AdminRetailerSummary[] = retailers
        .sort((a, b) => a.room_number.localeCompare(b.room_number))
        .map((r) => {
          const count = refusalCount24h.get(r.room_number) ?? 0;
          return {
            ...toPublicRetailerView(r),
            refusals_last_24h: count,
            is_flagged_high_refusals: count >= SELLER_REFUSAL_FLAG_THRESHOLD,
          };
        });

      const orderViews: SellerOrderView[] = [];
      for (const order of orders.slice(0, 30)) {
        const items = await store.getOrderItems(order.id);
        orderViews.push({
          order,
          items,
          keypad_locked:
            order.is_flagged ||
            order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
        });
      }

      return {
        retailers: adminRetailers,
        flagged_orders: orderViews.filter((v) => v.order.is_flagged),
        recent_orders: orderViews,
        refusal_logs: refusalLogs,
        products,
        reward_claims: rewardClaims,
      };
    });
  }

  async settleRetailerDues(
    roomNumber: string,
    amountInr?: number
  ): Promise<PublicRetailerView> {
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const settleAmount =
        amountInr === undefined
          ? retailer.unpaid_dues_inr
          : Math.max(0, amountInr);
      const duesReduction = Math.min(retailer.unpaid_dues_inr, settleAmount);
      const surplus = Math.max(0, settleAmount - duesReduction);

      const updated = await store.upsertRetailer({
        ...retailer,
        unpaid_dues_inr: retailer.unpaid_dues_inr - duesReduction,
        credit_balance_inr: retailer.credit_balance_inr + surplus,
      });
      return toPublicRetailerView(updated);
    });
  }

  async setRetailerClosedUntil(
    roomNumber: string,
    closedUntil: Timestamp | null
  ): Promise<PublicRetailerView> {
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const updated = await store.upsertRetailer({
        ...retailer,
        closed_until: closedUntil,
      });
      return toPublicRetailerView(updated);
    });
  }

  async clearOrderFlag(orderId: string): Promise<Order> {
    return this.repository.runInTransaction(async (store) => {
      const order = await store.getOrderById(orderId);
      if (!order) {
        throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
      }
      const updated: Order = {
        ...order,
        is_flagged: false,
        wrong_attempts: 0,
      };
      await store.updateOrder(updated);
      return updated;
    });
  }

  async addProductForAudit(input: {
    id?: string;
    name: string;
    category: ProductCategory;
    uniform_price_inr: number;
    image_url?: string;
    icon_key?: string;
    is_active?: boolean;
  }): Promise<Product> {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new EngineError('INVALID_INPUT', 'Product name is required.');
    }
    if (!Number.isFinite(input.uniform_price_inr) || input.uniform_price_inr <= 0) {
      throw new EngineError(
        'INVALID_INPUT',
        'Uniform price must be a positive number.'
      );
    }
    const baseSlug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const productId = (input.id?.trim() || `${baseSlug || 'item'}-${Date.now().toString(36)}`);

    return this.repository.runInTransaction(async (store) => {
      const product: Product = {
        id: productId,
        name: cleanName,
        category: input.category,
        uniform_price_inr: Math.round(input.uniform_price_inr),
        image_url: input.image_url?.trim() || '',
        icon_key: input.icon_key?.trim() || input.category,
        is_active: input.is_active ?? false,
        needs_admin_audit: true,
      };
      return store.upsertProduct(product);
    });
  }

  async auditProduct(
    productId: string,
    patch: {
      is_active?: boolean;
      needs_admin_audit?: boolean;
      uniform_price_inr?: number;
      name?: string;
      image_url?: string;
    }
  ): Promise<Product> {
    return this.repository.runInTransaction(async (store) => {
      const existing = await store.getProductById(productId);
      if (!existing) {
        throw new EngineError('PRODUCT_NOT_FOUND', 'Product not found.');
      }
      if (
        patch.uniform_price_inr !== undefined &&
        (!Number.isFinite(patch.uniform_price_inr) || patch.uniform_price_inr <= 0)
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          'Uniform price must be a positive number.'
        );
      }
      return store.upsertProduct({
        ...existing,
        is_active: patch.is_active ?? existing.is_active,
        needs_admin_audit:
          patch.needs_admin_audit ?? existing.needs_admin_audit,
        uniform_price_inr:
          patch.uniform_price_inr !== undefined
            ? Math.round(patch.uniform_price_inr)
            : existing.uniform_price_inr,
        name: patch.name?.trim() || existing.name,
        image_url: patch.image_url !== undefined ? patch.image_url.trim() : existing.image_url,
      });
    });
  }
}
