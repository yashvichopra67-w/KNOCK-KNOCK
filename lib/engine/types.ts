export type Timestamp = string;

export type ProductCategory = 'snacks' | 'others' | 'desserts';

export interface Product {
  id: string;
  name: string;
  category: ProductCategory;
  uniform_price_inr: number;
  image_url: string;
  icon_key: string;
  is_active: boolean;
  needs_admin_audit: boolean;
  created_by_room?: string | null;
  is_removed?: boolean;
}

export interface Retailer {
  room_number: string;
  seller_name: string;
  upi_id: string;
  phone_number?: string | null;
  phone_verified_at?: Timestamp | null;
  is_open: boolean;
  offers_delivery: boolean;
  unpaid_dues_inr: number;
  credit_balance_inr: number;
  billing_cycle_started_at: Timestamp;
  is_blocked?: boolean;
  blocked_reason?: string | null;
  closed_until: Timestamp | null;
  last_seen: Timestamp;
  last_login_at?: Timestamp | null;
  last_assigned_at: Timestamp | null;
  completed_orders_count: number;
  pin_setup_required?: boolean;
}

export type RetailerRequestStatus = 'pending' | 'approved' | 'declined';

export interface RetailerVerificationRequest {
  id: string;
  room_number: string;
  seller_name?: string;
  phone_number: string;
  reason?: string;
  status: RetailerRequestStatus;
  created_at: Timestamp;
  reviewed_at: Timestamp | null;
}

export interface RetailerCredential {
  room_number: string;
  pin_hash: string;
  pin_encrypted?: string | null;
}

export interface AdminAccountDirectoryEntry {
  id: string;
  role: 'retailer' | 'consumer';
  room_number: string | null;
  display_name: string;
  phone_number: string | null;
  phone_verified_at?: Timestamp | null;
  credit_balance_inr: number;
  unpaid_dues_inr: number;
  is_frozen: boolean;
  is_blocked: boolean;
  freeze_reason: string | null;
  streak_count: number;
  strikes_count: number;
  pin_used: string | null;
  pin_setup_required: boolean;
}

export interface RetailerStock {
  retailer_room: string;
  product_id: string;
  quantity: number;
  price_inr?: number | null;
  image_url?: string | null;
}

export interface ConsumerDevice {
  device_id: string;
  room_number?: string | null;
  display_name?: string | null;
  phone_number?: string | null;
  phone_verified_at?: Timestamp | null;
  last_login_at?: Timestamp | null;
  is_blocked?: boolean;
  blocked_reason?: string | null;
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
  | 'pending_confirmation'
  | 'pending_acceptance'
  | 'active'
  | 'completed'
  | 'cancelled_buyer'
  | 'refused_seller'
  | 'expired';

export function isPendingOrderStatus(status: OrderStatus): boolean {
  return status === 'pending_confirmation' || status === 'pending_acceptance';
}

export interface Order {
  id: string;
  device_id: string;
  retailer_room: string;
  delivery_type: DeliveryType;
  delivery_fee_inr: DeliveryFeeInr;
  consumer_room: string | null;
  consumer_phone?: string | null;
  subtotal_inr: number;
  total_payable_inr: number;
  commission_inr: number;
  status: OrderStatus;
  rerouted_from_order_id: string | null;
  wrong_attempts: number;
  is_flagged: boolean;
  created_at: Timestamp;
  expires_at: Timestamp;
  accepted_at?: Timestamp | null;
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
  penalty_inr?: number;
  reason?: 'out_of_stock' | 'not_responding';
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
  consumer_phone: string;
  excluded_rooms?: string[];
  rerouted_from_order_id?: string | null;
  target_retailer_room?: string | null;
}

export interface StorefrontListing {
  listing_id: string;
  retailer_room: string;
  seller_name: string;
  offers_delivery: boolean;
  is_busy: boolean;
  product_id: string;
  name: string;
  category: ProductCategory;
  price_inr: number;
  image_url: string;
  icon_key: string;
  quantity: number;
  created_by_room: string | null;
}

export interface BlindStorefrontProduct {
  id: string;
  name: string;
  category: ProductCategory;
  price_inr: number;
  image_url: string;
  icon_key: string;
  available_in_eligible_rooms: number;
  max_single_room_quantity: number;
  delivery_available: boolean;
  is_busy_only: boolean;
}

export interface SameSellerBundleItem {
  product_id: string;
  name: string;
  category: ProductCategory;
  price_inr: number;
  image_url: string;
  icon_key: string;
  max_quantity: number;
}

export interface BlindBundleMatchResult {
  matched: boolean;
  candidate_token: string | null;
  delivery_supported: boolean;
  bag_items: Array<{
    product_id: string;
    price_inr: number;
    max_quantity: number;
  }>;
  same_seller_items: SameSellerBundleItem[];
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
  weekly_cycle_ends_at?: Timestamp;
}

export interface OrderWithItems {
  order: Order;
  items: OrderItem[];
}

export interface BuyerOrderView extends OrderWithItems {
  secret_letter: SecretLetter | null;
  retailer_name: string;
  retailer_upi_id: string;
  retailer_phone?: string | null;
}

export interface SellerOrderView extends OrderWithItems {
  // Intentionally omits secret_letter so seller clients never receive order_secrets.
  keypad_locked: boolean;
}

export interface PhoneOtpChallenge {
  id: string;
  role: 'buyer' | 'retailer';
  phone_number: string;
  room_number?: string | null;
  otp_hash: string;
  attempts: number;
  expires_at: Timestamp;
  verified_at: Timestamp | null;
  created_at: Timestamp;
}

export interface SmsSenderNumber {
  phone_number: string;
  label: string;
  is_active: boolean;
  created_at: Timestamp;
}

export interface AdminReassignRoomInput {
  target_type: 'retailer' | 'consumer';
  target_id: string;
  new_room_number: string;
  release_conflicting_consumer?: boolean;
}

export interface AdminReassignRoomResult {
  target_type: 'retailer' | 'consumer';
  previous_room_number: string | null;
  new_room_number: string;
  released_consumer_device_id?: string | null;
  retailer?: PublicRetailerView;
  consumer?: ConsumerDevice;
}

export type SpinOutcome = 'win' | 'no_reward';

export type SpinRewardClaimStatus = 'no_reward' | 'pending' | 'fulfilled';

export interface SpinRewardSettings {
  reward_title: string;
  reward_description: string;
  win_probability_pct: number;
  updated_at: Timestamp;
}

export interface SpinRewardClaim {
  id: string;
  device_id: string;
  consumer_room: string | null;
  consumer_phone: string | null;
  outcome: SpinOutcome;
  reward_title: string;
  reward_description: string;
  win_probability_pct: number;
  slice_index: number;
  status: SpinRewardClaimStatus;
  created_at: Timestamp;
  fulfilled_at: Timestamp | null;
}

export interface SpinWheelResult {
  outcome: SpinOutcome;
  slice_index: number;
  reward_title: string;
  reward_description: string;
  win_probability_pct: number;
  spin_claim: SpinRewardClaim;
  consumer: ConsumerDevice;
}
