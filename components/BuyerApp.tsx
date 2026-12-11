'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BuyerOrderView,
  ConsumerDevice,
  DeliveryType,
  ProductCategory,
  RewardClaim,
  RewardGiftType,
  RoutingDiagnostics,
  StorefrontListing,
} from '@/lib/engine/types';
import {
  BUYER_NOT_RESPONDING_FALLBACK_MS,
  BUYER_RECEIVED_FALLBACK_MS,
  STREAK_REWARD_THRESHOLD,
  STRIKE_WINDOW_MS,
} from '@/lib/engine/constants';
import { formatCountdown, formatISTDateTime } from '@/lib/format';
import { Masthead } from './Masthead';
import { ProductTile } from './ProductTile';

const DEVICE_STORAGE_KEY = 'hosteldrop_device_id';
const ROOM_STORAGE_KEY = 'hosteldrop_saved_room';

const CATEGORIES: Array<{ id: 'all' | ProductCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'noodles', label: 'Noodles' },
  { id: 'snacks', label: 'Snacks' },
  { id: 'drinks', label: 'Drinks' },
  { id: 'stationery', label: 'Stationery' },
];

function getOrCreateLocalDeviceId(): string {
  const existing = window.localStorage.getItem(DEVICE_STORAGE_KEY);
  if (existing) return existing;
  const created =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? `dev_${crypto.randomUUID()}`
      : `dev_${Math.random().toString(36).slice(2, 12)}`;
  window.localStorage.setItem(DEVICE_STORAGE_KEY, created);
  return created;
}

export function BuyerApp() {
  const [deviceId, setDeviceId] = useState<string>('');
  const [savedRoom, setSavedRoom] = useState<string>('');
  const [roomPromptOpen, setRoomPromptOpen] = useState(false);
  const [listings, setListings] = useState<StorefrontListing[]>([]);
  const [onlineSellersCount, setOnlineSellersCount] = useState<number | null>(
    null
  );
  const [eligibleSellersCount, setEligibleSellersCount] = useState<number>(0);
  const [deliverySellersCount, setDeliverySellersCount] = useState<number>(0);
  const [loaded, setLoaded] = useState(false);

  const [isBuyerAuthenticated, setIsBuyerAuthenticated] = useState(false);
  const [phoneInput, setPhoneInput] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpNormalizedPhone, setOtpNormalizedPhone] = useState('');
  const [devOtpHint, setDevOtpHint] = useState<string | null>(null);
  const [otpBusy, setOtpBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{
    type: 'error' | 'success' | 'info';
    text: string;
  } | null>(null);

  const [consumer, setConsumer] = useState<ConsumerDevice | null>(null);
  const [activeOrder, setActiveOrder] = useState<BuyerOrderView | null>(null);
  const [recentOrders, setRecentOrders] = useState<BuyerOrderView[]>([]);
  const [rewardClaims, setRewardClaims] = useState<RewardClaim[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<'all' | ProductCategory>('all');
  // Bag keys are listing_id (`${retailer_room}::${product_id}`)
  const [bag, setBag] = useState<Record<string, number>>({});
  const [showAllSellersWhileInBag, setShowAllSellersWhileInBag] =
    useState(false);
  const [pendingSwapListing, setPendingSwapListing] =
    useState<StorefrontListing | null>(null);
  const [deliveryType, setDeliveryType] = useState<DeliveryType>('pickup');
  const [showConfirm, setShowConfirm] = useState(false);
  const [stripExpanded, setStripExpanded] = useState(true);
  const [copiedUpi, setCopiedUpi] = useState(false);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<{
    type: 'error' | 'info' | 'success';
    text: string;
    diagnostics?: RoutingDiagnostics | null;
  } | null>(null);
  const [nowMs, setNowMs] = useState<number>(0);
  const [serverOffsetMs, setServerOffsetMs] = useState<number>(0);

  const roomInputRef = useRef<HTMLInputElement | null>(null);
  const swapDialogRef = useRef<HTMLDialogElement | null>(null);
  const confirmDialogRef = useRef<HTMLDialogElement | null>(null);

  const refreshData = useCallback(async (devId: string) => {
    const [catRes, buyerRes] = await Promise.all([
      fetch('/api/catalog', { cache: 'no-store' }),
      fetch(`/api/buyer?device_id=${encodeURIComponent(devId)}`, {
        cache: 'no-store',
      }),
    ]);

    if (catRes.ok) {
      const catJson = await catRes.json();
      setListings(catJson.listings ?? []);
      setOnlineSellersCount(
        typeof catJson.online_sellers_count === 'number'
          ? catJson.online_sellers_count
          : 0
      );
      setEligibleSellersCount(
        typeof catJson.eligible_sellers_count === 'number'
          ? catJson.eligible_sellers_count
          : 0
      );
      setDeliverySellersCount(
        typeof catJson.delivery_sellers_count === 'number'
          ? catJson.delivery_sellers_count
          : 0
      );
    }
    if (buyerRes.ok) {
      const buyerJson = await buyerRes.json();
      if (typeof buyerJson.server_time === 'string') {
        const parsed = Date.parse(buyerJson.server_time);
        if (!Number.isNaN(parsed)) {
          setServerOffsetMs(parsed - Date.now());
        }
      }
      if (buyerJson.consumer?.device_id) {
        window.localStorage.setItem(
          DEVICE_STORAGE_KEY,
          buyerJson.consumer.device_id
        );
        setDeviceId(buyerJson.consumer.device_id);
      }
      setIsBuyerAuthenticated(Boolean(buyerJson.authenticated));
      setConsumer(buyerJson.consumer ?? null);
      setActiveOrder(buyerJson.active_order ?? null);
      setRecentOrders(buyerJson.recent_orders ?? []);
      setRewardClaims(buyerJson.reward_claims ?? []);
    }
    setLoaded(true);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      const id = getOrCreateLocalDeviceId();
      const room = window.localStorage.getItem(ROOM_STORAGE_KEY) ?? '';
      setDeviceId(id);
      setSavedRoom(room);
      void refreshData(id);
    }, 0);
    return () => clearTimeout(timer);
  }, [refreshData]);

  useEffect(() => {
    if (!deviceId) return;
    const pollMs =
      activeOrder?.order.status === 'pending_acceptance' ? 2500 : 5000;
    const poll = setInterval(() => {
      void refreshData(deviceId);
    }, pollMs);
    return () => clearInterval(poll);
  }, [deviceId, activeOrder?.order.status, refreshData]);

  useEffect(() => {
    const init = setTimeout(() => setNowMs(Date.now()), 0);
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      clearTimeout(init);
      clearInterval(tick);
    };
  }, []);

  // Sync native <dialog> for Swiggy-style cart swap
  useEffect(() => {
    const dlg = swapDialogRef.current;
    if (!dlg) return;
    if (pendingSwapListing && !dlg.open) {
      dlg.showModal();
    } else if (!pendingSwapListing && dlg.open) {
      dlg.close();
    }
  }, [pendingSwapListing]);

  // Sync native <dialog> for Confirm/Purchase sheet
  useEffect(() => {
    const dlg = confirmDialogRef.current;
    if (!dlg) return;
    if (showConfirm && !dlg.open) {
      dlg.showModal();
    } else if (!showConfirm && dlg.open) {
      dlg.close();
    }
  }, [showConfirm]);

  const handleRequestBuyerOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setOtpBusy(true);
    setAuthMsg(null);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'buyer',
          phone_number: phoneInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthMsg({ type: 'error', text: json.error ?? 'Failed to send OTP.' });
        return;
      }
      setOtpChallengeId(json.challenge_id);
      setOtpNormalizedPhone(json.phone_number);
      setDevOtpHint(json.dev_otp ?? null);
      setAuthMsg({
        type: 'info',
        text: `OTP sent to ${json.phone_number}. Verify once to stay logged in permanently.`,
      });
    } finally {
      setOtpBusy(false);
    }
  };

  const handleVerifyBuyerOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!otpChallengeId) return;
    setOtpBusy(true);
    setAuthMsg(null);
    try {
      const res = await fetch('/api/buyer/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challenge_id: otpChallengeId,
          phone_number: otpNormalizedPhone || phoneInput.trim(),
          otp: otpInput.trim(),
          preferred_device_id: deviceId || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthMsg({ type: 'error', text: json.error ?? 'Invalid OTP.' });
        return;
      }
      if (json.consumer?.device_id) {
        window.localStorage.setItem(DEVICE_STORAGE_KEY, json.consumer.device_id);
        setDeviceId(json.consumer.device_id);
      }
      setIsBuyerAuthenticated(true);
      setConsumer(json.consumer);
      setOtpChallengeId(null);
      setOtpInput('');
      setDevOtpHint(null);
      setAuthMsg(null);
      await refreshData(json.consumer.device_id);
    } finally {
      setOtpBusy(false);
    }
  };

  const handleRoomChange = (value: string) => {
    setSavedRoom(value);
    window.localStorage.setItem(ROOM_STORAGE_KEY, value);
  };

  const selectFulfillment = (next: DeliveryType) => {
    setDeliveryType(next);
    setBanner(null);
    if (next === 'delivery') {
      setRoomPromptOpen(true);
      if (!savedRoom.trim()) {
        setTimeout(() => roomInputRef.current?.focus(), 50);
      }
    }
  };

  const listingMap = useMemo(
    () => new Map(listings.map((l) => [l.listing_id, l])),
    [listings]
  );

  const bagItems = useMemo(() => {
    return Object.entries(bag)
      .filter(([, qty]) => qty > 0)
      .map(([listingId, quantity]) => {
        const listing = listingMap.get(listingId);
        return listing ? { listing, quantity } : null;
      })
      .filter(
        (x): x is { listing: StorefrontListing; quantity: number } => x !== null
      );
  }, [bag, listingMap]);

  const bagRetailerRoom = bagItems[0]?.listing.retailer_room ?? null;
  const bagSellerName = bagItems[0]?.listing.seller_name ?? null;

  const bagCount = bagItems.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = bagItems.reduce(
    (sum, item) => sum + item.listing.price_inr * item.quantity,
    0
  );
  const deliveryFee = deliveryType === 'delivery' ? 5 : 0;
  const totalPayable = subtotal + deliveryFee;

  const effectiveNowMs = nowMs > 0 ? nowMs + serverOffsetMs : 0;

  const isConsumerBlocked = Boolean(consumer?.is_blocked);
  const isConsumerFrozen =
    effectiveNowMs > 0 &&
    Boolean(consumer?.frozen_until) &&
    new Date(consumer!.frozen_until!).getTime() > effectiveNowMs;

  const freezeRemainingSec = isConsumerFrozen
    ? Math.max(
        0,
        (new Date(consumer!.frozen_until!).getTime() - effectiveNowMs) / 1000
      )
    : 0;

  const activeStrikesCount =
    consumer?.last_strike_at &&
    effectiveNowMs > 0 &&
    effectiveNowMs - new Date(consumer.last_strike_at).getTime() <=
      STRIKE_WINDOW_MS
      ? consumer.strikes_count
      : 0;

  const isOrderingLocked =
    Boolean(activeOrder) ||
    isConsumerFrozen ||
    isConsumerBlocked ||
    !isBuyerAuthenticated;

  const updateBagQty = (listing: StorefrontListing, delta: number) => {
    if (!isBuyerAuthenticated) {
      setBanner({
        type: 'error',
        text: 'Please verify your phone number with OTP above once before adding items.',
      });
      return;
    }
    if (isOrderingLocked || listing.is_busy) return;
    setBanner(null);

    if (
      delta > 0 &&
      bagRetailerRoom &&
      bagRetailerRoom !== listing.retailer_room
    ) {
      // Swiggy-style cart swap prompt
      setPendingSwapListing(listing);
      return;
    }

    setBag((prev) => {
      const nextQty = Math.min(
        listing.quantity,
        Math.max(0, (prev[listing.listing_id] ?? 0) + delta)
      );
      if (nextQty === 0) {
        const copy = { ...prev };
        delete copy[listing.listing_id];
        return copy;
      }
      return { ...prev, [listing.listing_id]: nextQty };
    });
  };

  const confirmCartSwap = () => {
    if (!pendingSwapListing) return;
    setBag({ [pendingSwapListing.listing_id]: 1 });
    setShowAllSellersWhileInBag(false);
    setPendingSwapListing(null);
    setBanner({
      type: 'info',
      text: `Swapped bag to Room ${pendingSwapListing.retailer_room} (${pendingSwapListing.seller_name}).`,
    });
  };

  const adjustBlockingItem = (productId: string, maxAllowed: number) => {
    setBag((prev) => {
      const copy = { ...prev };
      for (const key of Object.keys(copy)) {
        if (key.endsWith(`::${productId}`)) {
          if (maxAllowed <= 0) {
            delete copy[key];
          } else {
            copy[key] = maxAllowed;
          }
        }
      }
      return copy;
    });
    setBanner(null);
  };

  const handlePlaceOrder = async () => {
    if (!deviceId || bagItems.length === 0 || isOrderingLocked) return;
    if (deliveryType === 'delivery' && !savedRoom.trim()) {
      setRoomPromptOpen(true);
      roomInputRef.current?.focus();
      return;
    }

    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          device_id: deviceId,
          delivery_type: deliveryType,
          consumer_room: savedRoom.trim() || null,
          target_retailer_room: bagRetailerRoom,
          items: bagItems.map((b) => ({
            product_id: b.listing.product_id,
            quantity: b.quantity,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setShowConfirm(false);
        setBanner({
          type: 'error',
          text: json.error ?? 'Failed to send buy request.',
          diagnostics: json.diagnostics ?? null,
        });
        void refreshData(deviceId);
        return;
      }
      setBag({});
      setShowConfirm(false);
      setShowAllSellersWhileInBag(false);
      setStripExpanded(true);
      setBanner({
        type: 'info',
        text: `Buy request sent to Room ${json.order_view.order.retailer_room}! Waiting for the seller to accept before confirming your order.`,
      });
      await refreshData(deviceId);
    } finally {
      setBusy(false);
    }
  };

  const handleOrderAction = async (
    action: 'received' | 'not-responding' | 'cancel'
  ) => {
    if (!activeOrder || !deviceId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch(`/api/orders/${activeOrder.order.id}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: deviceId }),
      });
      const json = await res.json();
      if (!res.ok) {
        setBanner({ type: 'error', text: json.error ?? 'Action failed.' });
        return;
      }

      if (action === 'received') {
        setBanner({
          type: 'success',
          text: 'Order marked completed. Streak +1!',
        });
      } else if (action === 'cancel') {
        const wasPending = activeOrder.order.status === 'pending_acceptance';
        setBanner({
          type: 'info',
          text: wasPending
            ? 'Buy request cancelled (no strike applied since seller had not accepted yet).'
            : json.consumer?.frozen_until
              ? 'Order cancelled. Streak reset to 0 — 2nd strike within 24h: device frozen for 24 hours.'
              : 'Order cancelled. Streak reset to 0 and +1 strike applied.',
        });
      } else if (action === 'not-responding') {
        if (json.treated_as_cancellation) {
          setBanner({
            type: 'info',
            text: 'Second "Seller not responding" within 24h was treated as a buyer cancellation (streak reset + strike).',
          });
        } else if (json.rerouted_order) {
          setBanner({
            type: 'success',
            text: `Buy request rerouted to Room ${json.rerouted_order.order.retailer_room}!`,
          });
        } else {
          setBanner({
            type: 'error',
            text:
              json.routing_diagnostics?.message ??
              'Original seller marked unresponsive, but no backup room was available.',
            diagnostics: json.routing_diagnostics ?? null,
          });
        }
      }
      await refreshData(deviceId);
    } finally {
      setBusy(false);
    }
  };

  const handleClaimReward = async (giftType: RewardGiftType) => {
    if (!deviceId) return;
    setBusy(true);
    setBanner(null);
    try {
      const res = await fetch('/api/rewards/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: deviceId, gift_type: giftType }),
      });
      const json = await res.json();
      if (!res.ok) {
        setBanner({ type: 'error', text: json.error ?? 'Claim failed.' });
        return;
      }
      setBanner({
        type: 'success',
        text: `Reward claimed (${giftType})! Pick it up at Room ${json.claim.assigned_retailer_room}.`,
      });
      await refreshData(deviceId);
    } finally {
      setBusy(false);
    }
  };

  const copyUpi = async (upi: string) => {
    try {
      await navigator.clipboard.writeText(upi);
      setCopiedUpi(true);
      setTimeout(() => setCopiedUpi(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const filteredListings = listings.filter((l) => {
    if (
      bagRetailerRoom &&
      !showAllSellersWhileInBag &&
      l.retailer_room !== bagRetailerRoom
    ) {
      return false;
    }
    const matchesCategory = category === 'all' || l.category === category;
    const matchesSearch =
      !normalizedSearch ||
      l.name.toLowerCase().includes(normalizedSearch) ||
      l.category.toLowerCase().includes(normalizedSearch) ||
      l.seller_name.toLowerCase().includes(normalizedSearch) ||
      l.retailer_room.toLowerCase().includes(normalizedSearch);
    return matchesCategory && matchesSearch;
  });

  // Same-retailer follow-up suggestions for checkout sheet
  const sameSellerSuggestions = useMemo(() => {
    if (!bagRetailerRoom) return [];
    return listings.filter(
      (l) =>
        l.retailer_room === bagRetailerRoom &&
        (bag[l.listing_id] ?? 0) === 0 &&
        l.quantity > 0
    );
  }, [listings, bagRetailerRoom, bag]);

  const streakCount = consumer?.current_streak ?? 0;
  const streakProgressPct = Math.min(
    100,
    Math.round((streakCount / STREAK_REWARD_THRESHOLD) * 100)
  );

  const isPendingAcceptance =
    activeOrder?.order.status === 'pending_acceptance';
  const activeRefCreatedMs = activeOrder
    ? new Date(
        activeOrder.order.accepted_at ?? activeOrder.order.created_at
      ).getTime()
    : 0;
  const activeExpiresMs = activeOrder
    ? new Date(activeOrder.order.expires_at).getTime()
    : 0;
  const elapsedMs =
    activeOrder && !isPendingAcceptance && effectiveNowMs > 0
      ? Math.max(0, effectiveNowMs - activeRefCreatedMs)
      : 0;
  const expiresInSec =
    activeOrder && effectiveNowMs > 0
      ? Math.max(0, (activeExpiresMs - effectiveNowMs) / 1000)
      : 0;
  const canMarkReceived =
    !isPendingAcceptance && elapsedMs >= BUYER_RECEIVED_FALLBACK_MS;
  const canReportNotResponding =
    !isPendingAcceptance && elapsedMs >= BUYER_NOT_RESPONDING_FALLBACK_MS;

  const noSellersOnline = loaded && onlineSellersCount === 0;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hd-bg)] text-[var(--hd-text)]">
      <Masthead
        variant="consumer"
        onlineSellersCount={onlineSellersCount}
      />

      <main
        className={`mx-auto flex w-full max-w-2xl flex-1 flex-col gap-3.5 px-3.5 py-4 sm:px-4 ${
          activeOrder ? 'pb-72' : bagCount > 0 ? 'pb-28' : 'pb-12'
        }`}
      >
        {/* One-Time Phone & OTP Registration Card */}
        {loaded && !isBuyerAuthenticated && (
          <section className="rounded-2xl border-2 border-[#0C831F] bg-[var(--hd-surface)] p-4 shadow-sm dark:border-[#06B6D4]">
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="inline-flex items-center rounded-full bg-[#0C831F] px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                  One-Time Phone Verification
                </span>
                <h1 className="mt-1.5 text-base font-black">
                  Verify Your Phone Once to Order
                </h1>
                <p className="mt-0.5 text-xs text-[var(--hd-text-secondary)]">
                  Verify your mobile number once via OTP. You&apos;ll stay logged in
                  permanently without ever re-verifying.
                </p>
              </div>
            </div>

            {authMsg && (
              <p
                className={`mt-3 rounded-xl border p-2.5 text-xs font-semibold ${
                  authMsg.type === 'error'
                    ? 'border-red-400/50 bg-[var(--hd-danger-soft)] text-red-700 dark:text-red-300'
                    : 'border-emerald-400/50 bg-[var(--hd-success-soft)] text-emerald-800 dark:text-cyan-200'
                }`}
              >
                {authMsg.text}
              </p>
            )}

            {devOtpHint && (
              <div className="mt-2 rounded-xl border border-amber-400/60 bg-[var(--hd-amber-soft)] px-3 py-2 text-xs font-bold text-amber-900 dark:text-amber-200">
                Demo OTP Code: <code className="font-mono text-sm">{devOtpHint}</code>
              </div>
            )}

            {!otpChallengeId ? (
              <form
                onSubmit={handleRequestBuyerOtp}
                className="mt-3 flex flex-wrap gap-2"
              >
                <input
                  type="tel"
                  required
                  inputMode="tel"
                  placeholder="10-digit mobile number (e.g. 9876543210)"
                  value={phoneInput}
                  onChange={(e) => setPhoneInput(e.target.value)}
                  className="min-w-[200px] flex-1 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                />
                <button
                  type="submit"
                  disabled={otpBusy || !phoneInput.trim()}
                  className="rounded-xl bg-[#0C831F] px-4 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  {otpBusy ? 'Sending...' : 'Send OTP'}
                </button>
              </form>
            ) : (
              <form
                onSubmit={handleVerifyBuyerOtp}
                className="mt-3 flex flex-wrap items-center gap-2"
              >
                <input
                  type="text"
                  required
                  inputMode="numeric"
                  maxLength={6}
                  placeholder="Enter 6-digit OTP"
                  value={otpInput}
                  onChange={(e) =>
                    setOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  className="w-40 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-center font-mono text-sm font-black tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                />
                <button
                  type="submit"
                  disabled={otpBusy || otpInput.length !== 6}
                  className="rounded-xl bg-[#0C831F] px-4 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  {otpBusy ? 'Verifying...' : 'Verify & Stay Logged In'}
                </button>
                <button
                  type="button"
                  disabled={otpBusy}
                  onClick={() => {
                    setOtpChallengeId(null);
                    setOtpInput('');
                    setDevOtpHint(null);
                  }}
                  className="rounded-xl border border-[var(--hd-border)] px-3 py-2 text-xs font-bold text-[var(--hd-text-secondary)]"
                >
                  Change Number
                </button>
              </form>
            )}
          </section>
        )}

        {loaded && isBuyerAuthenticated && consumer?.phone_number && (
          <div className="flex items-center justify-between rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3.5 py-2 text-[11px]">
            <span className="font-bold text-[var(--hd-text-secondary)]">
              Logged in permanently as{' '}
              <strong className="font-mono text-[var(--hd-text)]">
                {consumer.phone_number}
              </strong>
            </span>
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300">
              Verified Once
            </span>
          </div>
        )}

        {/* Admin Account Block Screen */}
        {isConsumerBlocked && (
          <section
            role="alert"
            className="rounded-2xl border-2 border-red-600 bg-[var(--hd-danger-soft)] p-5 shadow-sm"
          >
            <span className="inline-flex items-center rounded-full bg-red-600 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-white">
              Account Blocked by Admin
            </span>
            <h1 className="mt-2 text-lg font-extrabold text-red-700 dark:text-red-300">
              Ordering Disabled for This Account
            </h1>
            <p className="mt-1 text-xs leading-relaxed text-red-800/90 dark:text-red-200/90">
              {consumer?.blocked_reason ||
                'Your buyer account has been blocked by the HostelDrop Admin.'}
            </p>
          </section>
        )}

        {/* 24-Hour Strike Freeze Screen */}
        {!isConsumerBlocked && isConsumerFrozen && (
          <section className="rounded-2xl border-2 border-red-500/70 bg-[var(--hd-danger-soft)] p-5 shadow-sm">
            <div className="flex items-start justify-between gap-3">
              <div>
                <span className="inline-flex items-center gap-1 rounded-full bg-red-600 px-2.5 py-0.5 text-[11px] font-bold uppercase tracking-wide text-white">
                  24-Hour Strike Freeze
                </span>
                <h1 className="mt-2 text-lg font-extrabold text-red-700 dark:text-red-300">
                  Ordering Temporarily Paused
                </h1>
                <p className="mt-1 text-xs leading-relaxed text-red-800/90 dark:text-red-200/90">
                  This device accumulated {consumer?.strikes_count ?? 2} cancellation
                  strikes within 24 hours. New orders are frozen until{' '}
                  <strong>{formatISTDateTime(consumer!.frozen_until!)}</strong>.
                </p>
              </div>
              <div className="shrink-0 rounded-xl border border-red-500/30 bg-[var(--hd-surface)] px-3 py-2 text-center">
                <p className="text-[10px] font-bold uppercase text-[var(--hd-text-secondary)]">
                  Unlocks In
                </p>
                <p className="font-mono text-base font-black text-red-600 dark:text-red-400">
                  {formatCountdown(freezeRemainingSec)}
                </p>
              </div>
            </div>
          </section>
        )}

        {/* Streak Card */}
        <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
          <div className="flex items-center justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                20-Order Streak Reward
              </p>
              <p className="mt-0.5 text-sm font-bold">
                {streakCount >= STREAK_REWARD_THRESHOLD
                  ? 'Free Chocopie or Tedhe Medhe unlocked!'
                  : `${STREAK_REWARD_THRESHOLD - streakCount} more completed order(s) for a free Chocopie or Tedhe Medhe`}
              </p>
            </div>
            <div className="shrink-0 rounded-xl bg-[#F8CB46]/25 px-3 py-1.5 text-right dark:bg-[#F59E0B]/20">
              <p className="text-lg font-black leading-none text-[#1C1C1C] dark:text-[#F59E0B]">
                {streakCount}
                <span className="text-xs font-bold text-[var(--hd-text-secondary)]">
                  {' '}
                  / {STREAK_REWARD_THRESHOLD}
                </span>
              </p>
            </div>
          </div>

          <div className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-[var(--hd-surface-muted)]">
            <div
              className="h-full rounded-full bg-[#0C831F] transition-all duration-300 dark:bg-[#06B6D4]"
              style={{ width: `${streakProgressPct}%` }}
            />
          </div>

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--hd-text-secondary)]">
            <span>
              Streak increases by <strong>+1</strong> only on completed orders and{' '}
              <strong>resets to 0</strong> on active order cancellation.
            </span>
            <span className="font-semibold">
              Strikes: {activeStrikesCount}/2
            </span>
          </div>

          {streakCount >= STREAK_REWARD_THRESHOLD && (
            <div className="mt-3 rounded-xl border border-[#F8CB46] bg-[#F8CB46]/15 p-3 dark:border-[#F59E0B]/50 dark:bg-[#F59E0B]/10">
              <p className="text-xs font-bold">
                Claim Gift — pick your free item:
              </p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleClaimReward('Chocopie')}
                  className="rounded-xl bg-[#0C831F] px-3 py-2 text-xs font-bold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  🥧 Claim Chocopie
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleClaimReward('Tedhe Medhe')}
                  className="rounded-xl bg-[#0C831F] px-3 py-2 text-xs font-bold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  🌶️ Claim Tedhe Medhe
                </button>
              </div>
            </div>
          )}

          {rewardClaims.length > 0 && (
            <div className="mt-3 space-y-1.5 border-t border-[var(--hd-border)] pt-2.5">
              <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                Your Reward Claims
              </p>
              {rewardClaims.slice(0, 3).map((claim) => (
                <div
                  key={claim.id}
                  className="flex items-center justify-between rounded-lg bg-[var(--hd-surface-muted)] px-2.5 py-1.5 text-xs"
                >
                  <span>
                    Free <strong>{claim.gift_type}</strong> — Pick up at{' '}
                    <strong>Room {claim.assigned_retailer_room}</strong>
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      claim.status === 'fulfilled'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                        : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                    }`}
                  >
                    {claim.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Fulfillment Pill Toggle */}
        <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-3.5 shadow-xs">
          <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-[var(--hd-surface-muted)] p-1">
            <button
              type="button"
              onClick={() => selectFulfillment('pickup')}
              className={`rounded-lg px-3 py-2 text-xs font-bold transition ${
                deliveryType === 'pickup'
                  ? 'bg-[#0C831F] text-white shadow-xs dark:bg-[#06B6D4] dark:text-[#0B1120]'
                  : 'text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]'
              }`}
            >
              Self-Pickup (₹0)
            </button>
            <button
              type="button"
              onClick={() => selectFulfillment('delivery')}
              className={`rounded-lg px-3 py-2 text-xs font-bold transition ${
                deliveryType === 'delivery'
                  ? 'bg-[#0C831F] text-white shadow-xs dark:bg-[#06B6D4] dark:text-[#0B1120]'
                  : 'text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]'
              }`}
            >
              Room Delivery (+₹5)
            </button>
          </div>

          {(deliveryType === 'delivery' || roomPromptOpen || savedRoom) && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60 px-3 py-2">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="buyer-room-input"
                  className="block text-[11px] font-bold text-[var(--hd-text)]"
                >
                  {deliveryType === 'delivery'
                    ? 'Enter your room number for delivery (saved locally only)'
                    : 'Saved Room (stored locally in browser)'}
                </label>
                {deliveryType === 'delivery' &&
                  loaded &&
                  deliverySellersCount === 0 && (
                    <p className="text-[11px] text-[var(--hd-amber)]">
                      No online seller currently offers room delivery — switch to
                      Self-Pickup or try again shortly.
                    </p>
                  )}
              </div>
              <input
                ref={roomInputRef}
                id="buyer-room-input"
                type="text"
                inputMode="text"
                placeholder="e.g. 505"
                value={savedRoom}
                onChange={(e) => handleRoomChange(e.target.value)}
                className="w-28 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2.5 py-1.5 text-sm font-bold text-[var(--hd-text)] outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
              />
            </div>
          )}
        </section>

        {/* Active Order Locked State Notice */}
        {activeOrder && (
          <section className="rounded-2xl border border-[#F8CB46] bg-[#F8CB46]/15 p-3.5 text-xs dark:border-[#06B6D4]/50 dark:bg-[#06B6D4]/10">
            <p className="font-bold">
              {isPendingAcceptance
                ? `Buy Request Pending — Waiting for Room ${activeOrder.order.retailer_room} to Accept`
                : `Active Order Locked — Room ${activeOrder.order.retailer_room} in progress`}
            </p>
            <p className="mt-0.5 text-[var(--hd-text-secondary)]">
              {isPendingAcceptance
                ? 'Your order will be confirmed as soon as the seller accepts your request.'
                : 'You can place one order at a time. Complete or cancel your current order below before starting another bag.'}
            </p>
          </section>
        )}

        {/* Feedback & Single-Room Guidance */}
        {banner && (
          <section
            className={`rounded-2xl border p-4 text-xs shadow-xs ${
              banner.type === 'error'
                ? 'border-red-400/60 bg-[var(--hd-danger-soft)] text-red-800 dark:text-red-200'
                : banner.type === 'success'
                  ? 'border-emerald-400/60 bg-[var(--hd-success-soft)] text-emerald-900 dark:text-cyan-200'
                  : 'border-[var(--hd-border)] bg-[var(--hd-surface)] text-[var(--hd-text)]'
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <p className="font-semibold leading-relaxed">{banner.text}</p>
              <button
                type="button"
                onClick={() => setBanner(null)}
                className="shrink-0 text-[11px] font-bold underline opacity-75"
              >
                Dismiss
              </button>
            </div>

            {banner.diagnostics?.blocking_items &&
              banner.diagnostics.blocking_items.length > 0 && (
                <div className="mt-3 rounded-xl border border-current/20 bg-[var(--hd-surface)] p-3 text-[var(--hd-text)]">
                  <p className="font-bold">Single-Room Fulfillment Guidance</p>
                  <ul className="mt-2 space-y-2">
                    {banner.diagnostics.blocking_items.map((item) => (
                      <li
                        key={item.product_id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-[var(--hd-surface-muted)] px-2.5 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-bold">
                            {item.product_name}
                          </p>
                          <p className="text-[11px] text-[var(--hd-text-secondary)]">
                            In bag: {item.requested_quantity} • Available:{' '}
                            {item.max_available_in_any_eligible_room}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            adjustBlockingItem(
                              item.product_id,
                              item.max_available_in_any_eligible_room
                            )
                          }
                          className="shrink-0 rounded-lg bg-[#0C831F] px-2.5 py-1 text-[11px] font-bold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                        >
                          {item.max_available_in_any_eligible_room === 0
                            ? 'Remove'
                            : `Set to ${item.max_available_in_any_eligible_room}`}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
          </section>
        )}

        {/* No Sellers Online Right Now Empty State */}
        {noSellersOnline && (
          <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-6 text-center shadow-xs">
            <p className="text-3xl" aria-hidden="true">
              😴
            </p>
            <h2 className="mt-2 text-base font-extrabold">
              No Sellers Online Right Now
            </h2>
            <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
              All hostel seller rooms are currently closed, frozen, or offline.
              Check back shortly or open your own room via the{' '}
              <Link
                href="/retailer"
                className="font-bold text-[#0C831F] underline dark:text-[#06B6D4]"
              >
                Retailer Hub
              </Link>
              .
            </p>
          </section>
        )}

        {!noSellersOnline &&
          loaded &&
          (onlineSellersCount ?? 0) > 0 &&
          eligibleSellersCount === 0 && (
            <section className="rounded-2xl border border-amber-400/50 bg-[var(--hd-amber-soft)] p-3.5 text-xs">
              <p className="font-bold text-amber-900 dark:text-amber-300">
                All online sellers are currently fulfilling an active order
              </p>
              <p className="mt-0.5 text-[var(--hd-text-secondary)]">
                Listings will refresh automatically as soon as a room becomes
                free.
              </p>
            </section>
          )}

        {/* Single-Seller Bag Filter Banner */}
        {bagRetailerRoom && (
          <section className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#0C831F]/40 bg-[#0C831F]/10 px-3.5 py-2.5 text-xs dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/10">
            <div>
              <p className="font-extrabold text-[#0C831F] dark:text-[#06B6D4]">
                Shopping from Room {bagRetailerRoom} ({bagSellerName})
              </p>
              <p className="text-[11px] text-[var(--hd-text-secondary)]">
                {showAllSellersWhileInBag
                  ? 'Viewing all sellers — adding from another room prompts a bag swap.'
                  : `Showing follow-up items sold by Room ${bagRetailerRoom} only.`}
              </p>
            </div>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setShowAllSellersWhileInBag(false)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-bold ${
                  !showAllSellersWhileInBag
                    ? 'bg-[#0C831F] text-white dark:bg-[#06B6D4] dark:text-[#0B1120]'
                    : 'border border-[var(--hd-border)] bg-[var(--hd-surface)]'
                }`}
              >
                Room {bagRetailerRoom} Only
              </button>
              <button
                type="button"
                onClick={() => setShowAllSellersWhileInBag(true)}
                className={`rounded-lg px-2.5 py-1 text-[11px] font-bold ${
                  showAllSellersWhileInBag
                    ? 'bg-[#0C831F] text-white dark:bg-[#06B6D4] dark:text-[#0B1120]'
                    : 'border border-[var(--hd-border)] bg-[var(--hd-surface)]'
                }`}
              >
                Browse All Sellers
              </button>
            </div>
          </section>
        )}

        {/* Search & Category Row */}
        <section className="space-y-2.5">
          <div className="relative">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Maggi, Lays, Room 101, Aarav..."
              aria-label="Search retailer listings"
              className="w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3.5 py-2.5 pr-9 text-sm font-medium text-[var(--hd-text)] placeholder:text-[var(--hd-text-secondary)] outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-xs font-bold text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]"
                aria-label="Clear search"
              >
                ✕
              </button>
            )}
          </div>

          <div
            className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
            role="tablist"
            aria-label="Product categories"
          >
            {CATEGORIES.map((cat) => {
              const active = category === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setCategory(cat.id)}
                  className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
                    active
                      ? 'bg-[#1C1C1C] text-[#F8CB46] dark:bg-[#06B6D4] dark:text-[#0B1120]'
                      : 'border border-[var(--hd-border)] bg-[var(--hd-surface)] text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]'
                  }`}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>
        </section>

        {/* Individual Retailer Listings Grid */}
        {filteredListings.length === 0 ? (
          <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-6 text-center text-xs text-[var(--hd-text-secondary)]">
            <p className="font-bold text-[var(--hd-text)]">
              No matching retailer listings found
            </p>
            <p className="mt-1">
              {bagRetailerRoom && !showAllSellersWhileInBag
                ? `Room ${bagRetailerRoom} has no more matching items. Click "Browse All Sellers" to explore other rooms.`
                : 'Try clearing your search or switching back to "All".'}
            </p>
          </section>
        ) : (
          <section className="grid grid-cols-2 gap-3">
            {filteredListings.map((listing) => {
              const inBag = bag[listing.listing_id] ?? 0;
              const available = listing.quantity > 0 && !listing.is_busy;
              const canIncrement =
                available &&
                !isOrderingLocked &&
                inBag < listing.quantity;

              return (
                <article
                  key={listing.listing_id}
                  className={`flex flex-col justify-between rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-3 shadow-xs transition ${
                    listing.is_busy ? 'opacity-70' : ''
                  }`}
                >
                  <div>
                    <ProductTile
                      name={listing.name}
                      category={listing.category}
                      iconKey={listing.icon_key}
                      imageUrl={listing.image_url}
                      size="lg"
                    />

                    <div className="mt-2.5">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="rounded-md bg-[var(--hd-surface-muted)] px-1.5 py-0.5 text-[10px] font-extrabold text-[var(--hd-text)]">
                          Room {listing.retailer_room} • {listing.seller_name}
                        </span>
                        {listing.offers_delivery && (
                          <span className="rounded-md bg-[#F8CB46]/30 px-1.5 py-0.5 text-[10px] font-bold">
                            Delivery
                          </span>
                        )}
                      </div>
                      <h3 className="mt-1 line-clamp-2 min-h-[2.25rem] text-sm font-bold leading-snug">
                        {listing.name}
                      </h3>
                      <p className="mt-0.5 text-[11px] font-medium text-[var(--hd-text-secondary)]">
                        {listing.is_busy
                          ? 'Seller busy on active order'
                          : `${listing.quantity} in stock`}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-1.5">
                    <span className="text-base font-black">
                      ₹{listing.price_inr}
                    </span>

                    {inBag > 0 ? (
                      <div className="flex items-center gap-1 rounded-xl bg-[#0C831F] p-0.5 text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                        <button
                          type="button"
                          disabled={isOrderingLocked}
                          onClick={() => updateBagQty(listing, -1)}
                          aria-label={`Decrease ${listing.name}`}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-sm font-black hover:bg-black/10 disabled:opacity-50"
                        >
                          −
                        </button>
                        <span className="min-w-[1.25rem] text-center text-xs font-extrabold">
                          {inBag}
                        </span>
                        <button
                          type="button"
                          disabled={!canIncrement}
                          onClick={() => updateBagQty(listing, 1)}
                          aria-label={`Increase ${listing.name}`}
                          className="flex h-7 w-7 items-center justify-center rounded-lg text-sm font-black hover:bg-black/10 disabled:opacity-40"
                        >
                          +
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={!available || isOrderingLocked}
                        onClick={() => updateBagQty(listing, 1)}
                        className="rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-1.5 text-xs font-extrabold text-[#0C831F] transition active:scale-95 disabled:border-[var(--hd-border)] disabled:bg-[var(--hd-surface-muted)] disabled:text-[var(--hd-text-secondary)] dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4] dark:disabled:border-[var(--hd-border)] dark:disabled:bg-[var(--hd-surface-muted)] dark:disabled:text-[var(--hd-text-secondary)]"
                      >
                        {listing.is_busy
                          ? 'Busy'
                          : !isBuyerAuthenticated
                            ? 'Verify'
                            : activeOrder
                              ? 'Locked'
                              : '+ ADD'}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        )}

        {/* Recent Order History */}
        {recentOrders.length > 0 && (
          <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4">
            <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
              Recent Orders
            </h2>
            <ul className="mt-2.5 space-y-2 text-xs">
              {recentOrders.slice(0, 5).map((v) => (
                <li
                  key={v.order.id}
                  className="flex items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2"
                >
                  <div className="min-w-0">
                    <p className="truncate font-bold">
                      Room {v.order.retailer_room} • ₹{v.order.total_payable_inr}
                    </p>
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      {formatISTDateTime(v.order.created_at)}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full bg-[var(--hd-surface)] px-2 py-0.5 text-[10px] font-bold uppercase">
                    {v.order.status.replace('_', ' ')}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Subtle Footer */}
        <footer className="mt-4 border-t border-[var(--hd-border)] pt-4 text-center text-xs text-[var(--hd-text-secondary)]">
          <p>
            HostelDrop • Room-to-room hostel quick-commerce •{' '}
            <Link
              href="/retailer"
              className="font-semibold underline underline-offset-2 hover:text-[var(--hd-text)]"
            >
              Seller login
            </Link>
            {' • '}
            <Link
              href="/admin"
              className="font-semibold underline underline-offset-2 hover:text-[var(--hd-text)]"
            >
              Admin
            </Link>
          </p>
        </footer>
      </main>

      {/* Sticky Bag Checkout Bar (when no active order) */}
      {bagCount > 0 && !activeOrder && !showConfirm && !isConsumerFrozen && !isConsumerBlocked && (
        <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-[var(--hd-border)] bg-[var(--hd-surface)]/95 p-3 backdrop-blur-md">
          <div className="mx-auto flex max-w-2xl items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-[var(--hd-text-secondary)]">
                Room {bagRetailerRoom} • {bagCount} item{bagCount > 1 ? 's' : ''} •{' '}
                {deliveryType === 'delivery'
                  ? 'Room Delivery (+₹5)'
                  : 'Self-Pickup (₹0)'}
              </p>
              <p className="text-base font-black">Total ₹{totalPayable}</p>
            </div>
            <button
              type="button"
              onClick={() => setShowConfirm(true)}
              className="rounded-xl bg-[#0C831F] px-5 py-2.5 text-sm font-extrabold text-white shadow-sm transition active:scale-95 dark:bg-[#06B6D4] dark:text-[#0B1120]"
            >
              Checkout →
            </button>
          </div>
        </div>
      )}

      {/* Swiggy-Style Cart Swap Modal */}
      <dialog
        ref={swapDialogRef}
        aria-labelledby="cart-swap-title"
        onCancel={(e) => {
          e.preventDefault();
          setPendingSwapListing(null);
        }}
        className="m-auto w-full max-w-sm rounded-3xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 text-[var(--hd-text)] shadow-2xl"
      >
        {pendingSwapListing && (
          <div>
            <h1 id="cart-swap-title" className="text-lg font-black">
              Replace items in your bag?
            </h1>
            <p className="mt-2 text-xs leading-relaxed text-[var(--hd-text-secondary)]">
              Your bag currently contains items from{' '}
              <strong>
                Room {bagRetailerRoom} ({bagSellerName})
              </strong>
              . Do you want to clear your current bag and add{' '}
              <strong>{pendingSwapListing.name}</strong> (₹
              {pendingSwapListing.price_inr}) from{' '}
              <strong>
                Room {pendingSwapListing.retailer_room} (
                {pendingSwapListing.seller_name})
              </strong>
              ?
            </p>
            <div className="mt-4 grid grid-cols-2 gap-2.5">
              <button
                type="button"
                autoFocus
                onClick={() => setPendingSwapListing(null)}
                className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2.5 text-xs font-extrabold text-[var(--hd-text)]"
              >
                No, Keep Bag
              </button>
              <button
                type="button"
                onClick={confirmCartSwap}
                className="rounded-xl bg-[#0C831F] px-3 py-2.5 text-xs font-extrabold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
              >
                Yes, Swap Bag
              </button>
            </div>
          </div>
        )}
      </dialog>

      {/* Confirm Order / Purchase Modal */}
      <dialog
        ref={confirmDialogRef}
        aria-labelledby="confirm-sheet-title"
        onCancel={(e) => {
          e.preventDefault();
          setShowConfirm(false);
        }}
        className="m-auto w-full max-w-md rounded-3xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 text-[var(--hd-text)] shadow-2xl"
      >
        {bagItems.length > 0 && (
          <div>
            <div className="flex items-center justify-between">
              <h1 id="confirm-sheet-title" className="text-lg font-black">
                Confirm Order • Room {bagRetailerRoom}
              </h1>
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="rounded-lg px-2.5 py-1 text-xs font-bold text-[var(--hd-text-secondary)] hover:bg-[var(--hd-surface-muted)]"
              >
                Close
              </button>
            </div>

            <ul className="mt-3 max-h-44 divide-y divide-[var(--hd-border)] overflow-y-auto text-sm">
              {bagItems.map(({ listing, quantity }) => (
                <li
                  key={listing.listing_id}
                  className="flex items-center justify-between py-2"
                >
                  <span className="font-medium">
                    {listing.name}{' '}
                    <span className="text-xs text-[var(--hd-text-secondary)]">
                      × {quantity}
                    </span>
                  </span>
                  <span className="font-bold">
                    ₹{listing.price_inr * quantity}
                  </span>
                </li>
              ))}
            </ul>

            {/* Follow-up suggestions strictly from the same retailer */}
            {sameSellerSuggestions.length > 0 && (
              <div className="mt-3 border-t border-[var(--hd-border)] pt-2.5">
                <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                  More from Room {bagRetailerRoom} ({bagSellerName})
                </p>
                <div className="no-scrollbar mt-2 flex gap-2 overflow-x-auto pb-1">
                  {sameSellerSuggestions.slice(0, 6).map((s) => (
                    <button
                      key={s.listing_id}
                      type="button"
                      onClick={() => updateBagQty(s, 1)}
                      className="flex shrink-0 items-center gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-1.5 text-left text-xs transition hover:border-[#0C831F] dark:hover:border-[#06B6D4]"
                    >
                      <span className="font-bold">{s.name}</span>
                      <span className="font-black text-[#0C831F] dark:text-[#06B6D4]">
                        +₹{s.price_inr}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-3 space-y-1.5 border-t border-[var(--hd-border)] pt-3 text-xs">
              <div className="flex justify-between text-[var(--hd-text-secondary)]">
                <span>Items Subtotal</span>
                <span>₹{subtotal}</span>
              </div>
              <div className="flex justify-between text-[var(--hd-text-secondary)]">
                <span>
                  {deliveryType === 'delivery'
                    ? `Room Delivery (Room ${savedRoom.trim() || '?'})`
                    : 'Self-Pickup'}
                </span>
                <span>{deliveryFee === 0 ? '₹0' : `+₹${deliveryFee}`}</span>
              </div>
              <div className="flex justify-between pt-1 text-base font-black text-[var(--hd-text)]">
                <span>Total Payable</span>
                <span>₹{totalPayable}</span>
              </div>
            </div>

            {deliveryType === 'delivery' && (
              <div className="mt-3">
                <label
                  htmlFor="confirm-room-input"
                  className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                >
                  Delivery Room Number (saved in localStorage only)
                </label>
                <input
                  id="confirm-room-input"
                  type="text"
                  placeholder="Enter your room e.g. 505"
                  value={savedRoom}
                  onChange={(e) => handleRoomChange(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                />
              </div>
            )}

            <div className="mt-3 rounded-xl border border-amber-400/60 bg-[var(--hd-amber-soft)] p-3 text-xs text-amber-900 dark:text-amber-200">
              <strong>Seller Approval Required:</strong> Clicking Purchase sends
              a buy request to Room {bagRetailerRoom}. Cancelling after the seller
              accepts resets your streak to 0 and adds 1 strike.
            </div>

            <button
              type="button"
              disabled={
                busy ||
                isOrderingLocked ||
                (deliveryType === 'delivery' && !savedRoom.trim())
              }
              onClick={handlePlaceOrder}
              className="mt-4 w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white shadow-sm transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
            >
              {busy ? 'Sending Buy Request...' : `Purchase • ₹${totalPayable}`}
            </button>
          </div>
        )}
      </dialog>

      {/* Pinned Bottom Active / Pending Order Strip */}
      {activeOrder && (
        <section
          aria-label="Active order status"
          className={`fixed bottom-0 left-0 right-0 z-30 border-t-2 bg-[var(--hd-surface)] shadow-[0_-8px_30px_rgba(0,0,0,0.12)] ${
            isPendingAcceptance
              ? 'border-amber-500'
              : 'border-[#0C831F] dark:border-[#06B6D4]'
          }`}
        >
          <div className="mx-auto max-w-2xl px-3.5 py-3 sm:px-4">
            {/* Header Row */}
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex h-2 w-2 animate-pulse rounded-full ${
                      isPendingAcceptance
                        ? 'bg-amber-500'
                        : 'bg-[#0C831F] dark:bg-[#06B6D4]'
                    }`}
                  />
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                    {isPendingAcceptance
                      ? 'Awaiting Seller Acceptance'
                      : activeOrder.order.delivery_type === 'delivery'
                        ? `Delivery → Room ${activeOrder.order.consumer_room}`
                        : 'Self-Pickup'}
                    {' • '}Expires in{' '}
                    <span className="font-mono text-[var(--hd-text)]">
                      {formatCountdown(expiresInSec)}
                    </span>
                  </p>
                </div>
                <p className="truncate text-base font-black">
                  Seller Room {activeOrder.order.retailer_room} (
                  {activeOrder.retailer_name})
                </p>
              </div>

              <div className="flex items-center gap-2">
                {!isPendingAcceptance && activeOrder.secret_letter ? (
                  <div className="rounded-xl bg-[#F8CB46] px-3 py-1 text-center text-[#1C1C1C] dark:bg-[#06B6D4] dark:text-[#0B1120]">
                    <p className="text-[9px] font-extrabold uppercase tracking-wider">
                      Code
                    </p>
                    <p className="text-xl font-black leading-none">
                      {activeOrder.secret_letter}
                    </p>
                  </div>
                ) : (
                  <span className="rounded-xl bg-amber-100 px-2.5 py-1 text-[11px] font-extrabold text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                    Pending
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setStripExpanded((v) => !v)}
                  className="rounded-lg border border-[var(--hd-border)] px-2 py-1 text-[11px] font-bold text-[var(--hd-text-secondary)]"
                >
                  {stripExpanded ? 'Hide' : 'Details'}
                </button>
              </div>
            </div>

            {stripExpanded && (
              <div className="mt-2.5 space-y-2.5">
                {isPendingAcceptance ? (
                  <div className="rounded-xl border border-amber-400/50 bg-[var(--hd-amber-soft)] px-3 py-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
                    Waiting for Room {activeOrder.order.retailer_room} to accept
                    your request (₹{activeOrder.order.total_payable_inr}). Handover
                    code and UPI details unlock once accepted.
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="text-[var(--hd-text-secondary)]">UPI:</span>
                      <code className="font-mono font-bold">
                        {activeOrder.retailer_upi_id}
                      </code>
                      <button
                        type="button"
                        onClick={() => copyUpi(activeOrder.retailer_upi_id)}
                        className="rounded-md border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2 py-0.5 text-[11px] font-bold"
                      >
                        {copiedUpi ? 'Copied' : 'Copy'}
                      </button>
                    </div>
                    <span className="font-black">
                      Pay ₹{activeOrder.order.total_payable_inr}
                    </span>
                  </div>
                )}

                {/* Itemized List */}
                <ul className="max-h-24 space-y-1 overflow-y-auto text-xs">
                  {activeOrder.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center justify-between text-[var(--hd-text-secondary)]"
                    >
                      <span>
                        {item.product_name} × {item.quantity}
                      </span>
                      <span className="font-semibold text-[var(--hd-text)]">
                        ₹{item.line_total_inr}
                      </span>
                    </li>
                  ))}
                </ul>

                {/* Actions */}
                <div className="flex flex-wrap gap-2">
                  {canMarkReceived && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleOrderAction('received')}
                      className="flex-1 rounded-xl bg-[#0C831F] px-3 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      I received it
                    </button>
                  )}

                  {canReportNotResponding && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleOrderAction('not-responding')}
                      className="flex-1 rounded-xl border border-amber-500/60 bg-[var(--hd-amber-soft)] px-3 py-2 text-xs font-extrabold text-amber-900 transition active:scale-95 disabled:opacity-50 dark:text-amber-300"
                    >
                      Seller not responding
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleOrderAction('cancel')}
                    className="rounded-xl border border-red-400/60 bg-[var(--hd-danger-soft)] px-3 py-2 text-xs font-bold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                  >
                    {isPendingAcceptance ? 'Cancel Request' : 'Cancel Order'}
                  </button>
                </div>

                {!isPendingAcceptance &&
                  (!canMarkReceived || !canReportNotResponding) && (
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      {!canMarkReceived
                        ? `"I received it" appears in ${formatCountdown(
                            (BUYER_RECEIVED_FALLBACK_MS - elapsedMs) / 1000
                          )} • `
                        : ''}
                      {!canReportNotResponding
                        ? `"Seller not responding" appears in ${formatCountdown(
                            (BUYER_NOT_RESPONDING_FALLBACK_MS - elapsedMs) / 1000
                          )}`
                        : ''}
                    </p>
                  )}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
}
