export type Timestamp = string;

export type ProductCategory = 'noodles' | 'snacks' | 'drinks' | 'stationery';

export interface Product {
  id: string;
  name: string;
  category: ProductCategory;
  uniform_price_inr: number;
  image_url: string;
  icon_key: string;
  is_active: boolean;
  needs_admin_audit: boolean;
}

export interface Retailer {
  room_number: string;
  seller_name: string;
  upi_id: string;
  is_open: boolean;
  offers_delivery: boolean;
  unpaid_dues_inr: number;
  credit_balance_inr: number;
  closed_until: Timestamp | null;
  last_seen: Timestamp;
  last_assigned_at: Timestamp | null;
  completed_orders_count: number;
}

export interface RetailerCredential {
  room_number: string;
  pin_hash: string;
}

export interface RetailerStock {
  retailer_room: string;
  product_id: string;
  quantity: number;
}

export interface ConsumerDevice {
  device_id: string;
  current_streak: number;
  strikes_count: number;
  last_strike_at: Timestamp | null;
  frozen_until: Timestamp | null;
  recent_seller_rooms: string[];
  refusal_timestamps: Timestamp[];
}

export type DeliveryType = 'pickup' | 'delivery';
export type DeliveryFeeInr = 0 | 5;
export type OrderStatus =
  | 'active'
  | 'completed'
  | 'cancelled_buyer'
  | 'refused_seller'
  | 'expired';

export interface Order {
  id: string;
  device_id: string;
  retailer_room: string;
  delivery_type: DeliveryType;
  delivery_fee_inr: DeliveryFeeInr;
  consumer_room: string | null;
  subtotal_inr: number;
  total_payable_inr: number;
  commission_inr: 1;
  status: OrderStatus;
  rerouted_from_order_id: string | null;
  wrong_attempts: number;
  is_flagged: boolean;
  created_at: Timestamp;
  expires_at: Timestamp;
  completed_at: Timestamp | null;
}

export interface OrderItem {
  id: string;
  order_id: string;
  product_id: string;
  product_name: string;
  unit_price_inr: number;
  quantity: number;
  line_total_inr: number;
}

export type SecretLetter = 'A' | 'K' | 'P' | 'T';

export interface OrderSecret {
  order_id: string;
  letter: SecretLetter;
}

export interface SellerRefusalLog {
  id: string;
  retailer_room: string;
  order_id: string;
  created_at: Timestamp;
}

export type RewardGiftType = 'Chocopie' | 'Tedhe Medhe';
export type RewardClaimStatus = 'pending' | 'fulfilled';

export interface RewardClaim {
  id: string;
  device_id: string;
  gift_type: RewardGiftType;
  assigned_retailer_room: string;
  status: RewardClaimStatus;
  fulfilled_at: Timestamp | null;
}

export interface BagLineInput {
  product_id: string;
  quantity: number;
}

export interface PlaceOrderInput {
  device_id: string;
  items: BagLineInput[];
  delivery_type: DeliveryType;
  consumer_room?: string | null;
  excluded_rooms?: string[];
  rerouted_from_order_id?: string | null;
}

export interface RoutingBlockingItem {
  product_id: string;
  product_name: string;
  requested_quantity: number;
  max_available_in_any_eligible_room: number;
  reason: 'insufficient_stock' | 'split_across_rooms';
}

export interface RoutingDiagnostics {
  eligible_rooms_without_stock_count: number;
  blocking_items: RoutingBlockingItem[];
  message: string;
}

export interface PublicRetailerView extends Retailer {
  is_frozen: boolean;
}

export interface OrderWithItems {
  order: Order;
  items: OrderItem[];
}

export interface BuyerOrderView extends OrderWithItems {
  secret_letter: SecretLetter;
  retailer_name: string;
  retailer_upi_id: string;
}

export interface SellerOrderView extends OrderWithItems {
  // Intentionally omits secret_letter so seller clients never receive order_secrets.
  keypad_locked: boolean;
}
