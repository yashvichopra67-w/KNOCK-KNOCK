'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ProductCategory,
  PublicRetailerView,
  RewardClaim,
  SecretLetter,
  SellerOrderView,
} from '@/lib/engine/types';
import type { SellerProductView } from '@/lib/engine/engine';
import {
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  RETAILER_OUT_OF_STOCK_PENALTY_INR,
  SELLER_ALERT_CHIME_DURATION_MS,
  WEEKLY_KHATA_CYCLE_DAYS,
} from '@/lib/engine/constants';
import { formatCountdown, formatISTDateTime, formatISTTime } from '@/lib/format';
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

interface SellerDashboardPayload {
  retailer: PublicRetailerView;
  products: SellerProductView[];
  active_order: SellerOrderView | null;
  recent_orders: SellerOrderView[];
  reward_claims: RewardClaim[];
  admin_upi_id?: string;
  server_time?: string;
}

function playNotificationChime(ctx: AudioContext | null) {
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') {
      void ctx.resume();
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
      osc.start(now + idx * 0.14);
      osc.stop(now + idx * 0.14 + 0.3);
    });
  } catch {
    // Audio playback blocked or unsupported
  }
}

export function SellerApp() {
  const [authTab, setAuthTab] = useState<'signin' | 'register'>('signin');
  const [loginMethod, setLoginMethod] = useState<'room' | 'otp' | 'pin'>('room');
  const [roomInput, setRoomInput] = useState('');
  const [loginPhoneInput, setLoginPhoneInput] = useState('');
  const [loginOtpInput, setLoginOtpInput] = useState('');
  const [loginOtpChallengeId, setLoginOtpChallengeId] = useState<string | null>(
    null
  );
  const [loginOtpNormalizedPhone, setLoginOtpNormalizedPhone] = useState('');
  const [loginOtpResendAtMs, setLoginOtpResendAtMs] = useState(0);
  const [pinInput, setPinInput] = useState('');
  const [regRoom, setRegRoom] = useState('');
  const [regName, setRegName] = useState('');
  const [regUpi, setRegUpi] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regOtp, setRegOtp] = useState('');
  const [regOtpChallengeId, setRegOtpChallengeId] = useState<string | null>(
    null
  );
  const [regOtpNormalizedPhone, setRegOtpNormalizedPhone] = useState('');
  const [regResendAtMs, setRegResendAtMs] = useState(0);
  const [regPin, setRegPin] = useState('');
  const [regOffersDelivery, setRegOffersDelivery] = useState(false);

  const [loggedInRoom, setLoggedInRoom] = useState<string | null>(null);
  const [recentSellers, setRecentSellers] = useState<SavedSellerEntry[]>([]);
  const [realtimeToken, setRealtimeToken] = useState<string | null>(null);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [dashboard, setDashboard] = useState<SellerDashboardPayload | null>(
    null
  );
  const [upiDraft, setUpiDraft] = useState('');
  const [stockDrafts, setStockDrafts] = useState<Record<string, number>>({});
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
  const [otpBusy, setOtpBusy] = useState(false);
  const [nowMs, setNowMs] = useState(0);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [message, setMessage] = useState<{
    type: 'error' | 'success' | 'info';
    text: string;
  } | null>(null);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const chimeIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const chimeTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastAlertedOrderIdRef = useRef<string | null>(null);
  const upiDirtyRef = useRef(false);
  const pinInputRef = useRef<HTMLInputElement | null>(null);

  const stopAlertChime = useCallback(() => {
    if (chimeIntervalRef.current) {
      clearInterval(chimeIntervalRef.current);
      chimeIntervalRef.current = null;
    }
    if (chimeTimeoutRef.current) {
      clearTimeout(chimeTimeoutRef.current);
      chimeTimeoutRef.current = null;
    }
    setChimeActive(false);
    setChimeEndsAtMs(0);
  }, []);

  const startAlertChime = useCallback(() => {
    stopAlertChime();
    setChimeActive(true);
    setChimeEndsAtMs(Date.now() + SELLER_ALERT_CHIME_DURATION_MS);
    playNotificationChime(audioCtxRef.current);

    chimeIntervalRef.current = setInterval(() => {
      playNotificationChime(audioCtxRef.current);
    }, 1200);

    chimeTimeoutRef.current = setTimeout(() => {
      stopAlertChime();
    }, SELLER_ALERT_CHIME_DURATION_MS);
  }, [stopAlertChime]);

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
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) return;
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioCtx();
    }
    if (audioCtxRef.current.state === 'suspended') {
      void audioCtxRef.current.resume();
    }
    setAudioUnlocked(true);
  }, []);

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
      const url = room
        ? `/api/seller?room_number=${encodeURIComponent(room)}`
        : '/api/seller';
      const res = await fetch(url, { cache: 'no-store' });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        window.localStorage.removeItem(SELLER_ROOM_STORAGE_KEY);
        setLoggedInRoom(null);
        setRealtimeToken(null);
        setRealtimeConnected(false);
        setDashboard(null);
        stopAlertChime();
        return false;
      }
      if (!res.ok) return false;
      const json: SellerDashboardPayload = await res.json();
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
      setUpiDraft((prev) => (upiDirtyRef.current ? prev : json.retailer.upi_id));

      const pendingOrder =
        json.active_order?.order.status === 'pending_acceptance'
          ? json.active_order.order
          : null;

      if (pendingOrder) {
        if (pendingOrder.id !== lastAlertedOrderIdRef.current) {
          lastAlertedOrderIdRef.current = pendingOrder.id;
          startAlertChime();
        }
      } else {
        if (lastAlertedOrderIdRef.current !== null) {
          lastAlertedOrderIdRef.current = null;
          stopAlertChime();
        }
      }
      return true;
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

  // Fallback poll (fast 2.5s when waiting for pending order / 5s otherwise)
  useEffect(() => {
    if (!loggedInRoom) return;
    const intervalMs = realtimeConnected ? 6_000 : 3_000;
    const poll = setInterval(() => {
      void loadDashboard(loggedInRoom);
    }, intervalMs);
    return () => clearInterval(poll);
  }, [loggedInRoom, realtimeConnected, loadDashboard]);

  // Automatic last_seen heartbeat every 60 seconds while open
  const isOpen = dashboard?.retailer.is_open ?? false;
  useEffect(() => {
    if (!loggedInRoom || !isOpen) return;
    const heartbeat = setInterval(() => {
      void fetch('/api/seller/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: loggedInRoom }),
      });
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

  const handleRequestLoginOtp = async () => {
    if (!roomInput.trim() || !loginPhoneInput.trim()) return;
    unlockAudio();
    setOtpBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'retailer',
          mode: 'signin',
          room_number: roomInput.trim(),
          phone_number: loginPhoneInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (typeof json.retry_after_seconds === 'number') {
          setLoginOtpResendAtMs(
            Date.now() + json.retry_after_seconds * 1000
          );
        }
        setMessage({ type: 'error', text: json.error ?? 'Failed to send OTP.' });
        return;
      }
      setLoginOtpChallengeId(json.challenge_id);
      setLoginOtpNormalizedPhone(json.phone_number);
      if (json.resend_available_at) {
        setLoginOtpResendAtMs(new Date(json.resend_available_at).getTime());
      }
      setMessage({
        type: 'info',
        text: `6-digit SMS OTP sent to ${json.phone_number} from ${json.sender_number ?? 'HostelDrop SMS'} for Room ${json.room_number}.`,
      });
    } finally {
      setOtpBusy(false);
    }
  };

  const handleVerifyLoginOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginOtpChallengeId) return;
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          challenge_id: loginOtpChallengeId,
          room_number: roomInput.trim(),
          phone_number: loginOtpNormalizedPhone || loginPhoneInput.trim(),
          otp: loginOtpInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'OTP verification failed.',
        });
        return;
      }
      const room = json.retailer.room_number as string;
      window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, room);
      rememberSellerOnDevice(room, json.retailer.seller_name as string);
      setLoggedInRoom(room);
      setRealtimeToken(
        typeof json.realtime_token === 'string' ? json.realtime_token : null
      );
      setLoginOtpInput('');
      setLoginOtpChallengeId(null);
      upiDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      lastAlertedOrderIdRef.current = null;
      await loadDashboard(room);
    } finally {
      setBusy(false);
    }
  };

  const enterByRegisteredRoom = async (rawRoom: string) => {
    const targetRoom = rawRoom.trim();
    if (!targetRoom) return;
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/room-entry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: targetRoom }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Room entry failed.',
        });
        return;
      }
      const room = json.retailer.room_number as string;
      window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, room);
      rememberSellerOnDevice(room, json.retailer.seller_name as string);
      setLoggedInRoom(room);
      setRealtimeToken(
        typeof json.realtime_token === 'string' ? json.realtime_token : null
      );
      upiDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      lastAlertedOrderIdRef.current = null;
      await loadDashboard(room);
    } finally {
      setBusy(false);
    }
  };

  const handleRoomEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    await enterByRegisteredRoom(roomInput);
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_number: roomInput.trim(),
          pin: pinInput.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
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
      upiDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      lastAlertedOrderIdRef.current = null;
      await loadDashboard(room);
    } finally {
      setBusy(false);
    }
  };

  const handleRequestRegOtp = async () => {
    if (!regPhone.trim() || !regRoom.trim()) return;
    setOtpBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/auth/otp/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: 'retailer',
          mode: 'register',
          room_number: regRoom.trim(),
          phone_number: regPhone.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (typeof json.retry_after_seconds === 'number') {
          setRegResendAtMs(Date.now() + json.retry_after_seconds * 1000);
        }
        setMessage({ type: 'error', text: json.error ?? 'Failed to send OTP.' });
        return;
      }
      setRegOtpChallengeId(json.challenge_id);
      setRegOtpNormalizedPhone(json.phone_number);
      if (json.resend_available_at) {
        setRegResendAtMs(new Date(json.resend_available_at).getTime());
      }
      setMessage({
        type: 'info',
        text: `OTP sent via SMS to ${json.phone_number} from ${json.sender_number ?? 'HostelDrop SMS'} for Room ${json.room_number}.`,
      });
    } finally {
      setOtpBusy(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    unlockAudio();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/retailer/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room_number: regRoom.trim(),
          seller_name: regName.trim() || undefined,
          upi_id: regUpi.trim(),
          pin: regPin.trim() || undefined,
          phone_number: regOtpNormalizedPhone || regPhone.trim(),
          otp: regOtp.trim(),
          otp_challenge_id: regOtpChallengeId,
          offers_delivery: regOffersDelivery,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Could not create seller account.',
        });
        return;
      }
      const room = json.retailer.room_number as string;
      window.localStorage.setItem(SELLER_ROOM_STORAGE_KEY, room);
      rememberSellerOnDevice(room, json.retailer.seller_name as string);
      setLoggedInRoom(room);
      setRealtimeToken(
        typeof json.realtime_token === 'string' ? json.realtime_token : null
      );
      upiDirtyRef.current = false;
      setStockDrafts({});
      setPriceDrafts({});
      setRegRoom('');
      setRegName('');
      setRegUpi('');
      setRegPhone('');
      setRegOtp('');
      setRegOtpChallengeId(null);
      setRegResendAtMs(0);
      setRegPin('');
      setRegOffersDelivery(false);
      lastAlertedOrderIdRef.current = null;
      setMessage({
        type: 'success',
        text: `Room ${room} verified and logged in permanently! Update your stock & prices below.`,
      });
      await loadDashboard(room);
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
    setRoomInput('');
    setPinInput('');
    setAuthTab('signin');
    upiDirtyRef.current = false;
    lastAlertedOrderIdRef.current = null;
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

  const clearSavedSellersOnDevice = () => {
    window.localStorage.removeItem(RECENT_SELLERS_STORAGE_KEY);
    setRecentSellers([]);
  };

  const updateSettings = async (patch: {
    is_open?: boolean;
    offers_delivery?: boolean;
    upi_id?: string;
  }) => {
    if (!loggedInRoom) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/seller/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room_number: loggedInRoom, ...patch }),
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({ type: 'error', text: json.error ?? 'Update failed.' });
        return;
      }
      if (patch.upi_id !== undefined) {
        upiDirtyRef.current = false;
        setMessage({ type: 'success', text: 'UPI ID updated.' });
      }
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
    }
  };

  const saveListing = async (
    productId: string,
    quantity: number,
    priceInr?: number | null
  ) => {
    if (!loggedInRoom) return;
    const clamped = Math.max(0, Math.floor(quantity));
    setBusy(true);
    setMessage(null);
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
      if (!res.ok) {
        const json = await res.json();
        setMessage({
          type: 'error',
          text: json.error ?? 'Listing update failed.',
        });
        return;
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
      await loadDashboard(loggedInRoom);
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
    try {
      const formData = new FormData();
      formData.append('room_number', loggedInRoom);
      formData.append('product_id', productId);
      formData.append('file', file);
      const res = await fetch('/api/seller/upload', {
        method: 'POST',
        body: formData,
      });
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Image upload failed.',
        });
        return;
      }
      setMessage({
        type: 'success',
        text: 'Product image updated on storefront!',
      });
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loggedInRoom) return;
    setBusy(true);
    setMessage(null);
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
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Failed to add product.',
        });
        return;
      }

      if (newProdImageFile && json.product?.id) {
        const formData = new FormData();
        formData.append('room_number', loggedInRoom);
        formData.append('product_id', json.product.id);
        formData.append('file', newProdImageFile);
        await fetch('/api/seller/upload', {
          method: 'POST',
          body: formData,
        });
      }

      setNewProdName('');
      setNewProdPrice('');
      setNewProdQty('5');
      setNewProdImageFile(null);
      setMessage({
        type: 'success',
        text: `"${json.product.name}" is now live on the storefront at ₹${json.product.uniform_price_inr}!`,
      });
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
    }
  };

  const handleAcceptOrder = async () => {
    if (!loggedInRoom || !dashboard?.active_order) return;
    stopAlertChime();
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/seller/orders/${dashboard.active_order.order.id}/accept`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom }),
        }
      );
      const json = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'error',
          text: json.error ?? 'Could not accept buy request.',
        });
        await loadDashboard(loggedInRoom);
        return;
      }
      setMessage({
        type: 'success',
        text: 'Buy request accepted! Ask the buyer for their verification letter at handover.',
      });
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyLetter = async (letter: SecretLetter) => {
    if (!loggedInRoom || !dashboard?.active_order) return;
    setBusy(true);
    setMessage(null);
    try {
      const commissionAmt = dashboard.active_order.order.commission_inr;
      const res = await fetch(
        `/api/seller/orders/${dashboard.active_order.order.id}/verify`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom, letter }),
        }
      );
      const json = await res.json();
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
          text: `Handover verified! Order completed and ₹${commissionAmt} commission recorded.`,
        });
      } else {
        setMessage({
          type: 'error',
          text: json.is_flagged
            ? '2 wrong taps! Verification keypad is locked & flagged for admin review.'
            : `Wrong letter. ${json.remaining_attempts} attempt left before lockout.`,
        });
      }
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
    }
  };

  const handleRefuseOrder = async () => {
    if (!loggedInRoom || !dashboard?.active_order) return;
    stopAlertChime();
    const wasPending =
      dashboard.active_order.order.status === 'pending_acceptance';
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(
        `/api/seller/orders/${dashboard.active_order.order.id}/refuse`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ room_number: loggedInRoom }),
        }
      );
      const json = await res.json();
      if (!res.ok) {
        setMessage({ type: 'error', text: json.error ?? 'Action failed.' });
        return;
      }
      if (wasPending) {
        setMessage({
          type: 'info',
          text: 'Buy request declined and stock restored.',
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
      }
      setStockDrafts({});
      await loadDashboard(loggedInRoom);
    } finally {
      setBusy(false);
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
      const json = await res.json();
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

  const activeOrder = dashboard?.active_order ?? null;
  const isPendingAcceptance =
    activeOrder?.order.status === 'pending_acceptance';
  const activeOrderExpiresInSec =
    activeOrder && effectiveNowMs > 0
      ? Math.max(
          0,
          (new Date(activeOrder.order.expires_at).getTime() - effectiveNowMs) /
            1000
        )
      : 0;
  const chimeSecondsLeft =
    chimeActive && chimeEndsAtMs > 0 && nowMs > 0
      ? Math.max(0, Math.ceil((chimeEndsAtMs - nowMs) / 1000))
      : 0;

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hd-bg)] text-[var(--hd-text)]">
      <Masthead
        variant="retailer"
        rightSlot={
          loggedInRoom ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleLogout({ switchAccount: true })}
              className="rounded-lg border border-black/15 bg-white/90 px-2.5 py-1.5 text-xs font-extrabold text-[#1C1C1C] transition hover:bg-white disabled:opacity-50 dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#06B6D4]"
            >
              Switch Seller
            </button>
          ) : undefined
        }
      />

      <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 px-4 py-5">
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
                Create Seller Account
              </button>
            </div>

            {message && (
              <div
                className={`mt-3 rounded-xl border p-2.5 text-xs font-semibold ${
                  message.type === 'error'
                    ? 'border-red-400/50 bg-[var(--hd-danger-soft)] text-red-700 dark:text-red-300'
                    : 'border-emerald-400/50 bg-[var(--hd-success-soft)] text-emerald-800 dark:text-cyan-200'
                }`}
              >
                <p>{message.text}</p>
                {message.type === 'error' &&
                  /room|admin|available|in use|registered/i.test(message.text) && (
                    <p className="mt-1 text-[11px] font-bold opacity-90">
                      Room taken or entered the wrong room number? Coordinate
                      with Admin (customer service) on{' '}
                      <span className="underline">/admin</span> to release or
                      reassign the room.
                    </p>
                  )}
              </div>
            )}

            {authTab === 'signin' ? (
              <>
                <h1 className="mt-4 text-xl font-black">Retailer / Wholesaler Room Entry</h1>
                <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
                  Already registered? Enter your Room Number to continue
                  directly (or use SMS OTP / 4-digit PIN). Once signed in, you
                  stay logged in permanently.
                </p>

                <div className="mt-3 grid grid-cols-3 gap-1.5 rounded-xl bg-[var(--hd-surface-muted)] p-1 text-xs font-extrabold">
                  <button
                    type="button"
                    onClick={() => {
                      setLoginMethod('room');
                      setMessage(null);
                    }}
                    className={`rounded-lg py-1.5 transition ${
                      loginMethod === 'room'
                        ? 'bg-[var(--hd-surface)] text-[var(--hd-text)] shadow-sm'
                        : 'text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    Room Only
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLoginMethod('otp');
                      setMessage(null);
                    }}
                    className={`rounded-lg py-1.5 transition ${
                      loginMethod === 'otp'
                        ? 'bg-[var(--hd-surface)] text-[var(--hd-text)] shadow-sm'
                        : 'text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    SMS OTP
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLoginMethod('pin');
                      setMessage(null);
                    }}
                    className={`rounded-lg py-1.5 transition ${
                      loginMethod === 'pin'
                        ? 'bg-[var(--hd-surface)] text-[var(--hd-text)] shadow-sm'
                        : 'text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    4-Digit PIN
                  </button>
                </div>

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
                            if (loginMethod === 'room') {
                              void enterByRegisteredRoom(entry.room_number);
                            } else if (loginMethod === 'pin') {
                              setTimeout(() => pinInputRef.current?.focus(), 20);
                            }
                          }}
                          className="rounded-lg border border-[#0C831F]/30 bg-[var(--hd-surface)] px-2.5 py-1 text-[11px] font-extrabold text-[#0C831F] transition hover:opacity-85 disabled:opacity-50 dark:border-[#06B6D4]/40 dark:text-[#06B6D4]"
                        >
                          Room {entry.room_number} ({entry.seller_name})
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {loginMethod === 'room' ? (
                  <>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {[
                        { room: '101', label: '101 (Aarav)' },
                        { room: '204', label: '204 (Kabir)' },
                        { room: '308', label: '308 (Meera)' },
                        { room: '412', label: '412 (Weekly Frozen)' },
                      ].map((demo) => (
                        <button
                          key={demo.room}
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRoomInput(demo.room);
                            void enterByRegisteredRoom(demo.room);
                          }}
                          className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2 py-1 text-[11px] font-semibold text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)] disabled:opacity-50"
                        >
                          Room {demo.label}
                        </button>
                      ))}
                    </div>

                    <form onSubmit={handleRoomEntry} className="mt-4 space-y-3">
                      <div>
                        <label
                          htmlFor="retailer-room-only"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          Registered Room Number
                        </label>
                        <input
                          id="retailer-room-only"
                          type="text"
                          required
                          placeholder="e.g. 101"
                          value={roomInput}
                          onChange={(e) => setRoomInput(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={busy || !roomInput.trim()}
                        className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                      >
                        {busy ? 'Opening Room...' : 'Continue with Room Number'}
                      </button>
                    </form>
                  </>
                ) : loginMethod === 'otp' ? (
                  <form onSubmit={handleVerifyLoginOtp} className="mt-4 space-y-3">
                    <div>
                      <label
                        htmlFor="retailer-otp-room"
                        className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                      >
                        Room Number (Primary Identity)
                      </label>
                      <input
                        id="retailer-otp-room"
                        type="text"
                        required
                        placeholder="e.g. 101"
                        value={roomInput}
                        onChange={(e) => setRoomInput(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="retailer-otp-phone"
                        className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                      >
                        Registered Mobile Number
                      </label>
                      <div className="mt-1 flex gap-2">
                        <input
                          id="retailer-otp-phone"
                          type="tel"
                          required
                          placeholder="e.g. 9876543210"
                          value={loginPhoneInput}
                          onChange={(e) => setLoginPhoneInput(e.target.value)}
                          className="flex-1 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        />
                        <button
                          type="button"
                          disabled={
                            otpBusy ||
                            !roomInput.trim() ||
                            !loginPhoneInput.trim() ||
                            loginOtpResendAtMs > nowMs
                          }
                          onClick={handleRequestLoginOtp}
                          className="shrink-0 rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-2 text-xs font-extrabold text-[#0C831F] disabled:opacity-50 dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                        >
                          {otpBusy
                            ? 'Sending...'
                            : loginOtpResendAtMs > nowMs
                              ? `Resend in ${Math.max(1, Math.ceil((loginOtpResendAtMs - nowMs) / 1000))}s`
                              : loginOtpChallengeId
                                ? 'Resend OTP'
                                : 'Send OTP'}
                        </button>
                      </div>
                    </div>
                    {loginOtpChallengeId && (
                      <div>
                        <label
                          htmlFor="retailer-login-otp"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          6-Digit SMS OTP
                        </label>
                        <input
                          id="retailer-login-otp"
                          type="text"
                          required
                          inputMode="numeric"
                          maxLength={6}
                          placeholder="Enter 6-digit OTP"
                          value={loginOtpInput}
                          onChange={(e) =>
                            setLoginOtpInput(
                              e.target.value.replace(/\D/g, '').slice(0, 6)
                            )
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 font-mono text-sm font-black tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        />
                      </div>
                    )}
                    <button
                      type="submit"
                      disabled={
                        busy ||
                        !roomInput.trim() ||
                        !loginOtpChallengeId ||
                        loginOtpInput.length !== 6
                      }
                      className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      {busy ? 'Verifying OTP...' : 'Verify OTP & Sign In'}
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {[
                        { room: '101', pin: '1111', label: '101 (Aarav)' },
                        { room: '204', pin: '2222', label: '204 (Kabir)' },
                        { room: '308', pin: '3333', label: '308 (Meera)' },
                        { room: '412', pin: '4444', label: '412 (Weekly Frozen)' },
                      ].map((demo) => (
                        <button
                          key={demo.room}
                          type="button"
                          onClick={() => {
                            setRoomInput(demo.room);
                            setPinInput(demo.pin);
                          }}
                          className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2 py-1 text-[11px] font-semibold text-[var(--hd-text-secondary)] hover:text-[var(--hd-text)]"
                        >
                          Demo {demo.label}
                        </button>
                      ))}
                    </div>

                    <form onSubmit={handleLogin} className="mt-4 space-y-3">
                      <div>
                        <label
                          htmlFor="retailer-room"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          Room Number or Phone
                        </label>
                        <input
                          id="retailer-room"
                          type="text"
                          required
                          placeholder="e.g. 101"
                          value={roomInput}
                          onChange={(e) => setRoomInput(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        />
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
                        {busy ? 'Signing in...' : 'Sign In & Stay Logged In'}
                      </button>
                    </form>
                  </>
                )}
              </>
            ) : (
              <>
                <h1 className="mt-4 text-xl font-black">
                  Create Seller Account
                </h1>
                <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
                  Register your unique Room Number and Mobile Number via SMS
                  OTP. Seller name and backup PIN are optional.
                </p>

                <form onSubmit={handleRegister} className="mt-4 space-y-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label
                        htmlFor="reg-room"
                        className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                      >
                        Room Number (Primary)
                      </label>
                      <input
                        id="reg-room"
                        type="text"
                        required
                        placeholder="e.g. 502"
                        value={regRoom}
                        onChange={(e) => setRegRoom(e.target.value)}
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="reg-pin"
                        className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                      >
                        4-Digit PIN (Optional)
                      </label>
                      <input
                        id="reg-pin"
                        type="password"
                        inputMode="numeric"
                        pattern="[0-9]{4}"
                        maxLength={4}
                        placeholder="Optional"
                        value={regPin}
                        onChange={(e) =>
                          setRegPin(
                            e.target.value.replace(/\D/g, '').slice(0, 4)
                          )
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                  </div>

                  <div>
                    <label
                      htmlFor="reg-phone"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Mobile Number (SMS OTP Verification)
                    </label>
                    <div className="mt-1 flex gap-2">
                      <input
                        id="reg-phone"
                        type="tel"
                        required
                        placeholder="e.g. 9876543210"
                        value={regPhone}
                        onChange={(e) => setRegPhone(e.target.value)}
                        className="flex-1 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                      <button
                        type="button"
                        disabled={
                          otpBusy ||
                          !regPhone.trim() ||
                          !regRoom.trim() ||
                          regResendAtMs > nowMs
                        }
                        onClick={handleRequestRegOtp}
                        className="shrink-0 rounded-xl border border-[#0C831F] bg-[#0C831F]/10 px-3 py-2 text-xs font-extrabold text-[#0C831F] disabled:opacity-50 dark:border-[#06B6D4] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]"
                      >
                        {otpBusy
                          ? 'Sending...'
                          : regResendAtMs > nowMs
                            ? `Resend in ${Math.max(1, Math.ceil((regResendAtMs - nowMs) / 1000))}s`
                            : regOtpChallengeId
                              ? 'Resend OTP'
                              : 'Send OTP'}
                      </button>
                    </div>
                  </div>

                  {regOtpChallengeId && (
                    <div>
                      <label
                        htmlFor="reg-otp"
                        className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                      >
                        6-Digit SMS OTP
                      </label>
                      <input
                        id="reg-otp"
                        type="text"
                        required
                        inputMode="numeric"
                        maxLength={6}
                        placeholder="Enter 6-digit OTP"
                        value={regOtp}
                        onChange={(e) =>
                          setRegOtp(e.target.value.replace(/\D/g, '').slice(0, 6))
                        }
                        className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 font-mono text-sm font-black tracking-widest outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                      />
                    </div>
                  )}

                  <div>
                    <label
                      htmlFor="reg-name"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      Seller Name (Optional)
                    </label>
                    <input
                      id="reg-name"
                      type="text"
                      placeholder="Optional (defaults to Room)"
                      value={regName}
                      onChange={(e) => setRegName(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="reg-upi"
                      className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                    >
                      UPI ID (for student payments)
                    </label>
                    <input
                      id="reg-upi"
                      type="text"
                      required
                      placeholder="e.g. ananya502@upi"
                      value={regUpi}
                      onChange={(e) => setRegUpi(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 font-mono text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>

                  <label className="flex cursor-pointer items-center justify-between rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2.5 text-xs font-bold">
                    <span>Offer Room Delivery (+₹5 fee)</span>
                    <input
                      type="checkbox"
                      checked={regOffersDelivery}
                      onChange={(e) => setRegOffersDelivery(e.target.checked)}
                      className="h-4 w-4 accent-[#0C831F] dark:accent-[#06B6D4]"
                    />
                  </label>

                  <button
                    type="submit"
                    disabled={
                      busy ||
                      !regRoom.trim() ||
                      !regUpi.trim() ||
                      (regPin.length > 0 && regPin.length !== 4) ||
                      !regOtpChallengeId ||
                      regOtp.length !== 6
                    }
                    className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    {busy ? 'Creating Account...' : 'Verify OTP & Create Store'}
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
                      Last heartbeat: {formatISTTime(retailer.last_seen)} •{' '}
                      {retailer.is_open
                        ? 'Auto-heartbeat every 60s'
                        : 'Heartbeat paused while closed'}{' '}
                      • {realtimeConnected ? 'Realtime live' : 'Syncing'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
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
                      updateSettings({ is_open: !retailer.is_open })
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
                      updateSettings({
                        offers_delivery: !retailer.offers_delivery,
                      })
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

                {/* Editable UPI ID */}
                <div className="mt-3 flex items-end gap-2">
                  <div className="flex-1">
                    <label
                      htmlFor="seller-upi-input"
                      className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                    >
                      Your Seller UPI ID (shown to buyers after you accept)
                    </label>
                    <input
                      id="seller-upi-input"
                      type="text"
                      value={upiDraft}
                      onChange={(e) => {
                        upiDirtyRef.current = true;
                        setUpiDraft(e.target.value);
                      }}
                      className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 font-mono text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={
                      busy ||
                      !upiDraft.trim() ||
                      upiDraft.trim() === retailer.upi_id
                    }
                    onClick={() => updateSettings({ upi_id: upiDraft.trim() })}
                    className="rounded-xl bg-[#0C831F] px-3.5 py-2 text-xs font-extrabold text-white disabled:opacity-40 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    Save UPI
                  </button>
                </div>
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

            {/* Incoming Buy Request Notification (10s Chime + Accept/Decline) */}
            {activeOrder && isPendingAcceptance ? (
              <section
                role="alert"
                onClick={() => {
                  if (chimeActive) stopAlertChime();
                }}
                className="cursor-pointer rounded-2xl border-2 border-amber-500 bg-[var(--hd-amber-soft)] p-4 shadow-md"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-600 px-2.5 py-0.5 text-[10px] font-black uppercase text-white">
                        Incoming Buy Request
                      </span>
                      {chimeActive && (
                        <span className="animate-pulse rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-black text-white">
                          🔔 Alert Ringing ({chimeSecondsLeft}s — click to stop)
                        </span>
                      )}
                    </div>
                    <p className="mt-1.5 text-xs font-bold uppercase text-[var(--hd-text-secondary)]">
                      {activeOrder.order.delivery_type === 'delivery'
                        ? `Deliver to Room ${activeOrder.order.consumer_room}`
                        : 'Buyer Self-Pickup at Your Room'}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[11px] font-bold text-[var(--hd-text-secondary)]">
                      Commission: ₹{activeOrder.order.commission_inr}
                    </p>
                    <p className="text-xl font-black">
                      Collect ₹{activeOrder.order.total_payable_inr}
                    </p>
                  </div>
                </div>

                <ul className="mt-3 divide-y divide-[var(--hd-border)] border-y border-[var(--hd-border)] bg-[var(--hd-surface)]/80 px-3 text-sm rounded-xl">
                  {activeOrder.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center justify-between py-2"
                    >
                      <span className="font-semibold">
                        {item.product_name} × {item.quantity}
                      </span>
                      <span className="font-bold">₹{item.line_total_inr}</span>
                    </li>
                  ))}
                </ul>

                <div
                  className="mt-3 grid grid-cols-2 gap-2.5"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleAcceptOrder}
                    className="rounded-xl bg-[#0C831F] px-4 py-3 text-xs font-extrabold text-white shadow-sm transition active:scale-95 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    Accept Request &amp; Confirm
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleRefuseOrder}
                    className="rounded-xl border border-red-400/70 bg-[var(--hd-surface)] px-4 py-3 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                  >
                    Decline Request
                  </button>
                </div>
              </section>
            ) : activeOrder ? (
              /* Accepted Active Order Card with Handover Keypad */
              <section className="rounded-2xl border-2 border-[#0C831F] bg-[var(--hd-surface)] p-4 shadow-sm dark:border-[#06B6D4]">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#0C831F] px-2.5 py-0.5 text-[10px] font-extrabold uppercase text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                      Confirmed Active Order
                    </span>
                    <p className="mt-1.5 text-xs font-bold uppercase text-[var(--hd-text-secondary)]">
                      {activeOrder.order.delivery_type === 'delivery'
                        ? `Deliver to Room ${activeOrder.order.consumer_room}`
                        : 'Buyer Self-Pickup at Your Room'}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-[11px] font-bold text-[var(--hd-text-secondary)]">
                      Expires in{' '}
                      <span className="font-mono">
                        {formatCountdown(activeOrderExpiresInSec)}
                      </span>
                    </p>
                    <p className="text-xl font-black">
                      Collect ₹{activeOrder.order.total_payable_inr}
                    </p>
                  </div>
                </div>

                <ul className="mt-3 divide-y divide-[var(--hd-border)] border-y border-[var(--hd-border)] text-sm">
                  {activeOrder.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-center justify-between py-2"
                    >
                      <span className="font-semibold">
                        {item.product_name} × {item.quantity}
                      </span>
                      <span className="font-bold">₹{item.line_total_inr}</span>
                    </li>
                  ))}
                </ul>

                {activeOrder.keypad_locked && (
                  <div
                    role="alert"
                    className="mt-3 rounded-xl border-2 border-red-500 bg-[var(--hd-danger-soft)] p-3 text-xs font-bold text-red-800 dark:text-red-200"
                  >
                    KEYPAD LOCKED (2 Wrong Taps): This order is flagged for
                    admin review. Ask the buyer to wait or contact Admin.
                  </div>
                )}

                <p className="mt-3 text-xs font-bold text-[var(--hd-text-secondary)]">
                  Ask buyer for verification letter (wrong taps:{' '}
                  {activeOrder.order.wrong_attempts}/2):
                </p>

                <div className="mt-2 grid grid-cols-4 gap-2.5">
                  {LETTERS.map((letter) => (
                    <button
                      key={letter}
                      type="button"
                      disabled={busy || activeOrder.keypad_locked}
                      onClick={() => handleVerifyLetter(letter)}
                      className="h-14 rounded-2xl border-2 border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-2xl font-black transition hover:border-[#0C831F] hover:bg-[#0C831F] hover:text-white active:scale-95 disabled:opacity-40 dark:hover:border-[#06B6D4] dark:hover:bg-[#06B6D4] dark:hover:text-[#0B1120]"
                    >
                      {letter}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  disabled={busy}
                  onClick={handleRefuseOrder}
                  className="mt-3 w-full rounded-xl border border-red-400/70 bg-[var(--hd-danger-soft)] px-4 py-2.5 text-xs font-extrabold text-red-700 transition active:scale-95 disabled:opacity-50 dark:text-red-300"
                >
                  Can&apos;t fulfil / Out of Stock (₹{RETAILER_OUT_OF_STOCK_PENALTY_INR} penalty, zeroes stock &amp; reroutes)
                </button>
              </section>
            ) : (
              <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 text-center text-xs text-[var(--hd-text-secondary)]">
                No active order assigned to Room {loggedInRoom} right now.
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
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-black">
                    My Catalog, Prices &amp; Stock ({dashboard.products.length}{' '}
                    items)
                  </h2>
                  <span className="text-[11px] text-[var(--hd-text-secondary)]">
                    Self-serve pricing &amp; images
                  </span>
                </div>

                <div className="mt-3 divide-y divide-[var(--hd-border)]">
                  {dashboard.products.map((p) => {
                    const qtyDraft = stockDrafts[p.id] ?? p.quantity;
                    const priceDraftStr =
                      priceDrafts[p.id] ?? String(p.effective_price_inr);
                    const parsedPrice = Number(priceDraftStr);
                    const validPrice =
                      Number.isFinite(parsedPrice) && parsedPrice > 0
                        ? Math.round(parsedPrice)
                        : p.effective_price_inr;
                    const dirty =
                      qtyDraft !== p.quantity ||
                      validPrice !== p.effective_price_inr;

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
                            <p className="truncate font-bold">{p.name}</p>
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
                              saveListing(
                                p.id,
                                Math.max(0, p.quantity - 1),
                                validPrice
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
                            value={qtyDraft}
                            onChange={(e) =>
                              setStockDrafts((prev) => ({
                                ...prev,
                                [p.id]: Math.max(
                                  0,
                                  Math.floor(Number(e.target.value) || 0)
                                ),
                              }))
                            }
                            aria-label={`${p.name} quantity`}
                            className="h-8 w-12 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] text-center font-bold"
                          />
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              saveListing(p.id, p.quantity + 1, validPrice)
                            }
                            aria-label={`Increase ${p.name} stock`}
                            className="h-8 w-8 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] font-black"
                          >
                            +
                          </button>
                          {dirty && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                saveListing(p.id, qtyDraft, validPrice)
                              }
                              className="h-8 rounded-lg bg-[#0C831F] px-2.5 font-extrabold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                            >
                              Save
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Self-Serve Add New Product (Live Immediately) */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <h2 className="text-sm font-black">
                Add New Product (Instant Live Listing)
              </h2>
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
                  placeholder="Item name (e.g. Cup Noodles)"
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
                >
                  <option value="noodles">Noodles</option>
                  <option value="snacks">Snacks</option>
                  <option value="drinks">Drinks</option>
                  <option value="stationery">Stationery</option>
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
                  Add Product to Storefront
                </button>
              </form>
            </section>
          </>
        )}
      </main>
    </div>
  );
}
