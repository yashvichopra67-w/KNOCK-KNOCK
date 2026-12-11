'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ConsumerDevice,
  Product,
  RewardClaim,
  SellerOrderView,
  SellerRefusalLog,
} from '@/lib/engine/types';
import type { AdminRetailerSummary } from '@/lib/engine/engine';
import type { ProductImageStyle } from '@/lib/server/product-image-generator';
import { RETAILER_HEARTBEAT_TTL_MS } from '@/lib/engine/constants';
import { formatISTDateTime } from '@/lib/format';
import { Masthead } from './Masthead';
import { ProductTile } from './ProductTile';

interface AdminPayload {
  retailers: AdminRetailerSummary[];
  consumers: ConsumerDevice[];
  flagged_orders: SellerOrderView[];
  recent_orders: SellerOrderView[];
  refusal_logs: SellerRefusalLog[];
  products: Product[];
  reward_claims: RewardClaim[];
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
    if (res.ok) {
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
    }
  }, [authenticated]);

  useEffect(() => {
    if (!authenticated) return;
    const initial = setTimeout(() => void loadAdmin(), 0);
    const poll = setInterval(() => void loadAdmin(), 5000);
    return () => {
      clearTimeout(initial);
      clearInterval(poll);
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
                <h1 className="text-xl font-black">HostelDrop Admin Console</h1>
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
                                  Weekly Frozen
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
                            HostelDrop Brand Yellow &amp; Green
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
