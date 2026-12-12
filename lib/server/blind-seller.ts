import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { CatalogProductView } from '@/lib/engine/engine';
import type {
  BagLineInput,
  BlindBundleMatchResult,
  BlindStorefrontProduct,
  BuyerOrderView,
  DeliveryType,
  SameSellerBundleItem,
  StorefrontListing,
} from '@/lib/engine/types';

export type {
  BlindBundleMatchResult,
  BlindStorefrontProduct,
  SameSellerBundleItem,
};

const DEV_FALLBACK_KEY_SEED =
  'hosteldrop-dev-only-retailer-jwt-secret-change-in-prod';
const CANDIDATE_TTL_MS = 30 * 60 * 1000; // 30 minutes

function getAesKey(): Buffer {
  const seed =
    process.env.RETAILER_JWT_SECRET?.trim() ||
    (process.env.NODE_ENV === 'production' ? '' : DEV_FALLBACK_KEY_SEED);
  if (!seed) {
    throw new Error('RETAILER_JWT_SECRET is not configured on the server.');
  }
  return createHash('sha256').update(`blind-seller:${seed}`).digest();
}

export function encryptCandidateRoom(roomNumber: string): string {
  const cleanRoom = roomNumber.trim();
  const key = getAesKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const payload = JSON.stringify({
    r: cleanRoom,
    e: Date.now() + CANDIDATE_TTL_MS,
  });
  const encrypted = Buffer.concat([
    cipher.update(payload, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

export function decryptCandidateRoom(
  token: string | null | undefined
): string | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const decipher = createDecipheriv('aes-256-gcm', getAesKey(), iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
    const parsed = JSON.parse(decrypted) as { r?: unknown; e?: unknown };
    if (
      typeof parsed.r !== 'string' ||
      !parsed.r.trim() ||
      typeof parsed.e !== 'number' ||
      parsed.e <= Date.now()
    ) {
      return null;
    }
    return parsed.r.trim();
  } catch {
    return null;
  }
}

export function buildBlindStorefrontProducts(summary: {
  products: CatalogProductView[];
  listings: StorefrontListing[];
}): BlindStorefrontProduct[] {
  const listingsByProduct = new Map<string, StorefrontListing[]>();
  for (const listing of summary.listings) {
    const arr = listingsByProduct.get(listing.product_id) ?? [];
    arr.push(listing);
    listingsByProduct.set(listing.product_id, arr);
  }

  return summary.products.map((product) => {
    const allForProduct = listingsByProduct.get(product.id) ?? [];
    const eligibleForProduct = allForProduct.filter(
      (l) => !l.is_busy && l.quantity > 0
    );
    const pricePool =
      eligibleForProduct.length > 0 ? eligibleForProduct : allForProduct;
    const minPrice =
      pricePool.length > 0
        ? Math.min(...pricePool.map((l) => l.price_inr))
        : product.uniform_price_inr;
    const imageUrl =
      pricePool.find((l) => l.image_url?.trim())?.image_url?.trim() ||
      product.image_url;

    const maxQty =
      eligibleForProduct.length > 0
        ? Math.max(...eligibleForProduct.map((l) => l.quantity))
        : 0;
    const deliveryAvailable = eligibleForProduct.some((l) => l.offers_delivery);
    const isBusyOnly =
      maxQty === 0 && allForProduct.some((l) => l.is_busy && l.quantity > 0);

    return {
      id: product.id,
      name: product.name,
      category: product.category,
      price_inr: minPrice,
      image_url: imageUrl,
      icon_key: product.icon_key,
      available_in_eligible_rooms: eligibleForProduct.length,
      max_single_room_quantity: maxQty,
      delivery_available: deliveryAvailable,
      is_busy_only: isBusyOnly,
    };
  });
}

export function matchSameSellerBundle(params: {
  listings: StorefrontListing[];
  items: BagLineInput[];
  deliveryType: DeliveryType;
  consumerRoom?: string | null;
  candidateToken?: string | null;
  recentSellerRooms?: string[];
}): BlindBundleMatchResult {
  const normalizedBag = new Map<string, number>();
  for (const line of params.items) {
    const pid = line.product_id?.trim();
    if (!pid || !Number.isInteger(line.quantity) || line.quantity <= 0) continue;
    normalizedBag.set(pid, (normalizedBag.get(pid) ?? 0) + line.quantity);
  }

  if (normalizedBag.size === 0) {
    return {
      matched: false,
      candidate_token: null,
      delivery_supported: false,
      bag_items: [],
      same_seller_items: [],
    };
  }

  const normConsumerRoom = params.consumerRoom?.trim().toLowerCase() || null;

  const byRoom = new Map<
    string,
    { offersDelivery: boolean; items: Map<string, StorefrontListing> }
  >();
  for (const l of params.listings) {
    if (l.is_busy || l.quantity <= 0) continue;
    if (normConsumerRoom && l.retailer_room.trim().toLowerCase() === normConsumerRoom) {
      continue;
    }
    if (params.deliveryType === 'delivery' && !l.offers_delivery) {
      continue;
    }
    let entry = byRoom.get(l.retailer_room);
    if (!entry) {
      entry = { offersDelivery: l.offers_delivery, items: new Map() };
      byRoom.set(l.retailer_room, entry);
    }
    entry.items.set(l.product_id, l);
  }

  const qualifyingRooms: string[] = [];
  for (const [room, entry] of byRoom.entries()) {
    let hasAll = true;
    for (const [pid, reqQty] of normalizedBag.entries()) {
      const stock = entry.items.get(pid);
      if (!stock || stock.quantity < reqQty) {
        hasAll = false;
        break;
      }
    }
    if (hasAll) {
      qualifyingRooms.push(room);
    }
  }

  if (qualifyingRooms.length === 0) {
    return {
      matched: false,
      candidate_token: null,
      delivery_supported: false,
      bag_items: [],
      same_seller_items: [],
    };
  }

  const preferredRoom = decryptCandidateRoom(params.candidateToken);
  let chosenRoom: string | undefined;
  if (preferredRoom && qualifyingRooms.includes(preferredRoom)) {
    chosenRoom = preferredRoom;
  } else {
    const recentSet = new Set(params.recentSellerRooms ?? []);
    qualifyingRooms.sort((a, b) => a.localeCompare(b));
    chosenRoom =
      qualifyingRooms.find((r) => !recentSet.has(r)) ?? qualifyingRooms[0];
  }

  const matchedEntry = byRoom.get(chosenRoom)!;
  const bagItems: BlindBundleMatchResult['bag_items'] = [];
  for (const pid of normalizedBag.keys()) {
    const listing = matchedEntry.items.get(pid)!;
    bagItems.push({
      product_id: pid,
      price_inr: listing.price_inr,
      max_quantity: listing.quantity,
    });
  }

  const sameSellerItems: SameSellerBundleItem[] = [];
  for (const listing of matchedEntry.items.values()) {
    if (normalizedBag.has(listing.product_id)) continue;
    sameSellerItems.push({
      product_id: listing.product_id,
      name: listing.name,
      category: listing.category,
      price_inr: listing.price_inr,
      image_url: listing.image_url,
      icon_key: listing.icon_key,
      max_quantity: listing.quantity,
    });
  }
  sameSellerItems.sort((a, b) => {
    const catCmp = a.category.localeCompare(b.category);
    if (catCmp !== 0) return catCmp;
    return a.name.localeCompare(b.name);
  });

  return {
    matched: true,
    candidate_token: encryptCandidateRoom(chosenRoom),
    delivery_supported: matchedEntry.offersDelivery,
    bag_items: bagItems,
    same_seller_items: sameSellerItems,
  };
}

export function sanitizeBuyerOrderViewForClient(
  view: BuyerOrderView | null
): BuyerOrderView | null {
  if (!view) return null;
  if (view.order.status === 'pending_acceptance') {
    return {
      ...view,
      order: {
        ...view.order,
        retailer_room: '',
      },
      secret_letter: null,
      retailer_name: '',
      retailer_upi_id: '',
      retailer_phone: null,
    };
  }
  if (view.order.delivery_type === 'delivery') {
    return {
      ...view,
      order: {
        ...view.order,
        retailer_room: '',
      },
      retailer_phone: view.retailer_phone ?? null,
    };
  }
  return {
    ...view,
    retailer_phone: null,
  };
}
