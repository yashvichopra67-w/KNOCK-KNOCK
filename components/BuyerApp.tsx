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
} from '@/lib/engine/types';
import type { CatalogProductView } from '@/lib/engine/engine';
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
  const [catalog, setCatalog] = useState<CatalogProductView[]>([]);
  const [onlineSellersCount, setOnlineSellersCount] = useState<number | null>(
    null
  );
  const [eligibleSellersCount, setEligibleSellersCount] = useState<number>(0);
  const [deliverySellersCount, setDeliverySellersCount] = useState<number>(0);
  const [loaded, setLoaded] = useState(false);

  const [consumer, setConsumer] = useState<ConsumerDevice | null>(null);
  const [activeOrder, setActiveOrder] = useState<BuyerOrderView | null>(null);
  const [recentOrders, setRecentOrders] = useState<BuyerOrderView[]>([]);
  const [rewardClaims, setRewardClaims] = useState<RewardClaim[]>([]);

  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<'all' | ProductCategory>('all');
  const [bag, setBag] = useState<Record<string, number>>({});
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

  const refreshData = useCallback(async (devId: string) => {
    const [catRes, buyerRes] = await Promise.all([
      fetch('/api/catalog', { cache: 'no-store' }),
      fetch(`/api/buyer?device_id=${encodeURIComponent(devId)}`, {
        cache: 'no-store',
      }),
    ]);

    if (catRes.ok) {
      const catJson = await catRes.json();
      setCatalog(catJson.products ?? []);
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
    const poll = setInterval(() => {
      void refreshData(deviceId);
    }, 5000);
    return () => clearInterval(poll);
  }, [deviceId, refreshData]);

  useEffect(() => {
    const init = setTimeout(() => setNowMs(Date.now()), 0);
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      clearTimeout(init);
      clearInterval(tick);
    };
  }, []);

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

  const productMap = useMemo(
    () => new Map(catalog.map((p) => [p.id, p])),
    [catalog]
  );

  const bagItems = useMemo(() => {
    return Object.entries(bag)
      .filter(([, qty]) => qty > 0)
      .map(([productId, quantity]) => {
        const product = productMap.get(productId);
        return product ? { product, quantity } : null;
      })
      .filter(
        (x): x is { product: CatalogProductView; quantity: number } =>
          x !== null
      );
  }, [bag, productMap]);

  const bagCount = bagItems.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = bagItems.reduce(
    (sum, item) => sum + item.product.uniform_price_inr * item.quantity,
    0
  );
  const deliveryFee = deliveryType === 'delivery' ? 5 : 0;
  const totalPayable = subtotal + deliveryFee;

  const effectiveNowMs = nowMs > 0 ? nowMs + serverOffsetMs : 0;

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

  const isOrderingLocked = Boolean(activeOrder) || isConsumerFrozen;

  const updateBagQty = (productId: string, delta: number) => {
    if (isOrderingLocked) return;
    setBanner(null);
    setBag((prev) => {
      const nextQty = Math.max(0, (prev[productId] ?? 0) + delta);
      if (nextQty === 0) {
        const copy = { ...prev };
        delete copy[productId];
        return copy;
      }
      return { ...prev, [productId]: nextQty };
    });
  };

  const adjustBlockingItem = (productId: string, maxAllowed: number) => {
    setBag((prev) => {
      const copy = { ...prev };
      if (maxAllowed <= 0) {
        delete copy[productId];
      } else {
        copy[productId] = maxAllowed;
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
          items: bagItems.map((b) => ({
            product_id: b.product.id,
            quantity: b.quantity,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setShowConfirm(false);
        setBanner({
          type: 'error',
          text: json.error ?? 'Failed to place order.',
          diagnostics: json.diagnostics ?? null,
        });
        void refreshData(deviceId);
        return;
      }
      setBag({});
      setShowConfirm(false);
      setStripExpanded(true);
      setBanner({
        type: 'success',
        text: `Order routed to Room ${json.order_view.order.retailer_room}! Show letter "${json.order_view.secret_letter}" at handover.`,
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
        setBanner({
          type: 'info',
          text: json.consumer?.frozen_until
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
            text: `Order rerouted to Room ${json.rerouted_order.order.retailer_room}!`,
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
  const filteredProducts = catalog.filter((p) => {
    const matchesCategory = category === 'all' || p.category === category;
    const matchesSearch =
      !normalizedSearch ||
      p.name.toLowerCase().includes(normalizedSearch) ||
      p.category.toLowerCase().includes(normalizedSearch);
    return matchesCategory && matchesSearch;
  });

  const streakCount = consumer?.current_streak ?? 0;
  const streakProgressPct = Math.min(
    100,
    Math.round((streakCount / STREAK_REWARD_THRESHOLD) * 100)
  );

  const activeCreatedMs = activeOrder
    ? new Date(activeOrder.order.created_at).getTime()
    : 0;
  const activeExpiresMs = activeOrder
    ? new Date(activeOrder.order.expires_at).getTime()
    : 0;
  const elapsedMs =
    activeOrder && effectiveNowMs > 0
      ? Math.max(0, effectiveNowMs - activeCreatedMs)
      : 0;
  const expiresInSec =
    activeOrder && effectiveNowMs > 0
      ? Math.max(0, (activeExpiresMs - effectiveNowMs) / 1000)
      : 0;
  const canMarkReceived = elapsedMs >= BUYER_RECEIVED_FALLBACK_MS;
  const canReportNotResponding =
    elapsedMs >= BUYER_NOT_RESPONDING_FALLBACK_MS;

  const noSellersOnline = loaded && onlineSellersCount === 0;
  const allFilteredOutOfStock =
    filteredProducts.length > 0 &&
    filteredProducts.every((p) => p.max_single_room_quantity === 0);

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
        {/* 24-Hour Strike Freeze Screen */}
        {isConsumerFrozen && (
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
              <strong>resets to 0</strong> on buyer cancellation.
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
              Active Order Locked — Room {activeOrder.order.retailer_room} in
              progress
            </p>
            <p className="mt-0.5 text-[var(--hd-text-secondary)]">
              You can place one order at a time. Complete or cancel your current
              order below before starting another bag.
            </p>
          </section>
        )}

        {/* Feedback & Multi-Item Single-Room Split Guidance */}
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
                  <p className="font-bold">
                    Single-Room Fulfillment Guidance
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--hd-text-secondary)]">
                    Every order must come from a single seller room. Adjust or
                    remove the blocking item(s) below — a second order can follow
                    once the first completes.
                  </p>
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
                            In bag: {item.requested_quantity} • Max in 1 room:{' '}
                            {item.max_available_in_any_eligible_room} (
                            {item.reason === 'split_across_rooms'
                              ? 'split across rooms'
                              : 'insufficient stock'}
                            )
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            adjustBlockingItem(
                              item.product_id,
                              item.reason === 'split_across_rooms'
                                ? 0
                                : item.max_available_in_any_eligible_room
                            )
                          }
                          className="shrink-0 rounded-lg bg-[#0C831F] px-2.5 py-1 text-[11px] font-bold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                        >
                          {item.reason === 'split_across_rooms' ||
                          item.max_available_in_any_eligible_room === 0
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
                className="font-bold underline text-[#0C831F] dark:text-[#06B6D4]"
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
                Stock will refresh automatically every 5 seconds as soon as a
                room becomes free.
              </p>
            </section>
          )}

        {/* Search & 5-Item Category Row */}
        <section className="space-y-2.5">
          <div className="relative">
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search Maggi, Lays, Sting, Pen..."
              aria-label="Search catalog products"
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

        {/* 2-Column Product Grid */}
        {filteredProducts.length === 0 ? (
          <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-6 text-center text-xs text-[var(--hd-text-secondary)]">
            <p className="font-bold text-[var(--hd-text)]">
              No matching items found
            </p>
            <p className="mt-1">
              Try clearing your search or switching back to &ldquo;All&rdquo;.
            </p>
          </section>
        ) : (
          <>
            {allFilteredOutOfStock && !noSellersOnline && (
              <section className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3.5 py-2.5 text-xs text-[var(--hd-text-secondary)]">
                All items in this view are currently <strong>out of stock</strong>{' '}
                across open eligible rooms.
              </section>
            )}
            <section className="grid grid-cols-2 gap-3">
              {filteredProducts.map((product) => {
                const inBag = bag[product.id] ?? 0;
                const available = product.max_single_room_quantity > 0;
                const canIncrement =
                  available &&
                  !isOrderingLocked &&
                  inBag < product.max_single_room_quantity;

                return (
                  <article
                    key={product.id}
                    className={`flex flex-col justify-between rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-3 shadow-xs transition ${
                      !available ? 'opacity-70' : ''
                    }`}
                  >
                    <div>
                      <ProductTile
                        name={product.name}
                        category={product.category}
                        iconKey={product.icon_key}
                        imageUrl={product.image_url}
                        size="lg"
                      />

                      <div className="mt-2.5">
                        <h3 className="line-clamp-2 min-h-[2.25rem] text-sm font-bold leading-snug">
                          {product.name}
                        </h3>
                        <p className="mt-1 text-[11px] font-medium text-[var(--hd-text-secondary)]">
                          {available
                            ? `Max ${product.max_single_room_quantity} in 1 room`
                            : 'Out of stock'}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-1.5">
                      <span className="text-base font-black">
                        ₹{product.uniform_price_inr}
                      </span>

                      {inBag > 0 ? (
                        <div className="flex items-center gap-1 rounded-xl bg-[#0C831F] p-0.5 text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                          <button
                            type="button"
                            disabled={isOrderingLocked}
                            onClick={() => updateBagQty(product.id, -1)}
                            aria-label={`Decrease ${product.name}`}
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
                            onClick={() => updateBagQty(product.id, 1)}
                            aria-label={`Increase ${product.name}`}
                            className="flex h-7 w-7 items-center justify-center rounded-lg text-sm font-black hover:bg-black/10 disabled:opacity-40"
                          >
                            +
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={!available || isOrderingLocked}
                          onClick={() => updateBagQty(product.id, 1)}
                          className="rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-1.5 text-xs font-extrabold text-[#0C831F] transition active:scale-95 disabled:border-[var(--hd-border)] disabled:bg-[var(--hd-surface-muted)] disabled:text-[var(--hd-text-secondary)] dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4] dark:disabled:border-[var(--hd-border)] dark:disabled:bg-[var(--hd-surface-muted)] dark:disabled:text-[var(--hd-text-secondary)]"
                        >
                          {!available
                            ? 'Out'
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
          </>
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
            HostelDrop • Zero-login room-to-room snacks •{' '}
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
      {bagCount > 0 && !activeOrder && !showConfirm && !isConsumerFrozen && (
        <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-[var(--hd-border)] bg-[var(--hd-surface)]/95 p-3 backdrop-blur-md">
          <div className="mx-auto flex max-w-2xl items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-[var(--hd-text-secondary)]">
                {bagCount} item{bagCount > 1 ? 's' : ''} •{' '}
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

      {/* Confirm Order Sheet */}
      {showConfirm && bagItems.length > 0 && (
        <div
          className="fixed inset-0 z-40 flex items-end justify-center bg-black/55 p-0 sm:items-center sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-sheet-title"
        >
          <div className="w-full max-w-md rounded-t-3xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 shadow-2xl sm:rounded-3xl">
            <div className="flex items-center justify-between">
              <h2 id="confirm-sheet-title" className="text-lg font-black">
                Confirm Order
              </h2>
              <button
                type="button"
                onClick={() => setShowConfirm(false)}
                className="rounded-lg px-2.5 py-1 text-xs font-bold text-[var(--hd-text-secondary)] hover:bg-[var(--hd-surface-muted)]"
              >
                Close
              </button>
            </div>

            <ul className="mt-3 max-h-48 divide-y divide-[var(--hd-border)] overflow-y-auto text-sm">
              {bagItems.map(({ product, quantity }) => (
                <li
                  key={product.id}
                  className="flex items-center justify-between py-2"
                >
                  <span className="font-medium">
                    {product.name}{' '}
                    <span className="text-xs text-[var(--hd-text-secondary)]">
                      × {quantity}
                    </span>
                  </span>
                  <span className="font-bold">
                    ₹{product.uniform_price_inr * quantity}
                  </span>
                </li>
              ))}
            </ul>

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
              <strong>Important:</strong> Cancelling after room assignment{' '}
              <strong>resets your 20-order streak to 0</strong> and adds{' '}
              <strong>1 strike</strong> (2 strikes in 24h freezes this device
              for 24 hours).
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
              {busy
                ? 'Assigning Seller Room...'
                : `Place Single-Room Order • ₹${totalPayable}`}
            </button>
          </div>
        </div>
      )}

      {/* Pinned Bottom Active Order Strip */}
      {activeOrder && (
        <section
          aria-label="Active order status"
          className="fixed bottom-0 left-0 right-0 z-30 border-t-2 border-[#0C831F] bg-[var(--hd-surface)] shadow-[0_-8px_30px_rgba(0,0,0,0.12)] dark:border-[#06B6D4]"
        >
          <div className="mx-auto max-w-2xl px-3.5 py-3 sm:px-4">
            {/* Header Row */}
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-2 w-2 animate-pulse rounded-full bg-[#0C831F] dark:bg-[#06B6D4]" />
                  <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                    {activeOrder.order.delivery_type === 'delivery'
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
                <div className="rounded-xl bg-[#F8CB46] px-3 py-1 text-center text-[#1C1C1C] dark:bg-[#06B6D4] dark:text-[#0B1120]">
                  <p className="text-[9px] font-extrabold uppercase tracking-wider">
                    Code
                  </p>
                  <p className="text-xl font-black leading-none">
                    {activeOrder.secret_letter}
                  </p>
                </div>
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
                {/* UPI & Total */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--hd-text-secondary)]">UPI:</span>
                    <code className="font-mono font-bold">
                      {activeOrder.retailer_upi_id}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyUpi(activeOrder.retailer_upi_id)}
                      className="rounded-md bg-[var(--hd-surface)] px-2 py-0.5 text-[11px] font-bold border border-[var(--hd-border)]"
                    >
                      {copiedUpi ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <span className="font-black">
                    Pay ₹{activeOrder.order.total_payable_inr}
                  </span>
                </div>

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
                    Cancel Order
                  </button>
                </div>

                {(!canMarkReceived || !canReportNotResponding) && (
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
