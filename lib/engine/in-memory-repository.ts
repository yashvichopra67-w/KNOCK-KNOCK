import {
  DEFAULT_ADMIN_SMS_SENDERS,
  DEFAULT_SPIN_REWARD_DESCRIPTION,
  DEFAULT_SPIN_REWARD_TITLE,
  DEFAULT_SPIN_WIN_PROBABILITY_PCT,
} from './constants';
import { EngineError } from './errors';
import type {
  EngineRepository,
  EngineStore,
  OrderFilter,
  RewardClaimFilter,
} from './repository';
import type {
  ConsumerDevice,
  Order,
  OrderItem,
  OrderSecret,
  PhoneOtpChallenge,
  Product,
  Retailer,
  RetailerCredential,
  RetailerRequestStatus,
  RetailerStock,
  RetailerVerificationRequest,
  RewardClaim,
  SellerRefusalLog,
  SmsSenderNumber,
  SpinRewardClaim,
  SpinRewardSettings,
} from './types';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function stockKey(roomNumber: string, productId: string): string {
  return `${roomNumber}::${productId}`;
}

function isOpenOrderStatus(status: Order['status']): boolean {
  return status === 'pending_acceptance' || status === 'active';
}

export interface InMemoryInitialData {
  products?: Product[];
  retailers?: Retailer[];
  credentials?: RetailerCredential[];
  stock?: RetailerStock[];
  consumerDevices?: ConsumerDevice[];
  otpChallenges?: PhoneOtpChallenge[];
  smsSenderNumbers?: SmsSenderNumber[];
  orders?: Order[];
  orderItems?: OrderItem[];
  orderSecrets?: OrderSecret[];
  sellerRefusalLogs?: SellerRefusalLog[];
  rewardClaims?: RewardClaim[];
}

export class InMemoryRepository implements EngineRepository {
  private products = new Map<string, Product>();
  private retailers = new Map<string, Retailer>();
  private credentials = new Map<string, RetailerCredential>();
  private stock = new Map<string, RetailerStock>();
  private consumerDevices = new Map<string, ConsumerDevice>();
  private otpChallenges = new Map<string, PhoneOtpChallenge>();
  private smsSenderNumbers = new Map<string, SmsSenderNumber>();
  private orders = new Map<string, Order>();
  private orderItems = new Map<string, OrderItem[]>();
  private orderSecrets = new Map<string, OrderSecret>();
  private sellerRefusalLogs: SellerRefusalLog[] = [];
  private rewardClaims = new Map<string, RewardClaim>();
  private spinRewardSettings: SpinRewardSettings = {
    reward_title: DEFAULT_SPIN_REWARD_TITLE,
    reward_description: DEFAULT_SPIN_REWARD_DESCRIPTION,
    win_probability_pct: DEFAULT_SPIN_WIN_PROBABILITY_PCT,
    updated_at: new Date().toISOString(),
  };
  private spinRewardClaims = new Map<string, SpinRewardClaim>();
  private retailerVerificationRequests = new Map<
    string,
    RetailerVerificationRequest
  >();

  private txQueue: Promise<void> = Promise.resolve();

  constructor(initial?: InMemoryInitialData) {
    if (initial?.products) {
      for (const p of initial.products) {
        this.products.set(p.id, clone(p));
      }
    }
    if (initial?.retailers) {
      for (const r of initial.retailers) {
        this.retailers.set(r.room_number, clone(r));
      }
    }
    if (initial?.credentials) {
      for (const c of initial.credentials) {
        this.credentials.set(c.room_number, clone(c));
      }
    }
    if (initial?.stock) {
      for (const s of initial.stock) {
        this.stock.set(stockKey(s.retailer_room, s.product_id), clone(s));
      }
    }
    if (initial?.consumerDevices) {
      for (const d of initial.consumerDevices) {
        this.consumerDevices.set(d.device_id, clone(d));
      }
    }
    if (initial?.otpChallenges) {
      for (const ch of initial.otpChallenges) {
        this.otpChallenges.set(ch.id, clone(ch));
      }
    }
    if (initial?.smsSenderNumbers && initial.smsSenderNumbers.length > 0) {
      for (const sender of initial.smsSenderNumbers) {
        this.smsSenderNumbers.set(sender.phone_number, clone(sender));
      }
    } else {
      const nowIso = new Date().toISOString();
      DEFAULT_ADMIN_SMS_SENDERS.forEach((entry, idx) => {
        this.smsSenderNumbers.set(entry.phone_number, {
          phone_number: entry.phone_number,
          label: entry.label,
          is_active: idx === 0,
          created_at: nowIso,
        });
      });
    }
    if (initial?.orders) {
      for (const o of initial.orders) {
        this.orders.set(o.id, clone(o));
      }
    }
    if (initial?.orderItems) {
      for (const item of initial.orderItems) {
        const list = this.orderItems.get(item.order_id) ?? [];
        list.push(clone(item));
        this.orderItems.set(item.order_id, list);
      }
    }
    if (initial?.orderSecrets) {
      for (const sec of initial.orderSecrets) {
        this.orderSecrets.set(sec.order_id, clone(sec));
      }
    }
    if (initial?.sellerRefusalLogs) {
      this.sellerRefusalLogs = initial.sellerRefusalLogs.map((l) => clone(l));
    }
    if (initial?.rewardClaims) {
      for (const claim of initial.rewardClaims) {
        this.rewardClaims.set(claim.id, clone(claim));
      }
    }
  }

  async runInTransaction<T>(
    work: (store: EngineStore) => Promise<T>
  ): Promise<T> {
    let release!: () => void;
    const prev = this.txQueue;
    this.txQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await work(this);
    } finally {
      release();
    }
  }

  async listProducts(): Promise<Product[]> {
    return Array.from(this.products.values()).map(clone);
  }

  async getProductById(productId: string): Promise<Product | null> {
    const found = this.products.get(productId);
    return found ? clone(found) : null;
  }

  async upsertProduct(product: Product): Promise<Product> {
    const saved = clone(product);
    this.products.set(saved.id, saved);
    return clone(saved);
  }

  async deleteProduct(productId: string): Promise<void> {
    this.products.delete(productId);
    for (const [key, entry] of this.stock.entries()) {
      if (entry.product_id === productId) {
        this.stock.delete(key);
      }
    }
  }

  async listRetailers(): Promise<Retailer[]> {
    return Array.from(this.retailers.values()).map(clone);
  }

  async getRetailerByRoom(roomNumber: string): Promise<Retailer | null> {
    const direct = this.retailers.get(roomNumber);
    if (direct) return clone(direct);
    const target = roomNumber.trim().toLowerCase();
    for (const r of this.retailers.values()) {
      if (r.room_number.trim().toLowerCase() === target) {
        return clone(r);
      }
    }
    return null;
  }

  async getRetailerByPhone(phoneNumber: string): Promise<Retailer | null> {
    for (const r of this.retailers.values()) {
      if (r.phone_number && r.phone_number === phoneNumber) {
        return clone(r);
      }
    }
    return null;
  }

  async upsertRetailer(retailer: Retailer): Promise<Retailer> {
    const saved = clone(retailer);
    this.retailers.set(saved.room_number, saved);
    return clone(saved);
  }

  async touchRetailerLastLogin(
    roomNumber: string,
    nowIso: string
  ): Promise<void> {
    const current = await this.getRetailerByRoom(roomNumber);
    if (!current) return;
    current.last_login_at = nowIso;
    this.retailers.set(current.room_number, current);
  }

  async reassignRetailerRoom(
    oldRoom: string,
    newRoom: string
  ): Promise<Retailer> {
    const existing = this.retailers.get(oldRoom);
    if (!existing) {
      throw new EngineError(
        'RETAILER_NOT_FOUND',
        `Retailer room ${oldRoom} not found.`
      );
    }

    const updatedRetailer: Retailer = clone({
      ...existing,
      room_number: newRoom,
    });
    if (oldRoom !== newRoom) {
      this.retailers.delete(oldRoom);
    }
    this.retailers.set(newRoom, updatedRetailer);

    const cred = this.credentials.get(oldRoom);
    if (cred) {
      if (oldRoom !== newRoom) {
        this.credentials.delete(oldRoom);
      }
      this.credentials.set(newRoom, {
        ...clone(cred),
        room_number: newRoom,
      });
    }

    if (oldRoom !== newRoom) {
      const movedStock: RetailerStock[] = [];
      for (const [key, entry] of this.stock.entries()) {
        if (entry.retailer_room === oldRoom) {
          this.stock.delete(key);
          movedStock.push({ ...clone(entry), retailer_room: newRoom });
        }
      }
      for (const entry of movedStock) {
        this.stock.set(stockKey(newRoom, entry.product_id), entry);
      }

      for (const [orderId, order] of this.orders.entries()) {
        if (order.retailer_room === oldRoom) {
          this.orders.set(orderId, { ...clone(order), retailer_room: newRoom });
        }
      }

      this.sellerRefusalLogs = this.sellerRefusalLogs.map((log) =>
        log.retailer_room === oldRoom
          ? { ...clone(log), retailer_room: newRoom }
          : log
      );

      for (const [claimId, claim] of this.rewardClaims.entries()) {
        if (claim.assigned_retailer_room === oldRoom) {
          this.rewardClaims.set(claimId, {
            ...clone(claim),
            assigned_retailer_room: newRoom,
          });
        }
      }

      for (const [productId, product] of this.products.entries()) {
        if (product.created_by_room === oldRoom) {
          this.products.set(productId, {
            ...clone(product),
            created_by_room: newRoom,
          });
        }
      }

      for (const [deviceId, consumer] of this.consumerDevices.entries()) {
        if (consumer.recent_seller_rooms.includes(oldRoom)) {
          this.consumerDevices.set(deviceId, {
            ...clone(consumer),
            recent_seller_rooms: consumer.recent_seller_rooms.map((r) =>
              r === oldRoom ? newRoom : r
            ),
          });
        }
      }
    }

    return clone(updatedRetailer);
  }

  async listRetailerCredentials(): Promise<RetailerCredential[]> {
    return Array.from(this.credentials.values()).map(clone);
  }

  async getRetailerCredential(
    roomNumber: string
  ): Promise<RetailerCredential | null> {
    const found = this.credentials.get(roomNumber);
    return found ? clone(found) : null;
  }

  async setRetailerCredential(credential: RetailerCredential): Promise<void> {
    this.credentials.set(credential.room_number, clone(credential));
  }

  async listAllStock(): Promise<RetailerStock[]> {
    return Array.from(this.stock.values()).map(clone);
  }

  async getRetailerStock(roomNumber: string): Promise<RetailerStock[]> {
    const rows: RetailerStock[] = [];
    for (const s of this.stock.values()) {
      if (s.retailer_room === roomNumber) {
        rows.push(clone(s));
      }
    }
    return rows;
  }

  async getStockItem(roomNumber: string, productId: string): Promise<number> {
    const found = this.stock.get(stockKey(roomNumber, productId));
    return found ? found.quantity : 0;
  }

  async getStockEntry(
    roomNumber: string,
    productId: string
  ): Promise<RetailerStock | null> {
    const found = this.stock.get(stockKey(roomNumber, productId));
    return found ? clone(found) : null;
  }

  async setStockItem(
    roomNumber: string,
    productId: string,
    quantity: number,
    patch?: { price_inr?: number | null; image_url?: string | null }
  ): Promise<RetailerStock> {
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new EngineError(
        'INVALID_INPUT',
        'Stock quantity must be a non-negative integer.'
      );
    }
    const existing = this.stock.get(stockKey(roomNumber, productId));
    const row: RetailerStock = {
      retailer_room: roomNumber,
      product_id: productId,
      quantity,
      price_inr:
        patch?.price_inr !== undefined
          ? patch.price_inr
          : (existing?.price_inr ?? null),
      image_url:
        patch?.image_url !== undefined
          ? patch.image_url
          : (existing?.image_url ?? null),
    };
    this.stock.set(stockKey(roomNumber, productId), row);
    return clone(row);
  }

  async adjustStockItems(
    roomNumber: string,
    deltas: Array<{ product_id: string; delta: number }>
  ): Promise<void> {
    const nextValues = new Map<string, number>();
    for (const { product_id, delta } of deltas) {
      const current =
        nextValues.get(product_id) ??
        (await this.getStockItem(roomNumber, product_id));
      const updated = current + delta;
      if (!Number.isInteger(updated) || updated < 0) {
        throw new EngineError(
          'INVALID_INPUT',
          `Insufficient stock for product ${product_id} in room ${roomNumber}.`
        );
      }
      nextValues.set(product_id, updated);
    }
    for (const [product_id, quantity] of nextValues.entries()) {
      const existing = this.stock.get(stockKey(roomNumber, product_id));
      this.stock.set(stockKey(roomNumber, product_id), {
        retailer_room: roomNumber,
        product_id,
        quantity,
        price_inr: existing?.price_inr ?? null,
        image_url: existing?.image_url ?? null,
      });
    }
  }

  async listConsumerDevices(): Promise<ConsumerDevice[]> {
    return Array.from(this.consumerDevices.values()).map(clone);
  }

  async getConsumerDevice(deviceId: string): Promise<ConsumerDevice | null> {
    const found = this.consumerDevices.get(deviceId);
    return found ? clone(found) : null;
  }

  async getConsumerByPhone(phoneNumber: string): Promise<ConsumerDevice | null> {
    for (const d of this.consumerDevices.values()) {
      if (d.phone_number && d.phone_number === phoneNumber) {
        return clone(d);
      }
    }
    return null;
  }

  async getConsumerByRoom(roomNumber: string): Promise<ConsumerDevice | null> {
    const target = roomNumber.trim().toLowerCase();
    if (!target) return null;
    for (const d of this.consumerDevices.values()) {
      if (d.room_number && d.room_number.trim().toLowerCase() === target) {
        return clone(d);
      }
    }
    return null;
  }

  async upsertConsumerDevice(
    device: ConsumerDevice
  ): Promise<ConsumerDevice> {
    const saved = clone(device);
    this.consumerDevices.set(saved.device_id, saved);
    return clone(saved);
  }

  async createOtpChallenge(
    challenge: PhoneOtpChallenge
  ): Promise<PhoneOtpChallenge> {
    const saved = clone(challenge);
    this.otpChallenges.set(saved.id, saved);
    return clone(saved);
  }

  async getOtpChallenge(
    challengeId: string
  ): Promise<PhoneOtpChallenge | null> {
    const found = this.otpChallenges.get(challengeId);
    return found ? clone(found) : null;
  }

  async getLatestOtpChallenge(
    role: 'buyer' | 'retailer',
    phoneNumber: string
  ): Promise<PhoneOtpChallenge | null> {
    let latest: PhoneOtpChallenge | null = null;
    let latestMs = -Infinity;
    for (const ch of this.otpChallenges.values()) {
      if (ch.role !== role || ch.phone_number !== phoneNumber) continue;
      const ms = new Date(ch.created_at).getTime();
      if (ms > latestMs) {
        latestMs = ms;
        latest = ch;
      }
    }
    return latest ? clone(latest) : null;
  }

  async updateOtpChallenge(
    challenge: PhoneOtpChallenge
  ): Promise<PhoneOtpChallenge> {
    const saved = clone(challenge);
    this.otpChallenges.set(saved.id, saved);
    return clone(saved);
  }

  async listSmsSenderNumbers(): Promise<SmsSenderNumber[]> {
    return Array.from(this.smsSenderNumbers.values())
      .sort((a, b) => Number(b.is_active) - Number(a.is_active) || a.created_at.localeCompare(b.created_at))
      .map(clone);
  }

  async upsertSmsSenderNumber(sender: SmsSenderNumber): Promise<SmsSenderNumber> {
    const saved = clone(sender);
    if (saved.is_active) {
      for (const existing of this.smsSenderNumbers.values()) {
        existing.is_active = false;
      }
    }
    this.smsSenderNumbers.set(saved.phone_number, saved);
    return clone(saved);
  }

  async setActiveSmsSenderNumber(
    phoneNumber: string
  ): Promise<SmsSenderNumber[]> {
    const target = this.smsSenderNumbers.get(phoneNumber);
    if (!target) {
      throw new EngineError(
        'INVALID_INPUT',
        `Sender number '${phoneNumber}' not found.`
      );
    }
    for (const existing of this.smsSenderNumbers.values()) {
      existing.is_active = existing.phone_number === phoneNumber;
    }
    return this.listSmsSenderNumbers();
  }

  async deleteSmsSenderNumber(
    phoneNumber: string
  ): Promise<SmsSenderNumber[]> {
    const target = this.smsSenderNumbers.get(phoneNumber);
    if (!target) {
      throw new EngineError(
        'INVALID_INPUT',
        `Sender number '${phoneNumber}' not found.`
      );
    }
    if (this.smsSenderNumbers.size <= 1) {
      throw new EngineError(
        'INVALID_INPUT',
        'At least one admin SMS sender number must remain configured.'
      );
    }
    const wasActive = target.is_active;
    this.smsSenderNumbers.delete(phoneNumber);
    if (wasActive) {
      const first = Array.from(this.smsSenderNumbers.values())[0];
      if (first) first.is_active = true;
    }
    return this.listSmsSenderNumbers();
  }

  async getOrderById(orderId: string): Promise<Order | null> {
    const found = this.orders.get(orderId);
    return found ? clone(found) : null;
  }

  async listOrders(filter?: OrderFilter): Promise<Order[]> {
    const all = Array.from(this.orders.values());
    return all
      .filter((o) => {
        if (filter?.status !== undefined && o.status !== filter.status) {
          return false;
        }
        if (
          filter?.statuses !== undefined &&
          !filter.statuses.includes(o.status)
        ) {
          return false;
        }
        if (filter?.device_id !== undefined && o.device_id !== filter.device_id) {
          return false;
        }
        if (
          filter?.retailer_room !== undefined &&
          o.retailer_room !== filter.retailer_room
        ) {
          return false;
        }
        if (
          filter?.is_flagged !== undefined &&
          o.is_flagged !== filter.is_flagged
        ) {
          return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
      .map(clone);
  }

  async createOrder(
    order: Order,
    items: OrderItem[],
    secret: OrderSecret
  ): Promise<void> {
    if (isOpenOrderStatus(order.status)) {
      for (const existing of this.orders.values()) {
        if (!isOpenOrderStatus(existing.status)) continue;
        if (existing.device_id === order.device_id) {
          throw new EngineError(
            'ACTIVE_ORDER_EXISTS',
            'You already have an active order in progress. Complete or cancel it before placing another.'
          );
        }
        if (existing.retailer_room === order.retailer_room) {
          throw new EngineError(
            'NO_ELIGIBLE_RETAILER',
            'That seller room just accepted another order. Please try placing your order again.'
          );
        }
      }
    }
    this.orders.set(order.id, clone(order));
    this.orderItems.set(order.id, items.map(clone));
    this.orderSecrets.set(secret.order_id, clone(secret));
  }

  async updateOrder(order: Order): Promise<void> {
    this.orders.set(order.id, clone(order));
  }

  async getOrderItems(orderId: string): Promise<OrderItem[]> {
    const found = this.orderItems.get(orderId) ?? [];
    return found.map(clone);
  }

  async getOrderSecret(orderId: string): Promise<OrderSecret | null> {
    const found = this.orderSecrets.get(orderId);
    return found ? clone(found) : null;
  }

  async addSellerRefusalLog(log: SellerRefusalLog): Promise<void> {
    this.sellerRefusalLogs.push(clone(log));
  }

  async listSellerRefusalLogs(
    retailerRoom?: string
  ): Promise<SellerRefusalLog[]> {
    const filtered = retailerRoom
      ? this.sellerRefusalLogs.filter((l) => l.retailer_room === retailerRoom)
      : this.sellerRefusalLogs;
    return filtered.map(clone);
  }

  async createRewardClaim(claim: RewardClaim): Promise<void> {
    this.rewardClaims.set(claim.id, clone(claim));
  }

  async getRewardClaimById(claimId: string): Promise<RewardClaim | null> {
    const found = this.rewardClaims.get(claimId);
    return found ? clone(found) : null;
  }

  async listRewardClaims(filter?: RewardClaimFilter): Promise<RewardClaim[]> {
    return Array.from(this.rewardClaims.values())
      .filter((c) => {
        if (filter?.device_id !== undefined && c.device_id !== filter.device_id) {
          return false;
        }
        if (
          filter?.assigned_retailer_room !== undefined &&
          c.assigned_retailer_room !== filter.assigned_retailer_room
        ) {
          return false;
        }
        if (filter?.status !== undefined && c.status !== filter.status) {
          return false;
        }
        return true;
      })
      .map(clone);
  }

  async updateRewardClaim(claim: RewardClaim): Promise<void> {
    this.rewardClaims.set(claim.id, clone(claim));
  }

  async getSpinRewardSettings(): Promise<SpinRewardSettings> {
    return clone(this.spinRewardSettings);
  }

  async upsertSpinRewardSettings(
    settings: SpinRewardSettings
  ): Promise<SpinRewardSettings> {
    this.spinRewardSettings = clone(settings);
    return clone(this.spinRewardSettings);
  }

  async createSpinRewardClaim(claim: SpinRewardClaim): Promise<void> {
    this.spinRewardClaims.set(claim.id, clone(claim));
  }

  async getSpinRewardClaimById(
    claimId: string
  ): Promise<SpinRewardClaim | null> {
    const found = this.spinRewardClaims.get(claimId);
    return found ? clone(found) : null;
  }

  async listSpinRewardClaims(deviceId?: string): Promise<SpinRewardClaim[]> {
    return Array.from(this.spinRewardClaims.values())
      .filter((c) => (deviceId !== undefined ? c.device_id === deviceId : true))
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
      .map(clone);
  }

  async updateSpinRewardClaim(claim: SpinRewardClaim): Promise<void> {
    this.spinRewardClaims.set(claim.id, clone(claim));
  }

  async listRetailerVerificationRequests(
    status?: RetailerRequestStatus
  ): Promise<RetailerVerificationRequest[]> {
    return Array.from(this.retailerVerificationRequests.values())
      .filter((r) => (status !== undefined ? r.status === status : true))
      .sort(
        (a, b) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
      .map(clone);
  }

  async getRetailerVerificationRequestById(
    id: string
  ): Promise<RetailerVerificationRequest | null> {
    const found = this.retailerVerificationRequests.get(id);
    return found ? clone(found) : null;
  }

  async getRetailerVerificationRequestByRoom(
    roomNumber: string
  ): Promise<RetailerVerificationRequest | null> {
    const target = roomNumber.trim().toLowerCase();
    const matches = Array.from(this.retailerVerificationRequests.values())
      .filter((req) => req.room_number.trim().toLowerCase() === target)
      .sort((a, b) => {
        const rank = (status: RetailerVerificationRequest['status']) =>
          status === 'pending' ? 0 : status === 'approved' ? 1 : 2;
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) return diff;
        return (
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      });
    return matches[0] ? clone(matches[0]) : null;
  }

  async getRetailerVerificationRequestByPhone(
    phoneNumber: string
  ): Promise<RetailerVerificationRequest | null> {
    const target = phoneNumber.trim();
    const matches = Array.from(this.retailerVerificationRequests.values())
      .filter((req) => req.phone_number.trim() === target)
      .sort((a, b) => {
        const rank = (status: RetailerVerificationRequest['status']) =>
          status === 'pending' ? 0 : status === 'approved' ? 1 : 2;
        const diff = rank(a.status) - rank(b.status);
        if (diff !== 0) return diff;
        return (
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
        );
      });
    return matches[0] ? clone(matches[0]) : null;
  }

  async upsertRetailerVerificationRequest(
    request: RetailerVerificationRequest
  ): Promise<RetailerVerificationRequest> {
    const saved = clone(request);
    this.retailerVerificationRequests.set(saved.id, saved);
    return clone(saved);
  }

  async deleteRetailerVerificationRequest(id: string): Promise<void> {
    this.retailerVerificationRequests.delete(id);
  }
}
