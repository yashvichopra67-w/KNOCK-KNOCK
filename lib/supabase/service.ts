import { randomInt } from 'node:crypto';
import {
  COMMISSION_PER_UNIT_INR,
  DEFAULT_SPIN_REWARD_DESCRIPTION,
  DEFAULT_SPIN_REWARD_TITLE,
  DEFAULT_SPIN_WIN_PROBABILITY_PCT,
  DELIVERY_FEE_INR,
  MAX_WRONG_SECRET_ATTEMPTS,
  ORDER_EXPIRY_MS,
  OTP_EXPIRY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  PENDING_REQUEST_EXPIRY_MS,
  PICKUP_FEE_INR,
  ROOM_ID_ALREADY_EXISTS_MESSAGE,
  ROOM_NOT_AVAILABLE_MESSAGE,
  SECRET_LETTERS,
  SELLER_REFUSAL_FLAG_THRESHOLD,
  SELLER_REFUSAL_FLAG_WINDOW_MS,
  extractIndian10DigitMobile,
  isValidProductCategory,
  normalizeProductCategory,
} from '@/lib/engine/constants';
import {
  decryptAdminPinPreview,
  encryptAdminPinPreview,
  generateId,
  generateOtpCode,
  hashPin,
  normalizeConsumerOrderPhone,
  normalizePhoneNumber,
  normalizeRetailerApplicationRoom,
  normalizeRoomNumber,
  phonesMatch,
  verifyPin,
} from '@/lib/engine/crypto';
import { EngineError, type EngineErrorCode } from '@/lib/engine/errors';
import {
  buildAdminAccountDirectory,
  isRetailerFrozen,
  toPublicRetailerView,
  type AdminRetailerSummary,
  type BuyerNotRespondingResult,
  type CatalogProductView,
  type RefusalRerouteResult,
  type SellerProductView,
  type VerifyHandoverResult,
} from '@/lib/engine/engine';
import type {
  AdminAccountDirectoryEntry,
  AdminReassignRoomInput,
  AdminReassignRoomResult,
  BagLineInput,
  BuyerOrderView,
  ConsumerDevice,
  DeliveryType,
  Order,
  OrderItem,
  PhoneOtpChallenge,
  PlaceOrderInput,
  Product,
  ProductCategory,
  PublicRetailerView,
  Retailer,
  RetailerStock,
  RetailerVerificationRequest,
  RewardClaim,
  RewardGiftType,
  RoutingBlockingItem,
  RoutingDiagnostics,
  SecretLetter,
  SellerOrderView,
  SellerRefusalLog,
  SmsSenderNumber,
  SpinRewardClaim,
  SpinRewardSettings,
  SpinWheelResult,
  StorefrontListing,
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
        'INVALID_INPUT',
        'Database index idx_orders_one_active_per_retailer is blocking concurrent active orders. Run supabase/migrations/0016_multi_order_accept_and_popup_fix.sql in Supabase SQL Editor.'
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

function isMissingRpcOrLegacyRoomCheck(
  error: { code?: string | null; message?: string | null } | null | undefined
): boolean {
  if (!error) return false;
  const msg = error.message ?? '';
  return (
    error.code === '42883' ||
    msg.includes('Could not find the function') ||
    msg.includes('A, B, or C') ||
    msg.includes('^[0-9]{3}[ABC]$')
  );
}

function isMissingColumnError(
  error: { code?: string | null; message?: string | null } | null | undefined,
  columnName?: string
): boolean {
  if (!error) return false;
  const msg = error.message ?? '';
  const isColumnErr =
    error.code === '42703' ||
    error.code === 'PGRST204' ||
    (msg.includes('Could not find the') && msg.includes('column')) ||
    msg.includes('schema cache');
  if (!isColumnErr) return false;
  if (!columnName) return true;
  return msg.includes(columnName);
}

function toPublicRetailer(r: Retailer): PublicRetailerView {
  return toPublicRetailerView({
    ...r,
    billing_cycle_started_at:
      r.billing_cycle_started_at ?? new Date().toISOString(),
  });
}

export class SupabaseHostelDropService {
  private async upsertCredentialPinPreview(
    roomNumber: string,
    pin: string
  ): Promise<void> {
    const encrypted = encryptAdminPinPreview(pin);
    if (!encrypted) return;
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase
      .from('retailer_credentials')
      .update({ pin_encrypted: encrypted })
      .eq('room_number', roomNumber);
    if (error && !isMissingColumnError(error, 'pin_encrypted')) {
      throw new Error(error.message);
    }
  }

  private async touchRetailerLastLogin(
    roomNumber: string,
    nowIso: string = new Date().toISOString()
  ): Promise<void> {
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase
      .from('retailers')
      .update({ last_login_at: nowIso })
      .eq('room_number', roomNumber);
    if (error && !isMissingColumnError(error, 'last_login_at')) {
      throw new Error(error.message);
    }
  }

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

  private async adjustStockCas(
    retailerRoom: string,
    productId: string,
    delta: number
  ): Promise<{ ok: true; stock: RetailerStock } | { ok: false; available: number }> {
    const supabase = getSupabaseAdminClient();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const { data: existing, error: readErr } = await supabase
        .from('retailer_stock')
        .select('*')
        .eq('retailer_room', retailerRoom)
        .eq('product_id', productId)
        .maybeSingle();
      if (readErr) throw new Error(readErr.message);

      if (!existing) {
        if (delta < 0) {
          return { ok: false, available: 0 };
        }
        const { data: inserted, error: insErr } = await supabase
          .from('retailer_stock')
          .insert({
            retailer_room: retailerRoom,
            product_id: productId,
            quantity: delta,
          })
          .select('*')
          .single();
        if (!insErr && inserted) {
          return { ok: true, stock: inserted as RetailerStock };
        }
        if (insErr && insErr.code !== '23505') {
          throw new Error(insErr.message);
        }
        continue;
      }

      const currentQty = (existing as RetailerStock).quantity ?? 0;
      const nextQty = currentQty + delta;
      if (nextQty < 0) {
        return { ok: false, available: currentQty };
      }

      const { data: updated, error: updErr } = await supabase
        .from('retailer_stock')
        .update({ quantity: nextQty })
        .eq('retailer_room', retailerRoom)
        .eq('product_id', productId)
        .eq('quantity', currentQty)
        .select('*')
        .maybeSingle();
      if (updErr) throw new Error(updErr.message);
      if (updated) {
        return { ok: true, stock: updated as RetailerStock };
      }
    }
    const { data: latest } = await supabase
      .from('retailer_stock')
      .select('quantity')
      .eq('retailer_room', retailerRoom)
      .eq('product_id', productId)
      .maybeSingle();
    return { ok: false, available: Number(latest?.quantity ?? 0) };
  }

  private isEligibleOpenRetailer(
    r: Retailer,
    nowMs: number,
    options?: {
      excludedRooms?: Set<string>;
      consumerRoom?: string | null;
      deliveryType?: DeliveryType;
      targetRetailerRoom?: string | null;
    }
  ): boolean {
    if (!r.is_open) return false;
    if (isRetailerFrozen(r, nowMs)) return false;
    if (r.closed_until !== null && Date.parse(r.closed_until) > nowMs) return false;
    if (options?.excludedRooms?.has(r.room_number)) return false;
    if (
      options?.targetRetailerRoom &&
      r.room_number.trim().toLowerCase() !==
        options.targetRetailerRoom.trim().toLowerCase()
    ) {
      return false;
    }
    if (
      options?.consumerRoom &&
      r.room_number.trim().toLowerCase() ===
        options.consumerRoom.trim().toLowerCase()
    ) {
      return false;
    }
    if (options?.deliveryType === 'delivery' && !r.offers_delivery) {
      return false;
    }
    return true;
  }

  async expireStaleOrders(): Promise<Order[]> {
    const supabase = getSupabaseAdminClient();
    const expiredOrders: Order[] = [];

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'expire_stale_orders'
    );
    if (!rpcError && Array.isArray(rpcData)) {
      expiredOrders.push(...(rpcData as Order[]));
    } else if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
      mapRpcError(rpcError);
    }

    // Also sweep any pending_confirmation/pending_acceptance/active expired rows directly
    // so pending reservations always release stock on expiry regardless of RPC version.
    const nowIso = new Date().toISOString();
    const { data: staleRows, error: staleErr } = await supabase
      .from('orders')
      .select('id')
      .in('status', ['pending_confirmation', 'pending_acceptance', 'active'])
      .lte('expires_at', nowIso)
      .limit(50);

    if (!staleErr && Array.isArray(staleRows) && staleRows.length > 0) {
      for (const row of staleRows as Array<{ id: string }>) {
        const { data: transitioned, error: updErr } = await supabase
          .from('orders')
          .update({ status: 'expired' })
          .eq('id', row.id)
          .in('status', ['pending_confirmation', 'pending_acceptance', 'active'])
          .lte('expires_at', nowIso)
          .select('*')
          .maybeSingle();
        if (updErr || !transitioned) continue;

        const { data: itemRows } = await supabase
          .from('order_items')
          .select('product_id, quantity')
          .eq('order_id', row.id);
        for (const item of (itemRows ?? []) as Array<{
          product_id: string;
          quantity: number;
        }>) {
          if (item.quantity > 0) {
            await this.adjustStockCas(
              (transitioned as Order).retailer_room,
              item.product_id,
              item.quantity
            );
          }
        }
        expiredOrders.push(transitioned as Order);
      }
    }

    return expiredOrders;
  }

  async getPublicCatalogSummary(): Promise<{
    products: CatalogProductView[];
    listings: StorefrontListing[];
    online_sellers_count: number;
    eligible_sellers_count: number;
    delivery_sellers_count: number;
  }> {
    await this.expireStaleOrders();
    const supabase = getSupabaseAdminClient();
    const nowMs = Date.now();

    const [
      { data: prodRows, error: prodErr },
      { data: retailerRows, error: retErr },
      { data: stockRows, error: stockErr },
    ] = await Promise.all([
      supabase
        .from('products')
        .select('*')
        .eq('is_active', true)
        .eq('is_removed', false),
      supabase.from('retailers').select('*'),
      supabase.from('retailer_stock').select('*').gt('quantity', 0),
    ]);

    if (prodErr) throw new Error(prodErr.message);
    if (retErr) throw new Error(retErr.message);
    if (stockErr) throw new Error(stockErr.message);

    const activeProducts = ((prodRows ?? []) as Product[]).map((p) => ({
      ...p,
      category: normalizeProductCategory(p.category, p.id || p.name),
    }));
    activeProducts.sort((a, b) => {
      const c = a.category.localeCompare(b.category);
      return c !== 0 ? c : a.name.localeCompare(b.name);
    });

    const onlineRooms = ((retailerRows ?? []) as Retailer[]).filter((r) =>
      this.isEligibleOpenRetailer(r, nowMs)
    );
    const onlineRoomMap = new Map(onlineRooms.map((r) => [r.room_number, r]));

    const stockEntryMap = new Map<string, RetailerStock>();
    for (const s of (stockRows ?? []) as RetailerStock[]) {
      stockEntryMap.set(`${s.retailer_room}::${s.product_id}`, s);
    }

    const catalogProducts: CatalogProductView[] = activeProducts.map((product) => {
      let roomsWithStock = 0;
      let maxQty = 0;
      let deliveryAvailable = false;

      for (const room of onlineRoomMap.values()) {
        if (
          product.created_by_room &&
          product.created_by_room !== room.room_number
        ) {
          continue;
        }
        const qty =
          stockEntryMap.get(`${room.room_number}::${product.id}`)?.quantity ?? 0;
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

    const listings: StorefrontListing[] = [];
    for (const product of activeProducts) {
      for (const room of onlineRooms) {
        if (
          product.created_by_room &&
          product.created_by_room !== room.room_number
        ) {
          continue;
        }
        const stockEntry = stockEntryMap.get(`${room.room_number}::${product.id}`);
        const qty = stockEntry?.quantity ?? 0;
        if (qty <= 0) continue;

        listings.push({
          listing_id: `${room.room_number}::${product.id}`,
          retailer_room: room.room_number,
          seller_name: room.seller_name,
          offers_delivery: room.offers_delivery,
          is_busy: false,
          product_id: product.id,
          name: product.name,
          category: product.category,
          price_inr: stockEntry?.price_inr ?? product.uniform_price_inr,
          image_url: stockEntry?.image_url?.trim() || product.image_url,
          icon_key: product.icon_key,
          quantity: qty,
          created_by_room: product.created_by_room ?? null,
        });
      }
    }

    listings.sort((a, b) => {
      const catCmp = a.category.localeCompare(b.category);
      if (catCmp !== 0) return catCmp;
      const nameCmp = a.name.localeCompare(b.name);
      if (nameCmp !== 0) return nameCmp;
      return a.retailer_room.localeCompare(b.retailer_room);
    });

    return {
      products: catalogProducts,
      listings,
      online_sellers_count: onlineRooms.length,
      eligible_sellers_count: onlineRooms.length,
      delivery_sellers_count: onlineRooms.filter((r) => r.offers_delivery).length,
    };
  }

  private async assertRoomAvailableForPhone(
    roomNumber: string,
    phoneNumber: string | null
  ): Promise<void> {
    const supabase = getSupabaseAdminClient();
    const [{ data: retailerRow, error: retErr }, { data: consumerRow, error: conErr }] =
      await Promise.all([
        supabase
          .from('retailers')
          .select('room_number, phone_number')
          .ilike('room_number', roomNumber)
          .maybeSingle(),
        supabase
          .from('consumer_devices')
          .select('device_id, room_number, phone_number')
          .ilike('room_number', roomNumber)
          .maybeSingle(),
      ]);
    if (retErr) throw new Error(retErr.message);
    if (conErr) throw new Error(conErr.message);

    if (
      retailerRow &&
      (!phoneNumber ||
        !retailerRow.phone_number ||
        !phonesMatch(retailerRow.phone_number, phoneNumber))
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
    }
    if (
      consumerRow &&
      (!phoneNumber ||
        !consumerRow.phone_number ||
        !phonesMatch(consumerRow.phone_number, phoneNumber))
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
    }
  }

  async requestPhoneOtp(
    role: 'buyer' | 'retailer',
    rawPhone: string,
    options?: {
      room_number?: string;
      mode?: 'signin' | 'register';
    }
  ): Promise<{
    challenge_id: string;
    phone_number: string;
    room_number: string | null;
    sender_number: string | null;
    expires_at: Timestamp;
    resend_available_at: Timestamp;
    otp: string;
  }> {
    const phoneNumber = normalizePhoneNumber(rawPhone);
    const roomNumber = options?.room_number?.trim()
      ? normalizeRoomNumber(options.room_number)
      : null;
    const mode = options?.mode ?? 'signin';
    const nowMs = Date.now();
    const supabase = getSupabaseAdminClient();

    // Enforce resend cooldown
    const { data: latestRow, error: latestErr } = await supabase
      .from('phone_otp_challenges')
      .select('created_at')
      .eq('role', role)
      .eq('phone_number', phoneNumber)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestErr) throw new Error(latestErr.message);

    if (latestRow?.created_at) {
      const elapsedMs = nowMs - new Date(latestRow.created_at).getTime();
      if (elapsedMs < OTP_RESEND_COOLDOWN_MS) {
        const remainingSec = Math.max(
          1,
          Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsedMs) / 1000)
        );
        throw new EngineError(
          'RATE_LIMITED',
          `Please wait ${remainingSec}s before requesting another OTP.`,
          { retryAfterSeconds: remainingSec }
        );
      }
    }

    if (role === 'retailer' && mode === 'register') {
      if (roomNumber) {
        await this.assertRoomAvailableForPhone(roomNumber, null);
      }
      const { data: phoneOwner, error: phoneErr } = await supabase
        .from('retailers')
        .select('room_number')
        .eq('phone_number', phoneNumber)
        .maybeSingle();
      if (phoneErr) throw new Error(phoneErr.message);
      if (phoneOwner) {
        throw new EngineError(
          'INVALID_INPUT',
          `Phone number ${phoneNumber} is already registered to Room ${phoneOwner.room_number}.`
        );
      }
    } else if (role === 'retailer' && mode === 'signin' && roomNumber) {
      const { data: existingRet, error: retErr } = await supabase
        .from('retailers')
        .select('room_number, phone_number')
        .ilike('room_number', roomNumber)
        .maybeSingle();
      if (retErr) throw new Error(retErr.message);

      if (!existingRet) {
        const { data: conOwner } = await supabase
          .from('consumer_devices')
          .select('phone_number')
          .ilike('room_number', roomNumber)
          .maybeSingle();
        if (conOwner && !phonesMatch(conOwner.phone_number, phoneNumber)) {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
        );
      }
      if (
        existingRet.phone_number &&
        !phonesMatch(existingRet.phone_number, phoneNumber)
      ) {
        throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
      }
    } else if (role === 'buyer' && roomNumber) {
      await this.assertRoomAvailableForPhone(roomNumber, phoneNumber);
      const tenDigits = extractIndian10DigitMobile(phoneNumber);
      const { data: phoneBuyer } = await supabase
        .from('consumer_devices')
        .select('room_number')
        .in('phone_number', tenDigits ? [phoneNumber, tenDigits] : [phoneNumber])
        .maybeSingle();
      if (
        phoneBuyer?.room_number &&
        phoneBuyer.room_number.trim().toLowerCase() !==
          roomNumber.trim().toLowerCase()
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          `Wrong room number — your account is already registered to Room ${phoneBuyer.room_number}. Please coordinate with Admin (customer service) to change rooms.`
        );
      }
    }

    const senderNumber = process.env.TWILIO_FROM_NUMBER?.trim() || null;
    const otp = generateOtpCode();
    const challenge: PhoneOtpChallenge = {
      id: generateId('otp'),
      role,
      phone_number: phoneNumber,
      room_number: roomNumber,
      otp_hash: hashPin(otp, 6),
      attempts: 0,
      expires_at: new Date(nowMs + OTP_EXPIRY_MS).toISOString(),
      verified_at: null,
      created_at: new Date(nowMs).toISOString(),
    };

    const { error } = await supabase
      .from('phone_otp_challenges')
      .insert(challenge);
    if (error) throw new Error(error.message);

    return {
      challenge_id: challenge.id,
      phone_number: phoneNumber,
      room_number: roomNumber,
      sender_number: senderNumber,
      expires_at: challenge.expires_at,
      resend_available_at: new Date(nowMs + OTP_RESEND_COOLDOWN_MS).toISOString(),
      otp,
    };
  }

  async verifyPhoneOtp(input: {
    challenge_id: string;
    role: 'buyer' | 'retailer';
    phone_number: string;
    otp: string;
    room_number?: string;
  }): Promise<{
    phone_number: string;
    room_number: string | null;
    verified_at: Timestamp;
  }> {
    const phoneNumber = normalizePhoneNumber(input.phone_number);
    const requestedRoom = input.room_number?.trim()
      ? normalizeRoomNumber(input.room_number)
      : null;
    const otp = input.otp.trim();
    if (!/^\d{6}$/.test(otp)) {
      throw new EngineError('INVALID_INPUT', 'Enter the 6-digit OTP.');
    }

    const supabase = getSupabaseAdminClient();
    const { data: row, error } = await supabase
      .from('phone_otp_challenges')
      .select('*')
      .eq('id', input.challenge_id.trim())
      .maybeSingle();

    if (error) throw new Error(error.message);
    const challenge = row as PhoneOtpChallenge | null;
    if (
      !challenge ||
      challenge.role !== input.role ||
      challenge.phone_number !== phoneNumber
    ) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'OTP challenge not found for this phone number. Request a new OTP.'
      );
    }
    if (
      requestedRoom &&
      challenge.room_number &&
      challenge.room_number.trim().toLowerCase() !==
        requestedRoom.trim().toLowerCase()
    ) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Room number does not match the OTP request.'
      );
    }
    const resolvedRoom = requestedRoom ?? challenge.room_number ?? null;
    if (challenge.verified_at) {
      return {
        phone_number: phoneNumber,
        room_number: resolvedRoom,
        verified_at: challenge.verified_at,
      };
    }
    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'OTP has expired. Please request a new one.'
      );
    }
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
      throw new EngineError(
        'RATE_LIMITED',
        'Too many wrong OTP attempts. Request a new OTP.'
      );
    }

    if (!verifyPin(otp, challenge.otp_hash)) {
      const nextAttempts = challenge.attempts + 1;
      await supabase
        .from('phone_otp_challenges')
        .update({ attempts: nextAttempts })
        .eq('id', challenge.id);
      const remaining = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
      throw new EngineError(
        'INVALID_CREDENTIALS',
        remaining > 0
          ? `Incorrect OTP code (${remaining} attempt${remaining === 1 ? '' : 's'} left).`
          : 'Too many wrong OTP attempts. Request a new OTP.'
      );
    }

    const verifiedAt = new Date().toISOString();
    await supabase
      .from('phone_otp_challenges')
      .update({ verified_at: verifiedAt })
      .eq('id', challenge.id);

    return {
      phone_number: phoneNumber,
      room_number: resolvedRoom,
      verified_at: verifiedAt,
    };
  }

  async registerBuyerWithPhone(input: {
    phone_number: string;
    room_number?: string;
    display_name?: string;
    preferred_device_id?: string;
  }): Promise<ConsumerDevice> {
    const phoneNumber = normalizePhoneNumber(input.phone_number);
    const roomNumber = input.room_number?.trim()
      ? normalizeRoomNumber(input.room_number)
      : null;
    const displayName = input.display_name?.trim() || null;
    const nowIso = new Date().toISOString();
    const supabase = getSupabaseAdminClient();

    if (roomNumber) {
      await this.assertRoomAvailableForPhone(roomNumber, phoneNumber);
    }

    const tenDigits = extractIndian10DigitMobile(phoneNumber);
    const { data: byPhone, error: phoneErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .in('phone_number', tenDigits ? [phoneNumber, tenDigits] : [phoneNumber])
      .maybeSingle();
    if (phoneErr) throw new Error(phoneErr.message);

    if (byPhone) {
      const existing = byPhone as ConsumerDevice;
      if (
        roomNumber &&
        existing.room_number &&
        existing.room_number.trim().toLowerCase() !==
          roomNumber.trim().toLowerCase()
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          `Wrong room number — your account is already registered to Room ${existing.room_number}. Please coordinate with Admin (customer service) to change rooms.`
        );
      }
      const patch: Partial<ConsumerDevice> = {
        last_login_at: nowIso,
      };
      if (!existing.phone_verified_at) patch.phone_verified_at = nowIso;
      if (roomNumber && roomNumber !== existing.room_number) {
        patch.room_number = roomNumber;
      }
      if (displayName && displayName !== existing.display_name) {
        patch.display_name = displayName;
      }
      const { data: updated, error: updErr } = await supabase
        .from('consumer_devices')
        .update(patch)
        .eq('device_id', existing.device_id)
        .select('*')
        .single();
      if (updErr) {
        if (isMissingColumnError(updErr, 'last_login_at')) {
          const fallbackPatch = { ...patch };
          delete fallbackPatch.last_login_at;
          if (Object.keys(fallbackPatch).length === 0) return existing;
          const { data: fbUpd, error: fbErr } = await supabase
            .from('consumer_devices')
            .update(fallbackPatch)
            .eq('device_id', existing.device_id)
            .select('*')
            .single();
          if (fbErr) {
            if (fbErr.code === '23505') {
              throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
            }
            throw new Error(fbErr.message);
          }
          return fbUpd as ConsumerDevice;
        }
        if (updErr.code === '23505') {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new Error(updErr.message);
      }
      return updated as ConsumerDevice;
    }

    const targetId = input.preferred_device_id?.trim() || generateId('dev');
    const { data: byDevice, error: devErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .eq('device_id', targetId)
      .maybeSingle();
    if (devErr) throw new Error(devErr.message);

    if (byDevice) {
      const baseUpdate = {
        phone_number: phoneNumber,
        phone_verified_at: nowIso,
        ...(roomNumber ? { room_number: roomNumber } : {}),
        ...(displayName ? { display_name: displayName } : {}),
      };
      const { data: updated, error: updErr } = await supabase
        .from('consumer_devices')
        .update({ ...baseUpdate, last_login_at: nowIso })
        .eq('device_id', targetId)
        .select('*')
        .single();
      if (updErr) {
        if (isMissingColumnError(updErr, 'last_login_at')) {
          const { data: fbUpd, error: fbErr } = await supabase
            .from('consumer_devices')
            .update(baseUpdate)
            .eq('device_id', targetId)
            .select('*')
            .single();
          if (fbErr) {
            if (fbErr.code === '23505') {
              throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
            }
            throw new Error(fbErr.message);
          }
          return fbUpd as ConsumerDevice;
        }
        if (updErr.code === '23505') {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new Error(updErr.message);
      }
      return updated as ConsumerDevice;
    }

    const baseInsert = {
      device_id: targetId,
      room_number: roomNumber,
      display_name: displayName,
      phone_number: phoneNumber,
      phone_verified_at: nowIso,
      is_blocked: false,
      blocked_reason: null,
    };
    const { data: inserted, error: insErr } = await supabase
      .from('consumer_devices')
      .insert({ ...baseInsert, last_login_at: nowIso })
      .select('*')
      .single();
    if (insErr) {
      if (isMissingColumnError(insErr, 'last_login_at')) {
        const { data: fbIns, error: fbErr } = await supabase
          .from('consumer_devices')
          .insert(baseInsert)
          .select('*')
          .single();
        if (fbErr) {
          if (fbErr.code === '23505') {
            throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
          }
          throw new Error(fbErr.message);
        }
        return fbIns as ConsumerDevice;
      }
      if (insErr.code === '23505') {
        throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
      }
      throw new Error(insErr.message);
    }
    return inserted as ConsumerDevice;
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
    spin_settings: SpinRewardSettings;
    spin_claims: SpinRewardClaim[];
  }> {
    const supabase = getSupabaseAdminClient();
    const [{ data, error }, spinSettings, spinClaims] = await Promise.all([
      supabase.rpc('get_buyer_dashboard', {
        p_device_id: deviceId,
      }),
      this.getSpinRewardSettings(),
      this.listSpinRewardClaims(deviceId),
    ]);
    if (error) mapRpcError(error);
    const base = data as {
      consumer: ConsumerDevice;
      active_order: BuyerOrderView | null;
      recent_orders: BuyerOrderView[];
      reward_claims: RewardClaim[];
    };
    return {
      ...base,
      spin_settings: spinSettings,
      spin_claims: spinClaims,
    };
  }

  async getSpinRewardSettings(): Promise<SpinRewardSettings> {
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'get_spin_reward_settings'
    );
    if (!rpcError && rpcData) {
      return rpcData as SpinRewardSettings;
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const { data, error } = await supabase
      .from('spin_reward_settings')
      .select('reward_title, reward_description, win_probability_pct, updated_at')
      .eq('id', 'default')
      .maybeSingle();

    if (error && error.code !== 'PGRST116') {
      throw new Error(error.message);
    }
    if (!data) {
      return {
        reward_title: DEFAULT_SPIN_REWARD_TITLE,
        reward_description: DEFAULT_SPIN_REWARD_DESCRIPTION,
        win_probability_pct: DEFAULT_SPIN_WIN_PROBABILITY_PCT,
        updated_at: new Date().toISOString(),
      };
    }
    const row = data as SpinRewardSettings;
    return {
      ...row,
      reward_description: row.reward_description.replace(/HostelDrop/gi, 'Knock Knock'),
    };
  }

  async updateSpinRewardSettings(input: {
    reward_title: string;
    reward_description?: string;
    win_probability_pct: number;
  }): Promise<SpinRewardSettings> {
    const rewardTitle = input.reward_title.trim();
    if (!rewardTitle) {
      throw new EngineError('INVALID_INPUT', 'Reward title is required.');
    }
    const rewardDescription = (input.reward_description ?? '').trim();
    const pct = Number(input.win_probability_pct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new EngineError(
        'INVALID_INPUT',
        'Win probability percentage must be between 0 and 100.'
      );
    }
    const cleanPct = Math.round(pct);
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'update_spin_reward_settings',
      {
        p_reward_title: rewardTitle,
        p_reward_description: rewardDescription,
        p_win_probability_pct: cleanPct,
      }
    );
    if (!rpcError && rpcData) {
      return rpcData as SpinRewardSettings;
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const nowIso = new Date().toISOString();
    const { data, error } = await supabase
      .from('spin_reward_settings')
      .upsert(
        {
          id: 'default',
          reward_title: rewardTitle,
          reward_description: rewardDescription,
          win_probability_pct: cleanPct,
          updated_at: nowIso,
        },
        { onConflict: 'id' }
      )
      .select('reward_title, reward_description, win_probability_pct, updated_at')
      .single();
    if (error) throw new Error(error.message);
    return data as SpinRewardSettings;
  }

  private async listSpinRewardClaims(
    deviceId?: string
  ): Promise<SpinRewardClaim[]> {
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'list_spin_reward_claims',
      { p_device_id: deviceId ?? null }
    );
    if (!rpcError && Array.isArray(rpcData)) {
      return rpcData as SpinRewardClaim[];
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    let query = supabase
      .from('spin_reward_claims')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);
    if (deviceId) {
      query = query.eq('device_id', deviceId);
    }
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    return (data ?? []) as SpinRewardClaim[];
  }

  async spinStreakWheel(deviceId: string): Promise<SpinWheelResult> {
    const supabase = getSupabaseAdminClient();
    const rollPct = randomInt(0, 10_000) / 100;
    const { data, error } = await supabase.rpc('spin_streak_wheel', {
      p_device_id: deviceId,
      p_roll_pct: rollPct,
    });
    if (error) mapRpcError(error);
    return data as SpinWheelResult;
  }

  async fulfillSpinRewardClaim(claimId: string): Promise<SpinRewardClaim> {
    const cleanId = claimId.trim();
    if (!cleanId) {
      throw new EngineError('INVALID_INPUT', 'claim_id is required.');
    }
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('admin_fulfill_spin_reward', {
      p_claim_id: cleanId,
    });
    if (error) mapRpcError(error);
    return data as SpinRewardClaim;
  }

  private async ensureConsumerDevice(deviceId: string): Promise<ConsumerDevice> {
    const supabase = getSupabaseAdminClient();
    const { data: existing, error: selErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .eq('device_id', deviceId)
      .maybeSingle();
    if (selErr) throw new Error(selErr.message);
    if (existing) return existing as ConsumerDevice;

    const { data: inserted, error: insErr } = await supabase
      .from('consumer_devices')
      .insert({ device_id: deviceId })
      .select('*')
      .single();
    if (!insErr && inserted) return inserted as ConsumerDevice;
    if (insErr && insErr.code === '23505') {
      const { data: raced, error: rErr } = await supabase
        .from('consumer_devices')
        .select('*')
        .eq('device_id', deviceId)
        .single();
      if (rErr) throw new Error(rErr.message);
      return raced as ConsumerDevice;
    }
    throw new Error(insErr?.message ?? 'Failed to initialize consumer device.');
  }

  private async placeOrderDirect(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const supabase = getSupabaseAdminClient();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    await this.expireStaleOrders();

    const cleanDeviceId = input.device_id.trim();
    if (!cleanDeviceId) {
      throw new EngineError('INVALID_INPUT', 'device_id is required.');
    }

    const normConsumerRoom = input.consumer_room?.trim()
      ? normalizeRoomNumber(input.consumer_room)
      : null;
    if (input.delivery_type === 'delivery' && !normConsumerRoom) {
      throw new EngineError(
        'INVALID_INPUT',
        'consumer_room is required when delivery_type is delivery.'
      );
    }
    const normalizedConsumerPhone = normalizeConsumerOrderPhone(
      input.consumer_phone ?? ''
    );

    if (!Array.isArray(input.items) || input.items.length === 0) {
      throw new EngineError('INVALID_INPUT', 'Bag must contain at least one item.');
    }

    const merged = new Map<string, number>();
    for (const line of input.items as BagLineInput[]) {
      const pid = typeof line.product_id === 'string' ? line.product_id.trim() : '';
      if (!pid || !Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new EngineError(
          'INVALID_INPUT',
          'Each bag item must have a valid product_id and positive integer quantity.'
        );
      }
      merged.set(pid, (merged.get(pid) ?? 0) + line.quantity);
    }

    const consumer = await this.ensureConsumerDevice(cleanDeviceId);
    if (consumer.is_blocked) {
      throw new EngineError(
        'CONSUMER_FROZEN',
        consumer.blocked_reason?.trim()
          ? `Account blocked by Admin: ${consumer.blocked_reason}`
          : 'Your buyer account has been blocked by Admin.'
      );
    }
    if (consumer.frozen_until && Date.parse(consumer.frozen_until) > nowMs) {
      throw new EngineError(
        'CONSUMER_FROZEN',
        `Your device is temporarily frozen until ${consumer.frozen_until} due to repeated cancellations.`
      );
    }

    const { data: openOrdersForDevice, error: openDevErr } = await supabase
      .from('orders')
      .select('id')
      .eq('device_id', consumer.device_id)
      .in('status', ['pending_confirmation', 'pending_acceptance', 'active'])
      .limit(1);
    if (openDevErr) throw new Error(openDevErr.message);
    if (openOrdersForDevice && openOrdersForDevice.length > 0) {
      throw new EngineError(
        'ACTIVE_ORDER_EXISTS',
        'You already have an active order in progress. Complete or cancel it before placing another.'
      );
    }

    const productIds = Array.from(merged.keys()).sort((a, b) =>
      a.localeCompare(b)
    );
    const { data: prodRows, error: prodErr } = await supabase
      .from('products')
      .select('*')
      .in('id', productIds);
    if (prodErr) throw new Error(prodErr.message);

    const productById = new Map<string, Product>();
    for (const p of (prodRows ?? []) as Product[]) {
      productById.set(p.id, p);
    }

    const bagLines: Array<{ product: Product; quantity: number }> = [];
    for (const pid of productIds) {
      const product = productById.get(pid);
      if (!product || product.is_removed) {
        throw new EngineError(
          'PRODUCT_NOT_FOUND',
          `Product '${pid}' does not exist.`
        );
      }
      if (!product.is_active) {
        throw new EngineError(
          'PRODUCT_INACTIVE',
          `Product '${product.name}' is currently inactive.`
        );
      }
      bagLines.push({ product, quantity: merged.get(pid)! });
    }

    const excludedSet = new Set(
      (input.excluded_rooms ?? []).map((r) => r.trim()).filter(Boolean)
    );
    const targetRoom = input.target_retailer_room?.trim() || null;

    const triedRaceRooms = new Set<string>();
    for (let raceRound = 0; raceRound < 3; raceRound += 1) {
      const [{ data: retailerRows, error: retErr }, { data: stockRows, error: stErr }] =
        await Promise.all([
          supabase.from('retailers').select('*'),
          supabase.from('retailer_stock').select('*').in('product_id', productIds),
        ]);
      if (retErr) throw new Error(retErr.message);
      if (stErr) throw new Error(stErr.message);

      const stockEntryMap = new Map<string, RetailerStock>();
      for (const s of (stockRows ?? []) as RetailerStock[]) {
        stockEntryMap.set(`${s.retailer_room}::${s.product_id}`, s);
      }

      const roundExcluded = new Set<string>([
        ...excludedSet,
        ...triedRaceRooms,
      ]);
      const baseEligible = ((retailerRows ?? []) as Retailer[]).filter((r) =>
        this.isEligibleOpenRetailer(r, nowMs, {
          excludedRooms: roundExcluded,
          consumerRoom: normConsumerRoom,
          deliveryType: input.delivery_type,
          targetRetailerRoom: targetRoom,
        })
      );

      const fullyStocked = baseEligible.filter((retailer) =>
        bagLines.every(
          (line) =>
            (stockEntryMap.get(`${retailer.room_number}::${line.product.id}`)
              ?.quantity ?? 0) >= line.quantity
        )
      );

      if (fullyStocked.length === 0) {
        const maxAvailPerItem = bagLines.map((line) => {
          let maxAvail = 0;
          for (const r of baseEligible) {
            const qty =
              stockEntryMap.get(`${r.room_number}::${line.product.id}`)
                ?.quantity ?? 0;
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
          let bestRoom = baseEligible[0];
          let bestMatchedCount = -1;
          let bestMatchedQty = -1;
          for (const room of baseEligible) {
            let matchedCount = 0;
            let matchedQty = 0;
            for (const line of bagLines) {
              const qty =
                stockEntryMap.get(`${room.room_number}::${line.product.id}`)
                  ?.quantity ?? 0;
              if (qty >= line.quantity) {
                matchedCount += 1;
                matchedQty += line.quantity;
              }
            }
            if (
              matchedCount > bestMatchedCount ||
              (matchedCount === bestMatchedCount &&
                matchedQty > bestMatchedQty)
            ) {
              bestMatchedCount = matchedCount;
              bestMatchedQty = matchedQty;
              bestRoom = room;
            }
          }
          blockingItems = bagLines
            .filter(
              (line) =>
                (stockEntryMap.get(`${bestRoom.room_number}::${line.product.id}`)
                  ?.quantity ?? 0) < line.quantity
            )
            .map((line) => ({
              product_id: line.product.id,
              product_name: line.product.name,
              requested_quantity: line.quantity,
              max_available_in_any_eligible_room:
                maxAvailPerItem.find(
                  (e) => e.line.product.id === line.product.id
                )?.maxAvail ?? 0,
              reason: 'split_across_rooms',
            }));
        }

        const blockingNames = blockingItems.map((b) => b.product_name).join(', ');
        const zeroStockNames = insufficientItems
          .filter((b) => b.max_available_in_any_eligible_room === 0)
          .map((b) => b.product_name)
          .join(', ');
        const partialItems = insufficientItems.filter(
          (b) => b.max_available_in_any_eligible_room > 0
        );
        const partialStockNames = partialItems
          .map(
            (b) =>
              `${b.product_name} (only ${b.max_available_in_any_eligible_room} left in stock)`
          )
          .join(', ');

        let message: string;
        if (targetRoom && baseEligible.length === 0) {
          message = `Room ${targetRoom} is currently offline or unavailable for your bag (${blockingNames}).`;
        } else if (baseEligible.length === 0) {
          message = `No eligible seller room is currently available for your bag (${blockingNames}). Please check item availability or try again shortly.`;
        } else if (insufficientItems.length > 0) {
          if (zeroStockNames && partialStockNames) {
            message = `Out of stock / reserved by another order: ${zeroStockNames}. Only limited stock remaining for: ${partialStockNames}.`;
          } else if (zeroStockNames) {
            message = `Out of stock / reserved by another order: ${zeroStockNames}. Remove or try again once pending orders finish.`;
          } else if (partialItems.length === 1) {
            message = `Only ${partialItems[0].max_available_in_any_eligible_room} left in stock for ${partialItems[0].product_name}. Adjust quantities to place your order.`;
          } else {
            message = `Only limited stock remaining: ${partialStockNames}. Adjust quantities to place your order.`;
          }
        } else {
          message = `No single seller room currently holds all requested quantities together. Item(s) preventing single-room fulfillment: ${blockingNames}. Remove or adjust these item(s) now — you can place a second order once the first completes.`;
        }

        throw new EngineError('NO_ELIGIBLE_RETAILER', message, {
          diagnostics: {
            eligible_rooms_without_stock_count: baseEligible.length,
            blocking_items: blockingItems,
            message,
          },
        });
      }

      fullyStocked.sort((a, b) => {
        const aTime = a.last_assigned_at ? Date.parse(a.last_assigned_at) : -Infinity;
        const bTime = b.last_assigned_at ? Date.parse(b.last_assigned_at) : -Infinity;
        if (aTime !== bTime) return aTime - bTime;
        return a.room_number.localeCompare(b.room_number);
      });
      const recentSet = new Set(consumer.recent_seller_rooms ?? []);
      const outsideRecent = fullyStocked.filter(
        (r) => !recentSet.has(r.room_number)
      );
      const chosen =
        outsideRecent.length > 0 ? outsideRecent[0] : fullyStocked[0];

      // Atomically decrement each requested product in deterministic product_id order
      const decremented: Array<{ product_id: string; quantity: number; unit_price: number }> = [];
      let casFailed = false;
      for (const line of bagLines) {
        const cas = await this.adjustStockCas(
          chosen.room_number,
          line.product.id,
          -line.quantity
        );
        if (!cas.ok) {
          casFailed = true;
          break;
        }
        const unitPrice =
          cas.stock.price_inr ?? line.product.uniform_price_inr;
        decremented.push({
          product_id: line.product.id,
          quantity: line.quantity,
          unit_price: unitPrice,
        });
      }

      if (casFailed) {
        for (const d of decremented) {
          await this.adjustStockCas(chosen.room_number, d.product_id, d.quantity);
        }
        triedRaceRooms.add(chosen.room_number);
        continue;
      }

      const restoreAll = async () => {
        for (const d of decremented) {
          await this.adjustStockCas(chosen.room_number, d.product_id, d.quantity);
        }
      };

      const subtotalInr = decremented.reduce(
        (sum, d) => sum + d.unit_price * d.quantity,
        0
      );
      const totalUnits = decremented.reduce((sum, d) => sum + d.quantity, 0);
      const deliveryFeeInr =
        input.delivery_type === 'delivery' ? DELIVERY_FEE_INR : PICKUP_FEE_INR;
      const totalPayableInr = subtotalInr + deliveryFeeInr;
      const orderId = generateId('ord');
      const expiresIso = new Date(nowMs + PENDING_REQUEST_EXPIRY_MS).toISOString();
      const secretLetter =
        SECRET_LETTERS[randomInt(0, SECRET_LETTERS.length)] ?? 'A';

      const baseInsert = {
        id: orderId,
        device_id: consumer.device_id,
        retailer_room: chosen.room_number,
        delivery_type: input.delivery_type,
        delivery_fee_inr: deliveryFeeInr,
        consumer_room: normConsumerRoom,
        subtotal_inr: subtotalInr,
        total_payable_inr: totalPayableInr,
        commission_inr: totalUnits * COMMISSION_PER_UNIT_INR,
        status: 'pending_acceptance',
        rerouted_from_order_id: input.rerouted_from_order_id ?? null,
        wrong_attempts: 0,
        is_flagged: false,
        created_at: nowIso,
        expires_at: expiresIso,
        accepted_at: null,
        completed_at: null,
      };
      let { data: insertedOrder, error: ordErr } = await supabase
        .from('orders')
        .insert({ ...baseInsert, consumer_phone: normalizedConsumerPhone })
        .select('*')
        .single();
      if (ordErr && isMissingColumnError(ordErr, 'consumer_phone')) {
        ({ data: insertedOrder, error: ordErr } = await supabase
          .from('orders')
          .insert(baseInsert)
          .select('*')
          .single());
      }

      if (ordErr) {
        await restoreAll();
        if (ordErr.code === '23505') {
          mapRpcError(ordErr);
        }
        throw new Error(ordErr.message);
      }

      const itemRowsToInsert = decremented.map((d) => {
        const line = bagLines.find((b) => b.product.id === d.product_id)!;
        return {
          id: generateId('item'),
          order_id: orderId,
          product_id: d.product_id,
          product_name: line.product.name,
          unit_price_inr: d.unit_price,
          quantity: d.quantity,
          line_total_inr: d.unit_price * d.quantity,
        };
      });

      const [{ data: insertedItems, error: itemsErr }, { error: secretErr }] =
        await Promise.all([
          supabase.from('order_items').insert(itemRowsToInsert).select('*'),
          supabase
            .from('order_secrets')
            .insert({ order_id: orderId, letter: secretLetter }),
        ]);

      if (itemsErr || secretErr) {
        await supabase.from('orders').delete().eq('id', orderId);
        await restoreAll();
        throw new Error(itemsErr?.message || secretErr?.message || 'Failed to save order details.');
      }

      await supabase
        .from('retailers')
        .update({ last_assigned_at: nowIso })
        .eq('room_number', chosen.room_number);

      await this.linkConsumerPhoneAndRoomOnOrder({
        deviceId: consumer.device_id,
        consumerRoom: normConsumerRoom,
        consumerPhone10: normalizedConsumerPhone,
      });

      return {
        order: insertedOrder as Order,
        items: (insertedItems ?? itemRowsToInsert) as OrderItem[],
        secret_letter: null,
        retailer_name: chosen.seller_name,
        retailer_upi_id: '',
        retailer_phone: null,
      };
    }

    throw new EngineError(
      'NO_ELIGIBLE_RETAILER',
      'Concurrent orders depleted available stock. Please try again.'
    );
  }

  private async linkConsumerPhoneAndRoomOnOrder(params: {
    deviceId: string;
    consumerRoom: string | null;
    consumerPhone10: string;
  }): Promise<void> {
    const supabase = getSupabaseAdminClient();
    const phone10 = params.consumerPhone10;
    const e164 = `+91${phone10}`;
    const cleanRoom = params.consumerRoom?.trim()
      ? params.consumerRoom.trim().toUpperCase()
      : null;

    const [{ data: devRow }, { data: phoneOwnerRow }] = await Promise.all([
      supabase
        .from('consumer_devices')
        .select('device_id, room_number, phone_number')
        .eq('device_id', params.deviceId)
        .maybeSingle(),
      supabase
        .from('consumer_devices')
        .select('device_id, room_number, phone_number')
        .in('phone_number', [phone10, e164])
        .maybeSingle(),
    ]);

    const currentDevice = devRow as {
      device_id: string;
      room_number: string | null;
      phone_number: string | null;
    } | null;
    const phoneOwner = phoneOwnerRow as {
      device_id: string;
      room_number: string | null;
      phone_number: string | null;
    } | null;

    let roomRetailerOwner: { room_number: string } | null = null;
    let roomConsumerOwner: {
      device_id: string;
      room_number: string | null;
      phone_number: string | null;
    } | null = null;

    if (cleanRoom) {
      const [{ data: retRoom }, { data: conRoom }] = await Promise.all([
        supabase
          .from('retailers')
          .select('room_number')
          .ilike('room_number', cleanRoom)
          .maybeSingle(),
        supabase
          .from('consumer_devices')
          .select('device_id, room_number, phone_number')
          .ilike('room_number', cleanRoom)
          .maybeSingle(),
      ]);
      roomRetailerOwner = retRoom as { room_number: string } | null;
      roomConsumerOwner = conRoom as {
        device_id: string;
        room_number: string | null;
        phone_number: string | null;
      } | null;
    }

    if (currentDevice) {
      const patch: Partial<ConsumerDevice> = {};
      if (
        (!currentDevice.phone_number || !currentDevice.phone_number.trim()) &&
        (!phoneOwner || phoneOwner.device_id === params.deviceId)
      ) {
        patch.phone_number = phone10;
      }
      if (
        (!currentDevice.room_number || !currentDevice.room_number.trim()) &&
        cleanRoom &&
        !roomRetailerOwner &&
        (!roomConsumerOwner || roomConsumerOwner.device_id === params.deviceId)
      ) {
        patch.room_number = cleanRoom;
      }
      if (Object.keys(patch).length > 0) {
        await supabase
          .from('consumer_devices')
          .update(patch)
          .eq('device_id', params.deviceId);
      }
    }

    if (
      roomConsumerOwner &&
      roomConsumerOwner.device_id !== params.deviceId &&
      (!roomConsumerOwner.phone_number ||
        !roomConsumerOwner.phone_number.trim()) &&
      (!phoneOwner || phoneOwner.device_id === roomConsumerOwner.device_id)
    ) {
      await supabase
        .from('consumer_devices')
        .update({ phone_number: phone10 })
        .eq('device_id', roomConsumerOwner.device_id);
    }
  }

  async placeOrder(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const normalizedPhone = normalizeConsumerOrderPhone(
      input.consumer_phone ?? ''
    );
    const sanitizedInput: PlaceOrderInput = {
      ...input,
      consumer_phone: normalizedPhone,
    };
    const supabase = getSupabaseAdminClient();
    let { data, error } = await supabase.rpc('place_order', {
      p_device_id: sanitizedInput.device_id,
      p_items: sanitizedInput.items,
      p_delivery_type: sanitizedInput.delivery_type,
      p_consumer_room: sanitizedInput.consumer_room ?? null,
      p_excluded_rooms: sanitizedInput.excluded_rooms ?? [],
      p_rerouted_from_order_id: sanitizedInput.rerouted_from_order_id ?? null,
      p_target_retailer_room: sanitizedInput.target_retailer_room ?? null,
      p_consumer_phone: normalizedPhone,
    });
    if (
      error &&
      (error.code === 'PGRST202' ||
        (error.message ?? '').includes('Could not find the function'))
    ) {
      ({ data, error } = await supabase.rpc('place_order', {
        p_device_id: sanitizedInput.device_id,
        p_items: sanitizedInput.items,
        p_delivery_type: sanitizedInput.delivery_type,
        p_consumer_room: sanitizedInput.consumer_room ?? null,
        p_excluded_rooms: sanitizedInput.excluded_rooms ?? [],
        p_rerouted_from_order_id: sanitizedInput.rerouted_from_order_id ?? null,
        p_target_retailer_room: sanitizedInput.target_retailer_room ?? null,
      }));
    }
    if (error) {
      const msg = error.message ?? '';
      const isNoEligibleOrMissing =
        msg.startsWith('NO_ELIGIBLE_RETAILER:') ||
        error.code === '42883' ||
        msg.includes('Could not find the function');
      if (isNoEligibleOrMissing) {
        // Fallback handles legacy Supabase RPCs that still exclude busy retailers
        // and emits accurate item-level stock diagnostics.
        const directView = await this.placeOrderDirect(sanitizedInput);
        this.notifyRetailerRoom(directView.order.retailer_room, 'new_order');
        return directView;
      }
      mapRpcError(error);
    }
    const view = data as BuyerOrderView;
    if (view?.order?.id && !view.order.consumer_phone) {
      const { error: phoneUpdErr } = await supabase
        .from('orders')
        .update({ consumer_phone: normalizedPhone })
        .eq('id', view.order.id);
      if (phoneUpdErr) {
        if (!isMissingColumnError(phoneUpdErr, 'consumer_phone')) {
          mapRpcError(phoneUpdErr);
        }
      } else {
        view.order.consumer_phone = normalizedPhone;
      }
    }
    await this.linkConsumerPhoneAndRoomOnOrder({
      deviceId: view.order.device_id || sanitizedInput.device_id,
      consumerRoom: view.order.consumer_room ?? sanitizedInput.consumer_room ?? null,
      consumerPhone10: normalizedPhone,
    });
    this.notifyRetailerRoom(view.order.retailer_room, 'new_order');
    return view;
  }

  async acceptOrderBySeller(
    orderId: string,
    retailerRoom: string
  ): Promise<{ order: Order }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('accept_order_seller', {
      p_order_id: orderId,
      p_retailer_room: retailerRoom,
    });
    if (error) {
      const msg = error.message ?? '';
      if (
        msg.includes('ORDER_NOT_ACTIVE') ||
        error.code === '42883' ||
        msg.includes('Could not find the function')
      ) {
        await this.expireStaleOrders();
        const { data: existing, error: readErr } = await supabase
          .from('orders')
          .select('*')
          .eq('id', orderId)
          .maybeSingle();
        if (readErr) throw new Error(readErr.message);
        if (!existing) {
          throw new EngineError('ORDER_NOT_FOUND', 'Order not found.');
        }
        const ord = existing as Order;
        if (ord.retailer_room !== retailerRoom) {
          throw new EngineError(
            'FORBIDDEN',
            'Order does not belong to this retailer room.'
          );
        }
        if (ord.status === 'expired') {
          throw new EngineError('ORDER_EXPIRED', 'Order has expired.');
        }
        if (
          ord.status === 'pending_acceptance' ||
          ord.status === 'pending_confirmation'
        ) {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const expiresIso = new Date(nowMs + ORDER_EXPIRY_MS).toISOString();
          const { data: upd, error: updErr } = await supabase
            .from('orders')
            .update({
              status: 'active',
              accepted_at: nowIso,
              expires_at: expiresIso,
            })
            .eq('id', orderId)
            .in('status', ['pending_acceptance', 'pending_confirmation'])
            .select('*')
            .single();
          if (updErr) mapRpcError(updErr);
          await supabase
            .from('retailers')
            .update({ last_seen: nowIso })
            .eq('room_number', retailerRoom);
          this.notifyRetailerRoom(retailerRoom, 'order_updated');
          return { order: upd as Order };
        }
      }
      mapRpcError(error);
    }
    this.notifyRetailerRoom(retailerRoom, 'order_updated');
    return data as { order: Order };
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
    void orderId;
    void deviceId;
    throw new EngineError(
      'INVALID_INPUT',
      'Receiver-side confirmation has been removed. Orders complete when the seller verifies the handover code.'
    );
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
    if (error) {
      const msg = error.message ?? '';
      if (msg.includes('ORDER_NOT_ACTIVE')) {
        await this.expireStaleOrders();
        const { data: existing } = await supabase
          .from('orders')
          .select('*')
          .eq('id', orderId)
          .maybeSingle();
        if (existing) {
          const ord = existing as Order;
          if (ord.retailer_room !== retailerRoom) {
            throw new EngineError(
              'FORBIDDEN',
              'Order does not belong to this retailer room.'
            );
          }
          if (
            ord.status === 'pending_acceptance' ||
            ord.status === 'pending_confirmation'
          ) {
            const { data: declined, error: decErr } = await supabase
              .from('orders')
              .update({ status: 'refused_seller' })
              .eq('id', orderId)
              .in('status', ['pending_acceptance', 'pending_confirmation'])
              .select('*')
              .single();
            if (decErr) mapRpcError(decErr);
            const { data: itemRows } = await supabase
              .from('order_items')
              .select('product_id, quantity')
              .eq('order_id', orderId);
            for (const item of (itemRows ?? []) as Array<{
              product_id: string;
              quantity: number;
            }>) {
              if (item.quantity > 0) {
                await this.adjustStockCas(
                  ord.retailer_room,
                  item.product_id,
                  item.quantity
                );
              }
            }
            this.notifyRetailerRoom(retailerRoom, 'order_updated');
            return {
              refused_order: declined as Order,
              rerouted_order: null,
              routing_diagnostics: null,
              penalty_applied_inr: 0,
            };
          }
        }
      }
      mapRpcError(error);
    }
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
    seller_name?: string;
    upi_id: string;
    pin?: string;
    phone_number?: string;
    offers_delivery?: boolean;
  }): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(input.room_number);
    const sellerName = input.seller_name?.trim() || `Room ${roomNumber}`;
    const upiId = input.upi_id.trim();
    const pin = input.pin?.trim() ?? '';
    const phoneNumber = input.phone_number?.trim()
      ? normalizePhoneNumber(input.phone_number)
      : null;

    if (!upiId || !upiId.includes('@')) {
      throw new EngineError(
        'INVALID_INPUT',
        'A valid UPI ID (e.g. name@upi) is required.'
      );
    }
    if (pin && !/^\d{4}$/.test(pin)) {
      throw new EngineError('INVALID_INPUT', 'PIN must be exactly 4 digits.');
    }
    if (!pin && !phoneNumber) {
      throw new EngineError(
        'INVALID_INPUT',
        'Either a verified phone number or a 4-digit PIN is required.'
      );
    }

    await this.assertRoomAvailableForPhone(roomNumber, null);

    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('register_retailer', {
      p_room_number: roomNumber,
      p_seller_name: sellerName,
      p_upi_id: upiId,
      p_pin_hash: hashPin(pin || generateId('otp_only')),
      p_offers_delivery: Boolean(input.offers_delivery),
      p_phone_number: phoneNumber,
    });
    if (error) mapRpcError(error);
    if (pin) {
      await this.upsertCredentialPinPreview(roomNumber, pin);
    }
    await this.touchRetailerLastLogin(roomNumber);
    return data as PublicRetailerView;
  }

  async authenticateRetailerByPhoneAndRoom(
    rawRoomNumber: string,
    rawPhoneNumber: string
  ): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    const phoneNumber = normalizePhoneNumber(rawPhoneNumber);
    const supabase = getSupabaseAdminClient();

    const { data: row, error } = await supabase
      .from('retailers')
      .select('*')
      .ilike('room_number', roomNumber)
      .maybeSingle();
    if (error) throw new Error(error.message);

    const retailer = row as Retailer | null;
    if (!retailer) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
      );
    }
    if (retailer.phone_number && retailer.phone_number !== phoneNumber) {
      throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
    }

    if (!retailer.phone_number) {
      const { data: otherPhoneOwner, error: phoneErr } = await supabase
        .from('retailers')
        .select('room_number')
        .eq('phone_number', phoneNumber)
        .maybeSingle();
      if (phoneErr) throw new Error(phoneErr.message);
      if (
        otherPhoneOwner &&
        otherPhoneOwner.room_number !== retailer.room_number
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          `Phone number ${phoneNumber} is already registered to Room ${otherPhoneOwner.room_number}.`
        );
      }

      const { error: bindErr } = await supabase
        .from('retailers')
        .update({
          phone_number: phoneNumber,
          phone_verified_at: new Date().toISOString(),
        })
        .eq('room_number', retailer.room_number);
      if (bindErr) throw new Error(bindErr.message);
    }

    await this.touchRetailerLastLogin(retailer.room_number);
    return this.heartbeatRetailer(retailer.room_number);
  }

  async enterRegisteredRetailerByRoom(
    rawRoomNumber: string
  ): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    const supabase = getSupabaseAdminClient();
    const { data: row, error } = await supabase
      .from('retailers')
      .select('room_number')
      .ilike('room_number', roomNumber)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) {
      const { data: conOwner } = await supabase
        .from('consumer_devices')
        .select('device_id')
        .ilike('room_number', roomNumber)
        .maybeSingle();
      if (conOwner) {
        throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
      }
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
      );
    }
    const targetRoom = (row as { room_number: string }).room_number;
    await this.touchRetailerLastLogin(targetRoom);
    return this.heartbeatRetailer(targetRoom);
  }

  async authenticateRetailer(
    roomNumber: string,
    pin: string
  ): Promise<PublicRetailerView> {
    const rawTrimmed = roomNumber.trim();
    if (!rawTrimmed || !pin) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }
    const cleanInput = normalizeRoomNumber(rawTrimmed);

    const supabase = getSupabaseAdminClient();
    const { data: directRetailer, error: retErr } = await supabase
      .from('retailers')
      .select('*')
      .ilike('room_number', cleanInput)
      .maybeSingle();
    if (retErr) throw new Error(retErr.message);

    const retailer = directRetailer as Retailer | null;
    if (!retailer) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }
    if (retailer.pin_setup_required) {
      throw new EngineError(
        'PIN_SETUP_REQUIRED',
        'Your retailer ID is approved! Please set your 4-digit PIN on first access.'
      );
    }

    const { data: cred, error: credErr } = await supabase
      .from('retailer_credentials')
      .select('room_number, pin_hash')
      .eq('room_number', retailer.room_number)
      .maybeSingle();
    if (credErr) throw new Error(credErr.message);

    if (!cred || !verifyPin(pin, cred.pin_hash)) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }

    await this.upsertCredentialPinPreview(retailer.room_number, pin);
    await this.touchRetailerLastLogin(retailer.room_number);

    return this.heartbeatRetailer(retailer.room_number);
  }

  async submitRetailerVerificationRequest(input: {
    room_number: string;
    seller_name?: string;
    phone_number: string;
    reason?: string;
  }): Promise<RetailerVerificationRequest> {
    const roomNumber = normalizeRetailerApplicationRoom(input.room_number);
    normalizeConsumerOrderPhone(input.phone_number);
    const phoneNumber = normalizePhoneNumber(input.phone_number);
    const sellerName = (input.seller_name ?? '').trim();
    const reason = (input.reason ?? '').trim();
    const supabase = getSupabaseAdminClient();
    const requestId = generateId('rreq');

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'submit_retailer_verification_request',
      sellerName
        ? {
            p_id: requestId,
            p_room_number: roomNumber,
            p_phone_number: phoneNumber,
            p_reason: reason,
            p_seller_name: sellerName,
          }
        : {
            p_id: requestId,
            p_room_number: roomNumber,
            p_phone_number: phoneNumber,
            p_reason: reason,
          }
    );
    if (!rpcError && rpcData) {
      return rpcData as RetailerVerificationRequest;
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const [{ data: existingRetailer }, { data: existingReq }, { data: existingConsumer }] =
      await Promise.all([
        supabase
          .from('retailers')
          .select('room_number')
          .ilike('room_number', roomNumber)
          .maybeSingle(),
        supabase
          .from('retailer_verification_requests')
          .select('*')
          .ilike('room_number', roomNumber)
          .neq('status', 'declined')
          .maybeSingle(),
        supabase
          .from('consumer_devices')
          .select('phone_number')
          .ilike('room_number', roomNumber)
          .maybeSingle(),
      ]);

    if (
      existingRetailer ||
      existingReq ||
      (existingConsumer && !phonesMatch(existingConsumer.phone_number, phoneNumber))
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_ID_ALREADY_EXISTS_MESSAGE);
    }

    const [{ data: phoneRetailer }, { data: phoneReq }] = await Promise.all([
      supabase
        .from('retailers')
        .select('room_number')
        .eq('phone_number', phoneNumber)
        .maybeSingle(),
      supabase
        .from('retailer_verification_requests')
        .select('room_number')
        .eq('phone_number', phoneNumber)
        .eq('status', 'pending')
        .maybeSingle(),
    ]);

    if (phoneRetailer) {
      throw new EngineError(
        'INVALID_INPUT',
        `A retailer account already exists for mobile number ${phoneNumber} (Room ${phoneRetailer.room_number}).`
      );
    }
    if (phoneReq) {
      throw new EngineError(
        'INVALID_INPUT',
        `A pending verification request already exists for mobile number ${phoneNumber} (Room ${phoneReq.room_number}).`
      );
    }

    const nowIso = new Date().toISOString();
    const row: RetailerVerificationRequest = {
      id: requestId,
      room_number: roomNumber,
      seller_name: sellerName || undefined,
      phone_number: phoneNumber,
      reason,
      status: 'pending',
      created_at: nowIso,
      reviewed_at: null,
    };

    const { data, error } = await supabase
      .from('retailer_verification_requests')
      .insert(sellerName ? row : { ...row, seller_name: '' })
      .select('*')
      .single();
    if (
      error &&
      (error.message.includes('reason') ||
        isMissingColumnError(error, 'seller_name'))
    ) {
      const legacyRow: Record<string, unknown> = {
        id: row.id,
        room_number: row.room_number,
        phone_number: row.phone_number,
        status: row.status,
        created_at: row.created_at,
        reviewed_at: row.reviewed_at,
      };
      if (!error.message.includes('reason')) {
        legacyRow.reason = row.reason;
      }
      const retry = await supabase
        .from('retailer_verification_requests')
        .insert(legacyRow)
        .select('*')
        .single();
      if (retry.error) throw new Error(retry.error.message);
      return retry.data as RetailerVerificationRequest;
    }
    if (error) throw new Error(error.message);
    return data as RetailerVerificationRequest;
  }

  async getRetailerRequestStatus(rawRoomNumber: string): Promise<{
    status: 'none' | 'pending' | 'approved' | 'declined';
    room_number: string;
    pin_setup_required: boolean;
  }> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'get_retailer_verification_request_status',
      { p_room_number: roomNumber }
    );
    if (!rpcError && rpcData) {
      return rpcData as {
        status: 'none' | 'pending' | 'approved' | 'declined';
        room_number: string;
        pin_setup_required: boolean;
      };
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const { data: retailer, error: retErr } = await supabase
      .from('retailers')
      .select('room_number, pin_setup_required')
      .ilike('room_number', roomNumber)
      .maybeSingle();
    if (retErr) throw new Error(retErr.message);
    if (retailer) {
      return {
        status: 'approved',
        room_number: retailer.room_number,
        pin_setup_required: Boolean(retailer.pin_setup_required),
      };
    }

    const { data: reqs, error: reqErr } = await supabase
      .from('retailer_verification_requests')
      .select('*')
      .ilike('room_number', roomNumber)
      .order('created_at', { ascending: false })
      .limit(10);
    let list: RetailerVerificationRequest[];
    if (reqErr) {
      const { data: allReqs, error: listRpcErr } = await supabase.rpc(
        'list_retailer_verification_requests'
      );
      if (listRpcErr || !Array.isArray(allReqs)) {
        throw new Error(reqErr.message);
      }
      list = (allReqs as RetailerVerificationRequest[]).filter(
        (r) => r.room_number.trim().toUpperCase() === roomNumber
      );
    } else {
      list = (reqs ?? []) as RetailerVerificationRequest[];
    }
    const req =
      list.find((r) => r.status === 'pending') ??
      list.find((r) => r.status === 'approved') ??
      list[0] ??
      null;
    if (req) {
      return {
        status: req.status,
        room_number: req.room_number,
        pin_setup_required: req.status === 'approved',
      };
    }
    return {
      status: 'none',
      room_number: roomNumber,
      pin_setup_required: false,
    };
  }

  async approveRetailerVerificationRequest(requestId: string): Promise<{
    request: RetailerVerificationRequest;
    retailer: PublicRetailerView;
  }> {
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'approve_retailer_verification_request',
      { p_request_id: requestId }
    );
    if (!rpcError && rpcData) {
      return rpcData as {
        request: RetailerVerificationRequest;
        retailer: PublicRetailerView;
      };
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const { data: reqRow, error: reqErr } = await supabase
      .from('retailer_verification_requests')
      .select('*')
      .eq('id', requestId)
      .eq('status', 'pending')
      .maybeSingle();
    if (reqErr) throw new Error(reqErr.message);
    const req = reqRow as RetailerVerificationRequest | null;
    if (!req) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        'Pending retailer verification request not found.'
      );
    }

    const [
      { data: existingRetailer },
      { data: existingConsumer },
      { data: existingPhoneRetailer },
    ] = await Promise.all([
      supabase
        .from('retailers')
        .select('room_number')
        .ilike('room_number', req.room_number)
        .maybeSingle(),
      supabase
        .from('consumer_devices')
        .select('phone_number')
        .ilike('room_number', req.room_number)
        .maybeSingle(),
      supabase
        .from('retailers')
        .select('room_number')
        .eq('phone_number', req.phone_number)
        .maybeSingle(),
    ]);

    if (
      existingRetailer ||
      (existingConsumer && !phonesMatch(existingConsumer.phone_number, req.phone_number))
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_ID_ALREADY_EXISTS_MESSAGE);
    }
    if (existingPhoneRetailer) {
      throw new EngineError(
        'INVALID_INPUT',
        `Mobile number ${req.phone_number} is already registered to Room ${existingPhoneRetailer.room_number}.`
      );
    }

    const nowIso = new Date().toISOString();
    const { data: insertedRetailer, error: insErr } = await supabase
      .from('retailers')
      .insert({
        room_number: req.room_number,
        seller_name: req.seller_name?.trim() || `Room ${req.room_number}`,
        upi_id: '',
        phone_number: req.phone_number,
        phone_verified_at: nowIso,
        is_open: false,
        offers_delivery: false,
        unpaid_dues_inr: 0,
        credit_balance_inr: 0,
        billing_cycle_started_at: nowIso,
        is_blocked: false,
        blocked_reason: null,
        closed_until: null,
        last_seen: nowIso,
        last_assigned_at: null,
        completed_orders_count: 0,
        pin_setup_required: true,
      })
      .select('*')
      .single();
    if (insErr) throw new Error(insErr.message);

    const { data: products } = await supabase
      .from('products')
      .select('id, is_active, is_removed, created_by_room');
    const stockRows = (products ?? [])
      .filter((p) => p.is_active && !p.is_removed && !p.created_by_room)
      .map((p) => ({
        retailer_room: req.room_number,
        product_id: p.id,
        quantity: 0,
      }));
    if (stockRows.length > 0) {
      await supabase
        .from('retailer_stock')
        .upsert(stockRows, { onConflict: 'retailer_room,product_id' });
    }

    const { data: updatedReq, error: updErr } = await supabase
      .from('retailer_verification_requests')
      .update({ status: 'approved', reviewed_at: nowIso })
      .eq('id', req.id)
      .select('*')
      .single();
    if (updErr) throw new Error(updErr.message);

    return {
      request: updatedReq as RetailerVerificationRequest,
      retailer: toPublicRetailer(insertedRetailer as Retailer),
    };
  }

  async declineRetailerVerificationRequest(requestId: string): Promise<{
    removed_id: string;
    room_number: string;
  }> {
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'decline_retailer_verification_request',
      { p_request_id: requestId }
    );
    if (!rpcError && rpcData) {
      return rpcData as { removed_id: string; room_number: string };
    }
    if (rpcError && !isMissingRpcOrLegacyRoomCheck(rpcError)) {
      mapRpcError(rpcError);
    }

    const { data: reqRow, error: reqErr } = await supabase
      .from('retailer_verification_requests')
      .select('id, room_number, status')
      .eq('id', requestId)
      .maybeSingle();
    if (reqErr) throw new Error(reqErr.message);
    if (!reqRow) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        'Retailer verification request not found.'
      );
    }
    if (reqRow.status === 'approved') {
      throw new EngineError(
        'INVALID_INPUT',
        'Approved retailer request cannot be rejected.'
      );
    }
    const { error: updErr } = await supabase
      .from('retailer_verification_requests')
      .update({
        status: 'declined',
        reviewed_at: new Date().toISOString(),
      })
      .eq('id', requestId);
    if (updErr) throw new Error(updErr.message);
    return { removed_id: reqRow.id, room_number: reqRow.room_number };
  }

  async setupFirstAccessPin(input: {
    room_number: string;
    pin: string;
    upi_id?: string;
  }): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(input.room_number);
    const pin = input.pin.trim();
    if (!/^\d{4}$/.test(pin)) {
      throw new EngineError('INVALID_INPUT', 'PIN must be exactly 4 digits.');
    }

    const supabase = getSupabaseAdminClient();
    const { data: row, error } = await supabase
      .from('retailers')
      .select('*')
      .ilike('room_number', roomNumber)
      .maybeSingle();
    if (error) throw new Error(error.message);
    const retailer = row as Retailer | null;
    if (!retailer) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Retailer room ${roomNumber} not found or not yet approved.`
      );
    }
    if (!retailer.pin_setup_required) {
      throw new EngineError(
        'FORBIDDEN',
        'PIN is already configured for this room. Please sign in with your PIN.'
      );
    }

    const upiId = input.upi_id?.trim() ?? retailer.upi_id ?? '';
    if (upiId && !upiId.includes('@')) {
      throw new EngineError(
        'INVALID_INPUT',
        'A valid UPI ID (e.g. name@upi) is required.'
      );
    }

    const encryptedPreview = encryptAdminPinPreview(pin);
    const { error: credErr } = await supabase
      .from('retailer_credentials')
      .upsert(
        encryptedPreview
          ? {
              room_number: retailer.room_number,
              pin_hash: hashPin(pin),
              pin_encrypted: encryptedPreview,
            }
          : { room_number: retailer.room_number, pin_hash: hashPin(pin) },
        { onConflict: 'room_number' }
      );
    if (credErr) {
      if (isMissingColumnError(credErr, 'pin_encrypted')) {
        const { error: fallbackCredErr } = await supabase
          .from('retailer_credentials')
          .upsert(
            { room_number: retailer.room_number, pin_hash: hashPin(pin) },
            { onConflict: 'room_number' }
          );
        if (fallbackCredErr) throw new Error(fallbackCredErr.message);
      } else {
        throw new Error(credErr.message);
      }
    }

    const nowIso = new Date().toISOString();
    let { data: updated, error: updErr } = await supabase
      .from('retailers')
      .update({
        upi_id: upiId,
        pin_setup_required: false,
        last_seen: nowIso,
        last_login_at: nowIso,
      })
      .eq('room_number', retailer.room_number)
      .select('*')
      .single();
    if (isMissingColumnError(updErr, 'last_login_at')) {
      ({ data: updated, error: updErr } = await supabase
        .from('retailers')
        .update({
          upi_id: upiId,
          pin_setup_required: false,
          last_seen: nowIso,
        })
        .eq('room_number', retailer.room_number)
        .select('*')
        .single());
    }
    if (updErr) throw new Error(updErr.message);

    return toPublicRetailer(updated as Retailer);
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
    if (patch.seller_name !== undefined && !patch.seller_name.trim()) {
      throw new EngineError('INVALID_INPUT', 'Seller name cannot be empty.');
    }
    if (
      patch.upi_id !== undefined &&
      patch.upi_id.trim().length > 0 &&
      !patch.upi_id.trim().includes('@')
    ) {
      throw new EngineError(
        'INVALID_INPUT',
        'A valid UPI ID (e.g. name@upi) is required.'
      );
    }

    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('retailer_update_settings', {
      p_is_open: patch.is_open ?? null,
      p_offers_delivery: patch.offers_delivery ?? null,
      p_seller_name: patch.seller_name?.trim() ?? null,
      p_upi_id: patch.upi_id?.trim() ?? null,
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    return data as PublicRetailerView;
  }

  async updateRetailerStock(
    roomNumber: string,
    productId: string,
    quantity: number,
    patch?: { price_inr?: number | null; image_url?: string | null }
  ): Promise<RetailerStock> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('retailer_set_stock', {
      p_product_id: productId,
      p_quantity: quantity,
      p_retailer_room: roomNumber,
      p_price_inr:
        patch?.price_inr !== undefined && patch.price_inr !== null
          ? Math.round(patch.price_inr)
          : null,
      p_image_url: patch?.image_url !== undefined ? patch.image_url : null,
    });
    if (error) mapRpcError(error);
    return data as RetailerStock;
  }

  async createRetailerProduct(
    roomNumber: string,
    input: {
      name: string;
      category: ProductCategory;
      price_inr: number;
      quantity?: number;
      image_url?: string;
    }
  ): Promise<{ product: Product; stock: RetailerStock }> {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new EngineError('INVALID_INPUT', 'Product name is required.');
    }
    if (!isValidProductCategory(input.category)) {
      throw new EngineError(
        'INVALID_INPUT',
        'Category must be one of: snacks, others, desserts.'
      );
    }
    if (!Number.isFinite(input.price_inr) || input.price_inr <= 0) {
      throw new EngineError('INVALID_INPUT', 'Price must be a positive number.');
    }
    const qty = Math.max(0, Math.floor(input.quantity ?? 1));
    const roundedPrice = Math.round(input.price_inr);
    const baseSlug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const productId = `${baseSlug || 'item'}-${roomNumber.toLowerCase()}-${Date.now().toString(36)}`;

    const supabase = getSupabaseAdminClient();
    const { data: prodData, error: prodErr } = await supabase
      .from('products')
      .insert({
        id: productId,
        name: cleanName,
        category: input.category,
        uniform_price_inr: roundedPrice,
        image_url: input.image_url?.trim() || '',
        icon_key: input.category,
        is_active: true,
        needs_admin_audit: false,
        created_by_room: roomNumber,
        is_removed: false,
      })
      .select('*')
      .single();
    if (prodErr) throw new Error(prodErr.message);

    const stock = await this.updateRetailerStock(roomNumber, productId, qty, {
      price_inr: roundedPrice,
      image_url: input.image_url?.trim() || null,
    });
    return { product: prodData as Product, stock };
  }

  async getSellerDashboardData(roomNumber: string): Promise<{
    retailer: PublicRetailerView;
    products: SellerProductView[];
    active_order: SellerOrderView | null;
    active_orders: SellerOrderView[];
    recent_orders: SellerOrderView[];
    reward_claims: RewardClaim[];
  }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_seller_dashboard', {
      p_retailer_room: roomNumber,
    });
    if (error) mapRpcError(error);
    const dashboard = data as {
      retailer: PublicRetailerView;
      products: SellerProductView[];
      active_order: SellerOrderView | null;
      active_orders?: SellerOrderView[];
      recent_orders: SellerOrderView[];
      reward_claims: RewardClaim[];
    };

    const resolvedRoom = dashboard.retailer?.room_number || roomNumber;
    let activeOrders: SellerOrderView[];

    if (Array.isArray(dashboard.active_orders)) {
      activeOrders = [...dashboard.active_orders].sort(
        (a, b) =>
          new Date(a.order.created_at).getTime() -
          new Date(b.order.created_at).getTime()
      );
    } else {
      // Fallback for older get_seller_dashboard RPCs that only return a single active_order:
      // directly query all open pending/active orders for this retailer room.
      const { data: openRows, error: openErr } = await supabase
        .from('orders')
        .select('*')
        .eq('retailer_room', resolvedRoom)
        .in('status', ['pending_confirmation', 'pending_acceptance', 'active'])
        .order('created_at', { ascending: true });

      if (!openErr && openRows) {
        const orderIds = (openRows as Order[]).map((o) => o.id);
        const itemsByOrder = new Map<string, OrderItem[]>();
        if (orderIds.length > 0) {
          const { data: itemRows } = await supabase
            .from('order_items')
            .select('*')
            .in('order_id', orderIds)
            .order('id', { ascending: true });
          for (const item of (itemRows ?? []) as OrderItem[]) {
            const list = itemsByOrder.get(item.order_id) ?? [];
            list.push(item);
            itemsByOrder.set(item.order_id, list);
          }
        }
        activeOrders = (openRows as Order[]).map((order) => ({
          order,
          items: itemsByOrder.get(order.id) ?? [],
          keypad_locked:
            order.is_flagged ||
            order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
        }));
      } else {
        activeOrders = dashboard.active_order ? [dashboard.active_order] : [];
      }
    }

    return {
      ...dashboard,
      active_order: activeOrders[0] ?? dashboard.active_order ?? null,
      active_orders: activeOrders,
      recent_orders: dashboard.recent_orders ?? [],
      products: (dashboard.products ?? []).map((p) => ({
        ...p,
        category: normalizeProductCategory(p.category, p.id || p.name),
      })),
    };
  }

  async listSmsSenderNumbers(): Promise<SmsSenderNumber[]> {
    return [];
  }

  async getActiveSmsSenderNumber(): Promise<SmsSenderNumber | null> {
    return null;
  }

  async addSmsSenderNumber(): Promise<SmsSenderNumber[]> {
    return [];
  }

  async setActiveSmsSenderNumber(): Promise<SmsSenderNumber[]> {
    return [];
  }

  async removeSmsSenderNumber(): Promise<SmsSenderNumber[]> {
    return [];
  }

  private async listRetailerVerificationRequestsForAdmin(): Promise<
    RetailerVerificationRequest[]
  > {
    const supabase = getSupabaseAdminClient();
    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'list_retailer_verification_requests'
    );
    if (!rpcError && Array.isArray(rpcData)) {
      return rpcData as RetailerVerificationRequest[];
    }

    const { data, error } = await supabase
      .from('retailer_verification_requests')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      throw new Error(error.message);
    }
    const rows = (data ?? []) as RetailerVerificationRequest[];
    return rows.sort((a, b) => {
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (a.status !== 'pending' && b.status === 'pending') return 1;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });
  }

  async getAdminDashboardData(): Promise<{
    retailers: AdminRetailerSummary[];
    retailer_requests: RetailerVerificationRequest[];
    consumers: ConsumerDevice[];
    account_directory: AdminAccountDirectoryEntry[];
    flagged_orders: SellerOrderView[];
    recent_orders: SellerOrderView[];
    refusal_logs: SellerRefusalLog[];
    products: Product[];
    reward_claims: RewardClaim[];
    sms_sender_numbers: SmsSenderNumber[];
    spin_settings: SpinRewardSettings;
    spin_claims: SpinRewardClaim[];
  }> {
    await this.expireStaleOrders();

    const supabase = getSupabaseAdminClient();
    const [
      { data: retailers, error: retErr },
      { data: consumers, error: conErr },
      { data: orders, error: ordErr },
      { data: flaggedOrders, error: flaggedErr },
      { data: refusalLogs, error: refErr },
      { data: products, error: prodErr },
      { data: rewardClaims, error: claimErr },
      spinSettings,
      spinClaims,
      retailerRequests,
      credPreviewRes,
      orderPhoneRes,
    ] = await Promise.all([
      supabase.from('retailers').select('*').order('room_number', { ascending: true }),
      supabase.from('consumer_devices').select('*'),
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
        .eq('is_removed', false)
        .order('category', { ascending: true })
        .order('name', { ascending: true }),
      supabase
        .from('reward_claims')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(50),
      this.getSpinRewardSettings(),
      this.listSpinRewardClaims(),
      this.listRetailerVerificationRequestsForAdmin(),
      supabase.from('retailer_credentials').select('room_number, pin_encrypted'),
      supabase
        .from('orders')
        .select('device_id, consumer_room, consumer_phone, created_at')
        .not('consumer_phone', 'is', null)
        .order('created_at', { ascending: false })
        .limit(500),
    ]);

    if (retErr) throw new Error(retErr.message);
    if (conErr) throw new Error(conErr.message);
    if (ordErr) throw new Error(ordErr.message);
    if (flaggedErr) throw new Error(flaggedErr.message);
    if (refErr) throw new Error(refErr.message);
    if (prodErr) throw new Error(prodErr.message);
    if (claimErr) throw new Error(claimErr.message);
    if (
      credPreviewRes.error &&
      !isMissingColumnError(credPreviewRes.error, 'pin_encrypted')
    ) {
      throw new Error(credPreviewRes.error.message);
    }
    if (
      orderPhoneRes.error &&
      !isMissingColumnError(orderPhoneRes.error, 'consumer_phone')
    ) {
      throw new Error(orderPhoneRes.error.message);
    }

    const pinByRoom = new Map<string, string | null>();
    for (const row of (credPreviewRes.data ?? []) as Array<{
      room_number: string;
      pin_encrypted?: string | null;
    }>) {
      pinByRoom.set(row.room_number, decryptAdminPinPreview(row.pin_encrypted));
    }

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
        pin_used: r.pin_setup_required
          ? null
          : (pinByRoom.get(r.room_number) ?? null),
      };
    });

    const orderViews: SellerOrderView[] = orderList.map((order) => ({
      order,
      items: itemsByOrder.get(order.id) ?? [],
      keypad_locked:
        order.is_flagged || order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
    }));

    const sortedConsumers = ((consumers ?? []) as ConsumerDevice[]).sort((a, b) =>
      (a.phone_number ?? a.device_id).localeCompare(
        b.phone_number ?? b.device_id
      )
    );

    const directoryOrders = [
      ...orderList,
      ...((orderPhoneRes.data ?? []) as Array<{
        device_id: string;
        consumer_room?: string | null;
        consumer_phone?: string | null;
        created_at: string;
      }>),
    ];

    return {
      retailers: adminRetailers,
      retailer_requests: retailerRequests,
      consumers: sortedConsumers,
      account_directory: buildAdminAccountDirectory({
        retailers: adminRetailers,
        consumers: sortedConsumers,
        orders: directoryOrders,
        retailerRequests,
        nowMs,
      }),
      flagged_orders: orderViews.filter((v) => v.order.is_flagged),
      recent_orders: orderViews,
      refusal_logs: (refusalLogs ?? []) as SellerRefusalLog[],
      products: ((products ?? []) as Product[]).map((p) => ({
        ...p,
        category: normalizeProductCategory(p.category, p.id || p.name),
      })),
      reward_claims: (rewardClaims ?? []) as RewardClaim[],
      sms_sender_numbers: [],
      spin_settings: spinSettings,
      spin_claims: spinClaims,
    };
  }

  async adminUpdateRetailer(
    roomNumber: string,
    patch: {
      seller_name?: string;
      upi_id?: string;
      is_open?: boolean;
      offers_delivery?: boolean;
    }
  ): Promise<PublicRetailerView> {
    if (patch.seller_name !== undefined && !patch.seller_name.trim()) {
      throw new EngineError('INVALID_INPUT', 'Seller name cannot be empty.');
    }
    if (
      patch.upi_id !== undefined &&
      patch.upi_id.trim().length > 0 &&
      !patch.upi_id.trim().includes('@')
    ) {
      throw new EngineError(
        'INVALID_INPUT',
        'A valid UPI ID (e.g. name@upi) is required.'
      );
    }

    const supabase = getSupabaseAdminClient();
    const { data: existingRow, error: fetchErr } = await supabase
      .from('retailers')
      .select('*')
      .eq('room_number', roomNumber)
      .maybeSingle();
    if (fetchErr) throw new Error(fetchErr.message);
    if (!existingRow) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Retailer room ${roomNumber} not found.`
      );
    }
    const existing = existingRow as Retailer;
    if (patch.is_open === true && existing.is_blocked) {
      throw new EngineError(
        'INVALID_INPUT',
        'Unblock the retailer before opening their store.'
      );
    }

    const updatePatch: Record<string, unknown> = {
      seller_name: patch.seller_name?.trim() || existing.seller_name,
      upi_id:
        patch.upi_id !== undefined ? patch.upi_id.trim() : existing.upi_id,
      is_open: patch.is_open ?? existing.is_open,
      offers_delivery: patch.offers_delivery ?? existing.offers_delivery,
    };

    const { data, error } = await supabase
      .from('retailers')
      .update(updatePatch)
      .eq('room_number', existing.room_number)
      .select('*')
      .single();
    if (error) throw new Error(error.message);
    this.notifyRetailerRoom(existing.room_number, 'profile_updated');
    return toPublicRetailer(data as Retailer);
  }

  async adminSaveAccount(input: {
    target_type: 'retailer' | 'consumer';
    target_id: string;
    new_room_number?: string;
    phone_number?: string | null;
    credit_balance_inr?: number;
    unpaid_dues_inr?: number;
    pin?: string;
    release_conflicting_consumer?: boolean;
  }): Promise<{
    target_type: 'retailer' | 'consumer';
    retailer?: AdminRetailerSummary;
    consumer?: ConsumerDevice;
  }> {
    const targetId = input.target_id.trim();
    if (!targetId) {
      throw new EngineError('INVALID_INPUT', 'target_id is required.');
    }
    const cleanPin = input.pin !== undefined ? input.pin.trim() : undefined;
    if (cleanPin !== undefined && cleanPin.length > 0 && !/^\d{4}$/.test(cleanPin)) {
      throw new EngineError('INVALID_INPUT', 'PIN must be exactly 4 digits.');
    }

    const normalizedPhone =
      input.phone_number === undefined
        ? undefined
        : input.phone_number === null || input.phone_number.trim() === ''
          ? null
          : normalizePhoneNumber(input.phone_number);

    const supabase = getSupabaseAdminClient();
    const nowIso = new Date().toISOString();

    if (input.target_type === 'retailer') {
      if (
        input.credit_balance_inr !== undefined &&
        (!Number.isFinite(input.credit_balance_inr) ||
          input.credit_balance_inr < 0)
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          'Credit balance must be 0 or greater.'
        );
      }
      if (
        input.unpaid_dues_inr !== undefined &&
        (!Number.isFinite(input.unpaid_dues_inr) || input.unpaid_dues_inr < 0)
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          'Unpaid dues must be 0 or greater.'
        );
      }

      const { data: existingRow, error: fetchErr } = await supabase
        .from('retailers')
        .select('*')
        .ilike('room_number', targetId)
        .maybeSingle();
      if (fetchErr) throw new Error(fetchErr.message);
      if (!existingRow) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${targetId} not found.`
        );
      }

      let activeRoom = (existingRow as Retailer).room_number;
      const requestedNewRoom =
        input.new_room_number !== undefined && input.new_room_number.trim()
          ? normalizeRoomNumber(input.new_room_number)
          : null;

      if (requestedNewRoom && requestedNewRoom !== activeRoom) {
        const reassigned = await this.adminReassignRoom({
          target_type: 'retailer',
          target_id: activeRoom,
          new_room_number: requestedNewRoom,
          release_conflicting_consumer: input.release_conflicting_consumer,
        });
        activeRoom = reassigned.new_room_number;
      }

      const { data: currentRow, error: curErr } = await supabase
        .from('retailers')
        .select('*')
        .eq('room_number', activeRoom)
        .single();
      if (curErr) throw new Error(curErr.message);
      const current = currentRow as Retailer;

      if (normalizedPhone) {
        const { data: phoneOwner, error: phoneErr } = await supabase
          .from('retailers')
          .select('room_number')
          .eq('phone_number', normalizedPhone)
          .neq('room_number', current.room_number)
          .maybeSingle();
        if (phoneErr) throw new Error(phoneErr.message);
        if (phoneOwner) {
          throw new EngineError(
            'INVALID_INPUT',
            `Phone number ${normalizedPhone} is already registered to Room ${(phoneOwner as { room_number: string }).room_number}.`
          );
        }
      }

      const nextCredit =
        input.credit_balance_inr !== undefined
          ? Math.round(input.credit_balance_inr)
          : current.credit_balance_inr;
      const nextDues =
        input.unpaid_dues_inr !== undefined
          ? Math.round(input.unpaid_dues_inr)
          : current.unpaid_dues_inr;
      const nextPhone =
        normalizedPhone !== undefined
          ? normalizedPhone
          : current.phone_number ?? null;

      let nextPinSetupRequired = Boolean(current.pin_setup_required);
      if (cleanPin && /^\d{4}$/.test(cleanPin)) {
        const encryptedPreview = encryptAdminPinPreview(cleanPin);
        const { error: credErr } = await supabase
          .from('retailer_credentials')
          .upsert(
            encryptedPreview
              ? {
                  room_number: current.room_number,
                  pin_hash: hashPin(cleanPin),
                  pin_encrypted: encryptedPreview,
                }
              : {
                  room_number: current.room_number,
                  pin_hash: hashPin(cleanPin),
                },
            { onConflict: 'room_number' }
          );
        if (credErr) {
          if (isMissingColumnError(credErr, 'pin_encrypted')) {
            const { error: fallbackCredErr } = await supabase
              .from('retailer_credentials')
              .upsert(
                {
                  room_number: current.room_number,
                  pin_hash: hashPin(cleanPin),
                },
                { onConflict: 'room_number' }
              );
            if (fallbackCredErr) throw new Error(fallbackCredErr.message);
          } else {
            throw new Error(credErr.message);
          }
        }
        nextPinSetupRequired = false;
      }

      const { data: updatedRow, error: updErr } = await supabase
        .from('retailers')
        .update({
          phone_number: nextPhone,
          phone_verified_at:
            normalizedPhone === undefined
              ? current.phone_verified_at ?? null
              : nextPhone
                ? current.phone_verified_at ?? nowIso
                : null,
          credit_balance_inr: nextCredit,
          unpaid_dues_inr: nextDues,
          billing_cycle_started_at:
            nextDues === 0 && current.unpaid_dues_inr > 0
              ? nowIso
              : current.billing_cycle_started_at,
          pin_setup_required: nextPinSetupRequired,
        })
        .eq('room_number', current.room_number)
        .select('*')
        .single();
      if (updErr) throw new Error(updErr.message);

      this.notifyRetailerRoom(current.room_number, 'profile_updated');

      const { data: credRow, error: credReadErr } = await supabase
        .from('retailer_credentials')
        .select('pin_encrypted')
        .eq('room_number', current.room_number)
        .maybeSingle();
      if (credReadErr && !isMissingColumnError(credReadErr, 'pin_encrypted')) {
        throw new Error(credReadErr.message);
      }

      const updated = updatedRow as Retailer;
      return {
        target_type: 'retailer',
        retailer: {
          ...toPublicRetailer(updated),
          refusals_last_24h: 0,
          is_flagged_high_refusals: false,
          pin_used: updated.pin_setup_required
            ? null
            : decryptAdminPinPreview(
                (credRow as { pin_encrypted?: string | null } | null)
                  ?.pin_encrypted
              ),
        },
      };
    }

    const { data: consumerPre, error: cFetchErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .eq('device_id', targetId)
      .maybeSingle();
    if (cFetchErr) throw new Error(cFetchErr.message);
    if (!consumerPre) {
      throw new EngineError('INVALID_INPUT', `Consumer '${targetId}' not found.`);
    }

    const currentConsumerPre = consumerPre as ConsumerDevice;
    if (input.new_room_number !== undefined) {
      const trimmedRoom = input.new_room_number.trim();
      if (!trimmedRoom && currentConsumerPre.room_number) {
        await this.adminReleaseConsumerRoom(targetId);
      } else if (trimmedRoom) {
        const nextNormRoom = normalizeRoomNumber(trimmedRoom);
        if (nextNormRoom !== currentConsumerPre.room_number) {
          await this.adminReassignRoom({
            target_type: 'consumer',
            target_id: targetId,
            new_room_number: nextNormRoom,
            release_conflicting_consumer: input.release_conflicting_consumer,
          });
        }
      }
    }

    const { data: currentConsumerRow, error: cReloadErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .eq('device_id', targetId)
      .single();
    if (cReloadErr) throw new Error(cReloadErr.message);
    const currentConsumer = currentConsumerRow as ConsumerDevice;

    if (normalizedPhone) {
      const { data: phoneConsumer, error: pErr } = await supabase
        .from('consumer_devices')
        .select('device_id')
        .eq('phone_number', normalizedPhone)
        .neq('device_id', currentConsumer.device_id)
        .maybeSingle();
      if (pErr) throw new Error(pErr.message);
      if (phoneConsumer) {
        throw new EngineError(
          'INVALID_INPUT',
          `Phone number ${normalizedPhone} is already linked to another buyer device.`
        );
      }
    }

    const nextPhone =
      normalizedPhone !== undefined
        ? normalizedPhone
        : currentConsumer.phone_number ?? null;

    const { data: updatedConsumer, error: cUpdErr } = await supabase
      .from('consumer_devices')
      .update({
        phone_number: nextPhone,
        phone_verified_at:
          normalizedPhone === undefined
            ? currentConsumer.phone_verified_at ?? null
            : nextPhone
              ? currentConsumer.phone_verified_at ?? nowIso
              : null,
      })
      .eq('device_id', currentConsumer.device_id)
      .select('*')
      .single();
    if (cUpdErr) throw new Error(cUpdErr.message);

    return {
      target_type: 'consumer',
      consumer: updatedConsumer as ConsumerDevice,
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

  async setRetailerBlocked(
    roomNumber: string,
    blocked: boolean,
    reason?: string | null
  ): Promise<PublicRetailerView> {
    const supabase = getSupabaseAdminClient();
    const patch: Record<string, unknown> = {
      is_blocked: blocked,
      blocked_reason: blocked ? reason?.trim() || 'Blocked by Admin' : null,
    };
    if (blocked) {
      patch.is_open = false;
    }
    const { data, error } = await supabase
      .from('retailers')
      .update(patch)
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

  async setConsumerBlocked(
    deviceId: string,
    blocked: boolean,
    reason?: string | null
  ): Promise<ConsumerDevice> {
    const supabase = getSupabaseAdminClient();
    const patch: Record<string, unknown> = {
      is_blocked: blocked,
      blocked_reason: blocked ? reason?.trim() || 'Blocked by Admin' : null,
    };
    if (!blocked) {
      patch.frozen_until = null;
    }
    const { data, error } = await supabase
      .from('consumer_devices')
      .update(patch)
      .eq('device_id', deviceId.trim())
      .select('*')
      .maybeSingle();

    if (error) throw new Error(error.message);
    if (!data) {
      throw new EngineError('INVALID_INPUT', `Buyer '${deviceId}' not found.`);
    }
    return data as ConsumerDevice;
  }

  async adminReleaseConsumerRoom(deviceId: string): Promise<ConsumerDevice> {
    const cleanId = deviceId.trim();
    if (!cleanId) {
      throw new EngineError('INVALID_INPUT', 'device_id is required.');
    }
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('admin_release_consumer_room', {
      p_device_id: cleanId,
    });
    if (error) mapRpcError(error);
    return data as ConsumerDevice;
  }

  async adminReassignRoom(
    input: AdminReassignRoomInput
  ): Promise<AdminReassignRoomResult> {
    const targetId = input.target_id.trim();
    if (!targetId) {
      throw new EngineError('INVALID_INPUT', 'target_id is required.');
    }
    const newRoom = normalizeRoomNumber(input.new_room_number);
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('admin_reassign_room', {
      p_target_type: input.target_type,
      p_target_id: targetId,
      p_new_room_number: newRoom,
      p_release_conflicting_consumer: Boolean(
        input.release_conflicting_consumer
      ),
    });
    if (error) mapRpcError(error);
    return data as AdminReassignRoomResult;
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
    if (!isValidProductCategory(input.category)) {
      throw new EngineError(
        'INVALID_INPUT',
        'Category must be one of: snacks, others, desserts.'
      );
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
      is_active: input.is_active ?? true,
      needs_admin_audit: false,
      created_by_room: null,
      is_removed: false,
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
      category?: ProductCategory;
      name?: string;
      image_url?: string;
      is_removed?: boolean;
    }
  ): Promise<Product> {
    if (
      patch.category !== undefined &&
      !isValidProductCategory(patch.category)
    ) {
      throw new EngineError(
        'INVALID_INPUT',
        'Category must be one of: snacks, others, desserts.'
      );
    }
    if (patch.name !== undefined && !patch.name.trim()) {
      throw new EngineError('INVALID_INPUT', 'Product name cannot be empty.');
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
      is_removed: patch.is_removed ?? current.is_removed ?? false,
      category: patch.category ?? current.category,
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

  async removeProductByAdmin(productId: string): Promise<Product> {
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

    // Clear stock references first, then execute a real DELETE on public.products.
    const { error: stockDelErr } = await supabase
      .from('retailer_stock')
      .delete()
      .eq('product_id', productId);
    if (stockDelErr) {
      throw new Error(`Failed to remove product stock: ${stockDelErr.message}`);
    }

    const { error: delErr } = await supabase
      .from('products')
      .delete()
      .eq('id', productId);

    if (delErr) {
      // If historical order_items reference this product (FK 23503), soft-delete permanently.
      if (delErr.code === '23503') {
        return this.auditProduct(productId, {
          is_active: false,
          is_removed: true,
        });
      }
      throw new Error(`Failed to delete product: ${delErr.message}`);
    }

    return {
      ...(existing as Product),
      is_active: false,
      is_removed: true,
    };
  }

  private async ensureProductImagesBucket(): Promise<void> {
    const supabase = getSupabaseAdminClient();
    const { data: buckets, error: listErr } = await supabase.storage.listBuckets();
    if (listErr) {
      throw new Error(`Storage bucket lookup failed: ${listErr.message}`);
    }
    if (!(buckets ?? []).some((b) => b.id === 'product-images')) {
      const { error: createErr } = await supabase.storage.createBucket(
        'product-images',
        {
          public: true,
          fileSizeLimit: 2 * 1024 * 1024,
          allowedMimeTypes: [
            'image/png',
            'image/jpeg',
            'image/webp',
            'image/gif',
            'image/svg+xml',
          ],
        }
      );
      if (createErr && !createErr.message.toLowerCase().includes('already exists')) {
        throw new Error(`Storage bucket creation failed: ${createErr.message}`);
      }
    }
  }

  async uploadRetailerListingImage(
    roomNumber: string,
    productId: string,
    bytes: Buffer,
    contentType: string
  ): Promise<RetailerStock> {
    const supabase = getSupabaseAdminClient();
    const extMap: Record<string, string> = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/svg+xml': 'svg',
    };
    const ext = extMap[contentType] ?? 'png';
    const objectPath = `retailers/${roomNumber}/${productId}-${Date.now()}.${ext}`;

    await this.ensureProductImagesBucket();

    const { error: uploadErr } = await supabase.storage
      .from('product-images')
      .upload(objectPath, bytes, { contentType, upsert: true });
    if (uploadErr) {
      throw new Error(`Storage upload failed: ${uploadErr.message}`);
    }

    const { data: publicUrlData } = supabase.storage
      .from('product-images')
      .getPublicUrl(objectPath);

    const { data: curStock, error: curStockErr } = await supabase
      .from('retailer_stock')
      .select('quantity')
      .eq('retailer_room', roomNumber)
      .eq('product_id', productId)
      .maybeSingle();
    if (curStockErr) throw new Error(curStockErr.message);

    return this.updateRetailerStock(
      roomNumber,
      productId,
      (curStock?.quantity as number | undefined) ?? 0,
      { image_url: publicUrlData.publicUrl }
    );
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

    await this.ensureProductImagesBucket();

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
