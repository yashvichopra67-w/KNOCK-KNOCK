import {
  BUYER_FREEZE_DURATION_MS,
  BUYER_FREEZE_STRIKE_THRESHOLD,
  BUYER_NOT_RESPONDING_FALLBACK_MS,
  BUYER_REFUSAL_WINDOW_MS,
  COMMISSION_PER_UNIT_INR,
  DELIVERY_FEE_INR,
  MAX_WRONG_SECRET_ATTEMPTS,
  ORDER_EXPIRY_MS,
  OTP_EXPIRY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  PENDING_REQUEST_EXPIRY_MS,
  PICKUP_FEE_INR,
  RECENT_SELLER_ROOMS_LIMIT,
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  RETAILER_OUT_OF_STOCK_PENALTY_INR,
  REWARD_SELLER_CREDIT_INR,
  ROOM_ID_ALREADY_EXISTS_MESSAGE,
  ROOM_NOT_AVAILABLE_MESSAGE,
  SELLER_REFUSAL_FLAG_THRESHOLD,
  SELLER_REFUSAL_FLAG_WINDOW_MS,
  SPIN_WHEEL_SLICE_COUNT,
  STREAK_REWARD_THRESHOLD,
  STRIKE_WINDOW_MS,
  WEEKLY_KHATA_CYCLE_MS,
  isValidProductCategory,
} from './constants';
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
  pickRandomSecretLetter,
  verifyPin,
} from './crypto';
import { EngineError } from './errors';
import type { EngineRepository, EngineStore } from './repository';
import {
  isPendingOrderStatus,
  type AdminAccountDirectoryEntry,
  AdminReassignRoomInput,
  AdminReassignRoomResult,
  BagLineInput,
  BuyerOrderView,
  ConsumerDevice,
  DeliveryType,
  Order,
  OrderItem,
  OrderStatus,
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
} from './types';

function toMs(ts: Timestamp): number {
  return new Date(ts).getTime();
}

function toIso(ms: number): Timestamp {
  return new Date(ms).toISOString();
}

function isOpenStatus(status: OrderStatus): boolean {
  return isPendingOrderStatus(status) || status === 'active';
}

export function isRetailerFrozen(
  retailer: Pick<Retailer, 'unpaid_dues_inr' | 'billing_cycle_started_at' | 'is_blocked'>,
  nowMs: number = Date.now()
): boolean {
  if (retailer.is_blocked) {
    return true;
  }
  if (retailer.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR) {
    return true;
  }
  if (retailer.unpaid_dues_inr <= 0) {
    return false;
  }
  const cycleStartMs = toMs(retailer.billing_cycle_started_at);
  return nowMs - cycleStartMs >= WEEKLY_KHATA_CYCLE_MS;
}

export function toPublicRetailerView(
  retailer: Retailer,
  nowMs: number = Date.now()
): PublicRetailerView {
  const cycleStartMs = toMs(retailer.billing_cycle_started_at);
  return {
    ...retailer,
    is_frozen: isRetailerFrozen(retailer, nowMs),
    weekly_cycle_ends_at: toIso(cycleStartMs + WEEKLY_KHATA_CYCLE_MS),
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

export interface SellerProductView extends Product {
  quantity: number;
  price_inr?: number | null;
  effective_price_inr: number;
  effective_image_url: string;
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
  penalty_applied_inr: number;
  retailer?: PublicRetailerView;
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
  pin_used?: string | null;
}

export function buildAdminAccountDirectory(params: {
  retailers: AdminRetailerSummary[];
  consumers: ConsumerDevice[];
  orders?: Array<{
    device_id: string;
    consumer_room?: string | null;
    consumer_phone?: string | null;
    created_at: string;
  }>;
  retailerRequests?: RetailerVerificationRequest[];
  nowMs?: number;
}): AdminAccountDirectoryEntry[] {
  const nowMs = params.nowMs ?? Date.now();
  const entries: AdminAccountDirectoryEntry[] = [];
  const nonEmpty = (v: string | null | undefined): string | null => {
    const t = typeof v === 'string' ? v.trim() : '';
    return t ? t : null;
  };

  const sortedOrders = [...(params.orders ?? [])].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );
  const latestOrderPhoneByDeviceId = new Map<string, string>();
  const latestOrderRoomByDeviceId = new Map<string, string>();
  const latestOrderPhoneByRoom = new Map<string, string>();

  for (const o of sortedOrders) {
    const oPhone = nonEmpty(o.consumer_phone);
    const oRoom = nonEmpty(o.consumer_room)?.toUpperCase() ?? null;
    if (oPhone && !latestOrderPhoneByDeviceId.has(o.device_id)) {
      latestOrderPhoneByDeviceId.set(o.device_id, oPhone);
    }
    if (oRoom && !latestOrderRoomByDeviceId.has(o.device_id)) {
      latestOrderRoomByDeviceId.set(o.device_id, oRoom);
    }
    if (oPhone && oRoom && !latestOrderPhoneByRoom.has(oRoom)) {
      latestOrderPhoneByRoom.set(oRoom, oPhone);
    }
  }

  const requestPriority = (status: RetailerVerificationRequest['status']) =>
    status === 'approved' ? 0 : status === 'pending' ? 1 : 2;
  const sortedRequests = [...(params.retailerRequests ?? [])].sort((a, b) => {
    const pDiff = requestPriority(a.status) - requestPriority(b.status);
    if (pDiff !== 0) return pDiff;
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
  });
  const latestRequestPhoneByRoom = new Map<string, string>();
  for (const req of sortedRequests) {
    const rRoom = nonEmpty(req.room_number)?.toUpperCase();
    const rPhone = nonEmpty(req.phone_number);
    if (rRoom && rPhone && !latestRequestPhoneByRoom.has(rRoom)) {
      latestRequestPhoneByRoom.set(rRoom, rPhone);
    }
  }

  const claimedRooms = new Set<string>();
  for (const r of params.retailers) {
    claimedRooms.add(r.room_number.trim().toUpperCase());
  }
  for (const c of params.consumers) {
    const room = nonEmpty(c.room_number)?.toUpperCase();
    if (room) claimedRooms.add(room);
  }

  for (const r of params.retailers) {
    const roomKey = r.room_number.trim().toUpperCase();
    const resolvedPhone =
      nonEmpty(r.phone_number) ??
      latestOrderPhoneByRoom.get(roomKey) ??
      latestRequestPhoneByRoom.get(roomKey) ??
      null;
    const freezeReason = r.is_blocked
      ? r.blocked_reason || 'Blocked by Admin'
      : r.is_frozen
        ? r.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR
          ? `Frozen (Dues ≥ ₹${RETAILER_FREEZE_DUES_THRESHOLD_INR})`
          : 'Weekly Khata Frozen'
        : null;
    entries.push({
      id: r.room_number,
      role: 'retailer',
      room_number: r.room_number,
      display_name: r.seller_name,
      phone_number: resolvedPhone,
      phone_verified_at: r.phone_verified_at ?? null,
      credit_balance_inr: r.credit_balance_inr,
      unpaid_dues_inr: r.unpaid_dues_inr,
      is_frozen: r.is_frozen,
      is_blocked: Boolean(r.is_blocked),
      freeze_reason: freezeReason,
      streak_count: 0,
      strikes_count: 0,
      pin_used: r.pin_used ?? null,
      pin_setup_required: Boolean(r.pin_setup_required),
    });
  }

  for (const c of params.consumers) {
    const strikeFrozen =
      c.frozen_until !== null && new Date(c.frozen_until).getTime() > nowMs;
    const freezeReason = c.is_blocked
      ? c.blocked_reason || 'Blocked by Admin'
      : strikeFrozen
        ? 'Strike Frozen (24h)'
        : null;
    let resolvedRoom = nonEmpty(c.room_number)?.toUpperCase() ?? null;
    if (!resolvedRoom) {
      const candidateOrderRoom = latestOrderRoomByDeviceId.get(c.device_id) ?? null;
      if (candidateOrderRoom && !claimedRooms.has(candidateOrderRoom)) {
        resolvedRoom = candidateOrderRoom;
        claimedRooms.add(candidateOrderRoom);
      }
    }
    const resolvedPhone =
      nonEmpty(c.phone_number) ??
      latestOrderPhoneByDeviceId.get(c.device_id) ??
      (resolvedRoom ? latestOrderPhoneByRoom.get(resolvedRoom) : undefined) ??
      (resolvedRoom ? latestRequestPhoneByRoom.get(resolvedRoom) : undefined) ??
      null;
    entries.push({
      id: c.device_id,
      role: 'consumer',
      room_number: resolvedRoom,
      display_name: c.display_name || 'Buyer Account',
      phone_number: resolvedPhone,
      phone_verified_at: c.phone_verified_at ?? null,
      credit_balance_inr: 0,
      unpaid_dues_inr: 0,
      is_frozen: strikeFrozen || Boolean(c.is_blocked),
      is_blocked: Boolean(c.is_blocked),
      freeze_reason: freezeReason,
      streak_count: c.current_streak,
      strikes_count: c.strikes_count,
      pin_used: null,
      pin_setup_required: false,
    });
  }

  entries.sort((a, b) => {
    const aHasRoom = Boolean(a.room_number);
    const bHasRoom = Boolean(b.room_number);
    if (aHasRoom && !bHasRoom) return -1;
    if (!aHasRoom && bHasRoom) return 1;
    if (a.room_number && b.room_number) {
      const roomCmp = a.room_number.localeCompare(b.room_number);
      if (roomCmp !== 0) return roomCmp;
    }
    if (a.role !== b.role) return a.role === 'retailer' ? -1 : 1;
    return (a.phone_number ?? a.id).localeCompare(b.phone_number ?? b.id);
  });

  return entries;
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
      excludedRooms: Set<string>;
      consumerRoom: string | null;
      deliveryType: DeliveryType;
      targetRetailerRoom?: string | null;
    }
  ): boolean {
    if (
      options.targetRetailerRoom &&
      retailer.room_number !== options.targetRetailerRoom
    ) {
      return false;
    }
    if (!retailer.is_open) return false;
    if (isRetailerFrozen(retailer, nowMs)) return false;
    if (retailer.closed_until !== null && toMs(retailer.closed_until) > nowMs) {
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
      phone_number: null,
      phone_verified_at: null,
      is_blocked: false,
      blocked_reason: null,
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
    const openOrders = await store.listOrders({
      statuses: ['pending_confirmation', 'pending_acceptance', 'active'],
    });
    const expired: Order[] = [];
    for (const order of openOrders) {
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

  private async assertRoomAvailableForPhone(
    store: EngineStore,
    roomNumber: string,
    phoneNumber: string | null
  ): Promise<void> {
    const existingRetailer = await store.getRetailerByRoom(roomNumber);
    if (
      existingRetailer &&
      (!phoneNumber ||
        !existingRetailer.phone_number ||
        !phonesMatch(existingRetailer.phone_number, phoneNumber))
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
    }
    const existingConsumer = await store.getConsumerByRoom(roomNumber);
    if (
      existingConsumer &&
      (!phoneNumber ||
        !existingConsumer.phone_number ||
        !phonesMatch(existingConsumer.phone_number, phoneNumber))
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
    const nowMs = this.nowMs();
    const otp = generateOtpCode();

    let senderNumber: string | null = null;
    const challenge: PhoneOtpChallenge = {
      id: generateId('otp'),
      role,
      phone_number: phoneNumber,
      room_number: roomNumber,
      otp_hash: hashPin(otp, 6),
      attempts: 0,
      expires_at: toIso(nowMs + OTP_EXPIRY_MS),
      verified_at: null,
      created_at: toIso(nowMs),
    };

    await this.repository.runInTransaction(async (store) => {
      const latest = await store.getLatestOtpChallenge(role, phoneNumber);
      if (latest) {
        const elapsedMs = nowMs - toMs(latest.created_at);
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
          await this.assertRoomAvailableForPhone(store, roomNumber, null);
        }
        const existingPhoneRetailer = await store.getRetailerByPhone(phoneNumber);
        if (existingPhoneRetailer) {
          throw new EngineError(
            'INVALID_INPUT',
            `Phone number ${phoneNumber} is already registered to Room ${existingPhoneRetailer.room_number}.`
          );
        }
      } else if (role === 'retailer' && mode === 'signin' && roomNumber) {
        const existingRetailer = await store.getRetailerByRoom(roomNumber);
        if (!existingRetailer) {
          const existingConsumer = await store.getConsumerByRoom(roomNumber);
          if (
            existingConsumer &&
            !phonesMatch(existingConsumer.phone_number, phoneNumber)
          ) {
            throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
          }
          throw new EngineError(
            'RETAILER_NOT_FOUND',
            `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
          );
        }
        if (
          existingRetailer.phone_number &&
          !phonesMatch(existingRetailer.phone_number, phoneNumber)
        ) {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
      } else if (role === 'buyer' && roomNumber) {
        await this.assertRoomAvailableForPhone(store, roomNumber, phoneNumber);
        const existingPhoneBuyer = await store.getConsumerByPhone(phoneNumber);
        if (
          existingPhoneBuyer?.room_number &&
          existingPhoneBuyer.room_number.trim().toLowerCase() !==
            roomNumber.trim().toLowerCase()
        ) {
          throw new EngineError(
            'INVALID_INPUT',
            `Wrong room number — your account is already registered to Room ${existingPhoneBuyer.room_number}. Please coordinate with Admin (customer service) to change rooms.`
          );
        }
      }

      const senders = await store.listSmsSenderNumbers();
      const activeSender = senders.find((s) => s.is_active) ?? senders[0] ?? null;
      senderNumber = activeSender?.phone_number ?? null;

      await store.createOtpChallenge(challenge);
    });

    return {
      challenge_id: challenge.id,
      phone_number: phoneNumber,
      room_number: roomNumber,
      sender_number: senderNumber,
      expires_at: challenge.expires_at,
      resend_available_at: toIso(nowMs + OTP_RESEND_COOLDOWN_MS),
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

    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);

    return this.repository.runInTransaction(async (store) => {
      const challenge = await store.getOtpChallenge(input.challenge_id.trim());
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
      if (challenge.verified_at !== null) {
        return {
          phone_number: phoneNumber,
          room_number: resolvedRoom,
          verified_at: challenge.verified_at,
        };
      }
      if (toMs(challenge.expires_at) <= nowMs) {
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
        await store.updateOtpChallenge({
          ...challenge,
          attempts: nextAttempts,
        });
        const remaining = Math.max(0, OTP_MAX_ATTEMPTS - nextAttempts);
        throw new EngineError(
          'INVALID_CREDENTIALS',
          remaining > 0
            ? `Incorrect OTP code (${remaining} attempt${remaining === 1 ? '' : 's'} left).`
            : 'Too many wrong OTP attempts. Request a new OTP.'
        );
      }

      await store.updateOtpChallenge({
        ...challenge,
        verified_at: nowIso,
      });

      return {
        phone_number: phoneNumber,
        room_number: resolvedRoom,
        verified_at: nowIso,
      };
    });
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
    const nowIso = toIso(this.nowMs());

    return this.repository.runInTransaction(async (store) => {
      if (roomNumber) {
        await this.assertRoomAvailableForPhone(store, roomNumber, phoneNumber);
      }

      const existingByPhone = await store.getConsumerByPhone(phoneNumber);
      if (existingByPhone) {
        if (
          roomNumber &&
          existingByPhone.room_number &&
          existingByPhone.room_number.trim().toLowerCase() !==
            roomNumber.trim().toLowerCase()
        ) {
          throw new EngineError(
            'INVALID_INPUT',
            `Wrong room number — your account is already registered to Room ${existingByPhone.room_number}. Please coordinate with Admin (customer service) to change rooms.`
          );
        }
        const updated: ConsumerDevice = {
          ...existingByPhone,
          phone_number: phoneNumber,
          room_number: roomNumber ?? existingByPhone.room_number ?? null,
          display_name: displayName ?? existingByPhone.display_name ?? null,
          phone_verified_at: existingByPhone.phone_verified_at ?? nowIso,
          last_login_at: nowIso,
        };
        return store.upsertConsumerDevice(updated);
      }

      const preferred = input.preferred_device_id?.trim();
      const targetId = preferred || generateId('dev');
      const existingByDevice = await store.getConsumerDevice(targetId);

      const device: ConsumerDevice = existingByDevice
        ? {
            ...existingByDevice,
            phone_number: phoneNumber,
            room_number: roomNumber ?? existingByDevice.room_number ?? null,
            display_name: displayName ?? existingByDevice.display_name ?? null,
            phone_verified_at: nowIso,
            last_login_at: nowIso,
          }
        : {
            device_id: targetId,
            room_number: roomNumber,
            display_name: displayName,
            phone_number: phoneNumber,
            phone_verified_at: nowIso,
            last_login_at: nowIso,
            is_blocked: false,
            blocked_reason: null,
            current_streak: 0,
            strikes_count: 0,
            last_strike_at: null,
            frozen_until: null,
            recent_seller_rooms: [],
            refusal_timestamps: [],
          };

      return store.upsertConsumerDevice(device);
    });
  }

  async getPublicCatalogSnapshot(): Promise<CatalogProductView[]> {
    const summary = await this.getPublicCatalogSummary();
    return summary.products;
  }

  async getPublicCatalogSummary(): Promise<{
    products: CatalogProductView[];
    listings: StorefrontListing[];
    online_sellers_count: number;
    eligible_sellers_count: number;
    delivery_sellers_count: number;
  }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      const [products, retailers, allStock] = await Promise.all([
        store.listProducts(),
        store.listRetailers(),
        store.listAllStock(),
      ]);

      const onlineRooms = retailers.filter(
        (r) =>
          r.is_open &&
          !isRetailerFrozen(r, nowMs) &&
          (r.closed_until === null || toMs(r.closed_until) <= nowMs)
      );
      const eligibleRooms = retailers.filter((r) =>
        this.isRetailerBaseAvailable(r, nowMs, {
          excludedRooms: new Set(),
          consumerRoom: null,
          deliveryType: 'pickup',
        })
      );

      const eligibleRoomMap = new Map(
        eligibleRooms.map((r) => [r.room_number, r])
      );
      const stockEntryMap = new Map<string, RetailerStock>();
      for (const s of allStock) {
        stockEntryMap.set(`${s.retailer_room}::${s.product_id}`, s);
      }

      const activeProducts = products.filter(
        (p) => p.is_active && !p.is_removed
      );

      const catalogProducts = activeProducts.map((product) => {
        let roomsWithStock = 0;
        let maxQty = 0;
        let deliveryAvailable = false;

        for (const room of eligibleRoomMap.values()) {
          if (
            product.created_by_room &&
            product.created_by_room !== room.room_number
          ) {
            continue;
          }
          const qty =
            stockEntryMap.get(`${room.room_number}::${product.id}`)?.quantity ??
            0;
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
          const stockEntry = stockEntryMap.get(
            `${room.room_number}::${product.id}`
          );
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
        eligible_sellers_count: eligibleRooms.length,
        delivery_sellers_count: onlineRooms.filter((r) => r.offers_delivery)
          .length,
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
      if (!product || product.is_removed) {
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
      targetRetailerRoom?: string | null;
      nowMs: number;
    }
  ): Promise<
    | { ok: true; retailer: Retailer; stockMap: Map<string, RetailerStock> }
    | { ok: false; diagnostics: RoutingDiagnostics }
  > {
    const [retailers, allStock] = await Promise.all([
      store.listRetailers(),
      store.listAllStock(),
    ]);

    const stockEntryMap = new Map<string, RetailerStock>();
    for (const s of allStock) {
      stockEntryMap.set(`${s.retailer_room}::${s.product_id}`, s);
    }

    const targetRoom = params.targetRetailerRoom?.trim() || null;

    const baseEligible = retailers.filter((r) =>
      this.isRetailerBaseAvailable(r, params.nowMs, {
        excludedRooms: params.excludedRooms,
        consumerRoom: params.consumerRoom,
        deliveryType: params.deliveryType,
        targetRetailerRoom: targetRoom,
      })
    );

    const fullyStocked = baseEligible.filter((retailer) =>
      params.bagLines.every(
        (line) =>
          (stockEntryMap.get(`${retailer.room_number}::${line.product.id}`)
            ?.quantity ?? 0) >= line.quantity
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
      return { ok: true, retailer: chosen, stockMap: stockEntryMap };
    }

    const maxAvailPerItem = params.bagLines.map((line) => {
      let maxAvail = 0;
      for (const r of baseEligible) {
        const qty =
          stockEntryMap.get(`${r.room_number}::${line.product.id}`)?.quantity ??
          0;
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
        for (const line of params.bagLines) {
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
            (stockEntryMap.get(`${bestRoom.room_number}::${line.product.id}`)
              ?.quantity ?? 0) < line.quantity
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
    if (consumer.is_blocked) {
      throw new EngineError(
        'CONSUMER_FROZEN',
        consumer.blocked_reason
          ? `Your buyer account has been blocked by Admin: ${consumer.blocked_reason}`
          : 'Your buyer account has been blocked by Admin.'
      );
    }
    if (consumer.frozen_until !== null && toMs(consumer.frozen_until) > nowMs) {
      throw new EngineError(
        'CONSUMER_FROZEN',
        `Your device is temporarily frozen until ${consumer.frozen_until} due to repeated cancellations.`
      );
    }

    const existingOpenForDevice = await store.listOrders({
      device_id: consumer.device_id,
      statuses: ['pending_confirmation', 'pending_acceptance', 'active'],
    });
    if (existingOpenForDevice.length > 0) {
      throw new EngineError(
        'ACTIVE_ORDER_EXISTS',
        'You already have an active order in progress. Complete or cancel it before placing another.'
      );
    }

    const bagLines = await this.normalizeBagLines(store, input.items);

    const normalizedConsumerRoom = input.consumer_room?.trim()
      ? normalizeRoomNumber(input.consumer_room)
      : null;
    if (input.delivery_type === 'delivery' && !normalizedConsumerRoom) {
      throw new EngineError(
        'INVALID_INPUT',
        'consumer_room is required when delivery_type is delivery.'
      );
    }
    const normalizedConsumerPhone = normalizeConsumerOrderPhone(
      input.consumer_phone ?? ''
    );

    const excludedSet = new Set(
      (input.excluded_rooms ?? []).map((r) => r.trim()).filter(Boolean)
    );

    const routing = await this.selectEligibleRetailer(store, {
      bagLines,
      deliveryType: input.delivery_type,
      consumerRoom: normalizedConsumerRoom,
      recentSellerRooms: consumer.recent_seller_rooms,
      excludedRooms: excludedSet,
      targetRetailerRoom: input.target_retailer_room ?? null,
      nowMs,
    });

    if (!routing.ok) {
      throw new EngineError('NO_ELIGIBLE_RETAILER', routing.diagnostics.message, {
        diagnostics: routing.diagnostics,
      });
    }

    const chosenRetailer = routing.retailer;
    const nowIso = toIso(nowMs);
    const expiresIso = toIso(nowMs + PENDING_REQUEST_EXPIRY_MS);
    const orderId = generateId('ord');

    const deliveryFeeInr =
      input.delivery_type === 'delivery' ? DELIVERY_FEE_INR : PICKUP_FEE_INR;

    const orderItems: OrderItem[] = bagLines.map((line) => {
      const stockEntry = routing.stockMap.get(
        `${chosenRetailer.room_number}::${line.product.id}`
      );
      const unitPrice = stockEntry?.price_inr ?? line.product.uniform_price_inr;
      return {
        id: generateId('item'),
        order_id: orderId,
        product_id: line.product.id,
        product_name: line.product.name,
        unit_price_inr: unitPrice,
        quantity: line.quantity,
        line_total_inr: unitPrice * line.quantity,
      };
    });

    const subtotalInr = orderItems.reduce(
      (sum, item) => sum + item.line_total_inr,
      0
    );
    const totalPayableInr = subtotalInr + deliveryFeeInr;
    const totalUnits = bagLines.reduce((sum, line) => sum + line.quantity, 0);
    const commissionInr = totalUnits * COMMISSION_PER_UNIT_INR;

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
      consumer_phone: normalizedConsumerPhone,
      subtotal_inr: subtotalInr,
      total_payable_inr: totalPayableInr,
      commission_inr: commissionInr,
      status: 'pending_confirmation',
      rerouted_from_order_id: input.rerouted_from_order_id ?? null,
      wrong_attempts: 0,
      is_flagged: false,
      created_at: nowIso,
      expires_at: expiresIso,
      accepted_at: null,
      completed_at: null,
    };

    const secretLetter = pickRandomSecretLetter(this.randomFn);
    await store.createOrder(order, orderItems, {
      order_id: orderId,
      letter: secretLetter,
    });

    const existingPhoneOwner = await store.getConsumerByPhone(
      normalizedConsumerPhone
    );
    const phoneInUseByOtherDevice =
      Boolean(existingPhoneOwner) &&
      existingPhoneOwner!.device_id !== consumer.device_id;

    let linkedRoom = consumer.room_number ?? null;
    if (!linkedRoom && normalizedConsumerRoom) {
      const [retailerRoomOwner, consumerRoomOwner] = await Promise.all([
        store.getRetailerByRoom(normalizedConsumerRoom),
        store.getConsumerByRoom(normalizedConsumerRoom),
      ]);
      if (!retailerRoomOwner && !consumerRoomOwner) {
        linkedRoom = normalizedConsumerRoom;
      } else if (
        consumerRoomOwner &&
        consumerRoomOwner.device_id !== consumer.device_id &&
        (!consumerRoomOwner.phone_number ||
          !consumerRoomOwner.phone_number.trim()) &&
        (!existingPhoneOwner ||
          existingPhoneOwner.device_id === consumerRoomOwner.device_id)
      ) {
        await store.upsertConsumerDevice({
          ...consumerRoomOwner,
          phone_number: normalizedConsumerPhone,
        });
      }
    }

    const shouldSetPhoneOnDevice =
      (!consumer.phone_number || !consumer.phone_number.trim()) &&
      !phoneInUseByOtherDevice;
    const shouldSetRoomOnDevice =
      linkedRoom !== (consumer.room_number ?? null);

    if (shouldSetPhoneOnDevice || shouldSetRoomOnDevice) {
      await store.upsertConsumerDevice({
        ...consumer,
        phone_number: shouldSetPhoneOnDevice
          ? normalizedConsumerPhone
          : consumer.phone_number,
        room_number: linkedRoom,
      });
    }

    return {
      order,
      items: orderItems,
      secret_letter: null,
      retailer_name: chosenRetailer.seller_name,
      retailer_upi_id: '',
      retailer_phone: null,
    };
  }

  async placeOrder(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      return this.placeOrderInternal(store, input, nowMs);
    });
  }

  async acceptOrderBySeller(
    orderId: string,
    retailerRoom: string
  ): Promise<{ order: Order }> {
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
      if (!isPendingOrderStatus(order.status)) {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not awaiting acceptance (status: ${order.status}).`
        );
      }

      const updated: Order = {
        ...order,
        status: 'active',
        accepted_at: nowIso,
        expires_at: toIso(nowMs + ORDER_EXPIRY_MS),
      };
      await store.updateOrder(updated);

      const retailer = await store.getRetailerByRoom(retailerRoom);
      if (retailer) {
        await store.upsertRetailer({
          ...retailer,
          last_seen: nowIso,
        });
      }

      return { order: updated };
    });
  }

  private async completeOrderInternal(
    store: EngineStore,
    order: Order,
    nowMs: number
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const nowIso = toIso(nowMs);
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

    const commission = Math.max(0, order.commission_inr);
    let creditBalance = retailer.credit_balance_inr;
    let unpaidDues = retailer.unpaid_dues_inr;
    if (creditBalance > 0) {
      const deduct = Math.min(creditBalance, commission);
      creditBalance -= deduct;
      unpaidDues += commission - deduct;
    } else {
      unpaidDues += commission;
    }

    let cycleStart = retailer.billing_cycle_started_at;
    if (
      retailer.unpaid_dues_inr === 0 &&
      unpaidDues > 0 &&
      nowMs - toMs(cycleStart) >= WEEKLY_KHATA_CYCLE_MS
    ) {
      cycleStart = nowIso;
    }

    await store.upsertRetailer({
      ...retailer,
      completed_orders_count: retailer.completed_orders_count + 1,
      credit_balance_inr: creditBalance,
      unpaid_dues_inr: unpaidDues,
      billing_cycle_started_at: cycleStart,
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
          await this.completeOrderInternal(store, order, nowMs);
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
    void orderId;
    void deviceId;
    throw new EngineError(
      'INVALID_INPUT',
      'Receiver-side confirmation has been removed. Orders complete when the seller verifies the handover code.'
    );
  }

  private async cancelOrderInternal(
    store: EngineStore,
    order: Order,
    nowMs: number
  ): Promise<{ order: Order; consumer: ConsumerDevice }> {
    const nowIso = toIso(nowMs);
    const wasAccepted = order.status === 'active';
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
    if (!wasAccepted) {
      return {
        order: cancelledOrder,
        consumer,
      };
    }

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
      if (!isOpenStatus(order.status)) {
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
    nowMs: number,
    options?: { applyOutOfStockPenalty?: boolean }
  ): Promise<RefusalRerouteResult> {
    const nowIso = toIso(nowMs);
    const applyPenalty = Boolean(options?.applyOutOfStockPenalty);
    const refusedOrder: Order = {
      ...order,
      status: 'refused_seller',
    };
    await store.updateOrder(refusedOrder);

    const items = await store.getOrderItems(order.id);
    for (const item of items) {
      await store.setStockItem(order.retailer_room, item.product_id, 0);
    }

    let updatedRetailerView: PublicRetailerView | undefined;
    let penaltyApplied = 0;

    if (applyPenalty) {
      const retailer = await store.getRetailerByRoom(order.retailer_room);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${order.retailer_room} not found.`
        );
      }

      // Charge flat ₹10 penalty: deduct from credit_balance_inr first, remainder to unpaid_dues_inr.
      // Do NOT charge ₹1 commission or increment completed_orders_count.
      const deductFromCredit = Math.min(
        retailer.credit_balance_inr,
        RETAILER_OUT_OF_STOCK_PENALTY_INR
      );
      const addedToDues = RETAILER_OUT_OF_STOCK_PENALTY_INR - deductFromCredit;
      const nextCredit = retailer.credit_balance_inr - deductFromCredit;
      const nextDues = retailer.unpaid_dues_inr + addedToDues;

      let cycleStart = retailer.billing_cycle_started_at;
      if (
        retailer.unpaid_dues_inr === 0 &&
        nextDues > 0 &&
        nowMs - toMs(cycleStart) >= WEEKLY_KHATA_CYCLE_MS
      ) {
        cycleStart = nowIso;
      }

      const savedRetailer = await store.upsertRetailer({
        ...retailer,
        credit_balance_inr: nextCredit,
        unpaid_dues_inr: nextDues,
        billing_cycle_started_at: cycleStart,
      });
      updatedRetailerView = toPublicRetailerView(savedRetailer, nowMs);
      penaltyApplied = RETAILER_OUT_OF_STOCK_PENALTY_INR;
    }

    const refusalLog: SellerRefusalLog = {
      id: generateId('ref'),
      retailer_room: order.retailer_room,
      order_id: order.id,
      penalty_inr: penaltyApplied,
      reason: applyPenalty ? 'out_of_stock' : 'not_responding',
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
          consumer_phone: order.consumer_phone ?? '',
          excluded_rooms: excludedRooms,
          rerouted_from_order_id: order.id,
        },
        nowMs
      );

      return {
        refused_order: refusedOrder,
        rerouted_order: reroutedOrder,
        routing_diagnostics: null,
        penalty_applied_inr: penaltyApplied,
        retailer: updatedRetailerView,
      };
    } catch (err) {
      if (err instanceof EngineError && err.code === 'NO_ELIGIBLE_RETAILER') {
        return {
          refused_order: refusedOrder,
          rerouted_order: null,
          routing_diagnostics: err.diagnostics ?? null,
          penalty_applied_inr: penaltyApplied,
          retailer: updatedRetailerView,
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
      if (!isOpenStatus(order.status)) {
        throw new EngineError(
          'ORDER_NOT_ACTIVE',
          `Order is not active (status: ${order.status}).`
        );
      }

      // Declining a pending buy request restores stock without auto-rerouting.
      if (isPendingOrderStatus(order.status)) {
        const declinedOrder: Order = {
          ...order,
          status: 'refused_seller',
        };
        await store.updateOrder(declinedOrder);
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
        return {
          refused_order: declinedOrder,
          rerouted_order: null,
          routing_diagnostics: null,
          penalty_applied_inr: 0,
        };
      }

      return this.refuseAndRerouteInternal(store, order, nowMs, {
        applyOutOfStockPenalty: true,
      });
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

      const refTime = toMs(order.accepted_at ?? order.created_at);
      const elapsedMs = nowMs - refTime;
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
      if (consumer.is_blocked) {
        throw new EngineError(
          'CONSUMER_FROZEN',
          'Your buyer account has been blocked by Admin.'
        );
      }
      if (consumer.current_streak < STREAK_REWARD_THRESHOLD) {
        throw new EngineError(
          'INSUFFICIENT_STREAK',
          `You need a streak of ${STREAK_REWARD_THRESHOLD} completed orders to claim a reward (current: ${consumer.current_streak}).`
        );
      }

      const [retailers, allStock, openOrders] = await Promise.all([
        store.listRetailers(),
        store.listAllStock(),
        store.listOrders({ statuses: ['pending_confirmation', 'pending_acceptance', 'active'] }),
      ]);

      const activeRoomSet = new Set(openOrders.map((o) => o.retailer_room));
      const openEligible = retailers.filter(
        (r) =>
          r.is_open &&
          !isRetailerFrozen(r, nowMs) &&
          (r.closed_until === null || toMs(r.closed_until) <= nowMs)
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
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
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

      const duesReduction = Math.min(
        retailer.unpaid_dues_inr,
        REWARD_SELLER_CREDIT_INR
      );
      const surplus = REWARD_SELLER_CREDIT_INR - duesReduction;
      const nextDues = retailer.unpaid_dues_inr - duesReduction;
      const updatedRetailer = await store.upsertRetailer({
        ...retailer,
        unpaid_dues_inr: nextDues,
        credit_balance_inr: retailer.credit_balance_inr + surplus,
        billing_cycle_started_at:
          nextDues === 0 ? nowIso : retailer.billing_cycle_started_at,
      });

      return {
        claim: fulfilledClaim,
        retailer: toPublicRetailerView(updatedRetailer, nowMs),
      };
    });
  }

  async getSpinRewardSettings(): Promise<SpinRewardSettings> {
    return this.repository.runInTransaction((store) =>
      store.getSpinRewardSettings()
    );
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
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction((store) =>
      store.upsertSpinRewardSettings({
        reward_title: rewardTitle,
        reward_description: rewardDescription,
        win_probability_pct: cleanPct,
        updated_at: nowIso,
      })
    );
  }

  async spinStreakWheel(deviceId: string): Promise<SpinWheelResult> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const consumer = await this.ensureConsumerDevice(store, deviceId);
      if (consumer.is_blocked) {
        throw new EngineError(
          'CONSUMER_FROZEN',
          'Your buyer account has been blocked by Admin.'
        );
      }
      if (consumer.current_streak < STREAK_REWARD_THRESHOLD) {
        throw new EngineError(
          'INSUFFICIENT_STREAK',
          `You need a streak of ${STREAK_REWARD_THRESHOLD} completed orders to spin the wheel (current: ${consumer.current_streak}).`
        );
      }

      const settings = await store.getSpinRewardSettings();

      // Immediately consume/reset streak to 0 before picking outcome to block replay exploits
      const updatedConsumer: ConsumerDevice = {
        ...consumer,
        current_streak: 0,
      };
      await store.upsertConsumerDevice(updatedConsumer);

      const rollPct = this.randomFn() * 100;
      const won = rollPct < settings.win_probability_pct;
      const outcome = won ? 'win' : 'no_reward';
      const lossSlices = Math.max(1, SPIN_WHEEL_SLICE_COUNT - 1);
      const sliceIndex = won
        ? 0
        : Math.min(
            SPIN_WHEEL_SLICE_COUNT - 1,
            1 + Math.floor(this.randomFn() * lossSlices)
          );

      const spinClaim: SpinRewardClaim = {
        id: generateId('spin'),
        device_id: updatedConsumer.device_id,
        consumer_room: updatedConsumer.room_number ?? null,
        consumer_phone: updatedConsumer.phone_number ?? null,
        outcome,
        reward_title: settings.reward_title,
        reward_description: settings.reward_description,
        win_probability_pct: settings.win_probability_pct,
        slice_index: sliceIndex,
        status: won ? 'pending' : 'no_reward',
        created_at: nowIso,
        fulfilled_at: null,
      };
      await store.createSpinRewardClaim(spinClaim);

      return {
        outcome,
        slice_index: sliceIndex,
        reward_title: settings.reward_title,
        reward_description: settings.reward_description,
        win_probability_pct: settings.win_probability_pct,
        spin_claim: spinClaim,
        consumer: updatedConsumer,
      };
    });
  }

  async fulfillSpinRewardClaim(claimId: string): Promise<SpinRewardClaim> {
    const cleanId = claimId.trim();
    if (!cleanId) {
      throw new EngineError('INVALID_INPUT', 'claim_id is required.');
    }
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const claim = await store.getSpinRewardClaimById(cleanId);
      if (!claim) {
        throw new EngineError(
          'REWARD_CLAIM_NOT_FOUND',
          'Spin reward claim not found.'
        );
      }
      if (claim.outcome !== 'win') {
        throw new EngineError(
          'INVALID_INPUT',
          'Only winning spin rewards can be marked fulfilled.'
        );
      }
      if (claim.status === 'fulfilled') {
        throw new EngineError(
          'REWARD_ALREADY_FULFILLED',
          'Spin reward has already been fulfilled.'
        );
      }
      const updated: SpinRewardClaim = {
        ...claim,
        status: 'fulfilled',
        fulfilled_at: nowIso,
      };
      await store.updateSpinRewardClaim(updated);
      return updated;
    });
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
      throw new EngineError(
        'INVALID_INPUT',
        'PIN must be exactly 4 digits.'
      );
    }
    if (!pin && !phoneNumber) {
      throw new EngineError(
        'INVALID_INPUT',
        'Either a verified phone number or a 4-digit PIN is required.'
      );
    }

    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      await this.assertRoomAvailableForPhone(store, roomNumber, null);
      if (phoneNumber) {
        const existingPhone = await store.getRetailerByPhone(phoneNumber);
        if (existingPhone) {
          throw new EngineError(
            'INVALID_INPUT',
            `Phone number ${phoneNumber} is already registered to Room ${existingPhone.room_number}.`
          );
        }
      }

      const retailer: Retailer = {
        room_number: roomNumber,
        seller_name: sellerName,
        upi_id: upiId,
        phone_number: phoneNumber,
        phone_verified_at: phoneNumber ? nowIso : null,
        is_open: true,
        offers_delivery: Boolean(input.offers_delivery),
        unpaid_dues_inr: 0,
        credit_balance_inr: 0,
        billing_cycle_started_at: nowIso,
        is_blocked: false,
        blocked_reason: null,
        closed_until: null,
        last_seen: nowIso,
        last_login_at: nowIso,
        last_assigned_at: null,
        completed_orders_count: 0,
      };
      const saved = await store.upsertRetailer(retailer);
      await store.setRetailerCredential({
        room_number: roomNumber,
        pin_hash: hashPin(pin || generateId('otp_only')),
        pin_encrypted: pin ? encryptAdminPinPreview(pin) : null,
      });

      const products = await store.listProducts();
      for (const product of products) {
        if (product.is_active && !product.is_removed && !product.created_by_room) {
          await store.setStockItem(roomNumber, product.id, 0);
        }
      }

      return toPublicRetailerView(saved, nowMs);
    });
  }

  async authenticateRetailerByPhoneAndRoom(
    rawRoomNumber: string,
    rawPhoneNumber: string
  ): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    const phoneNumber = normalizePhoneNumber(rawPhoneNumber);
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);

    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        const consumerOwner = await store.getConsumerByRoom(roomNumber);
        if (consumerOwner) {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
        );
      }
      if (retailer.phone_number && retailer.phone_number !== phoneNumber) {
        throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
      }
      if (!retailer.phone_number) {
        const existingPhoneOwner = await store.getRetailerByPhone(phoneNumber);
        if (
          existingPhoneOwner &&
          existingPhoneOwner.room_number !== retailer.room_number
        ) {
          throw new EngineError(
            'INVALID_INPUT',
            `Phone number ${phoneNumber} is already registered to Room ${existingPhoneOwner.room_number}.`
          );
        }
      }

      const updated = await store.upsertRetailer({
        ...retailer,
        phone_number: retailer.phone_number ?? phoneNumber,
        phone_verified_at: retailer.phone_verified_at ?? nowIso,
        last_seen: nowIso,
        last_login_at: nowIso,
      });
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async enterRegisteredRetailerByRoom(
    rawRoomNumber: string
  ): Promise<PublicRetailerView> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        const consumerOwner = await store.getConsumerByRoom(roomNumber);
        if (consumerOwner) {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
        );
      }

      const updated = await store.upsertRetailer({
        ...retailer,
        last_seen: nowIso,
        last_login_at: nowIso,
      });
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async authenticateRetailer(
    roomNumber: string,
    pin: string
  ): Promise<PublicRetailerView> {
    const cleanInput = roomNumber.trim();
    if (!cleanInput || !pin) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }
    const normalizedRoom = normalizeRoomNumber(cleanInput);
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(normalizedRoom);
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
      const cred = await store.getRetailerCredential(retailer.room_number);
      if (!cred || !verifyPin(pin, cred.pin_hash)) {
        throw new EngineError(
          'INVALID_CREDENTIALS',
          'Invalid room number or PIN.'
        );
      }

      const encryptedPreview = encryptAdminPinPreview(pin);
      if (
        encryptedPreview &&
        decryptAdminPinPreview(cred.pin_encrypted) !== pin
      ) {
        await store.setRetailerCredential({
          ...cred,
          pin_encrypted: encryptedPreview,
        });
      }

      const updated = await store.upsertRetailer({
        ...retailer,
        last_seen: nowIso,
        last_login_at: nowIso,
      });
      return toPublicRetailerView(updated, nowMs);
    });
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
    const nowIso = toIso(this.nowMs());

    return this.repository.runInTransaction(async (store) => {
      const existingRetailer = await store.getRetailerByRoom(roomNumber);
      const existingRequest =
        await store.getRetailerVerificationRequestByRoom(roomNumber);
      const existingConsumer = await store.getConsumerByRoom(roomNumber);

      if (
        existingRetailer ||
        (existingRequest && existingRequest.status !== 'declined') ||
        (existingConsumer && !phonesMatch(existingConsumer.phone_number, phoneNumber))
      ) {
        throw new EngineError('INVALID_INPUT', ROOM_ID_ALREADY_EXISTS_MESSAGE);
      }

      const existingPhoneRetailer = await store.getRetailerByPhone(phoneNumber);
      if (existingPhoneRetailer) {
        throw new EngineError(
          'INVALID_INPUT',
          `A retailer account already exists for mobile number ${phoneNumber} (Room ${existingPhoneRetailer.room_number}).`
        );
      }

      const existingPhoneRequest =
        await store.getRetailerVerificationRequestByPhone(phoneNumber);
      if (existingPhoneRequest && existingPhoneRequest.status === 'pending') {
        throw new EngineError(
          'INVALID_INPUT',
          `A pending verification request already exists for mobile number ${phoneNumber} (Room ${existingPhoneRequest.room_number}).`
        );
      }

      const request: RetailerVerificationRequest = {
        id: generateId('rreq'),
        room_number: roomNumber,
        seller_name: sellerName || undefined,
        phone_number: phoneNumber,
        reason,
        status: 'pending',
        created_at: nowIso,
        reviewed_at: null,
      };
      return store.upsertRetailerVerificationRequest(request);
    });
  }

  async getRetailerRequestStatus(rawRoomNumber: string): Promise<{
    status: 'none' | 'pending' | 'approved' | 'declined';
    room_number: string;
    pin_setup_required: boolean;
  }> {
    const roomNumber = normalizeRoomNumber(rawRoomNumber);
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (retailer) {
        return {
          status: 'approved',
          room_number: retailer.room_number,
          pin_setup_required: Boolean(retailer.pin_setup_required),
        };
      }
      const req = await store.getRetailerVerificationRequestByRoom(roomNumber);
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
    });
  }

  async approveRetailerVerificationRequest(requestId: string): Promise<{
    request: RetailerVerificationRequest;
    retailer: PublicRetailerView;
  }> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      const req = await store.getRetailerVerificationRequestById(requestId);
      if (!req || req.status !== 'pending') {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          'Pending retailer verification request not found.'
        );
      }

      const existingRetailer = await store.getRetailerByRoom(req.room_number);
      const existingConsumer = await store.getConsumerByRoom(req.room_number);
      if (
        existingRetailer ||
        (existingConsumer &&
          !phonesMatch(existingConsumer.phone_number, req.phone_number))
      ) {
        throw new EngineError('INVALID_INPUT', ROOM_ID_ALREADY_EXISTS_MESSAGE);
      }

      const existingPhoneRetailer = await store.getRetailerByPhone(
        req.phone_number
      );
      if (existingPhoneRetailer) {
        throw new EngineError(
          'INVALID_INPUT',
          `Mobile number ${req.phone_number} is already registered to Room ${existingPhoneRetailer.room_number}.`
        );
      }

      const retailer: Retailer = {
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
      };
      const saved = await store.upsertRetailer(retailer);

      const products = await store.listProducts();
      for (const product of products) {
        if (product.is_active && !product.is_removed && !product.created_by_room) {
          await store.setStockItem(req.room_number, product.id, 0);
        }
      }

      const approvedReq = await store.upsertRetailerVerificationRequest({
        ...req,
        status: 'approved',
        reviewed_at: nowIso,
      });

      return {
        request: approvedReq,
        retailer: toPublicRetailerView(saved, nowMs),
      };
    });
  }

  async declineRetailerVerificationRequest(requestId: string): Promise<{
    removed_id: string;
    room_number: string;
  }> {
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const req = await store.getRetailerVerificationRequestById(requestId);
      if (!req) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          'Retailer verification request not found.'
        );
      }
      if (req.status === 'approved') {
        throw new EngineError(
          'INVALID_INPUT',
          'Approved retailer request cannot be rejected.'
        );
      }
      await store.upsertRetailerVerificationRequest({
        ...req,
        status: 'declined',
        reviewed_at: nowIso,
      });
      return {
        removed_id: req.id,
        room_number: req.room_number,
      };
    });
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

    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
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

      await store.setRetailerCredential({
        room_number: retailer.room_number,
        pin_hash: hashPin(pin),
        pin_encrypted: encryptAdminPinPreview(pin),
      });

      const updated = await store.upsertRetailer({
        ...retailer,
        upi_id: upiId,
        pin_setup_required: false,
        last_seen: nowIso,
        last_login_at: nowIso,
      });
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async heartbeatRetailer(roomNumber: string): Promise<PublicRetailerView> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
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
      return toPublicRetailerView(updated, nowMs);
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

    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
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
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async updateRetailerStock(
    roomNumber: string,
    productId: string,
    quantity: number,
    patch?: { price_inr?: number | null; image_url?: string | null }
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
      if (!product || product.is_removed) {
        throw new EngineError(
          'PRODUCT_NOT_FOUND',
          `Product '${productId}' not found.`
        );
      }
      if (
        patch?.price_inr !== undefined &&
        patch.price_inr !== null &&
        (!Number.isFinite(patch.price_inr) || patch.price_inr <= 0)
      ) {
        throw new EngineError(
          'INVALID_INPUT',
          'Price must be a positive integer.'
        );
      }
      const cleanPatch = {
        price_inr:
          patch?.price_inr !== undefined && patch.price_inr !== null
            ? Math.round(patch.price_inr)
            : patch?.price_inr,
        image_url:
          patch?.image_url !== undefined
            ? patch.image_url?.trim() || null
            : undefined,
      };
      return store.setStockItem(roomNumber, productId, quantity, cleanPatch);
    });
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
      throw new EngineError(
        'INVALID_INPUT',
        'Price must be a positive number.'
      );
    }
    const qty = Math.max(0, Math.floor(input.quantity ?? 1));
    const roundedPrice = Math.round(input.price_inr);
    const baseSlug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const productId = `${baseSlug || 'item'}-${roomNumber.toLowerCase()}-${Date.now().toString(36)}`;

    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      const product: Product = {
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
      };
      const savedProduct = await store.upsertProduct(product);
      const stock = await store.setStockItem(roomNumber, savedProduct.id, qty, {
        price_inr: roundedPrice,
        image_url: input.image_url?.trim() || null,
      });
      return { product: savedProduct, stock };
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
    spin_settings: SpinRewardSettings;
    spin_claims: SpinRewardClaim[];
  }> {
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);
      const consumer = await this.ensureConsumerDevice(store, deviceId);
      const [orders, rewardClaims, retailers, spinSettings, spinClaims] =
        await Promise.all([
          store.listOrders({ device_id: consumer.device_id }),
          store.listRewardClaims({ device_id: consumer.device_id }),
          store.listRetailers(),
          store.getSpinRewardSettings(),
          store.listSpinRewardClaims(consumer.device_id),
        ]);
      const retailerMap = new Map(retailers.map((r) => [r.room_number, r]));

      const views: BuyerOrderView[] = [];
      for (const order of orders.slice(0, 10)) {
        const [items, secret] = await Promise.all([
          store.getOrderItems(order.id),
          store.getOrderSecret(order.id),
        ]);
        const retailer = retailerMap.get(order.retailer_room);
        const isPending = isPendingOrderStatus(order.status);
        views.push({
          order,
          items,
          secret_letter: isPending ? null : (secret?.letter ?? 'A'),
          retailer_name: isPending ? '' : (retailer?.seller_name ?? 'Seller'),
          retailer_upi_id: isPending ? '' : (retailer?.upi_id ?? ''),
          retailer_phone: isPending ? null : (retailer?.phone_number ?? null),
        });
      }

      const activeOrder =
        views.find((v) => isOpenStatus(v.order.status)) ?? null;

      return {
        consumer,
        active_order: activeOrder,
        recent_orders: views,
        reward_claims: rewardClaims,
        spin_settings: spinSettings,
        spin_claims: spinClaims,
      };
    });
  }

  async getSellerDashboardData(roomNumber: string): Promise<{
    retailer: PublicRetailerView;
    products: SellerProductView[];
    active_order: SellerOrderView | null;
    active_orders: SellerOrderView[];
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

      const stockMap = new Map(stock.map((s) => [s.product_id, s]));
      const productRows: SellerProductView[] = products
        .filter(
          (p) =>
            !p.is_removed &&
            (!p.created_by_room || p.created_by_room === roomNumber)
        )
        .map((p) => {
          const entry = stockMap.get(p.id);
          return {
            ...p,
            quantity: entry?.quantity ?? 0,
            price_inr: entry?.price_inr ?? null,
            effective_price_inr: entry?.price_inr ?? p.uniform_price_inr,
            effective_image_url: entry?.image_url?.trim() || p.image_url,
          };
        });

      const hydrateOrder = async (order: Order): Promise<SellerOrderView> => {
        const items = await store.getOrderItems(order.id);
        return {
          order,
          items,
          keypad_locked:
            order.is_flagged ||
            order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
        };
      };

      const openOrdersRaw = orders
        .filter((o) => isOpenStatus(o.status))
        .sort(
          (a, b) =>
            new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
        );
      const activeOrders: SellerOrderView[] = [];
      for (const order of openOrdersRaw) {
        activeOrders.push(await hydrateOrder(order));
      }

      const activeById = new Map(activeOrders.map((v) => [v.order.id, v]));
      const sellerOrders: SellerOrderView[] = [];
      for (const order of orders.slice(0, 15)) {
        const cached = activeById.get(order.id);
        sellerOrders.push(cached ?? (await hydrateOrder(order)));
      }

      const activeOrder = activeOrders[0] ?? null;

      return {
        retailer: toPublicRetailerView(touchedRetailer, nowMs),
        products: productRows,
        active_order: activeOrder,
        active_orders: activeOrders,
        recent_orders: sellerOrders,
        reward_claims: rewardClaims,
      };
    });
  }

  async listSmsSenderNumbers(): Promise<SmsSenderNumber[]> {
    return this.repository.runInTransaction((store) =>
      store.listSmsSenderNumbers()
    );
  }

  async getActiveSmsSenderNumber(): Promise<SmsSenderNumber | null> {
    return this.repository.runInTransaction(async (store) => {
      const all = await store.listSmsSenderNumbers();
      return all.find((s) => s.is_active) ?? all[0] ?? null;
    });
  }

  async addSmsSenderNumber(input: {
    phone_number: string;
    label?: string;
    set_active?: boolean;
  }): Promise<SmsSenderNumber[]> {
    const phoneNumber = normalizePhoneNumber(input.phone_number);
    const label = input.label?.trim() || 'Admin Sender';
    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const existingList = await store.listSmsSenderNumbers();
      const shouldActivate =
        Boolean(input.set_active) || existingList.length === 0;
      await store.upsertSmsSenderNumber({
        phone_number: phoneNumber,
        label,
        is_active: shouldActivate,
        created_at: nowIso,
      });
      return store.listSmsSenderNumbers();
    });
  }

  async setActiveSmsSenderNumber(
    phoneNumberRaw: string
  ): Promise<SmsSenderNumber[]> {
    const phoneNumber = normalizePhoneNumber(phoneNumberRaw);
    return this.repository.runInTransaction((store) =>
      store.setActiveSmsSenderNumber(phoneNumber)
    );
  }

  async removeSmsSenderNumber(
    phoneNumberRaw: string
  ): Promise<SmsSenderNumber[]> {
    const phoneNumber = normalizePhoneNumber(phoneNumberRaw);
    return this.repository.runInTransaction((store) =>
      store.deleteSmsSenderNumber(phoneNumber)
    );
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
    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      await this.expireStaleOrdersInternal(store, nowMs);

      const [
        retailers,
        credentials,
        consumers,
        orders,
        refusalLogs,
        products,
        rewardClaims,
        smsSenderNumbers,
        spinSettings,
        spinClaims,
        retailerRequests,
      ] = await Promise.all([
        store.listRetailers(),
        store.listRetailerCredentials(),
        store.listConsumerDevices(),
        store.listOrders(),
        store.listSellerRefusalLogs(),
        store.listProducts(),
        store.listRewardClaims(),
        store.listSmsSenderNumbers(),
        store.getSpinRewardSettings(),
        store.listSpinRewardClaims(),
        store.listRetailerVerificationRequests(),
      ]);

      const pinByRoom = new Map<string, string | null>();
      for (const cred of credentials) {
        pinByRoom.set(
          cred.room_number,
          decryptAdminPinPreview(cred.pin_encrypted)
        );
      }

      const sortedRequests = [...retailerRequests].sort((a, b) => {
        if (a.status === 'pending' && b.status !== 'pending') return -1;
        if (a.status !== 'pending' && b.status === 'pending') return 1;
        return (
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      });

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
            ...toPublicRetailerView(r, nowMs),
            refusals_last_24h: count,
            is_flagged_high_refusals: count >= SELLER_REFUSAL_FLAG_THRESHOLD,
            pin_used: r.pin_setup_required
              ? null
              : (pinByRoom.get(r.room_number) ?? null),
          };
        });

      const orderViews: SellerOrderView[] = [];
      for (const order of orders.slice(0, 30)) {
        const items = await store.getOrderItems(order.id);
        orderViews.push({
          order,
          items,
          keypad_locked:
            order.is_flagged || order.wrong_attempts >= MAX_WRONG_SECRET_ATTEMPTS,
        });
      }

      const sortedConsumers = [...consumers].sort((a, b) =>
        (a.phone_number ?? a.device_id).localeCompare(
          b.phone_number ?? b.device_id
        )
      );

      return {
        retailers: adminRetailers,
        retailer_requests: sortedRequests,
        consumers: sortedConsumers,
        account_directory: buildAdminAccountDirectory({
          retailers: adminRetailers,
          consumers: sortedConsumers,
          orders,
          retailerRequests: sortedRequests,
          nowMs,
        }),
        flagged_orders: orderViews.filter((v) => v.order.is_flagged),
        recent_orders: orderViews,
        refusal_logs: refusalLogs,
        products: products.filter((p) => !p.is_removed),
        reward_claims: rewardClaims,
        sms_sender_numbers: smsSenderNumbers,
        spin_settings: spinSettings,
        spin_claims: spinClaims,
      };
    });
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

    const nowMs = this.nowMs();
    return this.repository.runInTransaction(async (store) => {
      const retailer = await store.getRetailerByRoom(roomNumber);
      if (!retailer) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${roomNumber} not found.`
        );
      }
      if (patch.is_open === true && retailer.is_blocked) {
        throw new EngineError(
          'INVALID_INPUT',
          'Unblock the retailer before opening their store.'
        );
      }
      const updated = await store.upsertRetailer({
        ...retailer,
        seller_name: patch.seller_name?.trim() || retailer.seller_name,
        upi_id:
          patch.upi_id !== undefined ? patch.upi_id.trim() : retailer.upi_id,
        is_open: patch.is_open ?? retailer.is_open,
        offers_delivery: patch.offers_delivery ?? retailer.offers_delivery,
      });
      return toPublicRetailerView(updated, nowMs);
    });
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

      let activeRoom = targetId;
      const requestedNewRoom =
        input.new_room_number !== undefined && input.new_room_number.trim()
          ? normalizeRoomNumber(input.new_room_number)
          : null;

      const existingPre = await this.repository.runInTransaction((store) =>
        store.getRetailerByRoom(activeRoom)
      );
      if (!existingPre) {
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Retailer room ${activeRoom} not found.`
        );
      }
      activeRoom = existingPre.room_number;

      if (requestedNewRoom && requestedNewRoom !== activeRoom) {
        const reassigned = await this.adminReassignRoom({
          target_type: 'retailer',
          target_id: activeRoom,
          new_room_number: requestedNewRoom,
          release_conflicting_consumer: input.release_conflicting_consumer,
        });
        activeRoom = reassigned.new_room_number;
      }

      const nowMs = this.nowMs();
      const nowIso = toIso(nowMs);
      return this.repository.runInTransaction(async (store) => {
        const retailer = await store.getRetailerByRoom(activeRoom);
        if (!retailer) {
          throw new EngineError(
            'RETAILER_NOT_FOUND',
            `Retailer room ${activeRoom} not found.`
          );
        }

        if (normalizedPhone) {
          const existingPhoneOwner = await store.getRetailerByPhone(normalizedPhone);
          if (
            existingPhoneOwner &&
            existingPhoneOwner.room_number !== retailer.room_number
          ) {
            throw new EngineError(
              'INVALID_INPUT',
              `Phone number ${normalizedPhone} is already registered to Room ${existingPhoneOwner.room_number}.`
            );
          }
        }

        const nextCredit =
          input.credit_balance_inr !== undefined
            ? Math.round(input.credit_balance_inr)
            : retailer.credit_balance_inr;
        const nextDues =
          input.unpaid_dues_inr !== undefined
            ? Math.round(input.unpaid_dues_inr)
            : retailer.unpaid_dues_inr;
        const nextPhone =
          normalizedPhone !== undefined
            ? normalizedPhone
            : retailer.phone_number ?? null;

        let nextPinSetupRequired = Boolean(retailer.pin_setup_required);
        if (cleanPin && /^\d{4}$/.test(cleanPin)) {
          await store.setRetailerCredential({
            room_number: retailer.room_number,
            pin_hash: hashPin(cleanPin),
            pin_encrypted: encryptAdminPinPreview(cleanPin),
          });
          nextPinSetupRequired = false;
        }

        const updated = await store.upsertRetailer({
          ...retailer,
          phone_number: nextPhone,
          phone_verified_at:
            normalizedPhone === undefined
              ? retailer.phone_verified_at ?? null
              : nextPhone
                ? retailer.phone_verified_at ?? nowIso
                : null,
          credit_balance_inr: nextCredit,
          unpaid_dues_inr: nextDues,
          billing_cycle_started_at:
            nextDues === 0 && retailer.unpaid_dues_inr > 0
              ? nowIso
              : retailer.billing_cycle_started_at,
          pin_setup_required: nextPinSetupRequired,
        });

        const cred = await store.getRetailerCredential(updated.room_number);
        const refusalLogs = await store.listSellerRefusalLogs();
        const count24h = refusalLogs.filter(
          (l) =>
            l.retailer_room === updated.room_number &&
            nowMs - toMs(l.created_at) <= SELLER_REFUSAL_FLAG_WINDOW_MS
        ).length;

        return {
          target_type: 'retailer',
          retailer: {
            ...toPublicRetailerView(updated, nowMs),
            refusals_last_24h: count24h,
            is_flagged_high_refusals:
              count24h >= SELLER_REFUSAL_FLAG_THRESHOLD,
            pin_used: updated.pin_setup_required
              ? null
              : decryptAdminPinPreview(cred?.pin_encrypted),
          },
        };
      });
    }

    const consumerPre = await this.repository.runInTransaction((store) =>
      store.getConsumerDevice(targetId)
    );
    if (!consumerPre) {
      throw new EngineError('INVALID_INPUT', `Consumer '${targetId}' not found.`);
    }

    if (input.new_room_number !== undefined) {
      const trimmedRoom = input.new_room_number.trim();
      if (!trimmedRoom && consumerPre.room_number) {
        await this.adminReleaseConsumerRoom(targetId);
      } else if (trimmedRoom) {
        const nextNormRoom = normalizeRoomNumber(trimmedRoom);
        if (nextNormRoom !== consumerPre.room_number) {
          await this.adminReassignRoom({
            target_type: 'consumer',
            target_id: targetId,
            new_room_number: nextNormRoom,
            release_conflicting_consumer: input.release_conflicting_consumer,
          });
        }
      }
    }

    const nowIso = toIso(this.nowMs());
    return this.repository.runInTransaction(async (store) => {
      const consumer = await store.getConsumerDevice(targetId);
      if (!consumer) {
        throw new EngineError(
          'INVALID_INPUT',
          `Consumer '${targetId}' not found.`
        );
      }
      if (normalizedPhone) {
        const existingPhoneConsumer = await store.getConsumerByPhone(normalizedPhone);
        if (
          existingPhoneConsumer &&
          existingPhoneConsumer.device_id !== consumer.device_id
        ) {
          throw new EngineError(
            'INVALID_INPUT',
            `Phone number ${normalizedPhone} is already linked to another buyer device.`
          );
        }
      }
      const nextPhone =
        normalizedPhone !== undefined
          ? normalizedPhone
          : consumer.phone_number ?? null;
      const updated = await store.upsertConsumerDevice({
        ...consumer,
        phone_number: nextPhone,
        phone_verified_at:
          normalizedPhone === undefined
            ? consumer.phone_verified_at ?? null
            : nextPhone
              ? consumer.phone_verified_at ?? nowIso
              : null,
      });
      return {
        target_type: 'consumer',
        consumer: updated,
      };
    });
  }

  async settleRetailerDues(
    roomNumber: string,
    amountInr?: number
  ): Promise<PublicRetailerView> {
    const nowMs = this.nowMs();
    const nowIso = toIso(nowMs);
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
      const nextDues = retailer.unpaid_dues_inr - duesReduction;

      const updated = await store.upsertRetailer({
        ...retailer,
        unpaid_dues_inr: nextDues,
        credit_balance_inr: retailer.credit_balance_inr + surplus,
        billing_cycle_started_at:
          nextDues === 0 ? nowIso : retailer.billing_cycle_started_at,
      });
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async setRetailerClosedUntil(
    roomNumber: string,
    closedUntil: Timestamp | null
  ): Promise<PublicRetailerView> {
    const nowMs = this.nowMs();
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
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async setRetailerBlocked(
    roomNumber: string,
    blocked: boolean,
    reason?: string | null
  ): Promise<PublicRetailerView> {
    const nowMs = this.nowMs();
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
        is_blocked: blocked,
        blocked_reason: blocked ? reason?.trim() || 'Blocked by Admin' : null,
        is_open: blocked ? false : retailer.is_open,
      });
      return toPublicRetailerView(updated, nowMs);
    });
  }

  async setConsumerBlocked(
    deviceId: string,
    blocked: boolean,
    reason?: string | null
  ): Promise<ConsumerDevice> {
    return this.repository.runInTransaction(async (store) => {
      const consumer = await store.getConsumerDevice(deviceId.trim());
      if (!consumer) {
        throw new EngineError('INVALID_INPUT', `Buyer '${deviceId}' not found.`);
      }
      return store.upsertConsumerDevice({
        ...consumer,
        is_blocked: blocked,
        blocked_reason: blocked ? reason?.trim() || 'Blocked by Admin' : null,
        frozen_until: blocked ? consumer.frozen_until : null,
      });
    });
  }

  async adminReleaseConsumerRoom(deviceId: string): Promise<ConsumerDevice> {
    const cleanId = deviceId.trim();
    if (!cleanId) {
      throw new EngineError('INVALID_INPUT', 'device_id is required.');
    }
    return this.repository.runInTransaction(async (store) => {
      const consumer = await store.getConsumerDevice(cleanId);
      if (!consumer) {
        throw new EngineError('INVALID_INPUT', `Buyer '${cleanId}' not found.`);
      }
      return store.upsertConsumerDevice({
        ...consumer,
        room_number: null,
      });
    });
  }

  async adminReassignRoom(
    input: AdminReassignRoomInput
  ): Promise<AdminReassignRoomResult> {
    const targetId = input.target_id.trim();
    if (!targetId) {
      throw new EngineError('INVALID_INPUT', 'target_id is required.');
    }
    const newRoom = normalizeRoomNumber(input.new_room_number);
    const nowMs = this.nowMs();

    return this.repository.runInTransaction(async (store) => {
      let releasedConsumerId: string | null = null;

      if (input.target_type === 'retailer') {
        const currentRetailer = await store.getRetailerByRoom(targetId);
        if (!currentRetailer) {
          throw new EngineError(
            'RETAILER_NOT_FOUND',
            `Retailer room ${targetId} not found.`
          );
        }

        const openOrders = await store.listOrders({
          retailer_room: currentRetailer.room_number,
          statuses: ['pending_confirmation', 'pending_acceptance', 'active'],
        });
        if (openOrders.length > 0) {
          throw new EngineError(
            'ACTIVE_ORDER_EXISTS',
            `Room ${currentRetailer.room_number} has an open order. Complete or cancel it before reassigning the room.`
          );
        }

        const conflictingRetailer = await store.getRetailerByRoom(newRoom);
        if (
          conflictingRetailer &&
          conflictingRetailer.room_number !== currentRetailer.room_number
        ) {
          throw new EngineError(
            'INVALID_INPUT',
            `Room ${newRoom} is already registered to Retailer ${conflictingRetailer.seller_name}. Reassign or resolve that retailer account first.`
          );
        }

        const conflictingConsumer = await store.getConsumerByRoom(newRoom);
        if (conflictingConsumer) {
          if (input.release_conflicting_consumer) {
            await store.upsertConsumerDevice({
              ...conflictingConsumer,
              room_number: null,
            });
            releasedConsumerId = conflictingConsumer.device_id;
          } else {
            throw new EngineError(
              'INVALID_INPUT',
              `Room ${newRoom} is currently claimed by Consumer ${conflictingConsumer.phone_number || conflictingConsumer.device_id}. Release or transfer that consumer room first.`
            );
          }
        }

        const updatedRetailer = await store.reassignRetailerRoom(
          currentRetailer.room_number,
          newRoom
        );
        return {
          target_type: 'retailer',
          previous_room_number: currentRetailer.room_number,
          new_room_number: newRoom,
          released_consumer_device_id: releasedConsumerId,
          retailer: toPublicRetailerView(updatedRetailer, nowMs),
        };
      }

      const currentConsumer = await store.getConsumerDevice(targetId);
      if (!currentConsumer) {
        throw new EngineError(
          'INVALID_INPUT',
          `Consumer '${targetId}' not found.`
        );
      }

      const conflictingRetailer = await store.getRetailerByRoom(newRoom);
      if (conflictingRetailer) {
        throw new EngineError(
          'INVALID_INPUT',
          `Room ${newRoom} is already registered to Retailer ${conflictingRetailer.seller_name}. Reassign that retailer first.`
        );
      }

      const conflictingConsumer = await store.getConsumerByRoom(newRoom);
      if (
        conflictingConsumer &&
        conflictingConsumer.device_id !== currentConsumer.device_id
      ) {
        if (input.release_conflicting_consumer) {
          await store.upsertConsumerDevice({
            ...conflictingConsumer,
            room_number: null,
          });
          releasedConsumerId = conflictingConsumer.device_id;
        } else {
          throw new EngineError(
            'INVALID_INPUT',
            `Room ${newRoom} is already claimed by Consumer ${conflictingConsumer.phone_number || conflictingConsumer.device_id}. Check "Release conflicting consumer room" or release it first.`
          );
        }
      }

      const updatedConsumer = await store.upsertConsumerDevice({
        ...currentConsumer,
        room_number: newRoom,
      });

      return {
        target_type: 'consumer',
        previous_room_number: currentConsumer.room_number ?? null,
        new_room_number: newRoom,
        released_consumer_device_id: releasedConsumerId,
        consumer: updatedConsumer,
      };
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
    created_by_room?: string | null;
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
    const productId = (input.id?.trim() || `${baseSlug || 'item'}-${Date.now().toString(36)}`);

    return this.repository.runInTransaction(async (store) => {
      const product: Product = {
        id: productId,
        name: cleanName,
        category: input.category,
        uniform_price_inr: Math.round(input.uniform_price_inr),
        image_url: input.image_url?.trim() || '',
        icon_key: input.icon_key?.trim() || input.category,
        is_active: input.is_active ?? true,
        needs_admin_audit: false,
        created_by_room: input.created_by_room ?? null,
        is_removed: false,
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
      category?: ProductCategory;
      name?: string;
      image_url?: string;
      is_removed?: boolean;
    }
  ): Promise<Product> {
    return this.repository.runInTransaction(async (store) => {
      const existing = await store.getProductById(productId);
      if (!existing) {
        throw new EngineError('PRODUCT_NOT_FOUND', 'Product not found.');
      }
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
        throw new EngineError(
          'INVALID_INPUT',
          'Product name cannot be empty.'
        );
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
        is_removed: patch.is_removed ?? existing.is_removed ?? false,
        category: patch.category ?? existing.category,
        uniform_price_inr:
          patch.uniform_price_inr !== undefined
            ? Math.round(patch.uniform_price_inr)
            : existing.uniform_price_inr,
        name: patch.name?.trim() || existing.name,
        image_url: patch.image_url !== undefined ? patch.image_url.trim() : existing.image_url,
      });
    });
  }

  async removeProductByAdmin(productId: string): Promise<Product> {
    return this.repository.runInTransaction(async (store) => {
      const existing = await store.getProductById(productId);
      if (!existing) {
        throw new EngineError('PRODUCT_NOT_FOUND', 'Product not found.');
      }
      const orders = await store.listOrders();
      let hasHistoricalOrder = false;
      for (const order of orders) {
        const items = await store.getOrderItems(order.id);
        if (items.some((i) => i.product_id === productId)) {
          hasHistoricalOrder = true;
          break;
        }
      }
      if (hasHistoricalOrder) {
        return store.upsertProduct({
          ...existing,
          is_active: false,
          is_removed: true,
        });
      }
      await store.deleteProduct(productId);
      return {
        ...existing,
        is_active: false,
        is_removed: true,
      };
    });
  }
}
