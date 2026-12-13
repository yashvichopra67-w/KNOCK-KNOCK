import type {
  ConsumerDevice,
  Order,
  OrderItem,
  OrderSecret,
  OrderStatus,
  PhoneOtpChallenge,
  Product,
  Retailer,
  RetailerCredential,
  RetailerRequestStatus,
  RetailerStock,
  RetailerVerificationRequest,
  RewardClaim,
  RewardClaimStatus,
  SellerRefusalLog,
  SmsSenderNumber,
  SpinRewardClaim,
  SpinRewardSettings,
} from './types';

export interface OrderFilter {
  status?: OrderStatus;
  statuses?: OrderStatus[];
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
  deleteProduct(productId: string): Promise<void>;

  // Retailers
  listRetailers(): Promise<Retailer[]>;
  getRetailerByRoom(roomNumber: string): Promise<Retailer | null>;
  getRetailerByPhone(phoneNumber: string): Promise<Retailer | null>;
  upsertRetailer(retailer: Retailer): Promise<Retailer>;
  touchRetailerLastLogin?(roomNumber: string, nowIso: string): Promise<void>;
  reassignRetailerRoom(oldRoom: string, newRoom: string): Promise<Retailer>;

  // Retailer credentials (server-only, never exposed to client queries)
  listRetailerCredentials(): Promise<RetailerCredential[]>;
  getRetailerCredential(roomNumber: string): Promise<RetailerCredential | null>;
  setRetailerCredential(credential: RetailerCredential): Promise<void>;

  // Retailer verification requests (Admin pop-up approval queue)
  listRetailerVerificationRequests(
    status?: RetailerRequestStatus
  ): Promise<RetailerVerificationRequest[]>;
  getRetailerVerificationRequestById(
    id: string
  ): Promise<RetailerVerificationRequest | null>;
  getRetailerVerificationRequestByRoom(
    roomNumber: string
  ): Promise<RetailerVerificationRequest | null>;
  getRetailerVerificationRequestByPhone(
    phoneNumber: string
  ): Promise<RetailerVerificationRequest | null>;
  upsertRetailerVerificationRequest(
    request: RetailerVerificationRequest
  ): Promise<RetailerVerificationRequest>;
  deleteRetailerVerificationRequest(id: string): Promise<void>;

  // Retailer stock & per-retailer listing overrides
  listAllStock(): Promise<RetailerStock[]>;
  getRetailerStock(roomNumber: string): Promise<RetailerStock[]>;
  getStockItem(roomNumber: string, productId: string): Promise<number>;
  getStockEntry(roomNumber: string, productId: string): Promise<RetailerStock | null>;
  setStockItem(
    roomNumber: string,
    productId: string,
    quantity: number,
    patch?: { price_inr?: number | null; image_url?: string | null }
  ): Promise<RetailerStock>;
  adjustStockItems(
    roomNumber: string,
    deltas: Array<{ product_id: string; delta: number }>
  ): Promise<void>;

  // Consumer devices
  listConsumerDevices(): Promise<ConsumerDevice[]>;
  getConsumerDevice(deviceId: string): Promise<ConsumerDevice | null>;
  getConsumerByPhone(phoneNumber: string): Promise<ConsumerDevice | null>;
  getConsumerByRoom(roomNumber: string): Promise<ConsumerDevice | null>;
  upsertConsumerDevice(device: ConsumerDevice): Promise<ConsumerDevice>;

  // Phone OTP challenges (server-only)
  createOtpChallenge(challenge: PhoneOtpChallenge): Promise<PhoneOtpChallenge>;
  getOtpChallenge(challengeId: string): Promise<PhoneOtpChallenge | null>;
  getLatestOtpChallenge(
    role: 'buyer' | 'retailer',
    phoneNumber: string
  ): Promise<PhoneOtpChallenge | null>;
  updateOtpChallenge(challenge: PhoneOtpChallenge): Promise<PhoneOtpChallenge>;

  // Admin-managed SMS sender numbers
  listSmsSenderNumbers(): Promise<SmsSenderNumber[]>;
  upsertSmsSenderNumber(sender: SmsSenderNumber): Promise<SmsSenderNumber>;
  setActiveSmsSenderNumber(phoneNumber: string): Promise<SmsSenderNumber[]>;
  deleteSmsSenderNumber(phoneNumber: string): Promise<SmsSenderNumber[]>;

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

  // Spin wheel streak settings & claims
  getSpinRewardSettings(): Promise<SpinRewardSettings>;
  upsertSpinRewardSettings(
    settings: SpinRewardSettings
  ): Promise<SpinRewardSettings>;
  createSpinRewardClaim(claim: SpinRewardClaim): Promise<void>;
  getSpinRewardClaimById(claimId: string): Promise<SpinRewardClaim | null>;
  listSpinRewardClaims(deviceId?: string): Promise<SpinRewardClaim[]>;
  updateSpinRewardClaim(claim: SpinRewardClaim): Promise<void>;
}

export interface EngineRepository extends EngineStore {
  /**
   * Executes a multi-step domain operation atomically.
   * InMemoryRepository serializes execution with an async mutex.
   */
  runInTransaction<T>(work: (store: EngineStore) => Promise<T>): Promise<T>;
}
