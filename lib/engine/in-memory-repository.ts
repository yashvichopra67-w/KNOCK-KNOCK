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
  Product,
  Retailer,
  RetailerCredential,
  RetailerStock,
  RewardClaim,
  SellerRefusalLog,
} from './types';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function stockKey(roomNumber: string, productId: string): string {
  return `${roomNumber}::${productId}`;
}

export interface InMemoryInitialData {
  products?: Product[];
  retailers?: Retailer[];
  credentials?: RetailerCredential[];
  stock?: RetailerStock[];
  consumerDevices?: ConsumerDevice[];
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
  private orders = new Map<string, Order>();
  private orderItems = new Map<string, OrderItem[]>();
  private orderSecrets = new Map<string, OrderSecret>();
  private sellerRefusalLogs: SellerRefusalLog[] = [];
  private rewardClaims = new Map<string, RewardClaim>();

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

  async listRetailers(): Promise<Retailer[]> {
    return Array.from(this.retailers.values()).map(clone);
  }

  async getRetailerByRoom(roomNumber: string): Promise<Retailer | null> {
    const found = this.retailers.get(roomNumber);
    return found ? clone(found) : null;
  }

  async upsertRetailer(retailer: Retailer): Promise<Retailer> {
    const saved = clone(retailer);
    this.retailers.set(saved.room_number, saved);
    return clone(saved);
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

  async setStockItem(
    roomNumber: string,
    productId: string,
    quantity: number
  ): Promise<RetailerStock> {
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new EngineError(
        'INVALID_INPUT',
        'Stock quantity must be a non-negative integer.'
      );
    }
    const row: RetailerStock = {
      retailer_room: roomNumber,
      product_id: productId,
      quantity,
    };
    this.stock.set(stockKey(roomNumber, productId), row);
    return clone(row);
  }

  async adjustStockItems(
    roomNumber: string,
    deltas: Array<{ product_id: string; delta: number }>
  ): Promise<void> {
    // Validate all deltas first so the adjustment is all-or-nothing.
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
      this.stock.set(stockKey(roomNumber, product_id), {
        retailer_room: roomNumber,
        product_id,
        quantity,
      });
    }
  }

  async getConsumerDevice(deviceId: string): Promise<ConsumerDevice | null> {
    const found = this.consumerDevices.get(deviceId);
    return found ? clone(found) : null;
  }

  async upsertConsumerDevice(
    device: ConsumerDevice
  ): Promise<ConsumerDevice> {
    const saved = clone(device);
    this.consumerDevices.set(saved.device_id, saved);
    return clone(saved);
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
    if (order.status === 'active') {
      for (const existing of this.orders.values()) {
        if (existing.status !== 'active') continue;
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
}
