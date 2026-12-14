import { randomInt } from 'node:crypto';
import {
  DEFAULT_SPIN_REWARD_DESCRIPTION,
  DEFAULT_SPIN_REWARD_TITLE,
  DEFAULT_SPIN_WIN_PROBABILITY_PCT,
  MAX_WRONG_SECRET_ATTEMPTS,
  OTP_EXPIRY_MS,
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  ROOM_ID_ALREADY_EXISTS_MESSAGE,
  ROOM_NOT_AVAILABLE_MESSAGE,
  SELLER_REFUSAL_FLAG_THRESHOLD,
  SELLER_REFUSAL_FLAG_WINDOW_MS,
  isValidProductCategory,
  normalizeProductCategory,
} from '@/lib/engine/constants';
import {
  decryptAdminPinPreview,
  encryptAdminPinPreview,
  generateId,
  generateOtpCode,
  hashPin,
  normalizePhoneNumber,
  normalizeRetailerApplicationRoom,
  normalizeRoomNumber,
  verifyPin,
} from '@/lib/engine/crypto';
import { EngineError, type EngineErrorCode } from '@/lib/engine/errors';
import {
  buildAdminAccountDirectory,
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
  BuyerOrderView,
  ConsumerDevice,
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

  async expireStaleOrders(): Promise<Order[]> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('expire_stale_orders');
    if (error) mapRpcError(error);
    return (data as Order[]) ?? [];
  }

  async getPublicCatalogSummary(): Promise<{
    products: CatalogProductView[];
    listings: StorefrontListing[];
    online_sellers_count: number;
    eligible_sellers_count: number;
    delivery_sellers_count: number;
  }> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('get_catalog_availability');
    if (error) mapRpcError(error);
    const summary = data as {
      products: CatalogProductView[];
      listings: StorefrontListing[];
      online_sellers_count: number;
      eligible_sellers_count: number;
      delivery_sellers_count: number;
    };
    return {
      ...summary,
      products: (summary.products ?? []).map((p) => ({
        ...p,
        category: normalizeProductCategory(p.category, p.id || p.name),
      })),
      listings: (summary.listings ?? []).map((l) => ({
        ...l,
        category: normalizeProductCategory(l.category, l.product_id || l.name),
      })),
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
        retailerRow.phone_number !== phoneNumber)
    ) {
      throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
    }
    if (
      consumerRow &&
      (!phoneNumber ||
        !consumerRow.phone_number ||
        consumerRow.phone_number !== phoneNumber)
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
        if (conOwner && conOwner.phone_number !== phoneNumber) {
          throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
        }
        throw new EngineError(
          'RETAILER_NOT_FOUND',
          `Room ${roomNumber} is not registered yet. Use Create Seller Account.`
        );
      }
      if (
        existingRet.phone_number &&
        existingRet.phone_number !== phoneNumber
      ) {
        throw new EngineError('INVALID_INPUT', ROOM_NOT_AVAILABLE_MESSAGE);
      }
    } else if (role === 'buyer' && roomNumber) {
      await this.assertRoomAvailableForPhone(roomNumber, phoneNumber);
      const { data: phoneBuyer } = await supabase
        .from('consumer_devices')
        .select('room_number')
        .eq('phone_number', phoneNumber)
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

    const { data: byPhone, error: phoneErr } = await supabase
      .from('consumer_devices')
      .select('*')
      .eq('phone_number', phoneNumber)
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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

  async placeOrder(input: PlaceOrderInput): Promise<BuyerOrderView> {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.rpc('place_order', {
      p_device_id: input.device_id,
      p_items: input.items,
      p_delivery_type: input.delivery_type,
      p_consumer_room: input.consumer_room ?? null,
      p_excluded_rooms: input.excluded_rooms ?? [],
      p_rerouted_from_order_id: input.rerouted_from_order_id ?? null,
      p_target_retailer_room: input.target_retailer_room ?? null,
    });
    if (error) mapRpcError(error);
    const view = data as BuyerOrderView;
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
    if (error) mapRpcError(error);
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
    const cleanInput = roomNumber.trim().toUpperCase();
    if (!cleanInput || !pin) {
      throw new EngineError(
        'INVALID_CREDENTIALS',
        'Invalid room number or PIN.'
      );
    }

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
    phone_number: string;
    reason?: string;
  }): Promise<RetailerVerificationRequest> {
    const roomNumber = normalizeRetailerApplicationRoom(input.room_number);
    const phoneNumber = normalizePhoneNumber(input.phone_number);
    const reason = (input.reason ?? '').trim();
    const supabase = getSupabaseAdminClient();
    const requestId = generateId('rreq');

    const { data: rpcData, error: rpcError } = await supabase.rpc(
      'submit_retailer_verification_request',
      {
        p_id: requestId,
        p_room_number: roomNumber,
        p_phone_number: phoneNumber,
        p_reason: reason,
      }
    );
    if (!rpcError && rpcData) {
      return rpcData as RetailerVerificationRequest;
    }
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
      (existingConsumer && existingConsumer.phone_number !== phoneNumber)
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
      phone_number: phoneNumber,
      reason,
      status: 'pending',
      created_at: nowIso,
      reviewed_at: null,
    };

    const { data, error } = await supabase
      .from('retailer_verification_requests')
      .insert(row)
      .select('*')
      .single();
    if (error && error.message.includes('reason')) {
      const { reason: _omittedReason, ...legacyRow } = row;
      void _omittedReason;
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
    const roomNumber = rawRoomNumber.trim().replace(/\s+/g, '').toUpperCase();
    if (!roomNumber) {
      throw new EngineError('INVALID_INPUT', 'room_number is required.');
    }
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
      (existingConsumer && existingConsumer.phone_number !== req.phone_number)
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
        seller_name: `Room ${req.room_number}`,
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
    if (
      rpcError &&
      rpcError.code !== '42883' &&
      !rpcError.message.includes('Could not find the function')
    ) {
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
    const roomNumber = input.room_number.trim().replace(/\s+/g, '').toUpperCase();
    const pin = input.pin.trim();
    if (!roomNumber) {
      throw new EngineError('INVALID_INPUT', 'room_number is required.');
    }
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

    return {
      retailers: adminRetailers,
      retailer_requests: retailerRequests,
      consumers: sortedConsumers,
      account_directory: buildAdminAccountDirectory({
        retailers: adminRetailers,
        consumers: sortedConsumers,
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
