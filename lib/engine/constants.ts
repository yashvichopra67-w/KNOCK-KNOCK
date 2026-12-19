import type { ProductCategory, SecretLetter } from './types';

export const PRODUCT_CATEGORIES: readonly ProductCategory[] = [
  'snacks',
  'others',
  'desserts',
] as const;

export const PRODUCT_CATEGORY_LABELS: Record<ProductCategory, string> = {
  snacks: 'Snacks',
  others: 'Others',
  desserts: 'Desserts',
};

export function isValidProductCategory(value: unknown): value is ProductCategory {
  return (
    typeof value === 'string' &&
    (value === 'snacks' || value === 'others' || value === 'desserts')
  );
}

export function normalizeProductCategory(
  raw: unknown,
  productIdOrName?: string
): ProductCategory {
  if (isValidProductCategory(raw)) {
    return raw;
  }
  const key = (productIdOrName ?? '').toLowerCase();
  if (
    key.includes('chocopie') ||
    key.includes('dairy-milk') ||
    key.includes('dairy milk') ||
    key.includes('oreo') ||
    key.includes('dessert') ||
    key.includes('cake') ||
    key.includes('sweet') ||
    key.includes('ice cream')
  ) {
    return 'desserts';
  }
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (normalized === 'noodles') {
    return 'snacks';
  }
  if (normalized === 'drinks' || normalized === 'stationery') {
    return 'others';
  }
  return 'others';
}

export const COMMISSION_INR = 1 as const;
export const COMMISSION_PER_UNIT_INR = 1 as const;
export const RETAILER_FREEZE_DUES_THRESHOLD_INR = 20;
export const RETAILER_OUT_OF_STOCK_PENALTY_INR = 10;
export const DELIVERY_FEE_INR = 5 as const;
export const PICKUP_FEE_INR = 0 as const;

export const WEEKLY_KHATA_CYCLE_DAYS = 7;
export const WEEKLY_KHATA_CYCLE_MS = WEEKLY_KHATA_CYCLE_DAYS * 24 * 60 * 60 * 1000;
export const SELLER_ALERT_CHIME_DURATION_MS = 15_000;
export const PENDING_REQUEST_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes (300 seconds)

export const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds
export const OTP_MAX_ATTEMPTS = 5;

export const DEFAULT_ADMIN_SMS_SENDERS: ReadonlyArray<{
  phone_number: string;
  label: string;
}> = [
  { phone_number: '+15005550006', label: 'Primary OTP Gateway' },
  { phone_number: '+919800000001', label: 'Knock Knock Backup Line' },
];

export const ROOM_NOT_AVAILABLE_MESSAGE =
  'Room number not available — this room number is already in use. Please coordinate with Admin (customer service).';
export const ROOM_NUMBER_REGEX =
  /^(?:10[1-9]|1[1-9][0-9]|[2-8][0-9]{2}|9[0-2][0-9]|930)[ABCD]$/;
export const ROOM_NUMBER_FORMAT_HINT =
  'Enter a valid 4-character room number: 101–930 followed by A, B, C, or D (e.g., 714D).';
export const RETAILER_ROOM_REGEX = ROOM_NUMBER_REGEX;
export const RETAILER_ROOM_FORMAT_HINT = ROOM_NUMBER_FORMAT_HINT;
export const ROOM_ID_ALREADY_EXISTS_MESSAGE = 'This ID already exists.';

export const CONSUMER_PHONE_REGEX = /^[6-9]\d{9}$/;
export const CONSUMER_PHONE_FORMAT_HINT = 'Enter a valid 10-digit mobile number';

export function extractIndian10DigitMobile(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    return digits.slice(1);
  }
  return digits;
}

export function isValidConsumerPhone(raw: string): boolean {
  return CONSUMER_PHONE_REGEX.test(extractIndian10DigitMobile(raw));
}

export const RETAILER_HEARTBEAT_TTL_MS = 3 * 60 * 1000; // 3 minutes
export const ORDER_EXPIRY_MS = 20 * 60 * 1000; // 20 minutes
export const BUYER_RECEIVED_FALLBACK_MS = 3 * 60 * 1000; // 3 minutes
export const BUYER_NOT_RESPONDING_FALLBACK_MS = 5 * 60 * 1000; // 5 minutes
export const STRIKE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
export const BUYER_FREEZE_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
export const BUYER_FREEZE_STRIKE_THRESHOLD = 2;
export const BUYER_REFUSAL_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SELLER_REFUSAL_FLAG_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours
export const SELLER_REFUSAL_FLAG_THRESHOLD = 3;

export const MAX_WRONG_SECRET_ATTEMPTS = 2;
export const RECENT_SELLER_ROOMS_LIMIT = 3;

export const STREAK_REWARD_THRESHOLD = 20;
export const REWARD_SELLER_CREDIT_INR = 10;
export const DEFAULT_SPIN_REWARD_TITLE = 'Special Surprise Voucher';
export const DEFAULT_SPIN_REWARD_DESCRIPTION =
  'Admin-fulfilled Knock Knock 20-order streak spin reward.';
export const DEFAULT_SPIN_WIN_PROBABILITY_PCT = 10;
export const SPIN_WHEEL_SLICE_COUNT = 8;

export const SECRET_LETTERS: readonly SecretLetter[] = ['A', 'K', 'P', 'T'] as const;
