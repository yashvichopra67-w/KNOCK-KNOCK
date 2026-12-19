'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isPendingOrderStatus,
  type ProductCategory,
  type PublicRetailerView,
  type RewardClaim,
  type SecretLetter,
  type SellerOrderView,
} from '@/lib/engine/types';
import type { SellerProductView } from '@/lib/engine/engine';
import {
  CONSUMER_PHONE_FORMAT_HINT,
  PENDING_REQUEST_EXPIRY_MS,
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  RETAILER_OUT_OF_STOCK_PENALTY_INR,
  RETAILER_ROOM_FORMAT_HINT,
  RETAILER_ROOM_REGEX,
  SELLER_ALERT_CHIME_DURATION_MS,
  WEEKLY_KHATA_CYCLE_DAYS,
  isValidConsumerPhone,
} from '@/lib/engine/constants';
import {
  formatCountdown,
  formatIndianPhoneDisplay,
  formatIndianPhoneHref,
  formatISTDateTime,
  formatISTTime,
} from '@/lib/format';
import { buildCustomerWhatsAppUrl } from '@/lib/whatsapp';
import {
  getSupabaseBrowserClient,
  isBrowserRealtimeEnabled,
} from '@/lib/supabase/client';
import { Masthead } from './Masthead';
import { ProductTile } from './ProductTile';

const SELLER_ROOM_STORAGE_KEY = 'hosteldrop_seller_room';
const RECENT_SELLERS_STORAGE_KEY = 'hosteldrop_recent_sellers';
const LETTERS: SecretLetter[] = ['A', 'K', 'P', 'T'];

interface SavedSellerEntry {
  room_number: string;
  seller_name: string;
}

interface CompletedSaleEntry {
  id: string;
  retailer_room: string;
  consumer_room: string | null;
  delivery_type: 'pickup' | 'delivery';
  total_payable_inr: number;
  status: string;
  created_at: string;
  completed_at: string | null;
}

const istDayKeyFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

interface SellerDashboardPayload {
  retailer: PublicRetailerView;
  products: SellerProductView[];
  active_order: SellerOrderView | null;
  active_orders?: SellerOrderView[];
  recent_orders: SellerOrderView[];
  reward_claims: RewardClaim[];
  admin_upi_id?: string;
  server_time?: string;
}

interface SaveFeedback {
  state: 'saving' | 'saved' | 'error';
  text: string;
}

function SaveStatusPill({ feedback }: { feedback?: SaveFeedback }) {
  if (!feedback) return null;
  if (feedback.state === 'saving') {
    return (
      <span
        role="status"
        className="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-extrabold text-amber-800 dark:text-amber-300"
      >
        {feedback.text}
      </span>
    );
  }
  if (feedback.state === 'error') {
    return (
      <span
        role="alert"
        className="inline-flex items-center rounded-full bg-red-500/15 px-2 py-0.5 text-[10px] font-extrabold text-red-700 dark:text-red-300"
      >
        {feedback.text}
      </span>
    );
  }
  return (
    <span
      role="status"
      className="inline-flex items-center rounded-full bg-[#0C831F]/15 px-2 py-0.5 text-[10px] font-extrabold text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]"
    >
      {feedback.text}
    </span>
  );
}

function playNotificationChime(
  ctx: AudioContext | null,
  activeNodes?: Set<{ osc: OscillatorNode; gain: GainNode }>
) {
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const notes = [880, 1174.66];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + idx * 0.14);
      gain.gain.setValueAtTime(0.001, now + idx * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.24, now + idx * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.14 + 0.28);
      osc.connect(gain);
      gain.connect(ctx.destination);

      const nodePair = { osc, gain };
      activeNodes?.add(nodePair);
      osc.onended = () => {
        activeNodes?.delete(nodePair);
        try {
          osc.disconnect();
          gain.disconnect();
        } catch {
          // Already disconnected
        }
      };

      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.3);
    });
  } catch {
    // Audio playback blocked or unsupported
  }
}

export function SellerApp() {
  const [authTab, setAuthTab] = useState<'signin' | 'register'>('signin');
  const [roomInput, setRoomInput] = useState('');
  const [pinInput, setPinInput] = useState('');
  const [regSellerName, setRegSellerName] = useState('');
  const [regRoom, setRegRoom] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regReason, setRegReason] = useState('');
  const [pendingRequestRoom, setPendingRequestRoom] = useState<string | null>(
    null
  );
  const [setupPinRoom, setSetupPinRoom] = useState<string | null>(null);
  const [setupPinValue, setSetupPinValue] = useState('');
  const [setupPinConfirm, setSetupPinConfirm] = useState('');

  const [loggedInRoom, setLoggedInRoom] = useState<string | null>(null);
  const [recentSellers, setRecentSellers] = useState<SavedSellerEntry[]>([]);
  const [realtimeToken, setRealtimeToken] = useState<string | null>(null);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [dashboard, setDashboard] = useState<SellerDashboardPayload | null>(
    null
  );
  const [completedSales, setCompletedSales] = useState<CompletedSaleEntry[]>(
    []
  );
  const [salesFilter, setSalesFilter] = useState<'today' | 'all'>('all');
  const [pushAlertStatus, setPushAlertStatus] = useState<
    'idle' | 'subscribing' | 'enabled' | 'denied' | 'unsupported'
  >('idle');
  const [sellerNameDraft, setSellerNameDraft] = useState('');
  const [upiDraft, setUpiDraft] = useState('');
  const [isOpenDraft, setIsOpenDraft] = useState(false);
  const [offersDeliveryDraft, setOffersDeliveryDraft] = useState(false);
  const [stockDrafts, setStockDrafts] = useState<Record<string, string>>({});
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});

  // Self-serve product creation
  const [newProdName, setNewProdName] = useState('');
  const [newProdCategory, setNewProdCategory] =
    useState<ProductCategory>('snacks');
  const [newProdPrice, setNewProdPrice] = useState('');
  const [newProdQty, setNewProdQty] = useState('5');
  const [newProdImageFile, setNewProdImageFile] = useState<File | null>(null);

  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [chimeActive, setChimeActive] = useState(false);
  const [chimeEndsAtMs, setChimeEndsAtMs] = useState<number>(0);

  const [copiedAdminUpi, setCopiedAdminUpi] = useState(false);
  const [busy, setBusy] = useState(false);
  const [busyOrderIds, setBusyOrderIds] = useState<Record<string, boolean>>({});
  const [popupOrderIds, setPopupOrderIds] = useState<string[]>([]);
  const [arrivalToasts, setArrivalToasts] = useState<
    Array<{ id: string; title: string; detail: string; orderIds: string[] }>
  >([]);
  const [nowMs, setNowMs] = useState(0);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [message, setMessage] = useState<{
    type: 'error' | 'success' | 'info';
    text: string;
  } | null>(null);
  const [saveFeedbacks, setSaveFeedbacks] = useState<
    Record<string, SaveFeedback>
  >({});

  const audioCtxRef = useRef<AudioContext | null>(null);
  const activeAudioNodesRef = useRef<
    Set<{ osc: OscillatorNode; gain: GainNode }>
  >(new Set());
  const chimeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chimeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chimeActiveRef = useRef(false);
  const alertedOrderIdsRef = useRef<Set<string>>(new Set());
  const dashboardFetchSeqRef = useRef(0);
  const sellerActionOrderIdsRef = useRef<Set<string>>(new Set());
  const expiredRefreshOrderIdsRef = useRef<Set<string>>(new Set());
  const settingsDirtyRef = useRef(false);
  const pinInputRef = useRef<HTMLInputElement | null>(null);

  const setScopedFeedback = useCallback(
    (key: string | undefined, feedback: SaveFeedback) => {
      if (!key) return;
      setSaveFeedbacks((prev) => ({ ...prev, [key]: feedback }));
    },
    []
  );

  const ensureAudioContext = useCallback((): AudioContext | null => {
    if (typeof window === 'undefined') return null;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return null;
      if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
        audioCtxRef.current = new AudioCtx();
      }
      if (audioCtxRef.current.state === 'suspended') {
        void audioCtxRef.current.resume().catch(() => {});
      }
      return audioCtxRef.current;
    } catch {
      return null;
    }
  }, []);

  const stopAlertChime = useCallback(() => {
    if (chimeIntervalRef.current) {
      clearInterval(chimeIntervalRef.current);
      chimeIntervalRef.current = null;
    }
    if (chimeTimeoutRef.current) {
      clearTimeout(chimeTimeoutRef.current);
      chimeTimeoutRef.current = null;
    }
    for (const pair of activeAudioNodesRef.current) {
      try {
        pair.osc.stop();
      } catch {
        // Already stopped
      }
      try {
        pair.osc.disconnect();
        pair.gain.disconnect();
      } catch {
        // Already disconnected
      }
    }
    activeAudioNodesRef.current.clear();
    chimeActiveRef.current = false;
    setChimeActive(false);
    setChimeEndsAtMs(0);
  }, []);

  const startAlertChime = useCallback(() => {
    stopAlertChime();
    const ctx = ensureAudioContext();
    chimeActiveRef.current = true;
    setChimeActive(true);
    setChimeEndsAtMs(Date.now() + SELLER_ALERT_CHIME_DURATION_MS);
    playNotificationChime(ctx, activeAudioNodesRef.current);

    chimeIntervalRef.current = setInterval(() => {
      const currentCtx = ensureAudioContext();
      playNotificationChime(currentCtx, activeAudioNodesRef.current);
    }, 1200);

    chimeTimeoutRef.current = setTimeout(() => {
      stopAlertChime();
    }, SELLER_ALERT_CHIME_DURATION_MS);
  }, [ensureAudioContext, stopAlertChime]);

  useEffect(() => {
    return () => {
      stopAlertChime();
    };
  }, [stopAlertChime]);

  const rememberSellerOnDevice = useCallback(
    (roomNumber: string, sellerName: string) => {
      if (typeof window === 'undefined') return;
      setRecentSellers((prev) => {
        const next: SavedSellerEntry[] = [
          { room_number: roomNumber, seller_name: sellerName },
          ...prev.filter((item) => item.room_number !== roomNumber),
        ].slice(0, 6);
        try {
          window.localStorage.setItem(
            RECENT_SELLERS_STORAGE_KEY,
            JSON.stringify(next)
          );
        } catch {
          // Ignore storage quota issues
        }
        return next;
      });
    },
    []
  );

  const unlockAudio = useCallback(() => {
    const ctx = ensureAudioContext();
    if (!ctx) return;
    setAudioUnlocked(true);
    if (chimeActiveRef.current) {
      playNotificationChime(ctx, activeAudioNodesRef.current);
    }
  }, [ensureAudioContext]);

  useEffect(() => {
    const handleFirstTap = () => {
      unlockAudio();
    };
    window.addEventListener('pointerdown', handleFirstTap, { once: true });
    window.addEventListener('keydown', handleFirstTap, { once: true });
    return () => {
      window.removeEventListener('pointerdown', handleFirstTap);
      window.removeEventListener('keydown', handleFirstTap);
    };
  }, [unlockAudio]);

  const loadDashboard = useCallback(
    async (room?: string) => {
      const fetchSeq = ++dashboardFetchSeqRef.current;
      try {
        const url = room
          ? `/api/seller?room_number=${encodeURIComponent(room)}`
          : '/api/seller';
        const res = await fetch(url, { cache: 'no-store' });
        if (fetchSeq !== dashboardFetchSeqRef.current) return false;
        if (res.status === 401 || res.status === 403 || res.status === 404) {
          window.localStorage.removeItem(SELLER_ROOM_STORAGE_KEY);
          setLoggedInRoom(null);
          setRealtimeToken(null);
          setRealtimeConnected(false);
          setDashboard(null);
          setPopupOrderIds([]);
          setArrivalToasts([]);
          alertedOrderIdsRef.current = new Set();
          stopAlertChime();
          return false;
        }
        if (!res.ok) return false;
        const json: SellerDashboardPayload = await res.json();
        if (fetchSeq !== dashboardFetchSeqRef.current) return false;
        if (typeof json.server_time === 'string') {
          const parsed = Date.parse(json.server_time);
          if (!Number.isNaN(parsed)) {
            setServerOffsetMs(parsed - Date.now());
          }
        }
        const resolvedRoom = json.retailer.room_number;
        window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, resolvedRoom);
        rememberSellerOnDevice(resolvedRoom, json.retailer.seller_name);
        setLoggedInRoom(resolvedRoom);
        setDashboard(json);
        void fetch(
          `/api/seller/sales?room_number=${encodeURIComponent(resolvedRoom)}`,
          { cache: 'no-store' }
        )
          .then((salesRes) => (salesRes.ok ? salesRes.json() : null))
          .then((salesJson) => {
            if (salesJson && Array.isArray(salesJson.sales)) {
              setCompletedSales(salesJson.sales as CompletedSaleEntry[]);
            }
          })
          .catch(() => {});
        if (!settingsDirtyRef.current) {
          setSellerNameDraft(json.retailer.seller_name);
          setUpiDraft(json.retailer.upi_id);
          setIsOpenDraft(json.retailer.is_open);
          setOffersDeliveryDraft(json.retailer.offers_delivery);
        }

        const openOrdersList =
          json.active_orders ?? (json.active_order ? [json.active_order] : []);
        const pendingOrdersList = openOrdersList
          .filter((o) => isPendingOrderStatus(o.order.status))
          .sort(
            (a, b) =>
              new Date(a.order.created_at).getTime() -
              new Date(b.order.created_at).getTime()
          );
        const currentPendingIds = new Set(
          pendingOrdersList.map((o) => o.order.id)
        );
        const prevPendingIds = alertedOrderIdsRef.current;

        const newlyArrivedPendingOrders = pendingOrdersList.filter(
          (o) => !prevPendingIds.has(o.order.id)
        );
        const newlyArrivedPendingIds = newlyArrivedPendingOrders.map(
          (o) => o.order.id
        );
        for (const pendingId of newlyArrivedPendingIds) {
          expiredRefreshOrderIdsRef.current.delete(pendingId);
        }

        const disappearedPendingIds: string[] = [];
        for (const prevId of prevPendingIds) {
          if (!currentPendingIds.has(prevId)) {
            disappearedPendingIds.push(prevId);
          }
        }

        alertedOrderIdsRef.current = currentPendingIds;

        setPopupOrderIds((prev) => {
          const stillPending = prev.filter((id) => currentPendingIds.has(id));
          if (newlyArrivedPendingIds.length === 0) {
            return stillPending.length === prev.length ? prev : stillPending;
          }
          const merged = new Set(stillPending);
          for (const newId of newlyArrivedPendingIds) {
            merged.add(newId);
          }
          return Array.from(merged);
        });

        setArrivalToasts((prev) => {
          const activeToasts = prev
            .map((t) => ({
              ...t,
              orderIds: t.orderIds.filter((id) => currentPendingIds.has(id)),
            }))
            .filter((t) => t.orderIds.length > 0);
          if (newlyArrivedPendingOrders.length === 0) {
            return activeToasts;
          }
          const count = newlyArrivedPendingOrders.length;
          const summaryIds = newlyArrivedPendingOrders
            .map((o) => `#${o.order.id.slice(-6)}`)
            .join(', ');
          const summaryItems = newlyArrivedPendingOrders
            .map((o) => {
              const phoneDisplay = formatIndianPhoneDisplay(
                o.order.consumer_phone
              );
              const phonePart = phoneDisplay ? `Phone: ${phoneDisplay} • ` : '';
              return `#${o.order.id.slice(-6)} (${phonePart}${o.order.delivery_type === 'delivery' ? `Room ${o.order.consumer_room}` : 'Pickup'}, ₹${o.order.total_payable_inr})`;
            })
            .join(' • ');
          const firstPhone =
            count === 1
              ? formatIndianPhoneDisplay(
                  newlyArrivedPendingOrders[0]?.order.consumer_phone
                )
              : null;
          const newToast = {
            id: `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            title:
              count > 1
                ? `${count} new orders arrived simultaneously!`
                : firstPhone
                  ? `New order from ${firstPhone} (${summaryIds})`
                  : `New incoming order ${summaryIds}`,
            detail: summaryItems,
            orderIds: newlyArrivedPendingIds,
          };
          return [...activeToasts, newToast].slice(-5);
        });

        if (newlyArrivedPendingIds.length > 0) {
          startAlertChime();
        } else if (currentPendingIds.size === 0) {
          stopAlertChime();
        }

        for (const removedId of disappearedPendingIds) {
          if (sellerActionOrderIdsRef.current.has(removedId)) {
            sellerActionOrderIdsRef.current.delete(removedId);
            continue;
          }
          const prevOrder = json.recent_orders.find(
            (o) => o.order.id === removedId
          );
          if (prevOrder?.order.status === 'cancelled_buyer') {
            setMessage({
              type: 'info',
              text: `Consumer cancelled order request #${removedId.slice(-6)} — stock restored and request removed.`,
            });
          } else if (prevOrder?.order.status === 'expired') {
            setMessage({
              type: 'info',
              text: `Incoming request #${removedId.slice(-6)} expired after 5 minutes — stock restored.`,
            });
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    [rememberSellerOnDevice, startAlertChime, stopAlertChime]
  );

  const fetchRealtimeToken = useCallback(async () => {
    if (!isBrowserRealtimeEnabled()) return;
    try {
      const res = await fetch('/api/retailer/realtime-token', {
        cache: 'no-store',
      });
      if (res.ok) {
        const json = await res.json();
        if (typeof json.token === 'string') {
          setRealtimeToken(json.token);
        }
      }
    } catch {
      // Realtime token fetch failed; polling continues cleanly.
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      try {
        const rawRecent = window.localStorage.getItem(RECENT_SELLERS_STORAGE_KEY);
        if (rawRecent) {
          const parsed = JSON.parse(rawRecent) as SavedSellerEntry[];
          if (Array.isArray(parsed)) {
            setRecentSellers(
              parsed.filter(
                (entry) =>
                  typeof entry?.room_number === 'string' &&
                  typeof entry?.seller_name === 'string'
              )
            );
          }
        }
      } catch {
        // Ignore malformed localStorage
      }

      const saved =
        window.localStorage.getItem(SELLER_ROOM_STORAGE_KEY) ?? undefined;
      if (saved) {
        setLoggedInRoom(saved);
      }
      void loadDashboard(saved).then((ok) => {
        if (ok) {
          void fetchRealtimeToken();
        }
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [loadDashboard, fetchRealtimeToken]);

  // Authenticated room-scoped Supabase Realtime subscription
  useEffect(() => {
    if (!loggedInRoom || !realtimeToken || !isBrowserRealtimeEnabled()) {
      return;
    }
    const supabase = getSupabaseBrowserClient();
    if (!supabase) return;

    let disposed = false;
    void supabase.realtime.setAuth(realtimeToken);

    const channel = supabase
      .channel(`retailer:${loggedInRoom}`, {
        config: { private: true },
      })
      .on('broadcast', { event: '*' }, () => {
        if (!disposed) {
          void loadDashboard(loggedInRoom);
        }
      })
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'orders',
          filter: `retailer_room=eq.${loggedInRoom}`,
        },
        () => {
          if (!disposed) {
            void loadDashboard(loggedInRoom);
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'retailer_stock',
          filter: `retailer_room=eq.${loggedInRoom}`,
        },
        () => {
          if (!disposed) {
            void loadDashboard(loggedInRoom);
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'retailers',
          filter: `room_number=eq.${loggedInRoom}`,
        },
        () => {
          if (!disposed) {
            void loadDashboard(loggedInRoom);
          }
        }
      )
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'reward_claims',
          filter: `assigned_retailer_room=eq.${loggedInRoom}`,
        },
        () => {
          if (!disposed) {
            void loadDashboard(loggedInRoom);
          }
        }
      )
      .subscribe((status) => {
        if (!disposed) {
          setRealtimeConnected(status === 'SUBSCRIBED');
        }
      });

    const refreshTokenTimer = setInterval(() => {
      void fetchRealtimeToken();
    }, 10 * 60 * 1000);

    return () => {
      disposed = true;
      setRealtimeConnected(false);
      clearInterval(refreshTokenTimer);
      void supabase.removeChannel(channel);
    };
  }, [loggedInRoom, realtimeToken, loadDashboard, fetchRealtimeToken]);

  // Fast fallback poll (1.5s while pending requests exist; 2s otherwise) alongside Realtime
  const openOrders =
    dashboard?.active_orders ??
    (dashboard?.active_order ? [dashboard.active_order] : []);
  const hasPendingOrder = openOrders.some((o) =>
    isPendingOrderStatus(o.order.status)
  );
  useEffect(() => {
    if (!loggedInRoom) return;
    const intervalMs = hasPendingOrder ? 1_500 : 2_000;
    const poll = setInterval(() => {
      void loadDashboard(loggedInRoom);
    }, intervalMs);
    return () => clearInterval(poll);
  }, [loggedInRoom, hasPendingOrder, loadDashboard]);

  // Immediately sync pending orders when returning to or focusing the dashboard tab
  useEffect(() => {
    if (!loggedInRoom) return;
    const syncNow = () => {
      if (document.visibilityState === 'visible') {
        void loadDashboard(loggedInRoom);
      }
    };
    const handleFocus = () => {
      void loadDashboard(loggedInRoom);
    };
    document.addEventListener('visibilitychange', syncNow);
    window.addEventListener('focus', handleFocus);
    return () => {
      document.removeEventListener('visibilitychange', syncNow);
      window.removeEventListener('focus', handleFocus);
    };
  }, [loggedInRoom, loadDashboard]);

  // Lightweight optional last_seen heartbeat every 60 seconds while open (never auto-offlines on tab close)
  const isOpen = dashboard?.retailer.is_open ?? false;
  useEffect(() => {
    if (!loggedInRoom || !isOpen) return;
    const heartbeat = setInterval(() => {
      if (!loggedInRoom) return;
      void fetch('/api/seller/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: loggedInRoom }),
      }).catch(() => {});
    }, 60_000);
    return () => clearInterval(heartbeat);
  }, [loggedInRoom, isOpen]);

  useEffect(() => {
    const init = setTimeout(() => setNowMs(Date.now()), 0);
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => {
      clearTimeout(init);
      clearInterval(tick);
    };
  }, []);

  useEffect(() => {
    if (!pendingRequestRoom || loggedInRoom) return;
    let active = true;
    const checkStatus = async () => {
      try {
        const res = await fetch(
          `/api/retailer/request?room_number=${encodeURIComponent(pendingRequestRoom)}`,
          { cache: 'no-store' }
        );
        if (!res.ok || !active) return;
        const json = await res.json();
        if (json.status === 'approved' && json.pin_setup_required) {
          setPendingRequestRoom(null);
          setSetupPinRoom(json.room_number);
          setSetupPinValue('');
          setSetupPinConfirm('');
          setMessage({
            type: 'success',
            text: `Room ${json.room_number} has been approved by Admin! Set your 4-digit PIN to enter your portal.`,
          });
        } else if (json.status === 'declined') {
          setPendingRequestRoom(null);
          setMessage({
            type: 'error',
            text: `Your request for Room ${pendingRequestRoom} was rejected by Admin.`,
          });
        }
      } catch {
        // Ignore transient poll errors
      }
    };
    const interval = setInterval(() => void checkStatus(), 3000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [pendingRequestRoom, loggedInRoom]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalizedRoom = roomInput.trim().replace(/\s+/g, '').toUpperCase();
    if (!RETAILER_ROOM_REGEX.test(normalizedRoom)) {
      setMessage({ type: 'error', text: RETAILER_ROOM_FORMAT_HINT });
      return;
    }
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_number: normalizedRoom,
          pin: pinInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (json.code === 'PIN_SETUP_REQUIRED') {
          setSetupPinRoom(normalizedRoom);
          setSetupPinValue('');
          setSetupPinConfirm('');
          setMessage({
            type: 'info',
            text: json.error ?? 'Please set your 4-digit PIN on first access.',
          });
          return;
        }
        setMessage({ type: 'error', text: json.error ?? 'Login failed.' });
        return;
      }
      const room = json.retailer.room_number as string;
      window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, room);
      rememberSellerOnDevice(room, json.retailer.seller_name as string);
      setLoggedInRoom(room);
      setRealtimeToken(
        typeof json.realtime_token === 'string' ? json.realtime_token : null
      );
      settingsDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      setSaveFeedbacks({});
      setBusyOrderIds({});
      setPopupOrderIds([]);
      setArrivalToasts([]);
      alertedOrderIdsRef.current = new Set();
      sellerActionOrderIdsRef.current = new Set();
      expiredRefreshOrderIdsRef.current = new Set();
      await loadDashboard(room);
    } catch (err) {
      setMessage({
        type: 'error',
        text: err instanceof Error ? err.message : 'Network error during login.',
      });
    } finally {
      setBusy(false);
    }
  };

  const normalizedRegRoom = regRoom.trim().replace(/\s+/g, '').toUpperCase();
  const isRegRoomValid =
    normalizedRegRoom.length === 0 || RETAILER_ROOM_REGEX.test(normalizedRegRoom);
  const isRegPhoneEmptyOrValid =
    regPhone.trim().length === 0 || isValidConsumerPhone(regPhone);

  const handleSendRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedSellerName = regSellerName.trim();
    if (!trimmedSellerName) {
      setMessage({ type: 'error', text: 'Seller Name is required.' });
      return;
    }
    if (!RETAILER_ROOM_REGEX.test(normalizedRegRoom)) {
      setMessage({ type: 'error', text: RETAILER_ROOM_FORMAT_HINT });
      return;
    }
    if (!isValidConsumerPhone(regPhone)) {
      setMessage({ type: 'error', text: CONSUMER_PHONE_FORMAT_HINT });
      return;
    }
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          seller_name: trimmedSellerName,
          room_number: normalizedRegRoom,
          phone_number: regPhone.trim(),
          reason: regReason.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Could not submit retailer request.',
        });
        return;
      }
      const submittedRoom = json.request.room_number as string;
      setPendingRequestRoom(submittedRoom);
      setRegSellerName('');
      setRegRoom('');
      setRegPhone('');
      setRegReason('');
      setMessage({
        type: 'info',
        text: `Request sent for Room ${submittedRoom}. Waiting for Admin offline phone verification & approval.`,
      });
    } catch (err) {
      setMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error submitting retailer request.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSetupPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!setupPinRoom) return;
    if (!/^\d{4}$/.test(setupPinValue)) {
      setMessage({ type: 'error', text: 'PIN must be exactly 4 digits.' });
      return;
    }
    if (setupPinValue !== setupPinConfirm) {
      setMessage({ type: 'error', text: 'PINs do not match.' });
      return;
    }
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/setup-pin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_number: setupPinRoom,
          pin: setupPinValue,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Could not set PIN.',
        });
        return;
      }
      const room = json.retailer.room_number as string;
      window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, room);
      rememberSellerOnDevice(room, json.retailer.seller_name as string);
      setLoggedInRoom(room);
      setSetupPinRoom(null);
      setSetupPinValue('');
      setSetupPinConfirm('');
      setRealtimeToken(
        typeof json.realtime_token === 'string' ? json.realtime_token : null
      );
      settingsDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      setSaveFeedbacks({});
      setBusyOrderIds({});
      setPopupOrderIds([]);
      setArrivalToasts([]);
      alertedOrderIdsRef.current = new Set();
      sellerActionOrderIdsRef.current = new Set();
      expiredRefreshOrderIdsRef.current = new Set();
      setMessage({
        type: 'success',
        text: `PIN set for Room ${room}! Please add your UPI ID below to start receiving orders.`,
      });
      await loadDashboard(room);
    } catch (err) {
      setMessage({
        type: 'error',
        text:
          err instanceof Error ? err.message : 'Network error setting PIN.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async (options?: {
    closeStore?: boolean;
    switchAccount?: boolean;
  }) => {
    const prevRoom = loggedInRoom;
    stopAlertChime();
    setBusy(true);
    try {
      await fetch('/api/retailer/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ close_store: Boolean(options?.closeStore) }),
      }).catch(() => {});
    } finally {
      setBusy(false);
    }
    window.localStorage.removeItem(SELLER_ROOM_STORAGE_KEY);
    setLoggedInRoom(null);
    setRealtimeToken(null);
    setRealtimeConnected(false);
    setDashboard(null);
    setCompletedSales([]);
    setRoomInput('');
    setPinInput('');
    setAuthTab('signin');
    settingsDirtyRef.current = false;
    setSaveFeedbacks({});
    setBusyOrderIds({});
    setPopupOrderIds([]);
    setArrivalToasts([]);
    alertedOrderIdsRef.current = new Set();
    sellerActionOrderIdsRef.current = new Set();
    expiredRefreshOrderIdsRef.current = new Set();
    if (options?.closeStore && prevRoom) {
      setMessage({
        type: 'info',
        text: `Room ${prevRoom} store closed and signed out of this device. Another seller can sign in below.`,
      });
    } else if (options?.switchAccount && prevRoom) {
      setMessage({
        type: 'info',
        text: `Signed out Room ${prevRoom} on this device. Sign in as another seller below.`,
      });
    } else {
      setMessage(null);
    }
  };

  const handleEnableOrderAlerts = async () => {
    if (
      typeof window === 'undefined' ||
      !('serviceWorker' in navigator) ||
      !('PushManager' in window) ||
      !('Notification' in window)
    ) {
      setPushAlertStatus('unsupported');
      setMessage({
        type: 'error',
        text: 'Web Push notifications are not supported in this browser.',
      });
      return;
    }

    const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim();
    if (!vapidPublicKey) {
      setMessage({
        type: 'error',
        text: 'NEXT_PUBLIC_VAPID_PUBLIC_KEY is not configured yet.',
      });
      return;
    }

    setPushAlertStatus('subscribing');
    setMessage(null);
    try {
      const registration = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;

      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setPushAlertStatus('denied');
        setMessage({
          type: 'error',
          text: 'Notification permission was denied. Enable notifications in browser settings to receive order alerts.',
        });
        return;
      }

      const existingSub = await registration.pushManager.getSubscription();
      const applicationServerKey = urlBase64ToUint8Array(vapidPublicKey);
      const subscription =
        existingSub ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationServerKey.buffer as ArrayBuffer,
        }));

      const res = await fetch('/api/retailer/push-subscription', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      const json = await res.json();
      if (!res.ok) {
        setPushAlertStatus('idle');
        setMessage({
          type: 'error',
          text: json.error ?? 'Failed to save push subscription.',
        });
        return;
      }

      setPushAlertStatus('enabled');
      setMessage({
        type: 'success',
        text: 'Order Alerts enabled! You will receive lock-screen push notifications for new orders.',
      });
    } catch (err) {
      setPushAlertStatus('idle');
      setMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Could not enable push notifications.',
      });
    }
  };

  const clearSavedSellersOnDevice = () => {
    window.localStorage.removeItem(RECENT_SELLERS_STORAGE_KEY);
    setRecentSellers([]);
  };

  const updateSettings = async (
    patch: {
      is_open?: boolean;
      offers_delivery?: boolean;
      seller_name?: string;
      upi_id?: string;
    },
    options?: { feedbackKey?: string; successText?: string }
  ): Promise<boolean> => {
    if (!loggedInRoom) return false;
    const feedbackKey = options?.feedbackKey ?? 'settings-profile';
    setBusy(true);
    setMessage(null);
    setScopedFeedback(feedbackKey, { state: 'saving', text: 'Saving...' });
    try {
      const res = await fetch('/api/seller/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: loggedInRoom, ...patch }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = json.error ?? 'Failed to save retailer settings.';
        setMessage({ type: 'error', text: errMsg });
        setScopedFeedback(feedbackKey, { state: 'error', text: errMsg });
        return false;
      }
      if (
        patch.seller_name !== undefined ||
        patch.upi_id !== undefined ||
        (patch.is_open !== undefined && patch.offers_delivery !== undefined)
      ) {
        settingsDirtyRef.current = false;
      }
      const successMsg =
        options?.successText ??
        (patch.upi_id !== undefined && patch.seller_name === undefined
          ? 'UPI ID saved.'
          : 'Retailer settings saved.');
      setMessage({ type: 'success', text: successMsg });
      setScopedFeedback(feedbackKey, { state: 'saved', text: 'Saved' });
      await loadDashboard(loggedInRoom);
      return true;
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Network error saving retailer settings.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback(feedbackKey, { state: 'error', text: errMsg });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSettingsForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loggedInRoom) return;
    const cleanName = sellerNameDraft.trim();
    const cleanUpi = upiDraft.trim();
    if (!cleanName) {
      const errMsg = 'Seller display name cannot be empty.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback('settings-profile', { state: 'error', text: errMsg });
      return;
    }
    if (cleanUpi && !cleanUpi.includes('@')) {
      const errMsg = 'Enter a valid UPI ID (e.g. room714d@upi).';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback('settings-profile', { state: 'error', text: errMsg });
      return;
    }
    await updateSettings(
      {
        seller_name: cleanName,
        upi_id: cleanUpi || undefined,
        is_open: isOpenDraft,
        offers_delivery: offersDeliveryDraft,
      },
      {
        feedbackKey: 'settings-profile',
        successText: `Saved store profile & settings for Room ${loggedInRoom}.`,
      }
    );
  };

  const saveListing = async (
    productId: string,
    quantity: number,
    priceInr?: number | null,
    productName?: string
  ): Promise<boolean> => {
    if (!loggedInRoom) return false;
    const clamped = Math.max(0, Math.floor(quantity));
    const feedbackKey = `listing:${productId}`;
    setBusy(true);
    setMessage(null);
    setScopedFeedback(feedbackKey, { state: 'saving', text: 'Saving...' });
    try {
      const payload: Record<string, unknown> = {
        room_number: loggedInRoom,
        product_id: productId,
        quantity: clamped,
      };
      if (priceInr !== undefined && priceInr !== null && priceInr > 0) {
        payload.price_inr = Math.round(priceInr);
      }
      const res = await fetch('/api/seller/stock', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = json.error ?? 'Listing update failed.';
        setMessage({ type: 'error', text: errMsg });
        setScopedFeedback(feedbackKey, { state: 'error', text: errMsg });
        return false;
      }
      setStockDrafts((prev) => {
        const next = { ...prev };
        delete next[productId];
        return next;
      });
      setPriceDrafts((prev) => {
        const next = { ...prev };
        delete next[productId];
        return next;
      });
      setMessage({
        type: 'success',
        text: `Saved ${productName ?? 'item'} (stock: ${clamped}${payload.price_inr ? `, ₹${payload.price_inr}` : ''}).`,
      });
      setScopedFeedback(feedbackKey, { state: 'saved', text: 'Saved' });
      await loadDashboard(loggedInRoom);
      return true;
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Network error saving item.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback(feedbackKey, { state: 'error', text: errMsg });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveAllDirtyListings = async () => {
    if (!loggedInRoom || !dashboard) return;
    const dirtyItems = dashboard.products.filter((p) => {
      const qtyStr = stockDrafts[p.id] ?? String(p.quantity);
      const priceStr = priceDrafts[p.id] ?? String(p.effective_price_inr);
      const qtyNum = Number(qtyStr);
      const priceNum = Number(priceStr);
      const validQty = qtyStr.trim() !== '' && Number.isFinite(qtyNum) && qtyNum >= 0;
      const validPrice =
        priceStr.trim() !== '' && Number.isFinite(priceNum) && priceNum > 0;
      return (
        validQty &&
        validPrice &&
        (Math.floor(qtyNum) !== p.quantity ||
          Math.round(priceNum) !== p.effective_price_inr)
      );
    });
    if (dirtyItems.length === 0) return;

    setBusy(true);
    setMessage(null);
    setScopedFeedback('catalog-bulk', {
      state: 'saving',
      text: `Saving ${dirtyItems.length}...`,
    });
    let savedCount = 0;
    try {
      for (const p of dirtyItems) {
        const qtyVal = Math.max(
          0,
          Math.floor(Number(stockDrafts[p.id] ?? p.quantity))
        );
        const priceVal = Math.round(
          Number(priceDrafts[p.id] ?? p.effective_price_inr)
        );
        const res = await fetch('/api/seller/stock', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            room_number: loggedInRoom,
            product_id: p.id,
            quantity: qtyVal,
            price_inr: priceVal,
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          const errMsg = json.error ?? `Failed to save ${p.name}.`;
          setScopedFeedback(`listing:${p.id}`, { state: 'error', text: errMsg });
          setScopedFeedback('catalog-bulk', { state: 'error', text: errMsg });
          setMessage({ type: 'error', text: errMsg });
          await loadDashboard(loggedInRoom);
          return;
        }
        setStockDrafts((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        setPriceDrafts((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        setScopedFeedback(`listing:${p.id}`, { state: 'saved', text: 'Saved' });
        savedCount += 1;
      }
      setMessage({
        type: 'success',
        text: `Saved ${savedCount} catalog item${savedCount === 1 ? '' : 's'}.`,
      });
      setScopedFeedback('catalog-bulk', { state: 'saved', text: 'Saved' });
      await loadDashboard(loggedInRoom);
    } catch (err) {
      const errMsg =
        err instanceof Error
          ? err.message
          : 'Network error saving catalog changes.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback('catalog-bulk', { state: 'error', text: errMsg });
    } finally {
      setBusy(false);
    }
  };

  const handleUploadListingImage = async (
    productId: string,
    file: File | null
  ) => {
    if (!loggedInRoom || !file) return;
    setBusy(true);
    setMessage(null);
    setScopedFeedback(`listing:${productId}`, {
      state: 'saving',
      text: 'Saving...',
    });
    try {
      const formData = new FormData();
      formData.append('room_number', loggedInRoom);
      formData.append('product_id', productId);
      formData.append('file', file);
      const res = await fetch('/api/seller/upload', {
        method: 'POST',
        body: formData,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = json.error ?? 'Image upload failed.';
        setMessage({ type: 'error', text: errMsg });
        setScopedFeedback(`listing:${productId}`, {
          state: 'error',
          text: errMsg,
        });
        return;
      }
      setMessage({
        type: 'success',
        text: 'Product image updated on storefront!',
      });
      setScopedFeedback(`listing:${productId}`, {
        state: 'saved',
        text: 'Saved',
      });
      await loadDashboard(loggedInRoom);
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Network error uploading image.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback(`listing:${productId}`, {
        state: 'error',
        text: errMsg,
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loggedInRoom) return;
    setBusy(true);
    setMessage(null);
    setScopedFeedback('product-create', { state: 'saving', text: 'Saving...' });
    try {
      const res = await fetch('/api/seller/products', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_number: loggedInRoom,
          name: newProdName.trim(),
          category: newProdCategory,
          price_inr: Number(newProdPrice),
          quantity: Math.max(0, Math.floor(Number(newProdQty) || 0)),
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        const errMsg = json.error ?? 'Failed to add product.';
        setMessage({ type: 'error', text: errMsg });
        setScopedFeedback('product-create', { state: 'error', text: errMsg });
        return;
      }

      if (newProdImageFile && json.product?.id) {
        const formData = new FormData();
        formData.append('room_number', loggedInRoom);
        formData.append('product_id', json.product.id);
        formData.append('file', newProdImageFile);
        const uploadRes = await fetch('/api/seller/upload', {
          method: 'POST',
          body: formData,
        });
        if (!uploadRes.ok) {
          const uploadErr = await uploadRes.json().catch(() => ({}));
          setMessage({
            type: 'error',
            text:
              uploadErr.error ??
              `"${json.product.name}" was saved, but image upload failed.`,
          });
          setScopedFeedback('product-create', {
            state: 'error',
            text: 'Saved without photo',
          });
          await loadDashboard(loggedInRoom);
          return;
        }
      }

      setNewProdName('');
      setNewProdPrice('');
      setNewProdQty('5');
      setNewProdImageFile(null);
      setMessage({
        type: 'success',
        text: `"${json.product.name}" is now live on the storefront at ₹${json.product.uniform_price_inr}!`,
      });
      setScopedFeedback('product-create', { state: 'saved', text: 'Saved' });
      await loadDashboard(loggedInRoom);
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : 'Network error saving product.';
      setMessage({ type: 'error', text: errMsg });
      setScopedFeedback('product-create', { state: 'error', text: errMsg });
    } finally {
      setBusy(false);
    }
  };

  const setOrderBusy = (orderId: string, isBusy: boolean) => {
    setBusyOrderIds((prev) => {
      if (isBusy) return { ...prev, [orderId]: true };
      const next = { ...prev };
      delete next[orderId];
      return next;
    });
  };

  const handleAcceptOrder = async (targetOrderId: string) => {
    if (!loggedInRoom || !targetOrderId) return;
    sellerActionOrderIdsRef.current.add(targetOrderId);
    setPopupOrderIds((prev) => prev.filter((id) => id !== targetOrderId));
    setArrivalToasts((prev) =>
      prev
        .map((t) => ({
          ...t,
          orderIds: t.orderIds.filter((id) => id !== targetOrderId),
        }))
        .filter((t) => t.orderIds.length > 0)
    );
    const hasOtherPending =
      (dashboard?.active_orders ?? []).filter(
        (o) => isPendingOrderStatus(o.order.status) && o.order.id !== targetOrderId
      ).length > 0;
    if (!hasOtherPending) {
      stopAlertChime();
    }
    setOrderBusy(targetOrderId, true);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/seller/orders/${targetOrderId}/accept`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom }),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        sellerActionOrderIdsRef.current.delete(targetOrderId);
        setMessage({
          type: 'error',
          text: json.error ?? 'Could not accept buy request.',
        });
        await loadDashboard(loggedInRoom);
        return;
      }
      setMessage({
        type: 'success',
        text: `Order #${targetOrderId.slice(-6)} accepted! Ask the buyer for their verification letter at handover.`,
      });
      await loadDashboard(loggedInRoom);
    } catch (err) {
      sellerActionOrderIdsRef.current.delete(targetOrderId);
      setMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error accepting buy request.',
      });
    } finally {
      setOrderBusy(targetOrderId, false);
    }
  };

  const handleVerifyLetter = async (
    targetOrderId: string,
    letter: SecretLetter,
    commissionAmt: number
  ) => {
    if (!loggedInRoom || !targetOrderId) return;
    setOrderBusy(targetOrderId, true);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/seller/orders/${targetOrderId}/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom, letter }),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Verification failed.',
        });
        await loadDashboard(loggedInRoom);
        return;
      }
      if (json.verified) {
        setMessage({
          type: 'success',
          text: `Handover verified for #${targetOrderId.slice(-6)}! Order completed and ₹${commissionAmt} commission recorded.`,
        });
      } else {
        setMessage({
          type: 'error',
          text: json.is_flagged
            ? `2 wrong taps on #${targetOrderId.slice(-6)}! Verification keypad is locked & flagged for admin review.`
            : `Wrong letter on #${targetOrderId.slice(-6)}. ${json.remaining_attempts} attempt left before lockout.`,
        });
      }
      await loadDashboard(loggedInRoom);
    } catch (err) {
      setMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error verifying handover.',
      });
    } finally {
      setOrderBusy(targetOrderId, false);
    }
  };

  const handleRefuseOrder = async (
    targetOrderId: string,
    wasPending: boolean
  ) => {
    if (!loggedInRoom || !targetOrderId) return;
    sellerActionOrderIdsRef.current.add(targetOrderId);
    if (wasPending) {
      setPopupOrderIds((prev) => prev.filter((id) => id !== targetOrderId));
      setArrivalToasts((prev) =>
        prev
          .map((t) => ({
            ...t,
            orderIds: t.orderIds.filter((id) => id !== targetOrderId),
          }))
          .filter((t) => t.orderIds.length > 0)
      );
    }
    const hasOtherPending =
      (dashboard?.active_orders ?? []).filter(
        (o) => isPendingOrderStatus(o.order.status) && o.order.id !== targetOrderId
      ).length > 0;
    if (!hasOtherPending) {
      stopAlertChime();
    }
    setOrderBusy(targetOrderId, true);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/seller/orders/${targetOrderId}/refuse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom }),
        }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        sellerActionOrderIdsRef.current.delete(targetOrderId);
        setMessage({ type: 'error', text: json.error ?? 'Action failed.' });
        return;
      }
      if (wasPending) {
        setMessage({
          type: 'info',
          text: `Request #${targetOrderId.slice(-6)} rejected and stock restored.`,
        });
      } else {
        const penalty =
          typeof json.penalty_applied_inr === 'number'
            ? json.penalty_applied_inr
            : RETAILER_OUT_OF_STOCK_PENALTY_INR;
        const duesText = json.retailer
          ? ` Updated Khata — Dues: ₹${json.retailer.unpaid_dues_inr}, Credit: ₹${json.retailer.credit_balance_inr}.`
          : '';
        const freezeText = json.retailer?.is_frozen
          ? ` Store frozen (dues ≥ ₹${RETAILER_FREEZE_DUES_THRESHOLD_INR}) until settled in /admin.`
          : '';
        const rerouteText = json.rerouted_order
          ? ` Order rerouted to Room ${json.rerouted_order.order.retailer_room}.`
          : ' Ordered stock set to 0.';
        setMessage({
          type: 'info',
          text: `₹${penalty} out-of-stock penalty charged (₹0 commission).${rerouteText}${duesText}${freezeText}`,
        });
        setStockDrafts({});
      }
      await loadDashboard(loggedInRoom);
    } catch (err) {
      sellerActionOrderIdsRef.current.delete(targetOrderId);
      setMessage({
        type: 'error',
        text:
          err instanceof Error ? err.message : 'Network error updating order.',
      });
    } finally {
      setOrderBusy(targetOrderId, false);
    }
  };

  const handleFulfillReward = async (claimId: string) => {
    if (!loggedInRoom) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/seller/rewards/${claimId}/fulfill`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: loggedInRoom }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Failed to fulfill reward.',
        });
        return;
      }
      setMessage({
        type: 'success',
        text: 'Reward marked given! +₹10 Credit applied (dues reduced first, surplus added to credit).',
      });
      await loadDashboard(loggedInRoom);
    } catch (err) {
      setMessage({
        type: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Network error fulfilling reward.',
      });
    } finally {
      setBusy(false);
    }
  };

  const copyAdminUpi = async (upi: string) => {
    try {
      await navigator.clipboard.writeText(upi);
      setCopiedAdminUpi(true);
      setTimeout(() => setCopiedAdminUpi(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const retailer = dashboard?.retailer;
  const pendingRewards =
    dashboard?.reward_claims.filter((c) => c.status === 'pending') ?? [];

  const effectiveNowMs = nowMs > 0 ? nowMs + serverOffsetMs : 0;
  const cycleEndsAtMs = retailer?.weekly_cycle_ends_at
    ? new Date(retailer.weekly_cycle_ends_at).getTime()
    : retailer?.billing_cycle_started_at
      ? new Date(retailer.billing_cycle_started_at).getTime() +
        WEEKLY_KHATA_CYCLE_DAYS * 24 * 60 * 60 * 1000
      : 0;
  const cycleDaysRemaining =
    cycleEndsAtMs > 0 && effectiveNowMs > 0
      ? Math.max(
          0,
          Math.ceil((cycleEndsAtMs - effectiveNowMs) / (24 * 60 * 60 * 1000))
        )
      : WEEKLY_KHATA_CYCLE_DAYS;

  const pendingOrders = openOrders
    .filter((o) => isPendingOrderStatus(o.order.status))
    .sort(
      (a, b) =>
        new Date(a.order.created_at).getTime() -
        new Date(b.order.created_at).getTime()
    );
  const popupOrders = pendingOrders.filter((o) =>
    popupOrderIds.includes(o.order.id)
  );
  const acceptedOrders = openOrders
    .filter((o) => o.order.status === 'active')
    .sort(
      (a, b) =>
        new Date(a.order.created_at).getTime() -
        new Date(b.order.created_at).getTime()
    );
  const getPendingExpiresInSec = (orderView: SellerOrderView) =>
    effectiveNowMs > 0
      ? Math.max(
          0,
          Math.min(
            PENDING_REQUEST_EXPIRY_MS / 1000,
            (new Date(orderView.order.expires_at).getTime() - effectiveNowMs) /
              1000
          )
        )
      : 0;
  const getActiveOrderExpiresInSec = (orderView: SellerOrderView) =>
    effectiveNowMs > 0
      ? Math.max(
          0,
          (new Date(orderView.order.expires_at).getTime() - effectiveNowMs) /
            1000
        )
      : 0;
  const soonestPendingExpiresInSec =
    pendingOrders.length > 0
      ? Math.min(...pendingOrders.map((o) => getPendingExpiresInSec(o)))
      : 0;
  const chimeSecondsLeft =
    chimeActive && chimeEndsAtMs > 0 && nowMs > 0
      ? Math.max(0, Math.ceil((chimeEndsAtMs - nowMs) / 1000))
      : 0;

  // Trigger a clean refresh as soon as any 5-minute pending request hits 0:00
  useEffect(() => {
    if (!loggedInRoom || pendingOrders.length === 0 || effectiveNowMs <= 0) {
      return;
    }
    const expiredPending = pendingOrders.find(
      (o) =>
        (new Date(o.order.expires_at).getTime() - effectiveNowMs) / 1000 <= 0 &&
        !expiredRefreshOrderIdsRef.current.has(o.order.id)
    );
    if (expiredPending) {
      expiredRefreshOrderIdsRef.current.add(expiredPending.order.id);
      void loadDashboard(loggedInRoom);
    }
  }, [loggedInRoom, pendingOrders, effectiveNowMs, loadDashboard]);

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hd-bg)] text-[var(--hd-text)]">
      <Masthead
        variant="retailer"
        rightSlot={
          loggedInRoom ? (
            <div className="flex items-center gap-1.5">
              {pendingOrders.length > 0 && (
                <span
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2 py-1 text-[11px] font-black text-white shadow-xs"
                  title="Incoming consumer requests remaining acceptance window"
                >
                  <span className="animate-pulse">●</span>
                  <span>{pendingOrders.length}</span>
                  <span className="font-mono">
                    {formatCountdown(soonestPendingExpiresInSec)}
                  </span>
                </span>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleLogout({ switchAccount: true })}
                className="rounded-lg border border-black/15 bg-white/90 px-2.5 py-1.5 text-xs font-extrabold text-[#1C1C1C] transition hover:bg-white disabled:opacity-50 dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#06B6D4]"
              >
                Switch Seller
              </button>
            </div>
          ) : undefined
        }
      />

      {/* Sticky Retailer Top Status Bar for All Incoming 5-Minute Requests */}
      {loggedInRoom && pendingOrders.length > 0 && (
        <div
          role="region"
          aria-label="Incoming request status bar"
          className="sticky top-[53px] z-20 border-b border-amber-500/70 bg-amber-50/95 px-3.5 py-2 text-[#1C1C1C] shadow-xs backdrop-blur-sm dark:border-amber-500/40 dark:bg-[#1A2238]/95 dark:text-[#F1F5F9]"
        >
          <div className="mx-auto max-w-5xl space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs font-black">
                <span className="rounded bg-amber-600 px-1.5 py-0.5 text-[10px] uppercase text-white">
                  {pendingOrders.length > 1
                    ? `${pendingOrders.length} Incoming Requests`
                    : 'Incoming Request'}
                </span>
                {chimeActive && (
                  <button
                    type="button"
                    onClick={stopAlertChime}
                    className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-black text-white"
                  >
                    🔔 Stop Beep ({chimeSecondsLeft}s)
                  </button>
                )}
              </div>
              <a
                href="#incoming-requests-queue"
                className="text-[11px] font-black text-amber-900 underline dark:text-amber-200"
              >
                Jump to Queue ↓
              </a>
            </div>

            <div className="max-h-60 space-y-1.5 overflow-y-auto pr-1">
              {pendingOrders.map((pendingView, idx) => {
                const pendingExpiresInSec = getPendingExpiresInSec(pendingView);
                const isOrderBusy = Boolean(busyOrderIds[pendingView.order.id]);
                const phoneDisplay = formatIndianPhoneDisplay(
                  pendingView.order.consumer_phone
                );
                const phoneHref = formatIndianPhoneHref(
                  pendingView.order.consumer_phone
                );
                return (
                  <div
                    key={pendingView.order.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/50 bg-white/75 px-2.5 py-1.5 dark:border-amber-500/30 dark:bg-[#0B1120]/70"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-xs font-black">
                        <span className="rounded bg-amber-600/15 px-1.5 py-0.5 text-[10px] font-black text-amber-900 dark:bg-amber-400/20 dark:text-amber-200">
                          Request #{idx + 1}
                        </span>
                        <span className="font-mono text-[11px] font-bold text-[var(--hd-text-secondary)]">
                          #{pendingView.order.id.slice(-6)}
                        </span>
                        <span>₹{pendingView.order.total_payable_inr}</span>
                        <span className="font-mono text-[11px] font-black text-amber-800 dark:text-amber-300">
                          {formatCountdown(pendingExpiresInSec)}
                        </span>
                        {phoneDisplay && (
                          <span className="text-[11px] font-bold text-[var(--hd-text)]">
                            • Phone:{' '}
                            {phoneHref ? (
                              <a
                                href={phoneHref}
                                className="font-mono font-black underline decoration-dotted underline-offset-2"
                              >
                                {phoneDisplay}
                              </a>
                            ) : (
                              <span className="font-mono font-black">
                                {phoneDisplay}
                              </span>
                            )}
                          </span>
                        )}
                        <span className="text-[11px] font-semibold text-[var(--hd-text-secondary)]">
                          •{' '}
                          {pendingView.order.delivery_type === 'delivery'
                            ? `Room-to-Room (Room ${pendingView.order.consumer_room})`
                            : 'Self-Pickup'}{' '}
                          •{' '}
                          {pendingView.items
                            .map((i) => `${i.quantity}x ${i.product_name}`)
                            .join(', ')}
                        </span>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        disabled={isOrderBusy}
                        onClick={() => void handleAcceptOrder(pendingView.order.id)}
                        className="rounded-lg bg-[#0C831F] px-2.5 py-1 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        {isOrderBusy ? 'Working...' : 'Accept Order'}
                      </button>
                      <button
                        type="button"
                        disabled={isOrderBusy}
                        onClick={() =>
                          void handleRefuseOrder(pendingView.order.id, true)
                        }
                        className="rounded-lg border border-red-400/80 bg-white px-2.5 py-1 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:bg-[#0B1120] dark:text-red-300"
                      >
                        Reject Order
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}

      <main
        className={`mx-auto flex w-full flex-1 flex-col gap-4 px-4 py-5 ${
          loggedInRoom && !retailer?.is_blocked && !retailer?.is_frozen
            ? 'max-w-5xl'
            : 'max-w-2xl'
        }`}
      >
        {!loggedInRoom ? (
          <section className="mx-auto w-full max-w-md rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 shadow-xs">
            <div
              className="grid grid-cols-2 gap-1.5 rounded-xl bg-[var(--hd-surface-muted)] p-1"
              role="tablist"
              aria-label="Retailer account access"
            >
              <button
                type="button"
                role="tab"
                aria-selected={authTab === 'signin'}
                onClick={() => {
                  setAuthTab('signin');
                  setMessage(null);
                }}
                className={`rounded-lg px-3 py-2 text-xs font-extrabold transition ${
                  authTab === 'signin'
                    ? 'bg-[#0C831F] text-white shadow-xs dark:bg-[#06B6D4] dark:text-[#0B1120]'
                    : 'text-[var(--hd-text-secondary)]'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={authTab === 'register'}
                onClick={() => {
                  setAuthTab('register');
                  setMessage(null);
                }}
                className={`rounded-lg px-3 py-2 text-xs font-extrabold transition ${
                  authTab === 'register'
                    ? 'bg-[#0C831F] text-white shadow-xs dark:bg-[#06B6D4] dark:text-[#0B1120]'
                    : 'text-[var(--hd-text-secondary)]'
                }`}
              >
                Create a Seller
              </button>
            </div>

            {message && (
              <div
                role={message.type === 'error' ? 'alert' : 'status'}
                className={`mt-3 rounded-xl border p-2.5 text-xs font-semibold ${
                  message.type === 'error'
                    ? 'border-red-400/50 bg-[var(--hd-danger-soft)] text-red-700 dark:text-red-300'
                    : 'border-emerald-400/50 bg-[var(--hd-success-soft)] text-emerald-800 dark:text-cyan-200'
                }`}
              >
                <p>{message.text}</p>
              </div>
            )}

            {setupPinRoom ? (
              <div className="mt-4">
                <span className="inline-flex items-center rounded-full bg-[#0C831F]/15 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]">
                  Approved • First Access
                </span>
                <h1 className="mt-2 text-xl font-black">
                  Set Your 4-Digit PIN (Room {setupPinRoom})
                </h1>
                <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
                  Your retailer ID has been approved by Admin. Choose a 4-digit
                  PIN to secure your account, then add your UPI ID inside your
                  portal.
                </p>

                <form onSubmit={handleSetupPin} className="mt-4 space-y-3">
                  <div>
                    <label
                      htmlFor="setup-pin"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      New 4-Digit PIN
                    </label>
                    <input
                      id="setup-pin"
                      type="password"
                      required
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      maxLength={4}
                      placeholder="••••"
                      value={setupPinValue}
                      onChange={(e) =>
                        setSetupPinValue(
                          e.target.value.replace(/\D/g, '').slice(0, 4)
                        )
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="setup-pin-confirm"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Confirm 4-Digit PIN
                    </label>
                    <input
                      id="setup-pin-confirm"
                      type="password"
                      required
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      maxLength={4}
                      placeholder="••••"
                      value={setupPinConfirm}
                      onChange={(e) =>
                        setSetupPinConfirm(
                          e.target.value.replace(/\D/g, '').slice(0, 4)
                        )
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      disabled={
                        busy ||
                        setupPinValue.length !== 4 ||
                        setupPinConfirm.length !== 4
                      }
                      className="flex-1 rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      {busy ? 'Saving PIN...' : 'Set PIN & Open Portal'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setSetupPinRoom(null);
                        setSetupPinValue('');
                        setSetupPinConfirm('');
                        setMessage(null);
                      }}
                      className="rounded-xl border border-[var(--hd-border)] px-3 py-3 text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Back
                    </button>
                  </div>
                </form>
              </div>
            ) : authTab === 'signin' ? (
              <>
                <h1 className="mt-4 text-xl font-black">Retailer Sign In</h1>
                <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
                  Sign in with your approved Room Number and 4-digit PIN. Once
                  signed in, you stay logged in across Retailer &amp; Store
                  views.
                </p>

                {recentSellers.length > 0 && (
                  <div className="mt-3 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/70 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                        Saved Rooms on This Device
                      </span>
                      <button
                        type="button"
                        onClick={clearSavedSellersOnDevice}
                        className="text-[10px] font-bold text-[var(--hd-text-secondary)] underline hover:text-[var(--hd-text)]"
                      >
                        Clear
                      </button>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {recentSellers.map((entry) => (
                        <button
                          key={entry.room_number}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRoomInput(entry.room_number);
                            setPinInput('');
                            setTimeout(() => pinInputRef.current?.focus(), 20);
                          }}
                          className="rounded-lg border border-[#0C831F]/30 bg-[var(--hd-surface)] px-2.5 py-1 text-[11px] font-extrabold text-[#0C831F] transition hover:opacity-85 disabled:opacity-50 dark:border-[#06B6D4]/40 dark:text-[#06B6D4]"
                        >
                          Room {entry.room_number} ({entry.seller_name})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <form onSubmit={handleLogin} className="mt-4 space-y-3">
                  <div>
                    <label
                      htmlFor="retailer-room"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Room Number
                    </label>
                    <input
                      id="retailer-room"
                      type="text"
                      required
                      maxLength={4}
                      placeholder="e.g. 714D"
                      value={roomInput}
                      onChange={(e) =>
                        setRoomInput(
                          e.target.value
                            .replace(/\s+/g, '')
                            .toUpperCase()
                            .slice(0, 4)
                        )
                      }
                      aria-invalid={
                        roomInput.length > 0 &&
                        !RETAILER_ROOM_REGEX.test(roomInput)
                      }
                      className={`mt-1 w-full rounded-xl border bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold uppercase outline-none ${
                        roomInput.length > 0 &&
                        !RETAILER_ROOM_REGEX.test(roomInput)
                          ? 'border-red-500 focus:border-red-500'
                          : 'border-[var(--hd-border)] focus:border-[#0C831F] dark:focus:border-[#06B6D4]'
                      }`}
                    />
                    {roomInput.length > 0 &&
                      !RETAILER_ROOM_REGEX.test(roomInput) && (
                        <p className="mt-1 text-[11px] font-semibold text-red-600 dark:text-red-400">
                          {RETAILER_ROOM_FORMAT_HINT}
                        </p>
                      )}
                  </div>
                  <div>
                    <label
                      htmlFor="retailer-pin"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      4-Digit PIN
                    </label>
                    <input
                      ref={pinInputRef}
                      id="retailer-pin"
                      type="password"
                      required
                      inputMode="numeric"
                      pattern="[0-9]{4}"
                      maxLength={4}
                      placeholder="••••"
                      value={pinInput}
                      onChange={(e) =>
                        setPinInput(
                          e.target.value.replace(/\D/g, '').slice(0, 4)
                        )
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy || !roomInput.trim() || pinInput.length !== 4}
                    className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    {busy ? 'Signing in...' : 'Sign In'}
                  </button>
                </form>

                <div className="mt-3 text-center">
                  <button
                    type="button"
                    onClick={() => {
                      setAuthTab('register');
                      setMessage(null);
                    }}
                    className="text-xs font-extrabold text-[#0C831F] underline decoration-dotted underline-offset-4 hover:opacity-85 dark:text-[#06B6D4]"
                  >
                    New here? Create a Seller / Create an ID
                  </button>
                </div>
              </>
            ) : pendingRequestRoom ? (
              <div className="mt-4 space-y-3">
                <span className="inline-flex items-center rounded-full bg-amber-500/20 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-amber-800 dark:text-amber-300">
                  Pending Admin Verification
                </span>
                <h1 className="text-xl font-black">
                  Request Sent for Room {pendingRequestRoom}
                </h1>
                <p className="text-xs text-[var(--hd-text-secondary)]">
                  Your Seller Name, Room Number, and Mobile Number have been sent
                  to Admin and are waiting for Admin approval. Once Admin clicks{' '}
                  <strong>Approve</strong> on the Admin dashboard, this screen
                  will automatically prompt you to set your 4-digit PIN.
                </p>
                <div className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] p-3 text-xs font-semibold text-[var(--hd-text-secondary)]">
                  Checking approval status automatically every 3 seconds...
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPendingRequestRoom(null);
                    setMessage(null);
                  }}
                  className="rounded-xl border border-[var(--hd-border)] px-3.5 py-2 text-xs font-bold text-[var(--hd-text-secondary)]"
                >
                  Back to Request Form
                </button>
              </div>
            ) : (
              <>
                <h1 className="mt-4 text-xl font-black">
                  Create a Seller / Create an ID
                </h1>
                <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
                  Enter your Seller Name, Room Number, and 10-digit Mobile Number
                  to send your ID creation request to Admin.
                </p>

                <form onSubmit={handleSendRequest} className="mt-4 space-y-3">
                  <div>
                    <label
                      htmlFor="reg-seller-name"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Seller Name
                    </label>
                    <input
                      id="reg-seller-name"
                      type="text"
                      required
                      maxLength={60}
                      placeholder="e.g. Midnight Munchies"
                      value={regSellerName}
                      onChange={(e) => setRegSellerName(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="reg-room"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Room Number
                    </label>
                    <input
                      id="reg-room"
                      type="text"
                      required
                      maxLength={4}
                      placeholder="e.g. 714D"
                      value={regRoom}
                      onChange={(e) =>
                        setRegRoom(
                          e.target.value
                            .replace(/\s+/g, '')
                            .toUpperCase()
                            .slice(0, 4)
                        )
                      }
                      aria-invalid={!isRegRoomValid}
                      className={`mt-1 w-full rounded-xl border bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold uppercase outline-none ${
                        !isRegRoomValid
                          ? 'border-red-500 focus:border-red-500'
                          : 'border-[var(--hd-border)] focus:border-[#0C831F] dark:focus:border-[#06B6D4]'
                      }`}
                    />
                    <p
                      className={`mt-1 text-[11px] font-semibold ${
                        !isRegRoomValid
                          ? 'text-red-600 dark:text-red-400'
                          : 'text-[var(--hd-text-secondary)]'
                      }`}
                    >
                      {RETAILER_ROOM_FORMAT_HINT}
                    </p>
                  </div>

                  <div>
                    <label
                      htmlFor="reg-phone"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Mobile Number
                    </label>
                    <input
                      id="reg-phone"
                      type="tel"
                      required
                      inputMode="tel"
                      placeholder="e.g. 9876543210"
                      value={regPhone}
                      onChange={(e) => setRegPhone(e.target.value)}
                      aria-invalid={!isRegPhoneEmptyOrValid}
                      className={`mt-1 w-full rounded-xl border bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none ${
                        !isRegPhoneEmptyOrValid
                          ? 'border-red-500 focus:border-red-500'
                          : 'border-[var(--hd-border)] focus:border-[#0C831F] dark:focus:border-[#06B6D4]'
                      }`}
                    />
                    {!isRegPhoneEmptyOrValid ? (
                      <p className="mt-1 text-[11px] font-semibold text-red-600 dark:text-red-400">
                        {CONSUMER_PHONE_FORMAT_HINT}
                      </p>
                    ) : (
                      <p className="mt-1 text-[11px] text-[var(--hd-text-secondary)]">
                        10-digit Indian mobile number • 1 retailer account per
                        mobile number.
                      </p>
                    )}
                  </div>

                  <div>
                    <label
                      htmlFor="reg-reason"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Store / Request Details (Optional)
                    </label>
                    <input
                      id="reg-reason"
                      type="text"
                      maxLength={140}
                      placeholder="e.g. Late-night snacks, desserts & others in Room 714D"
                      value={regReason}
                      onChange={(e) => setRegReason(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={
                      busy ||
                      !regSellerName.trim() ||
                      !RETAILER_ROOM_REGEX.test(normalizedRegRoom) ||
                      !isValidConsumerPhone(regPhone)
                    }
                    className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    {busy ? 'Creating Seller ID...' : 'Create Seller ID'}
                  </button>
                </form>
              </>
            )}
          </section>
        ) : retailer?.is_blocked ? (
          <section
            role="alert"
            className="rounded-2xl border-2 border-red-600 bg-[var(--hd-danger-soft)] p-5 shadow-sm"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <span className="inline-flex items-center rounded-full bg-red-600 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">
                  Account Blocked by Admin
                </span>
                <h1 className="mt-2 text-lg font-black text-red-700 dark:text-red-300">
                  STORE BLOCKED — Room {retailer.room_number} ({retailer.seller_name})
                </h1>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleLogout()}
                className="rounded-lg border border-red-400/50 bg-[var(--hd-surface)] px-3 py-1.5 text-[11px] font-bold text-red-700 dark:text-red-300"
              >
                Log Out
              </button>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-red-800/90 dark:text-red-200/90">
              {retailer.blocked_reason ||
                'Your retailer account has been blocked by Admin. Contact KNOCK-KNOCK Admin to review.'}
            </p>
          </section>
        ) : retailer?.is_frozen ? (
          <>
            {/* Weekly Khata Freeze Lock Screen */}
            <section
              role="alert"
              className="rounded-2xl border-2 border-red-500 bg-[var(--hd-danger-soft)] p-5 shadow-sm"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <span className="inline-flex items-center rounded-full bg-red-600 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white">
                    {retailer.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR
                      ? `Dues Cap Freeze (≥ ₹${RETAILER_FREEZE_DUES_THRESHOLD_INR})`
                      : 'Weekly Khata Freeze'}
                  </span>
                  <h1 className="mt-2 text-lg font-black text-red-700 dark:text-red-300">
                    STORE FROZEN — Room {retailer.room_number} ({retailer.seller_name})
                  </h1>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleLogout({ switchAccount: true })}
                    className="rounded-lg border border-red-400/50 bg-[var(--hd-surface)] px-3 py-1.5 text-[11px] font-bold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/30"
                  >
                    Switch Seller
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleLogout()}
                    className="rounded-lg border border-red-400/50 bg-[var(--hd-surface)] px-3 py-1.5 text-[11px] font-bold text-red-700 hover:bg-red-50 disabled:opacity-50 dark:text-red-300 dark:hover:bg-red-950/30"
                  >
                    Log Out
                  </button>
                </div>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-red-800/90 dark:text-red-200/90">
                {retailer.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR ? (
                  <>
                    Your unpaid Khata dues reached{' '}
                    <strong>₹{retailer.unpaid_dues_inr}</strong> (₹
                    {RETAILER_FREEZE_DUES_THRESHOLD_INR} freeze limit).
                  </>
                ) : (
                  <>
                    Your 7-day weekly khata cycle ended with{' '}
                    <strong>₹{retailer.unpaid_dues_inr}</strong> in
                    accumulated dues.
                  </>
                )}{' '}
                Pay your dues to Admin UPI and wait for Admin to settle your
                khata in <code>/admin</code> to unlock your store.
              </p>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-red-400/40 bg-[var(--hd-surface)] px-3.5 py-2.5 text-xs">
                <span>
                  Admin UPI Settlement:{' '}
                  <strong className="font-mono">
                    {dashboard?.admin_upi_id || 'hosteldrop.admin@upi'}
                  </strong>
                </span>
                <button
                  type="button"
                  onClick={() =>
                    copyAdminUpi(
                      dashboard?.admin_upi_id || 'hosteldrop.admin@upi'
                    )
                  }
                  className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-1 text-[11px] font-bold"
                >
                  {copiedAdminUpi ? 'Copied' : 'Copy Admin UPI'}
                </button>
              </div>

              <div className="mt-3 flex items-center justify-between text-xs font-bold">
                <span>Weekly Unpaid Dues: ₹{retailer.unpaid_dues_inr}</span>
                <span className="text-[#0C831F] dark:text-[#06B6D4]">
                  Credit Balance: ₹{retailer.credit_balance_inr}
                </span>
              </div>
            </section>

            {pendingRewards.length > 0 && (
              <section className="rounded-2xl border-2 border-[#F8CB46] bg-[#F8CB46]/15 p-4 dark:border-[#F59E0B] dark:bg-[#F59E0B]/10">
                <h2 className="text-xs font-black uppercase tracking-wider">
                  Pending Streak Reward Handovers
                </h2>
                <div className="mt-2.5 space-y-2">
                  {pendingRewards.map((claim) => (
                    <div
                      key={claim.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-3 text-xs"
                    >
                      <div>
                        <p className="text-sm font-black">
                          Gift: {claim.gift_type}
                        </p>
                        <p className="text-[11px] text-[var(--hd-text-secondary)]">
                          Claim ID: {claim.id}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleFulfillReward(claim.id)}
                        className="rounded-xl bg-[#0C831F] px-3.5 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        Reward given (+₹10 Credit)
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </>
        ) : (
          <>
            {/* Admin Temporary Closure Banner */}
            {retailer?.closed_until &&
              effectiveNowMs > 0 &&
              new Date(retailer.closed_until).getTime() > effectiveNowMs && (
                <section className="rounded-2xl border border-amber-500/60 bg-[var(--hd-amber-soft)] p-3.5 text-xs">
                  <p className="font-extrabold text-amber-900 dark:text-amber-300">
                    Temporary Admin Closure Active
                  </p>
                  <p className="mt-0.5 text-[var(--hd-text-secondary)]">
                    Your room is paused from storefront orders until{' '}
                    <strong>{formatISTDateTime(retailer.closed_until)}</strong>.
                  </p>
                </section>
              )}

            {/* Store Header & Controls */}
            {retailer && (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h1 className="text-lg font-black">
                      Room {retailer.room_number} — {retailer.seller_name}
                    </h1>
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      {retailer.is_open
                        ? 'Online 24/7 even if you close this tab (until you toggle STORE: CLOSED)'
                        : 'Manually closed — toggle STORE: OPEN to accept orders'}{' '}
                      • Last sync: {formatISTTime(retailer.last_seen)} •{' '}
                      {realtimeConnected ? 'Realtime live' : 'Syncing'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Link
                      href="/"
                      className="rounded-lg border border-[#0C831F]/40 bg-[#0C831F]/10 px-2.5 py-1 text-[11px] font-extrabold text-[#0C831F] hover:opacity-85 dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                    >
                      Browse Store (Mode Switch)
                    </Link>
                    <button
                      type="button"
                      onClick={() => {
                        unlockAudio();
                        playNotificationChime(audioCtxRef.current);
                      }}
                      className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-1 text-[11px] font-bold"
                    >
                      {audioUnlocked ? '🔔 Chime Armed' : '🔇 Enable Chime'}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleLogout({ switchAccount: true })}
                      title="Log out this device only and sign in with another seller account"
                      className="rounded-lg border border-[#0C831F]/40 bg-[#0C831F]/10 px-2.5 py-1 text-[11px] font-extrabold text-[#0C831F] hover:opacity-85 disabled:opacity-50 dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                    >
                      Switch Seller
                    </button>
                    {retailer.is_open && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleLogout({ closeStore: true })}
                        title="Mark this room CLOSED and log out on this shared device"
                        className="rounded-lg border border-red-400/50 bg-[var(--hd-danger-soft)] px-2.5 py-1 text-[11px] font-bold text-red-700 hover:opacity-85 disabled:opacity-50 dark:text-red-300"
                      >
                        Close &amp; Log Out
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleLogout()}
                      className="rounded-lg border border-[var(--hd-border)] px-3 py-1 text-[11px] font-bold text-[var(--hd-text)] hover:bg-[var(--hd-surface-muted)] disabled:opacity-50"
                    >
                      Log Out
                    </button>
                  </div>
                </div>

                {/* OPEN/CLOSED & Delivery Toggles */}
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void updateSettings(
                        { is_open: !retailer.is_open },
                        {
                          feedbackKey: 'settings-profile',
                          successText: !retailer.is_open
                            ? `Room ${retailer.room_number} is now OPEN for orders.`
                            : `Room ${retailer.room_number} is now CLOSED.`,
                        }
                      )
                    }
                    className={`rounded-xl px-3 py-2.5 text-xs font-extrabold transition active:scale-95 ${
                      retailer.is_open
                        ? 'bg-[#0C831F] text-white dark:bg-[#06B6D4] dark:text-[#0B1120]'
                        : 'border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    {retailer.is_open ? 'STORE: OPEN' : 'STORE: CLOSED'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void updateSettings(
                        { offers_delivery: !retailer.offers_delivery },
                        {
                          feedbackKey: 'settings-profile',
                          successText: !retailer.offers_delivery
                            ? 'Room-to-Room Delivery (+₹5) enabled.'
                            : 'Switched to Self-Pickup only.',
                        }
                      )
                    }
                    className={`rounded-xl px-3 py-2.5 text-xs font-extrabold transition active:scale-95 ${
                      retailer.offers_delivery
                        ? 'bg-[#1C1C1C] text-[#F8CB46] dark:bg-[#F59E0B] dark:text-[#0B1120]'
                        : 'border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    {retailer.offers_delivery
                      ? 'Offers Room Delivery (+₹5)'
                      : 'Pickup Only (Delivery OFF)'}
                  </button>
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60 px-3 py-2">
                  <div className="min-w-0">
                    <p className="text-xs font-extrabold">
                      Mobile Push Order Alerts
                    </p>
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      {pushAlertStatus === 'enabled'
                        ? 'Subscribed for lock-screen new order alerts.'
                        : pushAlertStatus === 'denied'
                          ? 'Permission blocked — allow notifications in browser settings.'
                          : 'Get instant OS notifications even when the tab is in the background.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={busy || pushAlertStatus === 'subscribing'}
                    onClick={() => void handleEnableOrderAlerts()}
                    className={`shrink-0 rounded-xl px-3 py-1.5 text-xs font-extrabold transition active:scale-95 disabled:opacity-50 ${
                      pushAlertStatus === 'enabled'
                        ? 'border border-[#0C831F]/40 bg-[#0C831F]/10 text-[#0C831F] dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]'
                        : 'bg-[#1C1C1C] text-[#F8CB46] dark:bg-[#F59E0B] dark:text-[#0B1120]'
                    }`}
                  >
                    {pushAlertStatus === 'subscribing'
                      ? 'Enabling...'
                      : pushAlertStatus === 'enabled'
                        ? 'Order Alerts Enabled'
                        : 'Enable Order Alerts'}
                  </button>
                </div>

                {/* Stacked Simultaneous Order Arrival Toast Cards */}
                {arrivalToasts.length > 0 && (
                  <div
                    role="region"
                    aria-label="New Order Arrival Toasts"
                    className="mt-3 space-y-2"
                  >
                    {arrivalToasts.map((toast) => (
                      <div
                        key={toast.id}
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-2 border-amber-500 bg-[var(--hd-amber-soft)] px-3 py-2 text-xs shadow-xs"
                      >
                        <div className="min-w-0">
                          <p className="font-black text-amber-900 dark:text-amber-200">
                            🔔 {toast.title}
                          </p>
                          <p className="truncate text-[11px] font-semibold text-[var(--hd-text-secondary)]">
                            {toast.detail}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            setArrivalToasts((prev) =>
                              prev.filter((t) => t.id !== toast.id)
                            )
                          }
                          className="shrink-0 rounded-lg border border-amber-600/30 bg-[var(--hd-surface)] px-2 py-1 text-[10px] font-bold text-[var(--hd-text-secondary)]"
                        >
                          Dismiss
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {message && (
              <section
                className={`rounded-2xl border p-3 text-xs font-semibold ${
                  message.type === 'error'
                    ? 'border-red-400/60 bg-[var(--hd-danger-soft)] text-red-800 dark:text-red-200'
                    : message.type === 'success'
                      ? 'border-emerald-400/60 bg-[var(--hd-success-soft)] text-emerald-900 dark:text-cyan-200'
                      : 'border-[var(--hd-border)] bg-[var(--hd-surface)]'
                }`}
              >
                {message.text}
              </section>
            )}

            {/* Multi-Order Queue: Incoming Order Requests alongside Active Orders In Progress */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
              {/* Left: Scrollable Incoming Order Requests Queue */}
              <section
                id="incoming-requests-queue"
                aria-label="Incoming Order Requests"
                className={`rounded-2xl border p-4 shadow-xs ${
                  pendingOrders.length > 0
                    ? 'border-amber-500/80 bg-[var(--hd-surface)]'
                    : 'border-[var(--hd-border)] bg-[var(--hd-surface)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-black">
                      Incoming Requests ({pendingOrders.length})
                    </h2>
                    <span className="sr-only">Incoming Order Requests</span>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
                        pendingOrders.length > 0
                          ? 'bg-amber-600 text-white'
                          : 'bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                      }`}
                    >
                      {pendingOrders.length} Pending
                    </span>
                  </div>
                  {chimeActive && (
                    <button
                      type="button"
                      onClick={stopAlertChime}
                      className="animate-pulse rounded-full bg-red-600 px-2.5 py-0.5 text-[10px] font-black text-white"
                    >
                      🔔 Stop Beep ({chimeSecondsLeft}s)
                    </button>
                  )}
                </div>
                <p className="mt-1 text-[11px] text-[var(--hd-text-secondary)]">
                  All incoming requests arrive here simultaneously — even while
                  you are fulfilling active orders.
                </p>

                {pendingOrders.length === 0 ? (
                  <div className="mt-3 rounded-xl border border-dashed border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/40 p-4 text-center text-xs text-[var(--hd-text-secondary)]">
                    {retailer?.is_open
                      ? 'No pending order requests right now. New requests trigger a 15s alert chime.'
                      : 'Store is closed. Toggle STORE: OPEN above to receive incoming requests.'}
                  </div>
                ) : (
                  <div className="mt-3 max-h-[36rem] space-y-3 overflow-y-auto pr-1">
                    {pendingOrders.map((pendingView, idx) => {
                      const pendingExpiresInSec =
                        getPendingExpiresInSec(pendingView);
                      const isOrderBusy = Boolean(
                        busyOrderIds[pendingView.order.id]
                      );
                      const isUrgent = pendingExpiresInSec <= 60;
                      const phoneDisplay = formatIndianPhoneDisplay(
                        pendingView.order.consumer_phone
                      );
                      const phoneHref = formatIndianPhoneHref(
                        pendingView.order.consumer_phone
                      );
                      return (
                        <article
                          key={pendingView.order.id}
                          role="alert"
                          onClick={() => {
                            if (chimeActive) stopAlertChime();
                          }}
                          className="cursor-pointer rounded-2xl border-2 border-amber-500 bg-[var(--hd-amber-soft)] p-3.5 shadow-sm"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex items-center rounded-full bg-amber-600 px-2 py-0.5 text-[10px] font-black uppercase text-white">
                                  Request #{idx + 1} • 5m Window
                                </span>
                                <span className="font-mono text-[10px] font-bold text-[var(--hd-text-secondary)]">
                                  #{pendingView.order.id.slice(-6)}
                                </span>
                                <span className="text-[10px] font-semibold text-[var(--hd-text-secondary)]">
                                  {formatISTTime(pendingView.order.created_at)}
                                </span>
                              </div>
                              <p className="mt-1.5 text-xs font-extrabold uppercase text-[var(--hd-text)]">
                                {pendingView.order.delivery_type === 'delivery'
                                  ? `Room-to-Room Service (Room ${pendingView.order.consumer_room})`
                                  : 'Self-Pickup at Your Room'}
                              </p>
                              {phoneDisplay && (
                                <p className="mt-1 text-xs font-bold text-[var(--hd-text)]">
                                  Phone:{' '}
                                  {phoneHref ? (
                                    <a
                                      href={phoneHref}
                                      onClick={(e) => e.stopPropagation()}
                                      className="font-mono font-black underline decoration-dotted underline-offset-2"
                                    >
                                      {phoneDisplay}
                                    </a>
                                  ) : (
                                    <span className="font-mono font-black">
                                      {phoneDisplay}
                                    </span>
                                  )}
                                </p>
                              )}
                            </div>
                            <div className="text-right">
                              <p
                                className={`text-[11px] font-bold ${
                                  isUrgent
                                    ? 'text-red-700 dark:text-red-300'
                                    : 'text-amber-900 dark:text-amber-300'
                                }`}
                              >
                                Respond in{' '}
                                <span className="font-mono font-black">
                                  {formatCountdown(pendingExpiresInSec)}
                                </span>
                              </p>
                              <p className="text-[11px] font-bold text-[var(--hd-text-secondary)]">
                                Commission: ₹{pendingView.order.commission_inr}
                              </p>
                              <p className="text-lg font-black">
                                Collect ₹{pendingView.order.total_payable_inr}
                              </p>
                            </div>
                          </div>

                          <ul className="mt-2.5 divide-y divide-[var(--hd-border)] rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)]/85 px-3 text-xs">
                            {pendingView.items.map((item) => (
                              <li
                                key={item.id}
                                className="flex items-center justify-between py-1.5"
                              >
                                <span className="font-semibold">
                                  {item.product_name} × {item.quantity}
                                </span>
                                <span className="font-bold">
                                  ₹{item.line_total_inr}
                                </span>
                              </li>
                            ))}
                          </ul>

                          <div
                            className="mt-3 grid grid-cols-2 gap-2"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              disabled={isOrderBusy}
                              onClick={() =>
                                void handleAcceptOrder(pendingView.order.id)
                              }
                              className="rounded-xl bg-[#0C831F] px-3 py-2.5 text-xs font-extrabold text-white shadow-sm transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                            >
                              {isOrderBusy ? 'Working...' : 'Accept Order'}
                            </button>
                            <button
                              type="button"
                              disabled={isOrderBusy}
                              onClick={() =>
                                void handleRefuseOrder(
                                  pendingView.order.id,
                                  true
                                )
                              }
                              className="rounded-xl border border-red-400/70 bg-[var(--hd-surface)] px-3 py-2.5 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                            >
                              Reject Order
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* Right: Active Orders In Progress List */}
              <section
                id="active-orders-in-progress"
                aria-label="Active Orders In Progress"
                className={`rounded-2xl border p-4 shadow-xs ${
                  acceptedOrders.length > 0
                    ? 'border-[#0C831F]/60 bg-[var(--hd-surface)] dark:border-[#06B6D4]/60'
                    : 'border-[var(--hd-border)] bg-[var(--hd-surface)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <h2 className="text-sm font-black">
                      Active Orders In Progress ({acceptedOrders.length})
                    </h2>
                    <span
                      className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
                        acceptedOrders.length > 0
                          ? 'bg-[#0C831F] text-white dark:bg-[#06B6D4] dark:text-[#0B1120]'
                          : 'bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                      }`}
                    >
                      {acceptedOrders.length} Active
                    </span>
                  </div>
                </div>
                <p className="mt-1 text-[11px] text-[var(--hd-text-secondary)]">
                  Each accepted order runs independently with its own 20-minute
                  timer &amp; handover code.
                </p>

                {acceptedOrders.length === 0 ? (
                  <div className="mt-3 rounded-xl border border-dashed border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/40 p-4 text-center text-xs text-[var(--hd-text-secondary)]">
                    No active orders in progress for Room {loggedInRoom} right
                    now.
                  </div>
                ) : (
                  <div className="mt-3 max-h-[36rem] space-y-3 overflow-y-auto pr-1">
                    {acceptedOrders.map((activeView, idx) => {
                      const activeOrderExpiresInSec =
                        getActiveOrderExpiresInSec(activeView);
                      const isOrderBusy = Boolean(
                        busyOrderIds[activeView.order.id]
                      );
                      const customerWhatsAppUrl = activeView.order.consumer_phone
                        ? buildCustomerWhatsAppUrl({
                            consumerPhone: activeView.order.consumer_phone,
                            orderId: activeView.order.id,
                            consumerRoom: activeView.order.consumer_room,
                            totalPayableInr: activeView.order.total_payable_inr,
                          })
                        : null;
                      return (
                        <article
                          key={activeView.order.id}
                          className="rounded-2xl border-2 border-[#0C831F] bg-[var(--hd-surface)] p-3.5 shadow-sm dark:border-[#06B6D4]"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="inline-flex items-center rounded-full bg-[#0C831F] px-2 py-0.5 text-[10px] font-extrabold uppercase text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                                  Order #{idx + 1} • Confirmed Active
                                </span>
                                <span className="font-mono text-[10px] font-bold text-[var(--hd-text-secondary)]">
                                  #{activeView.order.id.slice(-6)}
                                </span>
                              </div>
                              <p className="mt-1.5 text-xs font-extrabold uppercase text-[var(--hd-text)]">
                                {activeView.order.delivery_type === 'delivery'
                                  ? `Room-to-Room Service (Deliver to Room ${activeView.order.consumer_room})`
                                  : 'Self-Pickup at Your Room'}
                              </p>
                              {activeView.order.delivery_type === 'delivery' && (
                                <p className="mt-0.5 text-[11px] font-semibold text-[#0C831F] dark:text-[#06B6D4]">
                                  WhatsApp handoff active on buyer screen for Room{' '}
                                  {activeView.order.consumer_room}
                                </p>
                              )}
                              {activeView.order.consumer_phone && (
                                <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                                  <span className="font-bold text-[var(--hd-text)]">
                                    Buyer Mobile:{' '}
                                    <a
                                      href={
                                        formatIndianPhoneHref(
                                          activeView.order.consumer_phone
                                        ) ||
                                        `tel:${activeView.order.consumer_phone}`
                                      }
                                      className="font-mono font-black underline decoration-dotted underline-offset-2"
                                    >
                                      {formatIndianPhoneDisplay(
                                        activeView.order.consumer_phone
                                      ) || activeView.order.consumer_phone}
                                    </a>
                                  </span>
                                  {customerWhatsAppUrl && (
                                    <a
                                      href={customerWhatsAppUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="inline-flex items-center rounded-lg bg-[#0C831F]/10 px-2 py-0.5 text-[11px] font-extrabold text-[#0C831F] hover:bg-[#0C831F]/20 dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                                    >
                                      WhatsApp Buyer
                                    </a>
                                  )}
                                </div>
                              )}
                            </div>
                            <div className="text-right">
                              <p className="text-[11px] font-bold text-[var(--hd-text-secondary)]">
                                20m Expiry:{' '}
                                <span className="font-mono font-black text-[var(--hd-text)]">
                                  {formatCountdown(activeOrderExpiresInSec)}
                                </span>
                              </p>
                              <p className="text-lg font-black">
                                Collect ₹{activeView.order.total_payable_inr}
                              </p>
                            </div>
                          </div>

                          <ul className="mt-2.5 divide-y divide-[var(--hd-border)] border-y border-[var(--hd-border)] text-xs">
                            {activeView.items.map((item) => (
                              <li
                                key={item.id}
                                className="flex items-center justify-between py-1.5"
                              >
                                <span className="font-semibold">
                                  {item.product_name} × {item.quantity}
                                </span>
                                <span className="font-bold">
                                  ₹{item.line_total_inr}
                                </span>
                              </li>
                            ))}
                          </ul>

                          {activeView.keypad_locked && (
                            <div
                              role="alert"
                              className="mt-2.5 rounded-xl border-2 border-red-500 bg-[var(--hd-danger-soft)] p-2.5 text-xs font-bold text-red-800 dark:text-red-200"
                            >
                              KEYPAD LOCKED (2 Wrong Taps): This order is
                              flagged for admin review. Ask the buyer to wait or
                              contact Admin.
                            </div>
                          )}

                          <p className="mt-2.5 text-xs font-bold text-[var(--hd-text-secondary)]">
                            Ask buyer for verification letter (wrong taps:{' '}
                            {activeView.order.wrong_attempts}/2):
                          </p>

                          <div className="mt-2 grid grid-cols-4 gap-2">
                            {LETTERS.map((letter) => (
                              <button
                                key={letter}
                                type="button"
                                disabled={
                                  isOrderBusy || activeView.keypad_locked
                                }
                                onClick={() =>
                                  void handleVerifyLetter(
                                    activeView.order.id,
                                    letter,
                                    activeView.order.commission_inr
                                  )
                                }
                                className="h-12 rounded-2xl border-2 border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-xl font-black transition hover:border-[#0C831F] hover:bg-[#0C831F] hover:text-white active:scale-95 disabled:opacity-40 dark:hover:border-[#06B6D4] dark:hover:bg-[#06B6D4] dark:hover:text-[#0B1120]"
                              >
                                {letter}
                              </button>
                            ))}
                          </div>

                          <button
                            type="button"
                            disabled={isOrderBusy}
                            onClick={() =>
                              void handleRefuseOrder(activeView.order.id, false)
                            }
                            className="mt-2.5 w-full rounded-xl border border-red-400/70 bg-[var(--hd-danger-soft)] px-3 py-2 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                          >
                            Can&apos;t fulfil / Out of Stock (₹
                            {RETAILER_OUT_OF_STOCK_PENALTY_INR} penalty, zeroes
                            stock &amp; reroutes)
                          </button>
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>
            </div>

            {/* Editable Store Profile, Room Details & Payout Settings */}
            {retailer && (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                {!retailer.upi_id.trim() && (
                  <div
                    role="alert"
                    className="mb-3 rounded-xl border border-amber-500/60 bg-[var(--hd-amber-soft)] px-3 py-2 text-xs font-bold text-amber-900 dark:text-amber-200"
                  >
                    First-Access Setup: Add your UPI ID below so buyers can pay
                    you after you accept orders.
                  </div>
                )}
                <form
                  onSubmit={handleSaveSettingsForm}
                  className="space-y-2.5 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/40 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-black uppercase tracking-wider text-[var(--hd-text-secondary)]">
                      Store Profile &amp; Configuration
                    </span>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold text-[var(--hd-text-secondary)]">
                      <span className="rounded-full bg-[var(--hd-surface)] px-2 py-0.5 font-mono">
                        Room {retailer.room_number} (locked)
                      </span>
                      {retailer.phone_number && (
                        <span className="rounded-full bg-[var(--hd-surface)] px-2 py-0.5 font-mono">
                          {retailer.phone_number}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="seller-name-input"
                        className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                      >
                        Seller / Store Display Name
                      </label>
                      <input
                        id="seller-name-input"
                        type="text"
                        required
                        placeholder="e.g. Night Mart (Room 101A)"
                        value={sellerNameDraft}
                        onChange={(e) => {
                          settingsDirtyRef.current = true;
                          setSellerNameDraft(e.target.value);
                        }}
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="seller-upi-input"
                        className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                      >
                        Seller UPI ID (shown after acceptance)
                      </label>
                      <input
                        id="seller-upi-input"
                        type="text"
                        placeholder="e.g. room101a@upi"
                        value={upiDraft}
                        onChange={(e) => {
                          settingsDirtyRef.current = true;
                          setUpiDraft(e.target.value);
                        }}
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 font-mono text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-3 text-xs font-bold">
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={isOpenDraft}
                          onChange={(e) => {
                            settingsDirtyRef.current = true;
                            setIsOpenDraft(e.target.checked);
                          }}
                          className="h-3.5 w-3.5 accent-[#0C831F] dark:accent-[#06B6D4]"
                        />
                        <span>Open for Orders</span>
                      </label>
                      <label className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={offersDeliveryDraft}
                          onChange={(e) => {
                            settingsDirtyRef.current = true;
                            setOffersDeliveryDraft(e.target.checked);
                          }}
                          className="h-3.5 w-3.5 accent-[#0C831F] dark:accent-[#06B6D4]"
                        />
                        <span>Room-to-Room Delivery (+₹5)</span>
                      </label>
                    </div>

                    <div className="flex items-center gap-2">
                      <SaveStatusPill
                        feedback={saveFeedbacks['settings-profile']}
                      />
                      <button
                        type="submit"
                        disabled={
                          busy ||
                          !sellerNameDraft.trim() ||
                          (sellerNameDraft.trim() === retailer.seller_name &&
                            upiDraft.trim() === retailer.upi_id &&
                            isOpenDraft === retailer.is_open &&
                            offersDeliveryDraft === retailer.offers_delivery)
                        }
                        className="rounded-xl bg-[#0C831F] px-3.5 py-2 text-xs font-extrabold text-white disabled:opacity-40 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        {saveFeedbacks['settings-profile']?.state === 'saving'
                          ? 'Saving...'
                          : 'Save Settings'}
                      </button>
                    </div>
                  </div>
                </form>
              </section>
            )}

            {/* Weekly Khata & Credit Card */}
            {retailer && (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                    Weekly Khata (7-Day Cycle)
                  </h2>
                  <span className="text-xs font-bold text-[var(--hd-text-secondary)]">
                    Completed: {retailer.completed_orders_count}
                  </span>
                </div>

                <div className="mt-2.5 flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-sm font-black">
                    Unpaid Dues: ₹{retailer.unpaid_dues_inr}{' '}
                    <span className="text-xs font-semibold text-[var(--hd-text-secondary)]">
                      / ₹{RETAILER_FREEZE_DUES_THRESHOLD_INR} freeze cap (₹1/unit • ₹{RETAILER_OUT_OF_STOCK_PENALTY_INR} OOS penalty)
                    </span>
                  </p>
                  <p className="text-sm font-black text-[#0C831F] dark:text-[#06B6D4]">
                    Credit: ₹{retailer.credit_balance_inr}
                  </p>
                </div>

                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--hd-surface-muted)]">
                  <div
                    className={`h-full rounded-full transition-all ${
                      retailer.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR
                        ? 'bg-red-600'
                        : retailer.unpaid_dues_inr >= 15
                          ? 'bg-amber-500'
                          : 'bg-[#0C831F] dark:bg-[#06B6D4]'
                    }`}
                    style={{
                      width: `${Math.min(
                        100,
                        Math.round(
                          (retailer.unpaid_dues_inr /
                            RETAILER_FREEZE_DUES_THRESHOLD_INR) *
                            100
                        )
                      )}%`,
                    }}
                  />
                </div>

                <p className="mt-1.5 text-[11px] text-[var(--hd-text-secondary)]">
                  Current 7-day cycle ends{' '}
                  <strong>
                    {cycleEndsAtMs > 0
                      ? formatISTDateTime(new Date(cycleEndsAtMs).toISOString())
                      : 'in 7 days'}
                  </strong>{' '}
                  ({cycleDaysRemaining}d left). Account freezes automatically at
                  cycle end until dues are settled with Admin.
                </p>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2 text-xs">
                  <span>
                    Admin UPI Settlement:{' '}
                    <strong className="font-mono">
                      {dashboard?.admin_upi_id || 'hosteldrop.admin@upi'}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      copyAdminUpi(
                        dashboard?.admin_upi_id || 'hosteldrop.admin@upi'
                      )
                    }
                    className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2.5 py-1 text-[11px] font-bold"
                  >
                    {copiedAdminUpi ? 'Copied' : 'Copy Admin UPI'}
                  </button>
                </div>
              </section>
            )}

            {/* Pending Reward Card */}
            {pendingRewards.length > 0 && (
              <section className="rounded-2xl border-2 border-[#F8CB46] bg-[#F8CB46]/15 p-4 dark:border-[#F59E0B] dark:bg-[#F59E0B]/10">
                <h2 className="text-xs font-black uppercase tracking-wider">
                  Pending Streak Reward Handovers
                </h2>
                <div className="mt-2.5 space-y-2">
                  {pendingRewards.map((claim) => (
                    <div
                      key={claim.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-3 text-xs"
                    >
                      <div>
                        <p className="text-sm font-black">
                          Gift: {claim.gift_type}
                        </p>
                        <p className="text-[11px] text-[var(--hd-text-secondary)]">
                          Claim ID: {claim.id}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => handleFulfillReward(claim.id)}
                        className="rounded-xl bg-[#0C831F] px-3.5 py-2 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        Reward given (+₹10 Credit)
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Self-Serve Inventory, Pricing & Image Manager */}
            {dashboard && (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-black">
                      My Catalog, Prices &amp; Stock ({dashboard.products.length}{' '}
                      items)
                    </h2>
                    <span className="text-[11px] text-[var(--hd-text-secondary)]">
                      Self-serve pricing &amp; images
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <SaveStatusPill feedback={saveFeedbacks['catalog-bulk']} />
                    {(() => {
                      const dirtyCount = dashboard.products.filter((p) => {
                        const qtyStr = stockDrafts[p.id] ?? String(p.quantity);
                        const priceStr =
                          priceDrafts[p.id] ?? String(p.effective_price_inr);
                        const qtyNum = Number(qtyStr);
                        const priceNum = Number(priceStr);
                        const validQty =
                          qtyStr.trim() !== '' &&
                          Number.isFinite(qtyNum) &&
                          qtyNum >= 0;
                        const validPrice =
                          priceStr.trim() !== '' &&
                          Number.isFinite(priceNum) &&
                          priceNum > 0;
                        return (
                          validQty &&
                          validPrice &&
                          (Math.floor(qtyNum) !== p.quantity ||
                            Math.round(priceNum) !== p.effective_price_inr)
                        );
                      }).length;
                      return dirtyCount > 0 ? (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void saveAllDirtyListings()}
                          className="rounded-xl bg-[#0C831F] px-3 py-1.5 text-xs font-extrabold text-white disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                        >
                          Save All Changes ({dirtyCount})
                        </button>
                      ) : null;
                    })()}
                  </div>
                </div>

                <div className="mt-3 divide-y divide-[var(--hd-border)]">
                  {dashboard.products.map((p) => {
                    const qtyDraftStr = stockDrafts[p.id] ?? String(p.quantity);
                    const parsedQty = Number(qtyDraftStr);
                    const validQty =
                      qtyDraftStr.trim() !== '' &&
                      Number.isFinite(parsedQty) &&
                      parsedQty >= 0;
                    const resolvedQty = validQty
                      ? Math.floor(parsedQty)
                      : p.quantity;

                    const priceDraftStr =
                      priceDrafts[p.id] ?? String(p.effective_price_inr);
                    const parsedPrice = Number(priceDraftStr);
                    const validPrice =
                      priceDraftStr.trim() !== '' &&
                      Number.isFinite(parsedPrice) &&
                      parsedPrice > 0;
                    const resolvedPrice = validPrice
                      ? Math.round(parsedPrice)
                      : p.effective_price_inr;

                    const dirty =
                      validQty &&
                      validPrice &&
                      (resolvedQty !== p.quantity ||
                        resolvedPrice !== p.effective_price_inr);
                    const rowFeedback = saveFeedbacks[`listing:${p.id}`];

                    return (
                      <div
                        key={p.id}
                        className="flex flex-wrap items-center justify-between gap-2.5 py-3 text-xs"
                      >
                        <div className="flex min-w-[180px] flex-1 items-center gap-2.5">
                          <ProductTile
                            name={p.name}
                            category={p.category}
                            iconKey={p.icon_key}
                            imageUrl={p.effective_image_url}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <p className="truncate font-bold">{p.name}</p>
                              <SaveStatusPill feedback={rowFeedback} />
                            </div>
                            <p className="text-[11px] text-[var(--hd-text-secondary)]">
                              ₹{p.effective_price_inr} • Live stock:{' '}
                              <strong>{p.quantity}</strong>
                              {!p.is_active && (
                                <span className="ml-1.5 rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800 dark:bg-red-500/20 dark:text-red-300">
                                  Hidden by Admin
                                </span>
                              )}
                            </p>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {/* Upload/Change Item Image */}
                          <label className="cursor-pointer rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2 py-1.5 text-[11px] font-bold hover:opacity-80">
                            Photo
                            <input
                              type="file"
                              accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                              className="sr-only"
                              onChange={(e) => {
                                const file = e.target.files?.[0] ?? null;
                                void handleUploadListingImage(p.id, file);
                                e.target.value = '';
                              }}
                            />
                          </label>

                          {/* Own Price Input */}
                          <div className="flex items-center gap-0.5">
                            <span className="text-[11px] text-[var(--hd-text-secondary)]">
                              ₹
                            </span>
                            <input
                              type="number"
                              min={1}
                              value={priceDraftStr}
                              onChange={(e) =>
                                setPriceDrafts((prev) => ({
                                  ...prev,
                                  [p.id]: e.target.value,
                                }))
                              }
                              aria-label={`${p.name} price`}
                              className="h-8 w-14 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] text-center font-bold"
                            />
                          </div>

                          {/* Stock Quantity Stepper */}
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void saveListing(
                                p.id,
                                Math.max(0, p.quantity - 1),
                                resolvedPrice,
                                p.name
                              )
                            }
                            aria-label={`Decrease ${p.name} stock`}
                            className="h-8 w-8 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] font-black"
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min={0}
                            value={qtyDraftStr}
                            onChange={(e) =>
                              setStockDrafts((prev) => ({
                                ...prev,
                                [p.id]: e.target.value,
                              }))
                            }
                            aria-label={`${p.name} quantity`}
                            className="h-8 w-12 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] text-center font-bold"
                          />
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void saveListing(
                                p.id,
                                p.quantity + 1,
                                resolvedPrice,
                                p.name
                              )
                            }
                            aria-label={`Increase ${p.name} stock`}
                            className="h-8 w-8 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] font-black"
                          >
                            +
                          </button>
                          <button
                            type="button"
                            disabled={busy || !dirty}
                            onClick={() =>
                              void saveListing(
                                p.id,
                                resolvedQty,
                                resolvedPrice,
                                p.name
                              )
                            }
                            className="h-8 rounded-lg bg-[#0C831F] px-2.5 font-extrabold text-white disabled:opacity-40 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                          >
                            {rowFeedback?.state === 'saving'
                              ? 'Saving...'
                              : 'Save'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Self-Serve Add New Product (Live Immediately) */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-black">
                  Add New Product (Instant Live Listing)
                </h2>
                <SaveStatusPill feedback={saveFeedbacks['product-create']} />
              </div>
              <p className="mt-0.5 text-xs text-[var(--hd-text-secondary)]">
                Add your own products, set your price and stock, and upload an
                optional photo. Items go live immediately without admin approval.
              </p>
              <form
                onSubmit={handleCreateProduct}
                className="mt-3 grid grid-cols-1 gap-2.5 sm:grid-cols-6"
              >
                <input
                  type="text"
                  required
                  placeholder="Item name (e.g. Classic Chips)"
                  value={newProdName}
                  onChange={(e) => setNewProdName(e.target.value)}
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold sm:col-span-2"
                />
                <select
                  value={newProdCategory}
                  onChange={(e) =>
                    setNewProdCategory(e.target.value as ProductCategory)
                  }
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold"
                  aria-label="Product category"
                >
                  <option value="snacks">Snacks</option>
                  <option value="others">Others</option>
                  <option value="desserts">Desserts</option>
                </select>
                <input
                  type="number"
                  required
                  min={1}
                  placeholder="Price (₹)"
                  value={newProdPrice}
                  onChange={(e) => setNewProdPrice(e.target.value)}
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold"
                />
                <input
                  type="number"
                  required
                  min={0}
                  placeholder="Stock"
                  value={newProdQty}
                  onChange={(e) => setNewProdQty(e.target.value)}
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold"
                />
                <label className="flex cursor-pointer items-center justify-center rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-2 text-xs font-bold">
                  {newProdImageFile ? 'Photo Ready' : 'Upload Photo'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                    className="sr-only"
                    onChange={(e) =>
                      setNewProdImageFile(e.target.files?.[0] ?? null)
                    }
                  />
                </label>
                <button
                  type="submit"
                  disabled={busy || !newProdName.trim() || !newProdPrice}
                  className="rounded-xl bg-[#0C831F] px-4 py-2 text-xs font-extrabold text-white disabled:opacity-50 sm:col-span-6 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                >
                  {saveFeedbacks['product-create']?.state === 'saving'
                    ? 'Saving Product...'
                    : 'Save & Publish Product'}
                </button>
              </form>
            </section>

            {/* Sales & Earnings Summary (Above Order History) */}
            {dashboard && (() => {
              const todayKey = istDayKeyFormatter.format(new Date());
              const filteredSales =
                salesFilter === 'today'
                  ? completedSales.filter((sale) => {
                      const timestamp = sale.completed_at ?? sale.created_at;
                      if (!timestamp) return false;
                      const date = new Date(timestamp);
                      if (Number.isNaN(date.getTime())) return false;
                      return istDayKeyFormatter.format(date) === todayKey;
                    })
                  : completedSales;
              const totalRevenue = filteredSales.reduce(
                (sum, sale) => sum + (Number(sale.total_payable_inr) || 0),
                0
              );
              const ordersCompletedCount = filteredSales.length;

              return (
                <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h2 className="text-sm font-black">
                        Sales &amp; Earnings Summary
                      </h2>
                      <p className="text-[11px] text-[var(--hd-text-secondary)]">
                        Completed orders for Room {dashboard.retailer.room_number}
                      </p>
                    </div>
                    <div
                      role="group"
                      aria-label="Sales timeframe filter"
                      className="inline-flex rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] p-0.5 text-[11px] font-bold"
                    >
                      <button
                        type="button"
                        onClick={() => setSalesFilter('today')}
                        className={`rounded-lg px-2.5 py-1 transition ${
                          salesFilter === 'today'
                            ? 'bg-[var(--hd-surface)] text-[var(--hd-text)] shadow-xs'
                            : 'text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]'
                        }`}
                      >
                        Today
                      </button>
                      <button
                        type="button"
                        onClick={() => setSalesFilter('all')}
                        className={`rounded-lg px-2.5 py-1 transition ${
                          salesFilter === 'all'
                            ? 'bg-[var(--hd-surface)] text-[var(--hd-text)] shadow-xs'
                            : 'text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]'
                        }`}
                      >
                        All Time
                      </button>
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <div className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/70 p-3">
                      <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                        Total Revenue
                      </p>
                      <p className="mt-1 text-xl font-black text-[#0C831F] dark:text-[#06B6D4]">
                        ₹{totalRevenue}
                      </p>
                    </div>
                    <div className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/70 p-3">
                      <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                        Orders Completed
                      </p>
                      <p className="mt-1 text-xl font-black">
                        {ordersCompletedCount}
                      </p>
                    </div>
                  </div>

                  {filteredSales.length > 0 ? (
                    <ul className="mt-3 space-y-1.5 text-xs">
                      {filteredSales.map((sale) => (
                        <li
                          key={sale.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2"
                        >
                          <div className="min-w-0">
                            <p className="truncate font-bold">
                              Order #{sale.id.slice(0, 8)} •{' '}
                              {sale.consumer_room
                                ? `Room ${sale.consumer_room}`
                                : 'Self-Pickup'}
                            </p>
                            <p className="text-[11px] text-[var(--hd-text-secondary)]">
                              {formatISTDateTime(
                                sale.completed_at ?? sale.created_at
                              )}
                            </p>
                          </div>
                          <span className="shrink-0 font-black text-[#0C831F] dark:text-[#06B6D4]">
                            + ₹{sale.total_payable_inr}
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="mt-3 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2.5 text-xs text-[var(--hd-text-secondary)]">
                      No completed sales{' '}
                      {salesFilter === 'today' ? 'today yet.' : 'yet.'}
                    </p>
                  )}
                </section>
              );
            })()}

            {/* Recent Requests & Orders History (shows cancelled/expired/completed updates) */}
            {dashboard && dashboard.recent_orders.length > 0 && (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
                <h2 className="text-sm font-black">
                  Recent Requests &amp; Orders
                </h2>
                <ul className="mt-2.5 space-y-2 text-xs">
                  {dashboard.recent_orders.slice(0, 8).map((v) => {
                    const statusLabel =
                      v.order.status === 'cancelled_buyer'
                        ? 'Cancelled by Consumer'
                        : isPendingOrderStatus(v.order.status)
                          ? 'Pending (5m)'
                          : v.order.status === 'refused_seller'
                            ? 'Declined / Refused'
                            : v.order.status === 'expired'
                              ? 'Expired'
                              : v.order.status;
                    return (
                      <li
                        key={v.order.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate font-bold">
                            ₹{v.order.total_payable_inr} •{' '}
                            {v.items
                              .map((i) => `${i.product_name}×${i.quantity}`)
                              .join(', ')}
                          </p>
                          <p className="text-[11px] text-[var(--hd-text-secondary)]">
                            {formatISTDateTime(v.order.created_at)}
                          </p>
                        </div>
                        <span
                          className={`shrink-0 rounded-full px-2.5 py-0.5 text-[10px] font-extrabold uppercase ${
                            v.order.status === 'cancelled_buyer'
                              ? 'bg-red-100 text-red-700 dark:bg-red-500/20 dark:text-red-300'
                              : v.order.status === 'completed'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                                : 'bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                          }`}
                        >
                          {statusLabel}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </>
        )}
      </main>
      {/* Floating Multi-Order Incoming Request Popup Stack (triggers for every unseen pending order ID) */}
      {loggedInRoom &&
        popupOrders.length > 0 &&
        !retailer?.is_blocked &&
        !retailer?.is_frozen && (
          <aside
            role="dialog"
            aria-label="Incoming Order Notification Popup"
            className="fixed right-4 bottom-4 left-4 z-40 ml-auto max-w-md rounded-2xl border-2 border-amber-500 bg-[var(--hd-surface)] p-4 shadow-2xl"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="inline-flex h-2.5 w-2.5 animate-ping rounded-full bg-amber-500" />
                <h2 className="text-sm font-black text-[var(--hd-text)]">
                  Incoming Order Alert ({popupOrders.length})
                </h2>
              </div>
              <div className="flex items-center gap-1.5">
                {chimeActive && (
                  <button
                    type="button"
                    onClick={stopAlertChime}
                    className="rounded-lg bg-red-600 px-2 py-1 text-[10px] font-black text-white"
                  >
                    🔔 Mute ({chimeSecondsLeft}s)
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPopupOrderIds([])}
                  className="rounded-lg border border-[var(--hd-border)] px-2 py-1 text-[10px] font-bold text-[var(--hd-text-secondary)]"
                >
                  Minimize
                </button>
              </div>
            </div>

            <div className="mt-2.5 max-h-80 space-y-2.5 overflow-y-auto pr-0.5">
              {popupOrders.map((popupView) => {
                const reqIndex = pendingOrders.findIndex(
                  (p) => p.order.id === popupView.order.id
                );
                const expiresInSec = getPendingExpiresInSec(popupView);
                const isOrderBusy = Boolean(busyOrderIds[popupView.order.id]);
                const phoneDisplay = formatIndianPhoneDisplay(
                  popupView.order.consumer_phone
                );
                const phoneHref = formatIndianPhoneHref(
                  popupView.order.consumer_phone
                );
                return (
                  <div
                    key={popupView.order.id}
                    className="rounded-xl border border-amber-500/60 bg-[var(--hd-amber-soft)] p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <span className="rounded-full bg-amber-600 px-2 py-0.5 text-[10px] font-black uppercase text-white">
                          Request #{reqIndex >= 0 ? reqIndex + 1 : 1}
                        </span>
                        <span className="ml-1.5 font-mono text-[10px] font-bold text-[var(--hd-text-secondary)]">
                          #{popupView.order.id.slice(-6)}
                        </span>
                        <p className="mt-1 font-extrabold text-[var(--hd-text)]">
                          {popupView.order.delivery_type === 'delivery'
                            ? `Room-to-Room Service (Room ${popupView.order.consumer_room})`
                            : 'Self-Pickup'}
                        </p>
                        {phoneDisplay && (
                          <p className="mt-0.5 text-[11px] font-bold text-[var(--hd-text)]">
                            New order from{' '}
                            {phoneHref ? (
                              <a
                                href={phoneHref}
                                className="font-mono font-black underline decoration-dotted underline-offset-2"
                              >
                                {phoneDisplay}
                              </a>
                            ) : (
                              <span className="font-mono font-black">
                                {phoneDisplay}
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="font-mono text-[11px] font-black text-amber-900 dark:text-amber-300">
                          {formatCountdown(expiresInSec)}
                        </p>
                        <p className="text-sm font-black">
                          ₹{popupView.order.total_payable_inr}
                        </p>
                      </div>
                    </div>

                    <p className="mt-1 text-[11px] font-semibold text-[var(--hd-text)]">
                      {popupView.items
                        .map((i) => `${i.quantity}x ${i.product_name}`)
                        .join(', ')}
                    </p>

                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isOrderBusy}
                        onClick={() =>
                          void handleAcceptOrder(popupView.order.id)
                        }
                        className="rounded-lg bg-[#0C831F] px-3 py-1.5 text-xs font-extrabold text-white transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        {isOrderBusy ? 'Working...' : 'Accept Order'}
                      </button>
                      <button
                        type="button"
                        disabled={isOrderBusy}
                        onClick={() =>
                          void handleRefuseOrder(popupView.order.id, true)
                        }
                        className="rounded-lg border border-red-400/80 bg-[var(--hd-surface)] px-3 py-1.5 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                      >
                        Reject Order
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </aside>
        )}
    </div>
  );
}
