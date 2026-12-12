'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConsumerDevice,
  Product,
  RetailerVerificationRequest,
  RewardClaim,
  SellerOrderView,
  SellerRefusalLog,
  SmsSenderNumber,
  SpinRewardClaim,
  SpinRewardSettings,
} from '@/lib/engine/types';
import type { AdminRetailerSummary } from '@/lib/engine/engine';
import type { ProductImageStyle } from '@/lib/server/product-image-generator';
import {
  DEFAULT_SPIN_REWARD_DESCRIPTION,
  DEFAULT_SPIN_REWARD_TITLE,
  DEFAULT_SPIN_WIN_PROBABILITY_PCT,
  RETAILER_FREEZE_DUES_THRESHOLD_INR,
  RETAILER_HEARTBEAT_TTL_MS,
  RETAILER_OUT_OF_STOCK_PENALTY_INR,
} from '@/lib/engine/constants';
import { formatISTDateTime } from '@/lib/format';
import { Masthead } from './Masthead';
import { ProductTile } from './ProductTile';

interface AdminPayload {
  retailers: AdminRetailerSummary[];
  retailer_requests?: RetailerVerificationRequest[];
  consumers: ConsumerDevice[];
  flagged_orders: SellerOrderView[];
  recent_orders: SellerOrderView[];
  refusal_logs: SellerRefusalLog[];
  products: Product[];
  reward_claims: RewardClaim[];
  sms_sender_numbers?: SmsSenderNumber[];
  spin_settings?: SpinRewardSettings;
  spin_claims?: SpinRewardClaim[];
}

interface AdminAppProps {
  configured: boolean;
  initialAuthenticated: boolean;
}

export function AdminApp({
  configured,
  initialAuthenticated,
}: AdminAppProps) {
  const [authenticated, setAuthenticated] = useState(initialAuthenticated);
  const [accessKeyInput, setAccessKeyInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [data, setData] = useState<AdminPayload | null>(null);
  const [priceDrafts, setPriceDrafts] = useState<Record<string, string>>({});
  const [selectedImageProductId, setSelectedImageProductId] =
    useState<string>('');
  const [imagePrompt, setImagePrompt] = useState<string>('');
  const [imageStyle, setImageStyle] = useState<ProductImageStyle>('vibrant');
  const [newSenderPhone, setNewSenderPhone] = useState('');
  const [newSenderLabel, setNewSenderLabel] = useState('');
  const [newSenderActive, setNewSenderActive] = useState(true);
  const [roomLookupQuery, setRoomLookupQuery] = useState('');
  const [reassignDrafts, setReassignDrafts] = useState<Record<string, string>>({});
  const [releaseConflictingConsumer, setReleaseConflictingConsumer] =
    useState(false);
  const [spinTitleDraft, setSpinTitleDraft] = useState(
    DEFAULT_SPIN_REWARD_TITLE
  );
  const [spinDescDraft, setSpinDescDraft] = useState(
    DEFAULT_SPIN_REWARD_DESCRIPTION
  );
  const [spinPctDraft, setSpinPctDraft] = useState(
    String(DEFAULT_SPIN_WIN_PROBABILITY_PCT)
  );
  const spinDirtyRef = useRef(false);
  const [statusMsg, setStatusMsg] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [nowMs, setNowMs] = useState(0);
  const mediaSectionRef = useRef<HTMLElement | null>(null);

  const loadAdmin = useCallback(async () => {
    if (!authenticated) return;
    const res = await fetch('/api/admin', { cache: 'no-store' });
    if (res.status === 401) {
      setAuthenticated(false);
      setData(null);
      return;
    }
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      setStatusMsg({
        type: 'error',
        text: errJson.error ?? 'Failed to load Admin dashboard.',
      });
      return;
    }
    const json: AdminPayload = await res.json();
    setData(json);
    setPriceDrafts((prev) => {
      const next = { ...prev };
      for (const p of json.products) {
        if (next[p.id] === undefined) {
          next[p.id] = String(p.uniform_price_inr);
        }
      }
      return next;
    });
    if (!spinDirtyRef.current && json.spin_settings) {
      setSpinTitleDraft(json.spin_settings.reward_title);
      setSpinDescDraft(json.spin_settings.reward_description);
      setSpinPctDraft(String(json.spin_settings.win_probability_pct));
    }
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) return;
    const initial = setTimeout(() => void loadAdmin(), 0);
    const poll = setInterval(() => void loadAdmin(), 5000);
    const handleFocus = () => void loadAdmin();
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void loadAdmin();
      }
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearTimeout(initial);
      clearInterval(poll);
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [authenticated, loadAdmin]);

  useEffect(() => {
    const init = setTimeout(() => setNowMs(Date.now()), 0);
    const tick = setInterval(() => setNowMs(Date.now()), 5000);
    return () => {
      clearTimeout(init);
      clearInterval(tick);
    };
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setAuthError(null);
    try {
      const res = await fetch('/api/admin/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ access_key: accessKeyInput }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthError(json.error ?? 'Authentication failed.');
        return;
      }
      setAccessKeyInput('');
      setAuthenticated(true);
    } finally {
      setBusy(false);
    }
  };

  const handleLogout = async () => {
    await fetch('/api/admin/auth', { method: 'DELETE' });
    setAuthenticated(false);
    setData(null);
  };

  const runAction = async (
    payload: Record<string, unknown>,
    successText?: string
  ) => {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        if (res.status === 401) {
          setAuthenticated(false);
        }
        setStatusMsg({
          type: 'error',
          text: json.error ?? 'Admin action failed.',
        });
        return;
      }
      if (successText) {
        setStatusMsg({ type: 'success', text: successText });
      }
      await loadAdmin();
    } finally {
      setBusy(false);
    }
  };

  const handleUploadImage = async (productId: string, file: File | null) => {
    if (!file) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const formData = new FormData();
      formData.append('product_id', productId);
      formData.append('file', file);
      const res = await fetch('/api/admin/upload', {
        method: 'POST',
        body: formData,
      });
      const json = await res.json();
      if (!res.ok) {
        setStatusMsg({
          type: 'error',
          text: json.error ?? 'Image upload failed.',
        });
        return;
      }
      setStatusMsg({
        type: 'success',
        text: `Updated product image for ${json.product.name}.`,
      });
      await loadAdmin();
    } finally {
      setBusy(false);
    }
  };

  const handleGenerateImage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedMediaProduct) return;
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch('/api/admin/generate-image', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_id: selectedMediaProduct.id,
          prompt: imagePrompt.trim(),
          style: imageStyle,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        if (res.status === 401) {
          setAuthenticated(false);
        }
        setStatusMsg({
          type: 'error',
          text: json.error ?? 'Image generation failed.',
        });
        return;
      }
      setStatusMsg({
        type: 'success',
        text: `Generated and attached product image for ${json.product.name}.`,
      });
      await loadAdmin();
    } finally {
      setBusy(false);
    }
  };

  const handleAddSmsSender = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newSenderPhone.trim()) return;
    await runAction(
      {
        action: 'add_sms_sender',
        phone_number: newSenderPhone.trim(),
        label: newSenderLabel.trim() || undefined,
        set_active: newSenderActive,
      },
      `Saved SMS sender number ${newSenderPhone.trim()}.`
    );
    setNewSenderPhone('');
    setNewSenderLabel('');
  };

  const handleSaveSpinSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    const pct = Math.max(0, Math.min(100, Math.round(Number(spinPctDraft) || 0)));
    await runAction(
      {
        action: 'update_spin_settings',
        reward_title: spinTitleDraft.trim(),
        reward_description: spinDescDraft.trim(),
        win_probability_pct: pct,
      },
      `Saved Spin Wheel settings (${spinTitleDraft.trim()} at ${pct}% win odds).`
    );
    spinDirtyRef.current = false;
  };

  const selectProductForMedia = (product: Product) => {
    setSelectedImageProductId(product.id);
    setImagePrompt(
      `${product.name}, crisp ${product.category} packshot, late-night hostel snack`
    );
    mediaSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const onlineSellers =
    data?.retailers.filter(
      (r) =>
        r.is_open &&
        !r.is_frozen &&
        (r.closed_until === null ||
          (nowMs > 0 && new Date(r.closed_until).getTime() <= nowMs)) &&
        (nowMs === 0 ||
          nowMs - new Date(r.last_seen).getTime() <= RETAILER_HEARTBEAT_TTL_MS)
    ).length ?? 0;

  const activeOrdersCount =
    data?.recent_orders.filter((o) => o.order.status === 'active').length ?? 0;
  const allRetailerRequests = data?.retailer_requests ?? [];
  const pendingRetailerRequests = allRetailerRequests.filter(
    (r) => r.status === 'pending'
  );
  const completedOrdersCount =
    data?.retailers.reduce((sum, r) => sum + r.completed_orders_count, 0) ?? 0;
  const totalUnpaidDues =
    data?.retailers.reduce((sum, r) => sum + r.unpaid_dues_inr, 0) ?? 0;
  const flaggedSellers =
    data?.retailers.filter((r) => r.is_flagged_high_refusals) ?? [];
  const pendingAuditProducts =
    data?.products.filter((p) => p.needs_admin_audit) ?? [];
  const pendingRewardsCount =
    data?.reward_claims.filter((c) => c.status === 'pending').length ?? 0;
  const selectedMediaProduct =
    data?.products.find((p) => p.id === selectedImageProductId) ??
    data?.products[0] ??
    null;
  const hasCustomProductImage = Boolean(
    selectedMediaProduct?.image_url &&
      !selectedMediaProduct.image_url.startsWith('/products/')
  );

  return (
    <div className="flex min-h-screen flex-col bg-[var(--hd-bg)] text-[var(--hd-text)]">
      <Masthead variant="admin" />

      <main className="mx-auto flex w-full max-w-4xl flex-1 flex-col gap-4 px-4 py-5">
        {!configured ? (
          <section className="mx-auto w-full max-w-md rounded-2xl border-2 border-red-500/70 bg-[var(--hd-danger-soft)] p-5">
            <h1 className="text-lg font-black text-red-700 dark:text-red-300">
              Admin Access Not Configured
            </h1>
            <p className="mt-2 text-xs leading-relaxed">
              Set the <code>ADMIN_ACCESS_KEY</code> environment variable on the
              server to unlock the Admin Console.
            </p>
          </section>
        ) : !authenticated ? (
          <section className="mx-auto w-full max-w-md rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 shadow-xs">
            <h1 className="text-xl font-black">Admin Console Gate</h1>
            <p className="mt-1 text-xs text-[var(--hd-text-secondary)]">
              Verified server-side against <code>ADMIN_ACCESS_KEY</code>.
            </p>

            {authError && (
              <p className="mt-3 rounded-xl border border-red-400/50 bg-[var(--hd-danger-soft)] p-2.5 text-xs font-semibold text-red-700 dark:text-red-300">
                {authError}
              </p>
            )}

            <form onSubmit={handleLogin} className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="admin-access-key"
                  className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                >
                  Admin Access Key
                </label>
                <input
                  id="admin-access-key"
                  type="password"
                  required
                  value={accessKeyInput}
                  onChange={(e) => setAccessKeyInput(e.target.value)}
                  placeholder="Enter ADMIN_ACCESS_KEY"
                  className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2.5 text-sm font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                />
              </div>
              <button
                type="submit"
                disabled={busy || !accessKeyInput}
                className="w-full rounded-xl bg-[#0C831F] px-4 py-3 text-sm font-extrabold text-white disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
              >
                {busy ? 'Verifying...' : 'Unlock Admin Console'}
              </button>
            </form>
          </section>
        ) : (
          <>
            {/* Top Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h1 className="text-xl font-black">KNOCK-KNOCK Admin Console</h1>
                <p className="text-xs text-[var(--hd-text-secondary)]">
                  All timestamps shown in Asia/Kolkata (IST)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    runAction(
                      { action: 'touch_all_open_retailers' },
                      'Refreshed heartbeats for all open retailers.'
                    )
                  }
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3 py-2 text-xs font-bold"
                >
                  Ping Open Sellers
                </button>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3 py-2 text-xs font-bold text-[var(--hd-text-secondary)]"
                >
                  Lock Admin
                </button>
              </div>
            </div>

            {statusMsg && (
              <div
                className={`rounded-2xl border p-3 text-xs font-semibold ${
                  statusMsg.type === 'error'
                    ? 'border-red-400/60 bg-[var(--hd-danger-soft)] text-red-800 dark:text-red-200'
                    : 'border-emerald-400/60 bg-[var(--hd-success-soft)] text-emerald-900 dark:text-cyan-200'
                }`}
              >
                {statusMsg.text}
              </div>
            )}

            {/* Live Retailer Verification Requests Pop-Up / Alert Panel */}
            {pendingRetailerRequests.length > 0 && (
              <aside
                role="alertdialog"
                aria-label="Retailer Verification Requests"
                className="fixed bottom-4 right-4 left-4 z-50 ml-auto max-w-md rounded-2xl border-2 border-[#0C831F] bg-[var(--hd-surface)] p-4 shadow-2xl dark:border-[#06B6D4]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex h-2.5 w-2.5 animate-ping rounded-full bg-[#0C831F] dark:bg-[#06B6D4]" />
                    <h2 className="text-sm font-black text-[var(--hd-text)]">
                      Retailer Verification Requests (
                      {pendingRetailerRequests.length})
                    </h2>
                  </div>
                  <span className="rounded-full bg-[#0C831F]/15 px-2 py-0.5 text-[10px] font-black uppercase text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]">
                    Live Queue
                  </span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--hd-text-secondary)]">
                  Verify applicant offline by phone before approving.
                </p>

                <div className="mt-3 max-h-72 space-y-2 overflow-y-auto pr-0.5">
                  {pendingRetailerRequests.map((req) => (
                    <div
                      key={req.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] p-3 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="font-black text-[var(--hd-text)]">
                          Room{' '}
                          <span className="font-mono text-[#0C831F] dark:text-[#06B6D4]">
                            {req.room_number}
                          </span>
                        </p>
                        <p className="mt-0.5 font-mono text-[11px] font-bold text-[var(--hd-text-secondary)]">
                          Mobile: {req.phone_number}
                        </p>
                        {req.reason && (
                          <p className="mt-0.5 text-[11px] text-[var(--hd-text)]">
                            Note: {req.reason}
                          </p>
                        )}
                        <p className="text-[10px] text-[var(--hd-text-secondary)]">
                          Requested {formatISTDateTime(req.created_at)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'approve_retailer_request',
                                request_id: req.id,
                              },
                              `Approved Room ${req.room_number}! Applicant can now set their PIN on first access.`
                            )
                          }
                          className="rounded-xl bg-[#0C831F] px-3 py-1.5 text-xs font-extrabold text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'reject_retailer_request',
                                request_id: req.id,
                              },
                              `Rejected and removed request for Room ${req.room_number}.`
                            )
                          }
                          className="rounded-xl border border-red-500/60 bg-[var(--hd-danger-soft)] px-3 py-1.5 text-xs font-extrabold text-red-700 transition hover:opacity-90 disabled:opacity-50 dark:text-red-300"
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </aside>
            )}

            {/* KPI Cards */}
            <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              {[
                { label: 'Online Sellers', value: onlineSellers },
                { label: 'Active Orders', value: activeOrdersCount },
                { label: 'Completed Orders', value: completedOrdersCount },
                {
                  label: 'Flagged Alerts',
                  value:
                    (data?.flagged_orders.length ?? 0) + flaggedSellers.length,
                  alert:
                    (data?.flagged_orders.length ?? 0) + flaggedSellers.length >
                    0,
                },
                { label: 'Total Unpaid Dues', value: `₹${totalUnpaidDues}` },
                { label: 'Pending Rewards', value: pendingRewardsCount },
              ].map((kpi) => (
                <div
                  key={kpi.label}
                  className={`rounded-2xl border p-3.5 shadow-xs ${
                    kpi.alert
                      ? 'border-red-500/70 bg-[var(--hd-danger-soft)]'
                      : 'border-[var(--hd-border)] bg-[var(--hd-surface)]'
                  }`}
                >
                  <p className="text-[11px] font-bold text-[var(--hd-text-secondary)]">
                    {kpi.label}
                  </p>
                  <p className="mt-1 text-2xl font-black">{kpi.value}</p>
                </div>
              ))}
            </section>

            {/* In-Page Retailer Permission / Verification Requests Queue */}
            <section
              aria-label="Retailer Permission and Verification Requests"
              className={`rounded-2xl border p-4 shadow-xs ${
                pendingRetailerRequests.length > 0
                  ? 'border-[#0C831F] bg-[var(--hd-surface)] dark:border-[#06B6D4]'
                  : 'border-[var(--hd-border)] bg-[var(--hd-surface)]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-black">
                    Retailer Permission / Verification Requests
                  </h2>
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
                      pendingRetailerRequests.length > 0
                        ? 'bg-[#0C831F] text-white dark:bg-[#06B6D4] dark:text-[#0B1120]'
                        : 'bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                    }`}
                  >
                    {pendingRetailerRequests.length} Pending
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void loadAdmin()}
                  className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-1.5 text-xs font-bold text-[var(--hd-text)] hover:opacity-85 disabled:opacity-50"
                >
                  Refresh Requests
                </button>
              </div>
              <p className="mt-1 text-[11px] text-[var(--hd-text-secondary)]">
                Auto-refreshes every 5 seconds and on tab focus. Approve or
                reject new retailer onboarding permissions below.
              </p>

              {allRetailerRequests.length === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-[var(--hd-border)] p-3 text-xs text-[var(--hd-text-secondary)]">
                  No retailer verification requests submitted yet.
                </p>
              ) : (
                <div className="mt-3 space-y-2 text-xs">
                  {allRetailerRequests.map((req) => (
                    <div
                      key={req.id}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 ${
                        req.status === 'pending'
                          ? 'border-[#0C831F]/40 bg-[#0C831F]/5 dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/10'
                          : 'border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-black">
                            Room {req.room_number}
                          </span>
                          <span className="font-mono text-xs font-bold text-[var(--hd-text-secondary)]">
                            {req.phone_number}
                          </span>
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-black uppercase ${
                              req.status === 'approved'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                                : req.status === 'pending'
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                  : 'bg-red-100 text-red-800 dark:bg-red-500/20 dark:text-red-300'
                            }`}
                          >
                            {req.status}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--hd-text-secondary)]">
                          {req.reason?.trim()
                            ? `Reason: ${req.reason} • `
                            : 'New retailer onboarding request • '}
                          Requested {formatISTDateTime(req.created_at)}
                          {req.reviewed_at
                            ? ` • Reviewed ${formatISTDateTime(req.reviewed_at)}`
                            : ''}
                        </p>
                      </div>

                      {req.status === 'pending' && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              runAction(
                                {
                                  action: 'approve_retailer_request',
                                  request_id: req.id,
                                },
                                `Approved Room ${req.room_number}! Retailer permissions activated.`
                              )
                            }
                            className="rounded-xl bg-[#0C831F] px-3 py-1.5 text-xs font-extrabold text-white transition hover:opacity-90 disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              runAction(
                                {
                                  action: 'reject_retailer_request',
                                  request_id: req.id,
                                },
                                `Rejected and removed request for Room ${req.room_number}.`
                              )
                            }
                            className="rounded-xl border border-red-500/60 bg-[var(--hd-danger-soft)] px-3 py-1.5 text-xs font-extrabold text-red-700 transition hover:opacity-90 disabled:opacity-50 dark:text-red-300"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* SMS Sender Numbers Management */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-black">SMS Sender Numbers</h2>
                  <p className="text-[11px] text-[var(--hd-text-secondary)]">
                    Configure and switch the active outgoing sender phone number
                    used for HostelDrop SMS OTP delivery.
                  </p>
                </div>
                {data?.sms_sender_numbers &&
                  data.sms_sender_numbers.some((s) => s.is_active) && (
                    <span className="rounded-full bg-[#0C831F]/10 px-2.5 py-1 font-mono text-[11px] font-extrabold text-[#0C831F] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]">
                      Active:{' '}
                      {data.sms_sender_numbers.find((s) => s.is_active)
                        ?.phone_number ?? ''}
                    </span>
                  )}
              </div>

              <div className="mt-3 space-y-2">
                {(data?.sms_sender_numbers ?? []).length === 0 ? (
                  <p className="rounded-xl border border-dashed border-[var(--hd-border)] p-3 text-xs text-[var(--hd-text-secondary)]">
                    No SMS sender numbers configured yet. Add one below.
                  </p>
                ) : (
                  (data?.sms_sender_numbers ?? []).map((sender) => (
                    <div
                      key={sender.phone_number}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-xs ${
                        sender.is_active
                          ? 'border-[#0C831F]/60 bg-[#0C831F]/5 dark:border-[#06B6D4]/60 dark:bg-[#06B6D4]/10'
                          : 'border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-black">
                            {sender.phone_number}
                          </span>
                          {sender.is_active && (
                            <span className="rounded-full bg-[#0C831F] px-2 py-0.5 text-[10px] font-black uppercase text-white dark:bg-[#06B6D4] dark:text-[#0B1120]">
                              Active Sender
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-[var(--hd-text-secondary)]">
                          {sender.label || 'Admin SMS Sender'}
                        </p>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {!sender.is_active && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              runAction(
                                {
                                  action: 'set_active_sms_sender',
                                  phone_number: sender.phone_number,
                                },
                                `Switched active SMS sender to ${sender.phone_number}.`
                              )
                            }
                            className="rounded-lg bg-[#0C831F] px-2.5 py-1 text-[11px] font-extrabold text-white disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                          >
                            Set Active
                          </button>
                        )}
                        {(data?.sms_sender_numbers?.length ?? 0) > 1 && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              runAction(
                                {
                                  action: 'remove_sms_sender',
                                  phone_number: sender.phone_number,
                                },
                                `Removed sender ${sender.phone_number}.`
                              )
                            }
                            className="rounded-lg border border-red-400/60 px-2.5 py-1 text-[11px] font-bold text-red-700 disabled:opacity-50 dark:text-red-300"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <form
                onSubmit={handleAddSmsSender}
                className="mt-3 grid grid-cols-1 gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/50 p-3 sm:grid-cols-12"
              >
                <div className="sm:col-span-4">
                  <label
                    htmlFor="admin-sms-phone"
                    className="block text-[10px] font-extrabold uppercase tracking-wide text-[var(--hd-text-secondary)]"
                  >
                    Sender Phone Number
                  </label>
                  <input
                    id="admin-sms-phone"
                    type="tel"
                    required
                    placeholder="+919876543210"
                    value={newSenderPhone}
                    onChange={(e) => setNewSenderPhone(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] px-2.5 py-1.5 font-mono text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label
                    htmlFor="admin-sms-label"
                    className="block text-[10px] font-extrabold uppercase tracking-wide text-[var(--hd-text-secondary)]"
                  >
                    Label (Optional)
                  </label>
                  <input
                    id="admin-sms-label"
                    type="text"
                    placeholder="e.g. HostelDrop Primary SMS"
                    value={newSenderLabel}
                    onChange={(e) => setNewSenderLabel(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] px-2.5 py-1.5 text-xs font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                </div>
                <div className="flex items-end sm:col-span-2">
                  <label className="flex cursor-pointer items-center gap-1.5 pb-1.5 text-xs font-bold">
                    <input
                      type="checkbox"
                      checked={newSenderActive}
                      onChange={(e) => setNewSenderActive(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[#0C831F] dark:accent-[#06B6D4]"
                    />
                    <span>Make Active</span>
                  </label>
                </div>
                <div className="flex items-end sm:col-span-2">
                  <button
                    type="submit"
                    disabled={busy || !newSenderPhone.trim()}
                    className="w-full rounded-lg bg-[#0C831F] px-3 py-1.5 text-xs font-extrabold text-white disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                  >
                    Add Number
                  </button>
                </div>
              </form>
            </section>

            {/* Flagged Sellers Alert (3+ refusals in 24h) */}
            {flaggedSellers.length > 0 && (
              <section
                role="alert"
                className="rounded-2xl border-2 border-amber-500 bg-[var(--hd-amber-soft)] p-4"
              >
                <h2 className="text-sm font-black text-amber-900 dark:text-amber-300">
                  Flagged Sellers Alert (3+ Refusals in 24h)
                </h2>
                <div className="mt-2.5 space-y-2">
                  {flaggedSellers.map((r) => (
                    <div
                      key={r.room_number}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-[var(--hd-surface)] p-3 text-xs"
                    >
                      <div>
                        <p className="font-black">
                          Room {r.room_number} ({r.seller_name}) —{' '}
                          <span className="text-red-600 dark:text-red-400">
                            {r.refusals_last_24h} refusals in 24h
                          </span>
                        </p>
                        <p className="text-[11px] text-[var(--hd-text-secondary)]">
                          {r.closed_until
                            ? `Closed until ${formatISTDateTime(r.closed_until)}`
                            : 'Currently eligible unless closed'}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          runAction(
                            {
                              action: 'set_closed_until',
                              room_number: r.room_number,
                              closed_until: new Date(
                                Date.now() + 24 * 60 * 60 * 1000
                              ).toISOString(),
                            },
                            `Closed Room ${r.room_number} for 24 hours.`
                          )
                        }
                        className="rounded-xl bg-red-600 px-3 py-1.5 font-extrabold text-white"
                      >
                        Suspend 24h
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Live Orders Feed (Highlighting Flagged Orders) */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-black">Live Orders Feed</h2>
                <span className="text-xs font-bold text-[var(--hd-text-secondary)]">
                  Flagged: {data?.flagged_orders.length ?? 0}
                </span>
              </div>

              <div className="mt-3 space-y-2 text-xs">
                {data && data.recent_orders.length === 0 && (
                  <p className="text-[var(--hd-text-secondary)]">
                    No orders placed yet.
                  </p>
                )}
                {data?.recent_orders.map((v) => {
                  const flagged = v.order.is_flagged;
                  return (
                    <div
                      key={v.order.id}
                      className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 ${
                        flagged
                          ? 'border-2 border-red-500 bg-[var(--hd-danger-soft)]'
                          : 'border-[var(--hd-border)] bg-[var(--hd-surface-muted)]'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-bold">
                            {v.order.id}
                          </span>
                          <span className="rounded-full bg-[var(--hd-surface)] px-2 py-0.5 text-[10px] font-black uppercase">
                            {v.order.status.replace('_', ' ')}
                          </span>
                          {flagged && (
                            <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-black uppercase text-white">
                              FLAGGED ({v.order.wrong_attempts} wrong taps)
                            </span>
                          )}
                        </div>
                        <p className="mt-1 font-semibold">
                          Seller Room {v.order.retailer_room} •{' '}
                          {v.order.delivery_type === 'delivery'
                            ? `Deliver to Room ${v.order.consumer_room}`
                            : 'Self-Pickup'}{' '}
                          • ₹{v.order.total_payable_inr}
                        </p>
                        <p className="text-[11px] text-[var(--hd-text-secondary)]">
                          {v.items
                            .map((i) => `${i.product_name}×${i.quantity}`)
                            .join(', ')}{' '}
                          • {formatISTDateTime(v.order.created_at)}
                        </p>
                      </div>

                      {flagged && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'clear_order_flag',
                                order_id: v.order.id,
                              },
                              `Cleared flag on order ${v.order.id}.`
                            )
                          }
                          className="rounded-xl bg-red-700 px-3 py-1.5 text-xs font-extrabold text-white"
                        >
                          Unlock / Clear Flag
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Retailer Ledger Table */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <h2 className="text-sm font-black">Retailer Ledger</h2>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full min-w-[680px] border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--hd-border)] text-[11px] uppercase text-[var(--hd-text-secondary)]">
                      <th className="py-2 pr-3">Room / Seller</th>
                      <th className="py-2 pr-3">Status</th>
                      <th className="py-2 pr-3">Dues / Credit</th>
                      <th className="py-2 pr-3">Refusals (24h)</th>
                      <th className="py-2 pr-3">Closed Until</th>
                      <th className="py-2 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--hd-border)]">
                    {data?.retailers.map((r) => {
                      const tempClosed =
                        r.closed_until !== null &&
                        nowMs > 0 &&
                        new Date(r.closed_until).getTime() > nowMs;
                      return (
                        <tr key={r.room_number}>
                          <td className="py-3 pr-3">
                            <p className="font-black">
                              Room {r.room_number} ({r.seller_name})
                            </p>
                            <p className="font-mono text-[11px] text-[var(--hd-text-secondary)]">
                              {r.upi_id} • {r.completed_orders_count} done
                            </p>
                          </td>
                          <td className="py-3 pr-3">
                            <div className="flex flex-wrap gap-1">
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                                  r.is_open
                                    ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                                    : 'bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                                }`}
                              >
                                {r.is_open ? 'Open' : 'Closed'}
                              </span>
                              {r.is_blocked && (
                                <span className="rounded-full bg-red-700 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                                  Blocked
                                </span>
                              )}
                              {r.is_frozen && !r.is_blocked && (
                                <span className="rounded-full bg-red-600 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                                  {r.unpaid_dues_inr >= RETAILER_FREEZE_DUES_THRESHOLD_INR
                                    ? `Frozen (Dues ≥ ₹${RETAILER_FREEZE_DUES_THRESHOLD_INR})`
                                    : 'Weekly Frozen'}
                                </span>
                              )}
                              {r.offers_delivery && (
                                <span className="rounded-full bg-[#F8CB46]/30 px-2 py-0.5 text-[10px] font-bold">
                                  +₹5 Deliv
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="py-3 pr-3">
                            <p className="font-black">
                              Dues: ₹{r.unpaid_dues_inr}
                            </p>
                            <p className="text-[11px] text-[#0C831F] dark:text-[#06B6D4]">
                              Credit: ₹{r.credit_balance_inr}
                            </p>
                          </td>
                          <td className="py-3 pr-3">
                            <span
                              className={`font-black ${
                                r.is_flagged_high_refusals
                                  ? 'text-red-600 dark:text-red-400'
                                  : ''
                              }`}
                            >
                              {r.refusals_last_24h}
                            </span>
                            {(() => {
                              const penaltyTotal = (data?.refusal_logs ?? [])
                                .filter((l) => l.retailer_room === r.room_number)
                                .reduce(
                                  (sum, l) =>
                                    sum +
                                    (typeof l.penalty_inr === 'number'
                                      ? l.penalty_inr
                                      : l.reason === 'not_responding'
                                        ? 0
                                        : RETAILER_OUT_OF_STOCK_PENALTY_INR),
                                  0
                                );
                              return penaltyTotal > 0 ? (
                                <p className="text-[11px] font-bold text-red-600 dark:text-red-400">
                                  Penalties: ₹{penaltyTotal}
                                </p>
                              ) : null;
                            })()}
                          </td>
                          <td className="py-3 pr-3 text-[11px] text-[var(--hd-text-secondary)]">
                            {tempClosed
                              ? formatISTDateTime(r.closed_until!)
                              : '—'}
                          </td>
                          <td className="py-3 text-right">
                            <div className="inline-flex flex-wrap justify-end gap-1.5">
                              <button
                                type="button"
                                disabled={busy || r.unpaid_dues_inr === 0}
                                onClick={() =>
                                  runAction(
                                    {
                                      action: 'settle_dues',
                                      room_number: r.room_number,
                                    },
                                    `Marked dues paid for Room ${r.room_number}.`
                                  )
                                }
                                className="rounded-lg bg-[#0C831F] px-2.5 py-1.5 font-extrabold text-white disabled:opacity-35 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                              >
                                Mark Paid / Settle Dues
                              </button>
                              {tempClosed ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    runAction(
                                      {
                                        action: 'set_closed_until',
                                        room_number: r.room_number,
                                        closed_until: null,
                                      },
                                      `Cleared temporary closure for Room ${r.room_number}.`
                                    )
                                  }
                                  className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-1.5 font-bold"
                                >
                                  Clear Closure
                                </button>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      runAction(
                                        {
                                          action: 'set_closed_until',
                                          room_number: r.room_number,
                                          closed_until: new Date(
                                            Date.now() + 60 * 60 * 1000
                                          ).toISOString(),
                                        },
                                        `Closed Room ${r.room_number} for 1 hour.`
                                      )
                                    }
                                    className="rounded-lg border border-[var(--hd-border)] px-2 py-1.5 font-bold"
                                  >
                                    Close 1h
                                  </button>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    onClick={() =>
                                      runAction(
                                        {
                                          action: 'set_closed_until',
                                          room_number: r.room_number,
                                          closed_until: new Date(
                                            Date.now() + 24 * 60 * 60 * 1000
                                          ).toISOString(),
                                        },
                                        `Closed Room ${r.room_number} for 24 hours.`
                                      )
                                    }
                                    className="rounded-lg border border-[var(--hd-border)] px-2 py-1.5 font-bold"
                                  >
                                    Close 24h
                                  </button>
                                </>
                              )}
                              {r.is_blocked ? (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    runAction(
                                      {
                                        action: 'unblock_retailer',
                                        room_number: r.room_number,
                                      },
                                      `Unblocked Room ${r.room_number}.`
                                    )
                                  }
                                  className="rounded-lg border border-emerald-500/50 bg-[var(--hd-success-soft)] px-2.5 py-1.5 font-bold text-emerald-800 dark:text-cyan-300"
                                >
                                  Unblock
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    runAction(
                                      {
                                        action: 'block_retailer',
                                        room_number: r.room_number,
                                        reason: 'Blocked by Admin moderation',
                                      },
                                      `Blocked Room ${r.room_number}.`
                                    )
                                  }
                                  className="rounded-lg bg-red-600 px-2.5 py-1.5 font-bold text-white"
                                >
                                  Block
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Out-of-Stock Refusals & ₹10 Penalties */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-black">
                  Out-of-Stock Refusals &amp; ₹{RETAILER_OUT_OF_STOCK_PENALTY_INR} Penalties ({data?.refusal_logs.length ?? 0})
                </h2>
                <span className="text-[11px] text-[var(--hd-text-secondary)]">
                  Credit deducted first, remainder added to Unpaid Dues
                </span>
              </div>
              {!data?.refusal_logs || data.refusal_logs.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--hd-text-secondary)]">
                  No confirmed-order refusals or out-of-stock incidents logged.
                </p>
              ) : (
                <div className="mt-2.5 space-y-2 text-xs">
                  {data.refusal_logs.slice(0, 20).map((log) => {
                    const penalty =
                      typeof log.penalty_inr === 'number'
                        ? log.penalty_inr
                        : log.reason === 'not_responding'
                          ? 0
                          : RETAILER_OUT_OF_STOCK_PENALTY_INR;
                    const sellerRow = data.retailers.find(
                      (r) => r.room_number === log.retailer_room
                    );
                    return (
                      <div
                        key={log.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2"
                      >
                        <div>
                          <p className="font-bold">
                            Room {log.retailer_room} • Order{' '}
                            <span className="font-mono">{log.order_id}</span>
                          </p>
                          <p className="text-[11px] text-[var(--hd-text-secondary)]">
                            {log.reason === 'not_responding'
                              ? 'Seller not responding'
                              : 'Confirmed order marked out-of-stock'}
                            {sellerRow
                              ? ` • Current Dues: ₹${sellerRow.unpaid_dues_inr}, Credit: ₹${sellerRow.credit_balance_inr}`
                              : ''}{' '}
                            • {formatISTDateTime(log.created_at)}
                          </p>
                        </div>
                        <span
                          className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
                            penalty > 0
                              ? 'bg-red-600 text-white'
                              : 'bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                          }`}
                        >
                          {penalty > 0
                            ? `₹${penalty} OOS Penalty`
                            : '₹0 Penalty'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Customer Service: Room Lookup & Reassignment */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-black">
                    Customer Service: Room Lookup &amp; Reassignment
                  </h2>
                  <p className="text-[11px] text-[var(--hd-text-secondary)]">
                    Search any room, mobile number, name, or device ID to fix a
                    wrong room number, transfer ownership, or release a room
                    across retailers &amp; consumers.
                  </p>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-bold text-[var(--hd-text-secondary)]">
                  <input
                    type="checkbox"
                    checked={releaseConflictingConsumer}
                    onChange={(e) =>
                      setReleaseConflictingConsumer(e.target.checked)
                    }
                    className="h-3.5 w-3.5 rounded border-[var(--hd-border)] accent-[#0C831F] dark:accent-[#06B6D4]"
                  />
                  Release conflicting consumer claim if target room is occupied
                </label>
              </div>

              <div className="mt-3">
                <input
                  type="search"
                  placeholder="Look up room number, mobile, seller/buyer name, or device ID..."
                  aria-label="Look up room or user"
                  value={roomLookupQuery}
                  onChange={(e) => setRoomLookupQuery(e.target.value)}
                  className="w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                />
              </div>

              {(() => {
                const q = roomLookupQuery.trim().toLowerCase();
                const roomEntries = [
                  ...(data?.retailers ?? []).map((r) => ({
                    role: 'retailer' as const,
                    draftKey: `retailer::${r.room_number}`,
                    targetId: r.room_number,
                    roomNumber: r.room_number,
                    displayName: r.seller_name,
                    phoneNumber: r.phone_number ?? null,
                    secondary: `${r.upi_id} • ${r.completed_orders_count} orders`,
                  })),
                  ...(data?.consumers ?? []).map((c) => ({
                    role: 'consumer' as const,
                    draftKey: `consumer::${c.device_id}`,
                    targetId: c.device_id,
                    roomNumber: c.room_number ?? null,
                    displayName: c.display_name || 'Buyer Account',
                    phoneNumber: c.phone_number ?? null,
                    secondary: c.device_id,
                  })),
                ].filter((entry) => {
                  if (!q) return true;
                  return [
                    entry.roomNumber ?? '',
                    entry.displayName,
                    entry.phoneNumber ?? '',
                    entry.secondary,
                    entry.role,
                  ].some((val) => val.toLowerCase().includes(q));
                });

                if (roomEntries.length === 0) {
                  return (
                    <p className="mt-3 text-xs text-[var(--hd-text-secondary)]">
                      No matching retailers, consumers, or rooms found for &ldquo;
                      {roomLookupQuery.trim()}&rdquo;.
                    </p>
                  );
                }

                return (
                  <div className="mt-3 max-h-96 space-y-2 overflow-y-auto pr-1 text-xs">
                    {roomEntries.map((entry) => {
                      const draftVal = reassignDrafts[entry.draftKey] ?? '';
                      return (
                        <div
                          key={entry.draftKey}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2.5"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-black uppercase ${
                                  entry.role === 'retailer'
                                    ? 'bg-amber-500/20 text-amber-800 dark:text-amber-300'
                                    : 'bg-[#0C831F]/15 text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]'
                                }`}
                              >
                                {entry.role}
                              </span>
                              <span className="font-mono font-black">
                                {entry.roomNumber
                                  ? `Room ${entry.roomNumber}`
                                  : 'Unassigned Room'}
                              </span>
                              <span className="font-bold">
                                ({entry.displayName})
                              </span>
                            </div>
                            <p className="mt-0.5 font-mono text-[11px] text-[var(--hd-text-secondary)]">
                              {entry.phoneNumber || 'No phone'} • {entry.secondary}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              type="text"
                              placeholder="New room (e.g. 611)"
                              aria-label={`New room for ${entry.displayName}`}
                              value={draftVal}
                              onChange={(e) =>
                                setReassignDrafts((prev) => ({
                                  ...prev,
                                  [entry.draftKey]: e.target.value,
                                }))
                              }
                              className="w-32 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2.5 py-1.5 font-mono text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                            />
                            <button
                              type="button"
                              disabled={busy || !draftVal.trim()}
                              onClick={async () => {
                                const targetRoom = draftVal.trim();
                                await runAction(
                                  {
                                    action: 'admin_reassign_room',
                                    target_type: entry.role,
                                    target_id: entry.targetId,
                                    new_room_number: targetRoom,
                                    release_conflicting_consumer:
                                      releaseConflictingConsumer,
                                  },
                                  `Reassigned ${entry.role} (${entry.displayName}) to Room ${targetRoom.toUpperCase()}.`
                                );
                                setReassignDrafts((prev) => ({
                                  ...prev,
                                  [entry.draftKey]: '',
                                }));
                              }}
                              className="rounded-lg bg-[#0C831F] px-2.5 py-1.5 font-extrabold text-white disabled:opacity-40 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                            >
                              Reassign Room
                            </button>
                            {entry.role === 'consumer' && entry.roomNumber && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() =>
                                  runAction(
                                    {
                                      action: 'admin_release_consumer_room',
                                      device_id: entry.targetId,
                                    },
                                    `Released Room ${entry.roomNumber} from consumer ${entry.phoneNumber || entry.targetId}.`
                                  )
                                }
                                className="rounded-lg border border-red-400/60 bg-[var(--hd-danger-soft)] px-2.5 py-1.5 font-bold text-red-700 disabled:opacity-40 dark:text-red-300"
                              >
                                Release Room
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </section>

            {/* Buyer Accounts Moderation */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-black">
                  Buyer Accounts Moderation ({data?.consumers?.length ?? 0})
                </h2>
                <span className="text-[11px] text-[var(--hd-text-secondary)]">
                  Freeze / block buyer accounts at any time
                </span>
              </div>
              {!data?.consumers || data.consumers.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--hd-text-secondary)]">
                  No registered buyer accounts yet.
                </p>
              ) : (
                <div className="mt-3 space-y-2 text-xs">
                  {data.consumers.map((c) => {
                    const strikeFrozen =
                      c.frozen_until !== null &&
                      nowMs > 0 &&
                      new Date(c.frozen_until).getTime() > nowMs;
                    return (
                      <div
                        key={c.device_id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2.5"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono font-black">
                              {c.phone_number || 'Unverified Device'}
                            </span>
                            {c.room_number && (
                              <span className="rounded-full bg-[#0C831F]/15 px-2 py-0.5 font-mono text-[10px] font-black text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]">
                                Room {c.room_number}
                              </span>
                            )}
                            <span className="font-mono text-[11px] text-[var(--hd-text-secondary)]">
                              ({c.device_id})
                            </span>
                            {c.is_blocked && (
                              <span className="rounded-full bg-red-700 px-2 py-0.5 text-[10px] font-black uppercase text-white">
                                Blocked
                              </span>
                            )}
                            {!c.is_blocked && strikeFrozen && (
                              <span className="rounded-full bg-amber-500 px-2 py-0.5 text-[10px] font-black uppercase text-white">
                                Strike Frozen
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] text-[var(--hd-text-secondary)]">
                            Streak: {c.current_streak} • Strikes: {c.strikes_count}
                            {c.phone_verified_at
                              ? ` • Verified ${formatISTDateTime(c.phone_verified_at)}`
                              : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {c.is_blocked || strikeFrozen ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                runAction(
                                  {
                                    action: 'unblock_buyer',
                                    device_id: c.device_id,
                                  },
                                  `Unblocked buyer ${c.phone_number || c.device_id}.`
                                )
                              }
                              className="rounded-lg border border-emerald-500/50 bg-[var(--hd-success-soft)] px-2.5 py-1.5 font-bold text-emerald-800 dark:text-cyan-300"
                            >
                              Unblock / Unfreeze
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                runAction(
                                  {
                                    action: 'block_buyer',
                                    device_id: c.device_id,
                                    reason: 'Blocked by Admin moderation',
                                  },
                                  `Blocked buyer ${c.phone_number || c.device_id}.`
                                )
                              }
                              className="rounded-lg bg-red-600 px-2.5 py-1.5 font-bold text-white"
                            >
                              Block Buyer
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Product Images (Generate & Upload) */}
            {data && selectedMediaProduct && (
              <section
                ref={mediaSectionRef}
                className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="text-sm font-black">
                      Product Images (Generate &amp; Upload)
                    </h2>
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      Upload a local image file or generate artwork from a
                      prompt and attach it directly to any product card (falls
                      back to category icon/emoji when unset).
                    </p>
                  </div>
                  <span className="rounded-full bg-[var(--hd-surface-muted)] px-2.5 py-0.5 text-[10px] font-bold uppercase text-[var(--hd-text-secondary)]">
                    {hasCustomProductImage
                      ? 'Custom Image Attached'
                      : 'Category Icon Fallback'}
                  </span>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-12">
                  {/* Live Product Card Preview */}
                  <div className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] p-3 sm:col-span-4">
                    <ProductTile
                      name={selectedMediaProduct.name}
                      category={selectedMediaProduct.category}
                      iconKey={selectedMediaProduct.icon_key}
                      imageUrl={selectedMediaProduct.image_url}
                      size="lg"
                    />
                    <p className="mt-2.5 truncate text-xs font-black">
                      {selectedMediaProduct.name}
                    </p>
                    <p className="text-[11px] text-[var(--hd-text-secondary)]">
                      {selectedMediaProduct.category} • Uniform ₹
                      {selectedMediaProduct.uniform_price_inr}
                    </p>

                    <div className="mt-3 flex flex-col gap-1.5">
                      <label className="cursor-pointer rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3 py-2 text-center text-xs font-extrabold transition hover:opacity-85">
                        Upload Image from Device
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                          className="sr-only"
                          onChange={(e) => {
                            const file = e.target.files?.[0] ?? null;
                            void handleUploadImage(
                              selectedMediaProduct.id,
                              file
                            );
                            e.target.value = '';
                          }}
                        />
                      </label>

                      {hasCustomProductImage && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'audit_product',
                                product_id: selectedMediaProduct.id,
                                image_url: '',
                              },
                              `Reset ${selectedMediaProduct.name} to category icon/emoji fallback.`
                            )
                          }
                          className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-1.5 text-[11px] font-bold text-[var(--hd-text-secondary)] disabled:opacity-50"
                        >
                          Reset to Icon Fallback
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Product Selector + Generator Controls */}
                  <form
                    onSubmit={handleGenerateImage}
                    className="flex flex-col justify-between gap-3 sm:col-span-8"
                  >
                    <div className="space-y-3">
                      <div>
                        <label
                          htmlFor="media-product-select"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          Target Product
                        </label>
                        <select
                          id="media-product-select"
                          value={selectedMediaProduct.id}
                          onChange={(e) => {
                            const next = data.products.find(
                              (item) => item.id === e.target.value
                            );
                            if (next) {
                              setSelectedImageProductId(next.id);
                              setImagePrompt(
                                `${next.name}, crisp ${next.category} packshot, late-night hostel snack`
                              );
                            }
                          }}
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        >
                          {data.products.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} (₹{p.uniform_price_inr} • {p.category})
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label
                          htmlFor="media-generate-prompt"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          Image Generation Prompt
                        </label>
                        <input
                          id="media-generate-prompt"
                          type="text"
                          value={imagePrompt}
                          onChange={(e) => setImagePrompt(e.target.value)}
                          placeholder={`e.g. Spicy red ${selectedMediaProduct.name} studio packshot`}
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="media-generate-style"
                          className="block text-xs font-bold text-[var(--hd-text-secondary)]"
                        >
                          Visual Style Preset
                        </label>
                        <select
                          id="media-generate-style"
                          value={imageStyle}
                          onChange={(e) =>
                            setImageStyle(e.target.value as ProductImageStyle)
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-3 py-2 text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                        >
                          <option value="vibrant">
                            Vibrant Quick-Commerce (Category Gradient)
                          </option>
                          <option value="midnight">
                            Late-Night Navy &amp; Neon Cyan
                          </option>
                          <option value="pop">
                            KNOCK-KNOCK Brand Yellow &amp; Green
                          </option>
                          <option value="minimal">Clean Studio Minimal</option>
                        </select>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={busy}
                      className="w-full rounded-xl bg-[#0C831F] px-4 py-2.5 text-xs font-extrabold text-white transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      {busy
                        ? 'Generating & Attaching...'
                        : `Generate & Attach Image to ${selectedMediaProduct.name}`}
                    </button>
                  </form>
                </div>
              </section>
            )}

            {/* Master Catalog Manager */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-black">
                  Master Catalog Manager ({data?.products.length ?? 0} items)
                </h2>
                {pendingAuditProducts.length > 0 && (
                  <span className="rounded-full bg-amber-500 px-2.5 py-0.5 text-[11px] font-black text-white">
                    {pendingAuditProducts.length} Suggested Item(s) Pending Audit
                  </span>
                )}
              </div>

              <div className="mt-3 divide-y divide-[var(--hd-border)]">
                {data?.products.map((p) => {
                  const priceDraft =
                    priceDrafts[p.id] ?? String(p.uniform_price_inr);
                  const priceNum = Number(priceDraft);
                  const priceChanged =
                    Number.isFinite(priceNum) &&
                    priceNum > 0 &&
                    Math.round(priceNum) !== p.uniform_price_inr;

                  return (
                    <div
                      key={p.id}
                      className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs"
                    >
                      <div className="flex min-w-[200px] flex-1 items-center gap-2.5">
                        <ProductTile
                          name={p.name}
                          category={p.category}
                          iconKey={p.icon_key}
                          imageUrl={p.image_url}
                          size="sm"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate font-black">{p.name}</p>
                            {p.created_by_room && (
                              <span className="rounded bg-[#0C831F]/15 px-1.5 py-0.5 text-[10px] font-bold text-[#0C831F] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]">
                                Room {p.created_by_room}
                              </span>
                            )}
                            {p.needs_admin_audit && (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-black uppercase text-amber-800 dark:bg-amber-500/20 dark:text-amber-300">
                                Needs Audit
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] text-[var(--hd-text-secondary)]">
                            {p.category} • Uniform ₹{p.uniform_price_inr} •{' '}
                            {p.is_active ? 'Active' : 'Inactive'}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {/* Edit Uniform Price */}
                        <div className="flex items-center gap-1">
                          <span className="text-[var(--hd-text-secondary)]">
                            ₹
                          </span>
                          <input
                            type="number"
                            min={1}
                            value={priceDraft}
                            onChange={(e) =>
                              setPriceDrafts((prev) => ({
                                ...prev,
                                [p.id]: e.target.value,
                              }))
                            }
                            aria-label={`Uniform price for ${p.name}`}
                            className="w-16 rounded-lg border border-[var(--hd-border)] bg-[var(--hd-bg)] px-2 py-1 font-bold"
                          />
                          {priceChanged && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                runAction(
                                  {
                                    action: 'audit_product',
                                    product_id: p.id,
                                    uniform_price_inr: Math.round(priceNum),
                                  },
                                  `Updated ${p.name} price to ₹${Math.round(priceNum)}.`
                                )
                              }
                              className="rounded-lg bg-[#0C831F] px-2 py-1 font-bold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
                            >
                              Save
                            </button>
                          )}
                        </div>

                        {/* Select in Product Images Studio */}
                        <button
                          type="button"
                          onClick={() => selectProductForMedia(p)}
                          className="rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2.5 py-1 font-bold hover:opacity-80"
                        >
                          Generate / Edit
                        </button>

                        {/* Upload Product Image */}
                        <label className="cursor-pointer rounded-lg border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-2.5 py-1 font-bold hover:opacity-80">
                          Upload Image
                          <input
                            type="file"
                            accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml"
                            className="sr-only"
                            onChange={(e) => {
                              const file = e.target.files?.[0] ?? null;
                              void handleUploadImage(p.id, file);
                              e.target.value = '';
                            }}
                          />
                        </label>

                        {/* Hide / Show & Remove Product Moderation */}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'audit_product',
                                product_id: p.id,
                                is_active: !p.is_active,
                                needs_admin_audit: false,
                              },
                              p.is_active
                                ? `Hidden "${p.name}" from storefront.`
                                : `Restored "${p.name}" to storefront.`
                            )
                          }
                          className={`rounded-lg border px-2.5 py-1 font-bold ${
                            p.is_active
                              ? 'border-emerald-500/40 bg-[var(--hd-success-soft)] text-emerald-800 dark:text-cyan-300'
                              : 'border-[var(--hd-border)] bg-[var(--hd-surface-muted)] text-[var(--hd-text-secondary)]'
                          }`}
                        >
                          {p.is_active ? 'Visible (Hide)' : 'Hidden (Show)'}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runAction(
                              {
                                action: 'remove_product',
                                product_id: p.id,
                              },
                              `Removed "${p.name}" from storefront.`
                            )
                          }
                          className="rounded-lg bg-red-600 px-2.5 py-1 font-bold text-white"
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Spin Wheel & Streak Reward Settings */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm font-black">
                    Spin Wheel &amp; Streak Reward Settings
                  </h2>
                  <p className="text-[11px] text-[var(--hd-text-secondary)]">
                    Configure the active prize title and win probability % for
                    20-order streak spins (most spins land on No Reward when
                    odds are low).
                  </p>
                </div>
                <span className="rounded-full bg-[#0C831F]/10 px-2.5 py-1 font-mono text-[11px] font-extrabold text-[#0C831F] dark:bg-[#06B6D4]/15 dark:text-[#06B6D4]">
                  Win: {data?.spin_settings?.win_probability_pct ?? 10}% • No
                  Reward: {100 - (data?.spin_settings?.win_probability_pct ?? 10)}
                  %
                </span>
              </div>

              <form
                onSubmit={handleSaveSpinSettings}
                className="mt-3 grid grid-cols-1 gap-2.5 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)]/60 p-3 sm:grid-cols-12"
              >
                <div className="sm:col-span-5">
                  <label
                    htmlFor="admin-spin-reward-title"
                    className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                  >
                    Active Reward Title
                  </label>
                  <input
                    id="admin-spin-reward-title"
                    type="text"
                    required
                    placeholder="e.g. ₹50 Snack Voucher"
                    value={spinTitleDraft}
                    onChange={(e) => {
                      spinDirtyRef.current = true;
                      setSpinTitleDraft(e.target.value);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3 py-2 text-xs font-bold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                </div>
                <div className="sm:col-span-4">
                  <label
                    htmlFor="admin-spin-reward-desc"
                    className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                  >
                    Reward Description (Optional)
                  </label>
                  <input
                    id="admin-spin-reward-desc"
                    type="text"
                    placeholder="Optional prize details"
                    value={spinDescDraft}
                    onChange={(e) => {
                      spinDirtyRef.current = true;
                      setSpinDescDraft(e.target.value);
                    }}
                    className="mt-1 w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-3 py-2 text-xs font-semibold outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                  />
                </div>
                <div className="sm:col-span-3">
                  <label
                    htmlFor="admin-spin-win-pct"
                    className="block text-[11px] font-bold text-[var(--hd-text-secondary)]"
                  >
                    Win Probability (%)
                  </label>
                  <div className="mt-1 flex items-center gap-1.5">
                    <input
                      id="admin-spin-win-pct"
                      type="number"
                      min={0}
                      max={100}
                      required
                      value={spinPctDraft}
                      onChange={(e) => {
                        spinDirtyRef.current = true;
                        setSpinPctDraft(e.target.value);
                      }}
                      className="w-20 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface)] px-2.5 py-2 font-mono text-xs font-black outline-none focus:border-[#0C831F] dark:focus:border-[#06B6D4]"
                    />
                    <button
                      type="submit"
                      disabled={busy || !spinTitleDraft.trim()}
                      className="flex-1 rounded-xl bg-[#0C831F] px-3 py-2 text-xs font-extrabold text-white disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                    >
                      Save
                    </button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:col-span-12">
                  <span className="text-[10px] font-bold uppercase text-[var(--hd-text-secondary)]">
                    Quick Odds:
                  </span>
                  {[5, 10, 15, 25].map((pctOption) => (
                    <button
                      key={pctOption}
                      type="button"
                      onClick={() => {
                        spinDirtyRef.current = true;
                        setSpinPctDraft(String(pctOption));
                      }}
                      className={`rounded-lg border px-2 py-0.5 text-[11px] font-bold ${
                        Number(spinPctDraft) === pctOption
                          ? 'border-[#0C831F] bg-[#0C831F]/15 text-[#0C831F] dark:border-[#06B6D4] dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]'
                          : 'border-[var(--hd-border)] bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                      }`}
                    >
                      {pctOption}% Win ({100 - pctOption}% No Reward)
                    </button>
                  ))}
                </div>
              </form>

              <div className="mt-3">
                <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--hd-text-secondary)]">
                  Recent Spins &amp; Won Rewards Log (
                  {data?.spin_claims?.length ?? 0})
                </p>
                {!data?.spin_claims || data.spin_claims.length === 0 ? (
                  <p className="mt-1.5 text-xs text-[var(--hd-text-secondary)]">
                    No streak wheel spins recorded yet.
                  </p>
                ) : (
                  <div className="mt-2 space-y-2 text-xs">
                    {data.spin_claims.slice(0, 25).map((spin) => (
                      <div
                        key={spin.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-black uppercase ${
                                spin.outcome === 'win'
                                  ? 'bg-emerald-600 text-white'
                                  : 'bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                              }`}
                            >
                              {spin.outcome === 'win' ? 'Reward Won' : 'No Reward'}
                            </span>
                            <span className="font-bold">
                              {spin.outcome === 'win'
                                ? spin.reward_title
                                : 'No Reward'}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--hd-text-secondary)]">
                              ({spin.win_probability_pct}% odds)
                            </span>
                          </div>
                          <p className="mt-0.5 font-mono text-[11px] text-[var(--hd-text-secondary)]">
                            {spin.consumer_room
                              ? `Room ${spin.consumer_room}`
                              : 'No room'}{' '}
                            • {spin.consumer_phone || spin.device_id} •{' '}
                            {formatISTDateTime(spin.created_at)}
                            {spin.fulfilled_at
                              ? ` • Fulfilled ${formatISTDateTime(spin.fulfilled_at)}`
                              : ''}
                          </p>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <span
                            className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
                              spin.status === 'fulfilled'
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-cyan-500/20 dark:text-cyan-300'
                                : spin.status === 'pending'
                                  ? 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300'
                                  : 'bg-[var(--hd-surface)] text-[var(--hd-text-secondary)]'
                            }`}
                          >
                            {spin.status === 'no_reward' ? 'closed' : spin.status}
                          </span>
                          {spin.outcome === 'win' && spin.status === 'pending' && (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() =>
                                runAction(
                                  {
                                    action: 'fulfill_spin_reward',
                                    claim_id: spin.id,
                                  },
                                  `Marked "${spin.reward_title}" reward fulfilled.`
                                )
                              }
                              className="rounded-lg bg-[#0C831F] px-2.5 py-1.5 font-extrabold text-white disabled:opacity-40 dark:bg-[#06B6D4] dark:text-[#0B1120]"
                            >
                              Mark Fulfilled
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>

            {/* Reward Claims Tracker */}
            <section className="rounded-2xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-4 shadow-xs">
              <h2 className="text-sm font-black">
                Reward Claims Tracker ({data?.reward_claims.length ?? 0})
              </h2>
              {data && data.reward_claims.length === 0 ? (
                <p className="mt-2 text-xs text-[var(--hd-text-secondary)]">
                  No 20-order streak rewards claimed yet.
                </p>
              ) : (
                <div className="mt-2.5 space-y-2 text-xs">
                  {data?.reward_claims.map((claim) => (
                    <div
                      key={claim.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--hd-surface-muted)] px-3 py-2"
                    >
                      <div>
                        <p className="font-bold">
                          {claim.gift_type} • Assigned to Room{' '}
                          {claim.assigned_retailer_room}
                        </p>
                        <p className="font-mono text-[11px] text-[var(--hd-text-secondary)]">
                          Device {claim.device_id} •{' '}
                          {claim.fulfilled_at
                            ? `Fulfilled ${formatISTDateTime(claim.fulfilled_at)}`
                            : 'Awaiting handover (+₹10 credit on fulfill)'}
                        </p>
                      </div>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-black uppercase ${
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
          </>
        )}
      </main>
    </div>
  );
}
