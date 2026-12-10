import {
  MAX_WRONG_SECRET_ATTEMPTS,
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  SELLER_REFUSAL_FLAG_THRESHOLD,
  SELLER_REFUSAL_FLAG_WINDOW_MS,
} from '@/lib/engine/constants';
import { hashPin, verifyPin } from '@/lib/engine/crypto';
import { EngineError, type EngineErrorCode } from '@/lib/engine/errors';
import type {
  AdminRetailerSummary,
  BuyerNotRespondingResult,
  CatalogProductView,
  RefusalRerouteResult,
  VerifyHandoverResult,
} from '@/lib/engine/engine';
import type {
  BuyerOrderView,
  ConsumerDevice,
  Order,
  OrderItem,
  PlaceOrderInput,
  Product,
  ProductCategory,
  PublicRetailerView,
  Retailer,
  RetailerStock,
  RewardClaim,
  RewardGiftType,
  RoutingDiagnostics,
  SecretLetter,
  SellerOrderView,
  SellerRefusalLog,
  Timestamp,
} from '@/lib/engine/types';
import { getSupabaseAdminClient } from './server';

const KNOWN_ERROR_CODES = new Set<EngineErrorCode>([
  'INVALID_INPUT',
  'PRODUCT_NOT_FOUND',
  'PRODUCT_INACTIVE',
  'CONSUMER_FROZEN',
  'NO_ELIGIBLE_RETAILER',
  'ACTIVE_ORDER_EXISTS',
  'ORDER_NOT_FOUND',
  'ORDER_NOT_ACTIVE',
  'ORDER_EXPIRED',
  'FORBIDDEN',
  'KEYPAD_LOCKED',
  'TOO_EARLY',
  'INSUFFICIENT_STREAK',
  'REWARD_CLAIM_NOT_FOUND',
  'REWARD_ALREADY_FULFILLED',
  'RETAILER_NOT_FOUND',
  'INVALID_CREDENTIALS',
  'UNAUTHORIZED',
  'RATE_LIMITED',
  'NOT_CONFIGURED',
]);

function mapRpcError(error: {
  message?: string;
  details?: string | null;
  code?: string;
}): never {
  const msg = error.message ?? 'Database RPC error.';

  if (error.code === '23505') {
    if (msg.includes('idx_orders_one_active_per_device')) {
      throw new EngineError(
        'ACTIVE_ORDER_EXISTS',
        'You already have an active order in progress. Complete or cancel it before placing another.'
      );
    }
    if (msg.includes('idx_orders_one_active_per_retailer')) {
      throw new EngineError(
        'NO_ELIGIBLE_RETAILER',
        'That seller room just accepted another order. Please try placing your order again.'
      );
    }
  }

  const match = /^([A-Z_]+):\s*([\s\S]*)$/.exec(msg);
  if (match && KNOWN_ERROR_CODES.has(match[1] as EngineErrorCode)) {
    const code = match[1] as EngineErrorCode;
    const cleanMsg = match[2].trim();
    let diagnostics: RoutingDiagnostics | undefined;
    let retryAfterSeconds: number | undefined;

    if (error.details) {
      try {
        const parsed = JSON.parse(error.details) as Record<string, unknown>;
        if (typeof parsed.retryAfterSeconds === 'number') {
          retryAfterSeconds = parsed.retryAfterSeconds;
        }
        if (Array.isArray(parsed.blocking_items)) {
          diagnostics = parsed as unknown as RoutingDiagnostics;
        }
      } catch {
        // Ignore non-JSON Postgres details
      }
    }

    throw new EngineError(code, cleanMsg, { diagnostics, retryAfterSeconds });
  }

  throw new Error(msg);
}

function toPublicRetailer(r: Retailer): PublicRetailerView {
  return {
    ...r,
    is_frozen: r.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR,
  };
}

export class SupabaseHostelDropService {
  private notifyRetailerRoom(roomNumber: string, event = 'refresh'): void {
    try {
      const supabase = getSupabaseAdminClient();
      const channel = supabase.channel(`retailer:${roomNumber}`, {
        config: { private: true },
      });
      void channel
        .send({
          type: 'broadcast',
          event,
          payload: { room_number: roomNumber, ts: Date.now() },
        })
        .finally(() => {
          void supabase.removeChannel(channel);
        });
    } catch {
      // Realtime broadcast is best-effort; postgres_changes & polling cover sync.
    }
  }

  async expireStaleOrders(): Promise<Order[]> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('expire_stale_orders');
    if (error) mapRpcError(error);
    return (data as Order[]) ?? [];
  }

  async getPublicCatalogSummary(): Promise<{
    products: CatalogProductView[];
    online_sellers_count: number;
    eligible_sellers_count: number;
    delivery_sellers_count: number;
  }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_catalog_availability');
    if (error) mapRpcError(error);
    return data as {
      products: CatalogProductView[];
      online_sellers_count: number;
      eligible_sellers_count: number;
      delivery_sellers_count: number;
    };
  }

  async getMyActiveOrder(deviceId: string): Promise<BuyerOrderView | null> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_my_active_order', {
      p_device_id: deviceId,
    });
    if (error) mapRpcError(error);
    return (data as BuyerOrderView | null) ?? null;
  }

  async getBuyerDashboardData(deviceId: string): Promise<{
    consumer: ConsumerDevice;
    active_order: BuyerOrderView | null;
    recent_orders: BuyerOrderView[];
    reward_claims: RewardClaim[];
  }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_buyer_dashboard', {
      p_device_id: deviceId,
    });
    if (error) mapRpcError(error);
    return data as {
      consumer: ConsumerDevice;
      active_order: BuyerOrderView | null;
      recent_orders: BuyerOrderView[];
      reward_claims: RewardClaim[];
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('place_order', {
      p_device_id: input.device_id,
      p_items: input.items,
      p_delivery_type: input.delivery_type,
      p_consumer_room: input.consumer_room ?? null,
      p_excluded_rooms: input.excluded_rooms ?? [],
      p_rerouted_from_order_id: input.rerouted_from_order_id ?? null,
    });
    if (error) mapRpcError(error);
    const view = data as BuyerOrderView;
    this.notifyRetailerRoom(view.order.retailer_room, 'new_order');
    return view;
  }

  async verifyHandover(
    orderId: string,
    retailerRoom: string,
    tappedLetter: SecretLetter
  ): Promise<VerifyHandoverResult> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('verify_handover', {
      p_order_id: orderId,
      p_letter: tappedLetter,
      p_retailer_room: retailerRoom,
    });
    if (error) mapRpcError(error);
    this.notifyRetailerRoom(retailerRoom, 'order_updated');
    return data as VerifyHandoverResult;
  }

  async completeOrderByBuyer(
    orderId: string,
    deviceId: string
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('complete_order_buyer', {
      p_order_id: orderId,
      p_device_id: deviceId,
    });
    if (error) mapRpcError(error);
    const res = data as { order: Order; consumer: ConsumerDevice };
    this.notifyRetailerRoom(res.order.retailer_room, 'order_updated');
    return res;
  }

  async cancelOrderByBuyer(
    orderId: string,
    deviceId: string
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('cancel_order_buyer', {
      p_order_id: orderId,
      p_device_id: deviceId,
    });
    if (error) mapRpcError(error);
    const res = data as { order: Order; consumer: ConsumerDevice };
    this.notifyRetailerRoom(res.order.retailer_room, 'order_updated');
    return res;
  }

  async refuseOrderBySeller(
    orderId: string,
    retailerRoom: string
  ): Promise<RefusalRerouteResult> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('reroute_or_refuse_order', {
      p_order_id: orderId,
      p_actor: 'seller',
      p_actor_id: retailerRoom,
    });
    if (error) mapRpcError(error);
    const res = data as RefusalRerouteResult;
    this.notifyRetailerRoom(retailerRoom, 'order_updated');
    if (res.rerouted_order) {
      this.notifyRetailerRoom(
        res.rerouted_order.order.retailer_room,
        'new_order'
      );
    }
    return res;
  }

  async reportSellerNotResponding(
    orderId: string,
    deviceId: string
  ): Promise<BuyerNotRespondingResult> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('reroute_or_refuse_order', {
      p_order_id: orderId,
      p_actor: 'buyer',
      p_actor_id: deviceId,
    });
    if (error) mapRpcError(error);
    const res = data as BuyerNotRespondingResult;
    this.notifyRetailerRoom(res.order.retailer_room, 'order_updated');
    if (res.rerouted_order) {
      this.notifyRetailerRoom(
        res.rerouted_order.order.retailer_room,
        'new_order'
      );
    }
    return res;
  }

  async claimStreakReward(
    deviceId: string,
    giftType: RewardGiftType
  ): Promise<{ claim: RewardClaim; consumer: ConsumerDevice }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('claim_streak_reward', {
      p_device_id: deviceId,
      p_gift_type: giftType,
    });
    if (error) mapRpcError(error);
    const res = data as { claim: RewardClaim; consumer: ConsumerDevice };
    this.notifyRetailerRoom(res.claim.assigned_retailer_room, 'reward_claim');
    return res;
  }

  async fulfillRewardClaim(
    claimId: string,
    retailerRoom: string
  ): Promise<{ claim: RewardClaim; retailer: PublicRetailerView }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('fulfill_reward', {
      p_claim_id: claimId,
      p_retailer_room: retailerRoom,
    });
    if (error) mapRpcError(error);
    this.notifyRetailerRoom(retailerRoom, 'reward_updated');
    return data as { claim: RewardClaim; retailer: PublicRetailerView };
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
      throw new EngineError('INVALID_INPUT', 'PIN must be exactly 4 digits.');
    }

    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('register_retailer', {
      p_room_number: roomNumber,
      p_seller_name: sellerName,
      p_upi_id: upiId,
      p_pin_hash: hashPin(pin),
      p_offers_delivery: Boolean(input.offers_delivery),
    });
    if (error) mapRpcError(error);
    return data as PublicRetailerView;
  }

  async authenticateRetailer(
    roomNumber: string,
    pin: string
  ): Promise<PublicRetailerView> {
    const cleanRoom = roomNumber.trim();
    if (!cleanRoom || !pin) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }

    const supabase = getSupabaseAdminClient();
    const [{ data: retailer, error: retErr }, { data: cred, error: credErr }] =
      await Promise.all([
        supabase
          .from('retailers')
          .select('*')
          .eq('room_number', cleanRoom)
          .maybeSingle(),
        supabase
          .from('retailer_credentials')
          .select('room_number, pin_hash')
          .eq('room_number', cleanRoom)
          .maybeSingle(),
      ]);

    if (retErr) throw new Error(retErr.message);
    if (credErr) throw new Error(credErr.message);

    if (!retailer || !cred || !verifyPin(pin, cred.pin_hash)) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }

    return this.heartbeatRetailer(cleanRoom);
  }

  async heartbeatRetailer(roomNumber: string): Promise<PublicRetailerView> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('retailer_heartbeat', {
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    return data as PublicRetailerView;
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
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('retailer_update_settings', {
      p_is_open: patch.is_open ?? null,
      p_offers_delivery: patch.offers_delivery ?? null,
      p_seller_name: patch.seller_name ?? null,
      p_upi_id: patch.upi_id ?? null,
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    return data as PublicRetailerView;
  }

  async updateRetailerStock(
    roomNumber: string,
    productId: string,
    quantity: number
  ): Promise<RetailerStock> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('retailer_set_stock', {
      p_product_id: productId,
      p_quantity: quantity,
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    return data as RetailerStock;
  }

  async getSellerDashboardData(roomNumber: string): Promise<{
    retailer: PublicRetailerView;
    products: Array<Product & { quantity: number }>;
    active_order: SellerOrderView | null;
    recent_orders: SellerOrderView[];
    reward_claims: RewardClaim[];
  }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_seller_dashboard', {
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    return data as {
      retailer: PublicRetailerView;
      products: Array<Product & { quantity: number }>;
      active_order: SellerOrderView | null;
      recent_orders: SellerOrderView[];
      reward_claims: RewardClaim[];
    };
  }

  async getAdminDashboardData(): Promise<{
    retailers: AdminRetailerSummary[];
    flagged_orders: SellerOrderView[];
    recent_orders: SellerOrderView[];
    refusal_logs: SellerRefusalLog[];
    products: Product[];
    reward_claims: RewardClaim[];
  }> {
    await this.expireStaleOrders();

    const supabase = getSupabaseAdminClient();
    const [
      { data: retailers, error: retErr },
      { data: orders, error: ordErr },
      { data: flaggedOrders, error: flaggedErr },
      { data: refusalLogs, error: refErr },
      { data: products, error: prodErr },
      { data: rewardClaims, error: claimErr },
    ] = await Promise.all([
      supabase.from('retailers').select('*').order('room_number', { ascending: true }),
      supabase
        .from('orders')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(30),
      supabase
        .from('orders')
        .select('*')
        .eq('is_flagged', true)
        .order('created_at', { ascending: false }),
      supabase
        .from('seller_refusal_logs')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(100),
      supabase
        .from('products')
        .select('*')
        .order('category', { ascending: true })
        .order('name', { ascending: true }),
      supabase
        .from('reward_claims')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(50),
    ]);

    if (retErr) throw new Error(retErr.message);
    if (ordErr) throw new Error(ordErr.message);
    if (flaggedErr) throw new Error(flaggedErr.message);
    if (refErr) throw new Error(refErr.message);
    if (prodErr) throw new Error(prodErr.message);
    if (claimErr) throw new Error(claimErr.message);

    const orderMap = new Map<string, Order>();
    for (const o of (orders ?? []) as Order[]) {
      orderMap.set(o.id, o);
    }
    for (const o of (flaggedOrders ?? []) as Order[]) {
      if (!orderMap.has(o.id)) {
        orderMap.set(o.id, o);
      }
    }
    const orderList = Array.from(orderMap.values()).sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    );
    const orderIds = orderList.map((o) => o.id);
    let itemsByOrder = new Map<string, OrderItem[]>();
    if (orderIds.length > 0) {
      const { data: items, error: itemsErr } = await supabase
        .from('order_items')
        .select('*')
        .in('order_id', orderIds);
      if (itemsErr) throw new Error(itemsErr.message);
      itemsByOrder = new Map<string, OrderItem[]>();
      for (const item of (items ?? []) as OrderItem[]) {
        const list = itemsByOrder.get(item.order_id) ?? [];
        list.push(item);
        itemsByOrder.set(item.order_id, list);
      }
    }

    const nowMs = Date.now();
    const refusalCount24h = new Map<string, number>();
    for (const log of (refusalLogs ?? []) as SellerRefusalLog[]) {
      if (
        nowMs - new Date(log.created_at).getTime() <=
        SELLER_REFUSAL_FLAG_WINDOW_MS
      ) {
        refusalCount24h.set(
          log.retailer_room,
          (refusalCount24h.get(log.retailer_room) ?? 0) + 1
        );
      }
    }

    const adminRetailers: AdminRetailerSummary[] = (
      (retailers ?? []) as Retailer[]
    ).map((r) => {
      const count = refusalCount24h.get(r.room_number) ?? 0;
      return {
        ...toPublicRetailer(r),
        refusals_last_24h: count,
        is_flagged_high_refusals: count >= SELLER_REFUSAL_FLAG_THRESHOLD,
      };
    });

    const orderViews: SellerOrderView[] = orderList.map((order) => ({
      order,
      items: itemsByOrder.get(order.id) ?? [],
      keypad_locked:
        order.is_flagged || order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
    }));

    return {
      retailers: adminRetailers,
      flagged_orders: orderViews.filter((v) => v.order.is_flagged),
      recent_orders: orderViews,
      refusal_logs: (refusalLogs ?? []) as SellerRefusalLog[],
      products: (products ?? []) as Product[],
      reward_claims: (rewardClaims ?? []) as RewardClaim[],
    };
  }

  async settleRetailerDues(
    roomNumber: string,
    amountInr?: number
  ): Promise<PublicRetailerView> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('admin_settle_dues', {
      p_room_number: roomNumber,
      p_amount_inr: amountInr ?? null,
    });
    if (error) mapRpcError(error);
    this.notifyRetailerRoom(roomNumber, 'profile_updated');
    return data as PublicRetailerView;
  }

  async setRetailerClosedUntil(
    roomNumber: string,
    closedUntil: Timestamp | null
  ): Promise<PublicRetailerView> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase
      .from('retailers')
      .update({ closed_until: closedUntil })
      .eq('room_number', roomNumber)
      .select('*')
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Retailer room ${roomNumber} not found.`
      );
    }
    this.notifyRetailerRoom(roomNumber, 'profile_updated');
    return toPublicRetailer(data as Retailer);
  }

  async clearOrderFlag(orderId: string): Promise<Order> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase
      .from('orders')
      .update({ is_flagged: false, wrong_attempts: 0 })
      .eq('id', orderId)
      .select('*')
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) {
      throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
    }
    const order = data as Order;
    this.notifyRetailerRoom(order.retailer_room, 'order_updated');
    return order;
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
    const productId =
      input.id?.trim() || `${baseSlug || 'item'}-${Date.now().toString(36)}`;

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

    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase
      .from('products')
      .upsert(product, { onConflict: 'id' })
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    return data as Product;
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
    if (
      patch.uniform_price_inr !== undefined &&
      (!Number.isFinite(patch.uniform_price_inr) || patch.uniform_price_inr <= 0)
    ) {
      throw new EngineError(
        'INVALID_INPUT',
        'Uniform price must be a positive number.'
      );
    }

    const supabase = getSupabaseAdminClient();
    const { data: existing, error: fetchErr } = await supabase
      .from('products')
      .select('*')
      .eq('id', productId)
      .maybeSingle();

    if (fetchErr) throw new Error(fetchErr.message);
    if (!existing) {
      throw new EngineError('PRODUCT_NOT_FOUND', 'Product not found.');
    }

    const current = existing as Product;
    const updatePatch: Partial<Product> = {
      is_active: patch.is_active ?? current.is_active,
      needs_admin_audit: patch.needs_admin_audit ?? current.needs_admin_audit,
      uniform_price_inr:
        patch.uniform_price_inr !== undefined
          ? Math.round(patch.uniform_price_inr)
          : current.uniform_price_inr,
      name: patch.name?.trim() || current.name,
      image_url:
        patch.image_url !== undefined ? patch.image_url.trim() : current.image_url,
    };

    const { data, error } = await supabase
      .from('products')
      .update(updatePatch)
      .eq('id', productId)
      .select('*')
      .single();

    if (error) throw new Error(error.message);
    return data as Product;
  }

  async uploadProductImageBytes(
    productId: string,
    bytes: Buffer,
    contentType: string
  ): Promise<Product> {
    const supabase = getSupabaseAdminClient();

    // Ensure product exists before uploading to Storage
    const { data: existing, error: fetchErr } = await supabase
      .from('products')
      .select('id')
      .eq('id', productId)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!existing) {
      throw new EngineError('PRODUCT_NOT_FOUND', 'Product not found.');
    }

    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/svg+xml': 'svg',
    };
    const ext = extMap[contentType] ?? 'png';
    const objectPath = `${productId}/${Date.now()}.${ext}`;

    // Ensure bucket exists if running against a fresh Supabase project
    const { data: buckets } = await supabase.storage.listBuckets();
    if (!(buckets ?? []).some((b) => b.id === 'product-images')) {
      await supabase.storage.createBucket('product-images', {
        public: true,
        fileSizeLimit: 2 * 1024 * 1024,
        allowedMimeTypes: [
          'image/png',
          'image/jpeg',
          'image/webp',
          'image/gif',
          'image/svg+xml',
        ],
      });
    }

    const { error: uploadErr } = await supabase.storage
      .from('product-images')
      .upload(objectPath, bytes, {
        contentType,
        upsert: true,
      });

    if (uploadErr) {
      throw new Error(`Storage upload failed: ${uploadErr.message}`);
    }

    const { data: publicUrlData } = supabase.storage
      .from('product-images')
      .getPublicUrl(objectPath);

    return this.auditProduct(productId, {
      image_url: publicUrlData.publicUrl,
    });
  }

  async uploadProductImage(
    productId: string,
    file: File
  ): Promise<Product> {
    const bytes = Buffer.from(await file.arrayBuffer());
    return this.uploadProductImageBytes(productId, bytes, file.type);
  }
}
