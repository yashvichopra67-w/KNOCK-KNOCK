'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BlindBundleMatchResult,
  BlindStorefrontProduct,
  BuyerOrderView,
  ConsumerDevice,
  DeliveryType,
  ProductCategory,
  RewardClaim,
  RoutingDiagnostics,
  SpinRewardClaim,
  SpinRewardSettings,
  SpinWheelResult,
} from '@/lib/engine/types';
import {
  BUYER_NOT_RESPONDING_FALLBACK_MS,
  BUYER_RECEIVED_FALLBACK_MS,
  DEFAULT_SPIN_REWARD_DESCRIPTION,
  DEFAULT_SPIN_REWARD_TITLE,
  STREAK_REWARD_THRESHOLD,
  STRIKE_WINDOW_MS,
} from '@/lib/engine/constants';
import { formatCountdown, formatISTDateTime } from '@/lib/format';
import { Masthead } from './Masthead';
import { ProductTile } from './ProductTile';
import { SpinWheelModal } from './SpinWheelModal';
import { WhatsAppHandoffModal } from './WhatsAppHandoffModal';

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
  const [products, setProducts] = useState<BlindStorefrontProduct[]>([]);
  const [onlineSellersCount, setOnlineSellersCount] = useState<number | null>(
    null
  );
  const [eligibleSellersCount, setEligibleSellersCount] = useState<number>(0);
  const [deliverySellersCount, setDeliverySellersCount] = useState<number>(0);
  const [loaded, setLoaded] = useState(false);

  const [isBuyerAuthenticated, setIsBuyerAuthenticated] = useState(false);
  const [buyerRoomInput, setBuyerRoomInput] = useState('');
  const [buyerNameInput, setBuyerNameInput] = useState('');
  const [phoneInput, setPhoneInput] = useState('');
  const [otpInput, setOtpInput] = useState('');
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpNormalizedPhone, setOtpNormalizedPhone] = useState('');
  const [otpNormalizedRoom, setOtpNormalizedRoom] = useState('');
  const [resendAtMs, setResendAtMs] = useState<number>(0);
  const [otpBusy, setOtpBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{
    type: 'error' | 'success' | 'info';
    text: string;
  } | null>(null);

  const [consumer, setConsumer] = useState<ConsumerDevice | null>(null);
  const [activeOrder, setActiveOrder] = useState<BuyerOrderView | null>(null);
  const [recentOrders, setRecentOrders] = useState<BuyerOrderView[]>([]);
  const [rewardClaims, setRewardClaims] = useState<RewardClaim[]>([]);
  const [spinSettings, setSpinSettings] = useState<SpinRewardSettings>({
    reward_title: DEFAULT_SPIN_REWARD_TITLE,
    reward_description: DEFAULT_SPIN_REWARD_DESCRIPTION,
    win_probability_pct: 10,
    updated_at: '',
  });
  const [spinClaims, setSpinClaims] = useState<SpinRewardClaim[]>([]);
  const [spinModalOpen, setSpinModalOpen] = useState(false);
  const [whatsAppModalOpen, setWhatsAppModalOpen] = useState(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [category, setCategory] = useState<'all' | ProductCategory>('all');
  // Bag keys are strictly neutral product_id (zero seller identifiers in client state)
  const [bag, setBag] = useState<Record<string, number>>({});
  const [candidateToken, setCandidateToken] = useState<string | null>(null);
  const [syncedBundle, setSyncedBundle] = useState<{
    key: string;
    result: BlindBundleMatchResult;
  } | null>(null);

  const [deliveryType, setDeliveryType] = useState<DeliveryType>('pickup');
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
  const otpRoomInputRef = useRef<HTMLInputElement | null>(null);
  const candidateTokenRef = useRef<string | null>(null);
  const bundleReqSeqRef = useRef(0);
  const autoOpenedWhatsAppIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    candidateTokenRef.current = candidateToken;
  }, [candidateToken]);

  const refreshData = useCallback(async (devId: string) => {
    const [catRes, buyerRes] = await Promise.all([
      fetch('/api/catalog', { cache: 'no-store' }),
      fetch(`/api/buyer?device_id=${encodeURIComponent(devId)}`, {
        cache: 'no-store',
      }),
    ]);

    if (catRes.ok) {
      const catJson = await catRes.json();
      setProducts(catJson.products ?? []);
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
      if (buyerJson.consumer?.room_number) {
        window.localStorage.setItem(
          ROOM_STORAGE_KEY,
          buyerJson.consumer.room_number
        );
        setSavedRoom(buyerJson.consumer.room_number);
      }
      const nextActiveOrder: BuyerOrderView | null =
        buyerJson.active_order ?? null;
      setIsBuyerAuthenticated(Boolean(buyerJson.authenticated));
      setConsumer(buyerJson.consumer ?? null);
      setActiveOrder(nextActiveOrder);
      setRecentOrders(buyerJson.recent_orders ?? []);
      setRewardClaims(buyerJson.reward_claims ?? []);
      if (buyerJson.spin_settings) {
        setSpinSettings(buyerJson.spin_settings);
      }
      setSpinClaims(buyerJson.spin_claims ?? []);
      if (
        nextActiveOrder &&
        nextActiveOrder.order.status === 'active' &&
        nextActiveOrder.order.delivery_type === 'delivery' &&
        !autoOpenedWhatsAppIdsRef.current.has(nextActiveOrder.order.id)
      ) {
        autoOpenedWhatsAppIdsRef.current.add(nextActiveOrder.order.id);
        setWhatsAppModalOpen(true);
      }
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

  // Silent blind seller bundling whenever bag, deliveryType, or savedRoom changes
  const bagEntriesKey = useMemo(
    () =>
      Object.entries(bag)
        .filter(([, qty]) => qty > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([pid, qty]) => `${pid}:${qty}`)
        .join('|'),
    [bag]
  );

  const bundleContextKey = `${bagEntriesKey}::${deliveryType}::${savedRoom.trim()}`;
  const sameSellerBundle =
    bagEntriesKey && syncedBundle?.key === bundleContextKey
      ? syncedBundle.result
      : null;
  const bundleSyncing =
    Boolean(bagEntriesKey) && syncedBundle?.key !== bundleContextKey;

  useEffect(() => {
    if (!bagEntriesKey) {
      bundleReqSeqRef.current += 1;
      return;
    }

    const items = bagEntriesKey.split('|').map((pair) => {
      const [product_id, qtyStr] = pair.split(':');
      return { product_id, quantity: Number(qtyStr) };
    });

    const seq = ++bundleReqSeqRef.current;
    const controller = new AbortController();

    void fetch('/api/catalog/same-seller', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        items,
        delivery_type: deliveryType,
        consumer_room: savedRoom.trim() || null,
        device_id: deviceId || undefined,
        candidate_token: candidateTokenRef.current,
      }),
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as BlindBundleMatchResult;
      })
      .then((data) => {
        if (seq !== bundleReqSeqRef.current || !data) return;
        setCandidateToken(data.candidate_token ?? null);
        setSyncedBundle({ key: bundleContextKey, result: data });
      })
      .catch(() => {
        // Ignore aborted sync calls
      });

    return () => controller.abort();
  }, [bagEntriesKey, bundleContextKey, deliveryType, savedRoom, deviceId]);

  const handleRequestBuyerOtp = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!buyerRoomInput.trim() || !phoneInput.trim()) return;
    setOtpBusy(true);
    setAuthMsg(null);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'buyer',
          room_number: buyerRoomInput.trim(),
          phone_number: phoneInput.trim(),
          mode: 'signin',
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (typeof json.retry_after_seconds === 'number') {
          setResendAtMs(Date.now() + json.retry_after_seconds * 1000);
        }
        setAuthMsg({ type: 'error', text: json.error ?? 'Failed to send OTP.' });
        return;
      }
      setOtpChallengeId(json.challenge_id);
      setOtpNormalizedPhone(json.phone_number);
      setOtpNormalizedRoom(json.room_number ?? buyerRoomInput.trim());
      if (json.resend_available_at) {
        setResendAtMs(new Date(json.resend_available_at).getTime());
      } else {
        setResendAtMs(Date.now() + 60_000);
      }
      setAuthMsg({
        type: 'info',
        text: `6-digit OTP sent via SMS to ${json.phone_number}${json.sender_number ? ` (from ${json.sender_number})` : ''}. Valid for 10 minutes.`,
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
          room_number: otpNormalizedRoom || buyerRoomInput.trim(),
          phone_number: otpNormalizedPhone || phoneInput.trim(),
          name: buyerNameInput.trim() || undefined,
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
      if (json.consumer?.room_number) {
        window.localStorage.setItem(ROOM_STORAGE_KEY, json.consumer.room_number);
        setSavedRoom(json.consumer.room_number);
      }
      setIsBuyerAuthenticated(true);
      setConsumer(json.consumer);
      setOtpChallengeId(null);
      setOtpInput('');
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
      if (!isBuyerAuthenticated || !consumer?.room_number?.trim()) {
        setBanner({
          type: 'info',
          text: 'Room-to-Room Service requires logging in with your room number first. Verify your room & mobile above before proceeding.',
        });
        setTimeout(() => otpRoomInputRef.current?.focus(), 60);
      } else {
        setRoomPromptOpen(true);
      }
    }
  };

  const productMap = useMemo(
    () => new Map(products.map((p) => [p.id, p])),
    [products]
  );

  const matchedBagMetaMap = useMemo(() => {
    const map = new Map<string, { price_inr: number; max_quantity: number }>();
    if (sameSellerBundle?.matched) {
      for (const item of sameSellerBundle.bag_items) {
        map.set(item.product_id, {
          price_inr: item.price_inr,
          max_quantity: item.max_quantity,
        });
      }
    }
    return map;
  }, [sameSellerBundle]);

  const bagItems = useMemo(() => {
    return Object.entries(bag)
      .filter(([, qty]) => qty > 0)
      .map(([productId, quantity]) => {
        const product = productMap.get(productId);
        if (!product) return null;
        const matchedMeta = matchedBagMetaMap.get(productId);
        return {
          product,
          quantity,
          unitPrice: matchedMeta?.price_inr ?? product.price_inr,
          maxQuantity:
            matchedMeta?.max_quantity ?? product.max_single_room_quantity,
        };
      })
      .filter(
        (
          x
        ): x is {
          product: BlindStorefrontProduct;
          quantity: number;
          unitPrice: number;
          maxQuantity: number;
        } => x !== null
      );
  }, [bag, productMap, matchedBagMetaMap]);

  const bagCount = bagItems.reduce((sum, item) => sum + item.quantity, 0);
  const subtotal = bagItems.reduce(
    (sum, item) => sum + item.unitPrice * item.quantity,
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

  const hasLoggedInRoomSession = Boolean(
    isBuyerAuthenticated && consumer?.room_number?.trim()
  );

  const requiresBuyerLogin =
    deliveryType === 'delivery' && !hasLoggedInRoomSession;

  const isOrderingLocked =
    Boolean(activeOrder) ||
    isConsumerFrozen ||
    isConsumerBlocked ||
    requiresBuyerLogin;

  const updateBagQty = (
    productId: string,
    delta: number,
    maxAllowed: number
  ) => {
    if (requiresBuyerLogin) {
      setBanner({
        type: 'error',
        text: 'Room-to-Room Service requires logging in with your room number first (above), or switch to Go and Pick Up (no login needed).',
      });
      setTimeout(() => otpRoomInputRef.current?.focus(), 60);
      return;
    }
    if (isOrderingLocked) return;
    setBanner(null);

    const current = bag[productId] ?? 0;
    const cap = maxAllowed > 0 ? maxAllowed : current;
    const nextQty = Math.min(cap, Math.max(0, current + delta));
    const nextBag = { ...bag };
    if (nextQty === 0) {
      delete nextBag[productId];
    } else {
      nextBag[productId] = nextQty;
    }
    setBag(nextBag);
    if (Object.keys(nextBag).length === 0) {
      setCandidateToken(null);
      setSyncedBundle(null);
    }
  };

  const adjustBlockingItem = (productId: string, maxAllowed: number) => {
    const nextBag = { ...bag };
    if (maxAllowed <= 0) {
      delete nextBag[productId];
    } else {
      nextBag[productId] = maxAllowed;
    }
    setBag(nextBag);
    if (Object.keys(nextBag).length === 0) {
      setCandidateToken(null);
      setSyncedBundle(null);
    }
    setBanner(null);
  };

  const handlePlaceOrder = async () => {
    if (!deviceId || bagItems.length === 0 || isOrderingLocked) return;
    const effectiveDeliveryRoom =
      consumer?.room_number?.trim() || savedRoom.trim();
    if (deliveryType === 'delivery' && !effectiveDeliveryRoom) {
      setBanner({
        type: 'info',
        text: 'Room-to-Room Service requires logging in with your room number above first.',
      });
      setTimeout(() => otpRoomInputRef.current?.focus(), 60);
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
          consumer_room:
            deliveryType === 'delivery'
              ? effectiveDeliveryRoom
              : savedRoom.trim() || null,
          candidate_token: candidateToken,
          items: bagItems.map((b) => ({
            product_id: b.product.id,
            quantity: b.quantity,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setBanner({
          type: 'error',
          text: json.error ?? 'Failed to place order.',
          diagnostics: json.diagnostics ?? null,
        });
        void refreshData(deviceId);
        return;
      }
      setBag({});
      setCandidateToken(null);
      setSyncedBundle(null);
      setStripExpanded(true);
      const isNowActive = json.order_view?.order?.status === 'active';
      const isDeliveryOrder = json.order_view?.order?.delivery_type === 'delivery';
      setBanner({
        type: isNowActive ? 'success' : 'info',
        text: isNowActive
          ? isDeliveryOrder
            ? `Order confirmed! Seller phone ${json.order_view.retailer_phone ?? ''} revealed — open WhatsApp to coordinate delivery and show code "${json.order_view.secret_letter}" at handover.`
            : `Order confirmed in Room ${json.order_view.order.retailer_room}! Show letter "${json.order_view.secret_letter}" at handover.`
          : 'Order request sent! Seller details, UPI ID, full bill & handover code will unlock as soon as the seller accepts.',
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
            text: 'Order request rerouted to another eligible seller!',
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

  const handleSpinComplete = async (result: SpinWheelResult) => {
    setConsumer(result.consumer);
    setBanner({
      type: result.outcome === 'win' ? 'success' : 'info',
      text:
        result.outcome === 'win'
          ? `Reward Won: ${result.reward_title}! Logged for Admin fulfillment.`
          : 'No reward on this spin — better luck next time! Keep ordering to build your next 20-order streak.',
    });
    if (deviceId) {
      await refreshData(deviceId);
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
  const filteredProducts = products.filter((p) => {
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

  const isPendingAcceptance =
    activeOrder?.order.status === 'pending_acceptance';
  const isOrderActiveConfirmed = activeOrder?.order.status === 'active';
  const activeRefCreatedMs = activeOrder
    ? new Date(
        activeOrder.order.accepted_at ?? activeOrder.order.created_at
      ).getTime()
    : 0;
  const activeExpiresMs = activeOrder
    ? new Date(activeOrder.order.expires_at).getTime()
    : 0;
  const elapsedMs =
    activeOrder && isOrderActiveConfirmed && effectiveNowMs > 0
      ? Math.max(0, effectiveNowMs - activeRefCreatedMs)
      : 0;
  const expiresInSec =
    activeOrder && effectiveNowMs > 0
      ? Math.max(0, (activeExpiresMs - effectiveNowMs) / 1000)
      : 0;
  const canMarkReceived =
    isOrderActiveConfirmed && elapsedMs >= BUYER_RECEIVED_FALLBACK_MS;
  const canReportNotResponding =
    isOrderActiveConfirmed && elapsedMs >= BUYER_NOT_RESPONDING_FALLBACK_MS;

  const noSellersOnline = loaded && onlineSellersCount === 0;
  const sameSellerItems = sameSellerBundle?.same_seller_items ?? [];
  const bagHasSplitWarning =
    bagCount > 0 &&
    !bundleSyncing &&
    sameSellerBundle !== null &&
    !sameSellerBundle.matched;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hd-bg)] text-[var(--hd-text)]">
      <Masthead
        variant="consumer"
        onlineSellersCount={onlineSellersCount}
      />

      <main
        className={`mx-auto flex w-full max-w-2xl flex-1 flex-col gap-3.5 px-3.5 py-4 sm:px-4 ${
          activeOrder ? 'pb-72' : bagCount > 0 ? 'pb-36' : 'pb-12'
        }`}
      >
        {/* One-Time Phone & Room Login Verification Card (Room-to-Room Service Only — Go & Pick Up needs no login) */}
        {loaded && requiresBuyerLogin && (
          <section className="rounded-2xl border-2 border-[#0C831F] bg-[var(--hd-surface)] p-4 shadow-sm dark:border-[#06B6D4]">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <span className="inline-flex items-center rounded-full bg-[#0C831F] px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                  Room Login Required • Room-to-Room Service
                </span>
                <h1 className="mt-1.5 text-base font-black">
                  Log In With Your Room Number &amp; Mobile OTP
                </h1>
                <p className="mt-0.5 text-xs text-[var(--hd-text-secondary)]">
                  Required for Room-to-Room Service (+₹5). Each room belongs to
                  one account — or switch to Go and Pick Up with zero login.
                </p>
              </div>
              <button
                type="button"
                onClick={() => selectFulfillment('pickup')}
                className="shrink-0 rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-1.5 text-[11px] font-extrabold text-[#0C831F] transition hover:opacity-85 dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
              >
                Use Go and Pick Up (No Login)
              </button>
            </div>

            {authMsg && (
              <div
                className={`mt-3 rounded-xl border p-2.5 text-xs font-semibold ${
                  authMsg.type === 'error'
                    ? 'border-red-400/50 bg-[var(--hd-danger-soft)] text-red-700 dark:text-red-300'
                    : 'border-emerald-400/50 bg-[var(--hd-success-soft)] text-emerald-800 dark:text-cyan-200'
                }`}
              >
                <p>{authMsg.text}</p>
                {authMsg.type === 'error' &&
                  /room|admin|available|in use|registered/i.test(authMsg.text) && (
                    <p className="mt-1 text-[11px] font-bold opacity-90">
                      Room taken or entered the wrong room number? Coordinate
                      with Admin (customer service) to release or reassign the
                      room.
                    </p>
                  )}
              </div>
            )}

            {!otpChallengeId ? (
              <form
                onSubmit={handleRequestBuyerOtp}
                className="mt-3 space-y-2.5"
              >
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <input
                    ref={otpRoomInputRef}
                    type="text"
                    required
                    placeholder="Room No. (e.g. 611)"
                    aria-label="Room Number"
                    value={buyerRoomInput}
                    onChange={(e) => setBuyerRoomInput(e.target.value)}
                    className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                  <input
                    type="tel"
                    required
                    inputMode="tel"
                    placeholder="Mobile No. (e.g. 9876543210)"
                    aria-label="Mobile Number"
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                  <input
                    type="text"
                    placeholder="Name (optional)"
                    aria-label="Name (optional)"
                    value={buyerNameInput}
                    onChange={(e) => setBuyerNameInput(e.target.value)}
                    className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                </div>
                <button
                  type="submit"
                  disabled={
                    otpBusy || !buyerRoomInput.trim() || !phoneInput.trim()
                  }
                  className="rounded-xl bg-[#0C831F] px-4 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  {otpBusy ? 'Sending SMS...' : 'Send 6-Digit SMS OTP'}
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
                  disabled={otpBusy || (nowMs > 0 && resendAtMs > nowMs)}
                  onClick={() => void handleRequestBuyerOtp()}
                  className="rounded-xl border border-[var(--hd-border)] px-3 py-2 text-xs font-bold text-[var(--hd-text)] disabled:opacity-50"
                >
                  {nowMs > 0 && resendAtMs > nowMs
                    ? `Resend in ${Math.ceil((resendAtMs - nowMs) / 1000)}s`
                    : 'Resend OTP'}
                </button>
                <button
                  type="button"
                  disabled={otpBusy}
                  onClick={() => {
                    setOtpChallengeId(null);
                    setOtpInput('');
                    setResendAtMs(0);
                  }}
                  className="rounded-xl border border-[var(--hd-border)] px-3 py-2 text-xs font-bold text-[var(--hd-text-secondary)]"
                >
                  Change Room / Phone
                </button>
              </form>
            )}
          </section>
        )}

        {loaded && isBuyerAuthenticated && consumer?.phone_number && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3.5 py-2 text-[11px]">
            <span className="font-bold text-[var(--hd-text-secondary)]">
              Verified:{' '}
              {consumer.room_number && (
                <strong className="text-[var(--hd-text)]">
                  Room {consumer.room_number} •{' '}
                </strong>
              )}
              <strong className="font-mono text-[var(--hd-text)]">
                {consumer.phone_number}
              </strong>
              {consumer.display_name ? ` (${consumer.display_name})` : ''}
            </span>
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300">
              SMS Verified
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
                  This device accumulated {consumer?.strikes_count ?? 2}{' '}
                  cancellation strikes within 24 hours. New orders are frozen
                  until{' '}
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

        {/* Streak Spin Card */}
        <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <p className="text-xs font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                20-Order Streak Spin Wheel
              </p>
              <p className="mt-0.5 text-sm font-bold">
                {streakCount >= STREAK_REWARD_THRESHOLD
                  ? `Spin unlocked! Chance to win: ${spinSettings.reward_title}`
                  : `${STREAK_REWARD_THRESHOLD - streakCount} more completed order(s) to unlock Spin (${spinSettings.reward_title})`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <div className="shrink-0 rounded-xl bg-[#F8CB46]/25 px-3 py-1.5 text-right dark:bg-[#F59E0B]/20">
                <p className="text-lg font-black leading-none text-[#1C1C1C] dark:text-[#F59E0B]">
                  {streakCount}
                  <span className="text-xs font-bold text-[var(--hd-text-secondary)]">
                    {' '}
                    / {STREAK_REWARD_THRESHOLD}
                  </span>
                </p>
              </div>
              <button
                type="button"
                disabled={busy || streakCount < STREAK_REWARD_THRESHOLD || !deviceId}
                onClick={() => setSpinModalOpen(true)}
                className={`shrink-0 rounded-xl px-4 py-2 text-xs font-black transition active:scale-95 ${
                  streakCount >= STREAK_REWARD_THRESHOLD
                    ? 'bg-[#0C831F] text-white shadow-sm hover:opacity-95 dark:bg-[#06B6D4] dark:text-[#0B1120]'
                    : 'border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)] opacity-75'
                }`}
              >
                {streakCount >= STREAK_REWARD_THRESHOLD
                  ? '🎡 Spin'
                  : `🔒 Spin (${streakCount}/${STREAK_REWARD_THRESHOLD})`}
              </button>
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
              Streak increases by <strong>+1</strong> only on completed orders
              and <strong>resets to 0</strong> on active order cancellation.
            </span>
            <span className="font-semibold">
              Strikes: {activeStrikesCount}/2
            </span>
          </div>

          {spinClaims.length > 0 && (
            <div className="mt-3 space-y-1.5 border-t border-[var(--hd-border)] pt-2.5">
              <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                Recent Streak Spins
              </p>
              {spinClaims.slice(0, 3).map((spin) => (
                <div
                  key={spin.id}
                  className="flex items-center justify-between rounded-lg bg-[var(--hd-surface-muted)] px-2.5 py-1.5 text-xs"
                >
                  <span>
                    {spin.outcome === 'win' ? (
                      <>
                        🏆 Won <strong>{spin.reward_title}</strong>
                      </>
                    ) : (
                      'Spin result: No Reward'
                    )}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                      spin.status === 'fulfilled'
                        ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                        : spin.status === 'pending'
                          ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                          : 'bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    {spin.status === 'no_reward' ? 'no reward' : spin.status}
                  </span>
                </div>
              ))}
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
              Go and Pick Up • Self-Pickup (₹0)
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
              Room-to-Room Service (+₹5)
            </button>
          </div>

          {deliveryType === 'pickup' && !hasLoggedInRoomSession && (
            <p className="mt-2.5 text-[11px] font-semibold text-[#0C831F] dark:text-[#06B6D4]">
              No login required for Go and Pick Up — browse, add items, place
              your order, and complete handover directly.
            </p>
          )}

          {deliveryType === 'delivery' ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60 px-3 py-2">
              <div className="min-w-0 flex-1">
                {hasLoggedInRoomSession ? (
                  <>
                    <p className="text-[11px] font-bold text-[var(--hd-text)]">
                      Logged in for Room-to-Room Service: Room{' '}
                      <span className="font-mono font-black text-[#0C831F] dark:text-[#06B6D4]">
                        {consumer?.room_number}
                      </span>
                    </p>
                    <p className="text-[10px] text-[var(--hd-text-secondary)]">
                      Wrong room number? Coordinate with Admin (customer
                      service) to reassign your room.
                    </p>
                  </>
                ) : (
                  <p className="text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                    Room-to-Room Service requires logging in with your room
                    number above first.
                  </p>
                )}
                {loaded && deliverySellersCount === 0 && (
                  <p className="mt-0.5 text-[11px] text-[var(--hd-amber)]">
                    No online seller currently offers Room-to-Room delivery —
                    switch to Go and Pick Up or try again shortly.
                  </p>
                )}
              </div>
            </div>
          ) : (
            (roomPromptOpen || savedRoom) && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="buyer-room-input"
                    className="block text-[11px] font-bold text-[var(--hd-text)]"
                  >
                    Your Room (saved locally — never self-routed)
                  </label>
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
            )
          )}
        </section>

        {/* Active / Pending Order Locked State Notice */}
        {activeOrder && (
          <section className="rounded-2xl border border-[#F8CB46] bg-[#F8CB46]/15 p-3.5 text-xs dark:border-[#06B6D4]/50 dark:bg-[#06B6D4]/10">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold">
                {isPendingAcceptance
                  ? 'Order Request Pending — Waiting for an Eligible Seller to Accept'
                  : activeOrder.order.delivery_type === 'delivery'
                    ? `Active Room-to-Room Order — Seller Phone: ${activeOrder.retailer_phone || activeOrder.retailer_name}`
                    : `Active Order Confirmed — Room ${activeOrder.order.retailer_room} in progress`}
              </p>
              {!isPendingAcceptance &&
                activeOrder.order.delivery_type === 'delivery' && (
                  <button
                    type="button"
                    onClick={() => setWhatsAppModalOpen(true)}
                    className="rounded-lg bg-[#0C831F] px-3 py-1.5 text-[11px] font-extrabold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    Open WhatsApp Handoff
                  </button>
                )}
            </div>
            <p className="mt-0.5 text-[var(--hd-text-secondary)]">
              {isPendingAcceptance
                ? activeOrder.order.delivery_type === 'delivery'
                  ? 'Seller phone number, UPI ID, full receipt, and handover code will appear as soon as the seller accepts.'
                  : 'Seller room, UPI ID, full receipt, and handover code will appear as soon as the seller accepts.'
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
                  <p className="mt-0.5 text-[11px] text-[var(--hd-text-secondary)]">
                    Every order must come from a single seller room. Adjust or
                    remove blocking item(s) below — you can place a second order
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
                            In bag: {item.requested_quantity} • Available:{' '}
                            {item.max_available_in_any_eligible_room}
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
                Availability will refresh automatically as soon as a room becomes
                free.
              </p>
            </section>
          )}

        {/* Blind Single-Seller Bundling Shelf ("This seller also has") */}
        {bagCount > 0 && !activeOrder && sameSellerItems.length > 0 && (
          <section
            aria-label="This seller also has"
            className="rounded-2xl border border-[#0C831F]/40 bg-[#0C831F]/5 p-3.5 shadow-xs dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/10"
          >
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-xs font-black text-[#0C831F] dark:text-[#06B6D4]">
                  This seller also has
                </p>
                <p className="text-[11px] text-[var(--hd-text-secondary)]">
                  Add more from the same room into this single order (seller
                  stays hidden until confirmed)
                </p>
              </div>
              {bundleSyncing && (
                <span className="text-[10px] font-bold uppercase text-[var(--hd-text-secondary)]">
                  Syncing...
                </span>
              )}
            </div>

            <div className="no-scrollbar mt-2.5 flex gap-2.5 overflow-x-auto pb-1">
              {sameSellerItems.map((item) => (
                <div
                  key={item.product_id}
                  className="flex w-36 shrink-0 flex-col justify-between rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-2.5 shadow-xs"
                >
                  <div>
                    <ProductTile
                      name={item.name}
                      category={item.category}
                      iconKey={item.icon_key}
                      imageUrl={item.image_url}
                      size="md"
                    />
                    <p className="mt-2 line-clamp-2 min-h-[2rem] text-xs font-bold leading-snug">
                      {item.name}
                    </p>
                    <p className="mt-0.5 text-[10px] font-medium text-[var(--hd-text-secondary)]">
                      Same room • {item.max_quantity} left
                    </p>
                  </div>
                  <div className="mt-2 flex items-center justify-between gap-1">
                    <span className="text-xs font-black">₹{item.price_inr}</span>
                    <button
                      type="button"
                      disabled={isOrderingLocked}
                      onClick={() =>
                        updateBagQty(item.product_id, 1, item.max_quantity)
                      }
                      className="rounded-lg border border-[#0C831F] bg-[#0C831F]/10 px-2.5 py-1 text-[11px] font-extrabold text-[#0C831F] transition active:scale-95 disabled:opacity-40 dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                    >
                      + ADD
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Split-Across-Rooms Notice if user manually picked incompatible items */}
        {bagHasSplitWarning && (
          <section className="rounded-2xl border border-amber-500/60 bg-[var(--hd-amber-soft)] p-3 text-xs text-amber-900 dark:text-amber-200">
            <p className="font-bold">
              No single room currently holds all items in your bag together
            </p>
            <p className="mt-0.5 text-[11px] opacity-90">
              Adjust quantities or clear conflicting items so one seller room can
              fulfill your bag in a single order.
            </p>
          </section>
        )}

        {/* Search & Category Row */}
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

        {/* Anonymous Hostel Product Grid (Zero Seller Room / Name Pre-Order) */}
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
          <section className="grid grid-cols-2 gap-3">
            {filteredProducts.map((product) => {
              const inBag = bag[product.id] ?? 0;
              const matchedMeta = matchedBagMetaMap.get(product.id);
              const displayPrice = matchedMeta?.price_inr ?? product.price_inr;
              const maxAllowed =
                matchedMeta?.max_quantity ?? product.max_single_room_quantity;
              const available = product.max_single_room_quantity > 0;
              const canIncrement =
                available && !isOrderingLocked && inBag < maxAllowed;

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
                      <div className="flex flex-wrap items-center gap-1">
                        <span
                          className={`rounded-md px-1.5 py-0.5 text-[10px] font-extrabold ${
                            available
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                              : 'bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                          }`}
                        >
                          {available
                            ? 'Available in Hostel'
                            : product.is_busy_only
                              ? 'Seller Busy'
                              : 'Out of Stock'}
                        </span>
                        {available && product.delivery_available && (
                          <span className="rounded-md bg-[#F8CB46]/30 px-1.5 py-0.5 text-[10px] font-bold">
                            Delivery
                          </span>
                        )}
                      </div>
                      <h3 className="mt-1 line-clamp-2 min-h-[2.25rem] text-sm font-bold leading-snug">
                        {product.name}
                      </h3>
                      <p className="mt-0.5 text-[11px] font-medium text-[var(--hd-text-secondary)]">
                        {available
                          ? `Max ${maxAllowed} per order`
                          : product.is_busy_only
                            ? 'All stocked rooms busy'
                            : 'Currently out of stock'}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 flex items-center justify-between gap-1.5">
                    <span className="text-base font-black">
                      ₹{displayPrice}
                    </span>

                    {inBag > 0 ? (
                      <div className="flex items-center gap-1 rounded-xl bg-[#0C831F] p-0.5 text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                        <button
                          type="button"
                          disabled={isOrderingLocked}
                          onClick={() => updateBagQty(product.id, -1, maxAllowed)}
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
                          onClick={() => updateBagQty(product.id, 1, maxAllowed)}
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
                        onClick={() => updateBagQty(product.id, 1, maxAllowed)}
                        className="rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-1.5 text-xs font-extrabold text-[#0C831F] transition active:scale-95 disabled:border-[var(--hd-border)] disabled:bg-[var(--hd-surface-muted)] disabled:text-[var(--hd-text-secondary)] dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4] dark:disabled:border-[var(--hd-border)] dark:disabled:bg-[var(--hd-surface-muted)] dark:disabled:text-[var(--hd-text-secondary)]"
                      >
                        {product.is_busy_only
                          ? 'Busy'
                          : !available
                            ? 'Out'
                            : requiresBuyerLogin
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
                      {v.order.status === 'pending_acceptance'
                        ? 'Pending Seller Confirmation'
                        : v.order.delivery_type === 'delivery'
                          ? `Room-to-Room (${v.retailer_phone || v.retailer_name || 'Seller'})`
                          : v.order.retailer_room
                            ? `Room ${v.order.retailer_room}`
                            : 'Self-Pickup'}{' '}
                      • ₹{v.order.total_payable_inr}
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

      {/* Simple Sticky Bottom Cart Bar (No pre-order bill modal or seller details) */}
      {bagCount > 0 &&
        !activeOrder &&
        !isConsumerFrozen &&
        !isConsumerBlocked && (
          <div className="fixed bottom-0 left-0 right-0 z-30 border-t border-[var(--hd-border)] bg-[var(--hd-surface)]/95 px-3.5 py-3 backdrop-blur-md">
            <div className="mx-auto max-w-2xl">
              <div className="flex items-center justify-between gap-3">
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
                  disabled={busy || isOrderingLocked}
                  onClick={handlePlaceOrder}
                  className="rounded-xl bg-[#0C831F] px-5 py-2.5 text-sm font-extrabold text-white shadow-sm transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  {busy
                    ? 'Placing Order...'
                    : requiresBuyerLogin
                      ? 'Verify Above'
                      : 'Place Order'}
                </button>
              </div>
              <p className="mt-1.5 text-[11px] text-[var(--hd-text-secondary)]">
                Cancelling after room reveal resets your streak to 0.
              </p>
            </div>
          </div>
        )}

      {/* Pinned Bottom Pending / Active Order Strip */}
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
                  {isPendingAcceptance
                    ? 'Matching Seller — Approval Pending'
                    : activeOrder.order.delivery_type === 'delivery'
                      ? `${activeOrder.retailer_phone || 'Seller'} (${activeOrder.retailer_name})`
                      : `Seller Room ${activeOrder.order.retailer_room} (${activeOrder.retailer_name})`}
                </p>
              </div>

              <div className="flex items-center gap-2">
                {isOrderActiveConfirmed &&
                  activeOrder.order.delivery_type === 'delivery' && (
                    <button
                      type="button"
                      onClick={() => setWhatsAppModalOpen(true)}
                      className="rounded-xl bg-[#0C831F] px-2.5 py-1.5 text-[11px] font-extrabold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      WhatsApp
                    </button>
                  )}
                {isOrderActiveConfirmed && activeOrder.secret_letter ? (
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
                    Waiting for an eligible seller to accept your request (Total
                    ₹{activeOrder.order.total_payable_inr}).{' '}
                    {activeOrder.order.delivery_type === 'delivery'
                      ? 'Seller phone number'
                      : 'Seller room'}
                    , UPI ID, full receipt, and handover code are revealed only
                    once confirmed.
                  </div>
                ) : (
                  <>
                    {/* Revealed UPI & Total */}
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="text-[var(--hd-text-secondary)]">
                          UPI:
                        </span>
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

                    {/* Revealed Full Receipt / Bill */}
                    <div className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/50 px-3 py-2 text-xs">
                      <ul className="max-h-24 space-y-1 overflow-y-auto">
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
                      <div className="mt-1.5 space-y-0.5 border-t border-[var(--hd-border)] pt-1.5 text-[11px] text-[var(--hd-text-secondary)]">
                        <div className="flex justify-between">
                          <span>Items Subtotal</span>
                          <span>₹{activeOrder.order.subtotal_inr}</span>
                        </div>
                        <div className="flex justify-between">
                          <span>
                            {activeOrder.order.delivery_type === 'delivery'
                              ? `Room Delivery (Room ${activeOrder.order.consumer_room})`
                              : 'Self-Pickup'}
                          </span>
                          <span>
                            {activeOrder.order.delivery_fee_inr === 0
                              ? '₹0'
                              : `+₹${activeOrder.order.delivery_fee_inr}`}
                          </span>
                        </div>
                        <div className="flex justify-between font-black text-[var(--hd-text)]">
                          <span>Total Payable</span>
                          <span>₹{activeOrder.order.total_payable_inr}</span>
                        </div>
                      </div>
                    </div>
                  </>
                )}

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

                {isOrderActiveConfirmed &&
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
      <SpinWheelModal
        open={spinModalOpen}
        deviceId={deviceId}
        streakCount={streakCount}
        rewardTitle={spinSettings.reward_title}
        rewardDescription={spinSettings.reward_description}
        onClose={() => setSpinModalOpen(false)}
        onSpinComplete={handleSpinComplete}
      />

      <WhatsAppHandoffModal
        open={whatsAppModalOpen}
        orderView={activeOrder}
        onClose={() => setWhatsAppModalOpen(false)}
      />
    </div>
  );
}
