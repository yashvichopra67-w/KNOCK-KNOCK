import { createInitialProducts } from './catalog';
import { hashPin } from './crypto';
import {
  InMemoryRepository,
} from './in-memory-repository';
import type {
  Retailer,
  RetailerCredential,
  RetailerStock,
} from './types';

export interface DemoRetailerSeedSpec {
  room_number: string;
  seller_name: string;
  upi_id: string;
  phone_number: string;
  pin: string;
  is_open: boolean;
  offers_delivery: boolean;
  unpaid_dues_inr: number;
  credit_balance_inr: number;
  cycle_age_days?: number;
  stock: Record<string, number>;
}

export const DEMO_RETAILER_SPECS: readonly DemoRetailerSeedSpec[] = [
  {
    room_number: '101',
    seller_name: 'Aarav',
    upi_id: 'aarav101@upi',
    phone_number: '+919800000101',
    pin: '1111',
    is_open: true,
    offers_delivery: true,
    unpaid_dues_inr: 0,
    credit_balance_inr: 0,
    stock: {
      'maggi-2-min-masala': 8,
      'lays-classic-salted': 6,
      'sting-energy-250ml': 5,
      'coca-cola-250ml': 4,
      'lotte-chocopie': 5,
      'tedhe-medhe': 6,
      'kurkure-masala-munch': 4,
      'cadbury-dairy-milk-10': 5,
      'oreo-biscuit-pack': 5,
      'amul-kool-milk': 3,
      'paper-boat-juice': 4,
    },
  },
  {
    room_number: '204',
    seller_name: 'Kabir',
    upi_id: 'kabir204@upi',
    phone_number: '+919800000204',
    pin: '2222',
    is_open: true,
    offers_delivery: false,
    unpaid_dues_inr: 5,
    credit_balance_inr: 0,
    stock: {
      'maggi-2-min-masala': 4,
      'lays-cream-and-onion': 6,
      'coca-cola-250ml': 5,
      'tedhe-medhe': 5,
      'red-bull-250ml': 3,
      'blue-ball-pen': 10,
      'single-line-notebook': 4,
    },
  },
  {
    room_number: '308',
    seller_name: 'Meera',
    upi_id: 'meera308@upi',
    phone_number: '+919800000308',
    pin: '3333',
    is_open: true,
    offers_delivery: true,
    unpaid_dues_inr: 0,
    credit_balance_inr: 2,
    stock: {
      'lays-classic-salted': 5,
      'lays-cream-and-onion': 5,
      'sting-energy-250ml': 6,
      'lotte-chocopie': 4,
      'kurkure-masala-munch': 5,
      'oreo-biscuit-pack': 4,
      'red-bull-250ml': 2,
      'blue-ball-pen': 8,
      'single-line-notebook': 5,
      'paper-boat-juice': 6,
    },
  },
  {
    room_number: '412',
    seller_name: 'Rohan',
    upi_id: 'rohan412@upi',
    phone_number: '+919800000412',
    pin: '4444',
    is_open: false,
    offers_delivery: true,
    unpaid_dues_inr: 20,
    credit_balance_inr: 0,
    cycle_age_days: 8,
    stock: {
      'maggi-2-min-masala': 3,
      'cadbury-dairy-milk-10': 6,
      'amul-kool-milk': 4,
    },
  },
];

export interface DemoSeedData {
  products: ReturnType<typeof createInitialProducts>;
  retailers: Retailer[];
  credentials: RetailerCredential[];
  stock: RetailerStock[];
}

export function createDemoSeedData(
  nowIso: string = new Date().toISOString()
): DemoSeedData {
  const products = createInitialProducts();
  const retailers: Retailer[] = [];
  const credentials: RetailerCredential[] = [];
  const stock: RetailerStock[] = [];
  const nowMs = new Date(nowIso).getTime();

  for (const spec of DEMO_RETAILER_SPECS) {
    const cycleStartIso = spec.cycle_age_days
      ? new Date(nowMs - spec.cycle_age_days * 24 * 60 * 60 * 1000).toISOString()
      : nowIso;
    retailers.push({
      room_number: spec.room_number,
      seller_name: spec.seller_name,
      upi_id: spec.upi_id,
      phone_number: spec.phone_number,
      phone_verified_at: nowIso,
      is_open: spec.is_open,
      offers_delivery: spec.offers_delivery,
      unpaid_dues_inr: spec.unpaid_dues_inr,
      credit_balance_inr: spec.credit_balance_inr,
      billing_cycle_started_at: cycleStartIso,
      is_blocked: false,
      blocked_reason: null,
      closed_until: null,
      last_seen: nowIso,
      last_assigned_at: null,
      completed_orders_count: 0,
    });

    credentials.push({
      room_number: spec.room_number,
      pin_hash: hashPin(spec.pin),
    });

    // Initialize every master catalog item with default stock = 0, then apply seeded counts.
    for (const product of products) {
      stock.push({
        retailer_room: spec.room_number,
        product_id: product.id,
        quantity: spec.stock[product.id] ?? 0,
      });
    }
  }

  return {
    products,
    retailers,
    credentials,
    stock,
  };
}

export function createSeededRepository(
  nowIso: string = new Date().toISOString()
): InMemoryRepository {
  return new InMemoryRepository(createDemoSeedData(nowIso));
}
