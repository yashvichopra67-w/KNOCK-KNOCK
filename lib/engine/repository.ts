import type {
  ConsumerDevice,
  Order,
  OrderItem,
  OrderSecret,
  OrderStatus,
  Product,
  Retailer,
  RetailerCredential,
  RetailerStock,
  RewardClaim,
  RewardClaimStatus,
  SellerRefusalLog,
} from './types';

export interface OrderFilter {
  status?: OrderStatus;
  device_id?: string;
  retailer_room?: string;
  is_flagged?: boolean;
}

export interface RewardClaimFilter {
  device_id?: string;
  assigned_retailer_room?: string;
  status?: RewardClaimStatus;
}

export interface EngineStore {
  // Products
  listProducts(): Promise<Product[]>;
  getProductById(productId: string): Promise<Product | null>;
  upsertProduct(product: Product): Promise<Product>;

  // Retailers
  listRetailers(): Promise<Retailer[]>;
  getRetailerByRoom(roomNumber: string): Promise<Retailer | null>;
  upsertRetailer(retailer: Retailer): Promise<Retailer>;

  // Retailer credentials (server-only, never exposed to client queries)
  getRetailerCredential(roomNumber: string): Promise<RetailerCredential | null>;
  setRetailerCredential(credential: RetailerCredential): Promise<void>;

  // Retailer stock
  listAllStock(): Promise<RetailerStock[]>;
  getRetailerStock(roomNumber: string): Promise<RetailerStock[]>;
  getStockItem(roomNumber: string, productId: string): Promise<number>;
  setStockItem(
    roomNumber: string,
    productId: string,
    quantity: number
  ): Promise<RetailerStock>;
  adjustStockItems(
    roomNumber: string,
    deltas: Array<{ product_id: string; delta: number }>
  ): Promise<void>;

  // Consumer devices
  getConsumerDevice(deviceId: string): Promise<ConsumerDevice | null>;
  upsertConsumerDevice(device: ConsumerDevice): Promise<ConsumerDevice>;

  // Orders & order items
  getOrderById(orderId: string): Promise<Order | null>;
  listOrders(filter?: OrderFilter): Promise<Order[]>;
  createOrder(
    order: Order,
    items: OrderItem[],
    secret: OrderSecret
  ): Promise<void>;
  updateOrder(order: Order): Promise<void>;
  getOrderItems(orderId: string): Promise<OrderItem[]>;

  // Order secrets (server-only)
  getOrderSecret(orderId: string): Promise<OrderSecret | null>;

  // Seller refusal logs
  addSellerRefusalLog(log: SellerRefusalLog): Promise<void>;
  listSellerRefusalLogs(retailerRoom?: string): Promise<SellerRefusalLog[]>;

  // Reward claims
  createRewardClaim(claim: RewardClaim): Promise<void>;
  getRewardClaimById(claimId: string): Promise<RewardClaim | null>;
  listRewardClaims(filter?: RewardClaimFilter): Promise<RewardClaim[]>;
  updateRewardClaim(claim: RewardClaim): Promise<void>;
}

export interface EngineRepository extends EngineStore {
  /**
   * Executes a multi-step domain operation atomically.
   * InMemoryRepository serializes execution with an async mutex.
   * A future SupabaseRepository can execute via RPC or transactional store.
   */
  runInTransaction<T>(work: (store: EngineStore) => Promise<T>): Promise<T>;
}
