'use client';

import { useState } from 'react';
import type { BuyerOrderView } from '@/lib/engine/types';
import {
  buildRoomDeliveryWhatsAppMessage,
  buildRoomDeliveryWhatsAppUrl,
} from '@/lib/whatsapp';

interface WhatsAppHandoffModalProps {
  open: boolean;
  orderView: BuyerOrderView | null;
  onClose: () => void;
}

export function WhatsAppHandoffModal({
  open,
  orderView,
  onClose,
}: WhatsAppHandoffModalProps) {
  const [copied, setCopied] = useState(false);

  if (
    !open ||
    !orderView ||
    orderView.order.status !== 'active' ||
    orderView.order.delivery_type !== 'delivery'
  ) {
    return null;
  }

  const message = buildRoomDeliveryWhatsAppMessage(orderView);
  const waUrl = buildRoomDeliveryWhatsAppUrl(orderView);
  const phoneDisplay =
    orderView.retailer_phone?.trim() || 'Phone unavailable';

  const handleCopyMessage = async () => {
    try {
      await navigator.clipboard.writeText(message);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Room-to-Room Order Confirmed — WhatsApp Handoff"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-md rounded-3xl border-4 border-red-600 bg-white p-5 text-[#1C1C1C] shadow-2xl shadow-red-500/20 ring-4 ring-red-600/15 dark:bg-[#131C31] dark:text-[#F1F5F9]">
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="inline-flex items-center rounded-full bg-red-600 px-3 py-0.5 text-[11px] font-black uppercase tracking-wider text-white shadow-xs">
              Room-to-Room Confirmed
            </span>
            <h2 className="mt-2 text-xl font-black tracking-tight">
              Send Order Details on WhatsApp
            </h2>
            <p className="mt-0.5 text-xs text-[var(--hd-text-muted)]">
              Your seller accepted! Coordinate delivery directly using their
              phone number below.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-2.5 py-1 text-xs font-bold text-[var(--hd-text-muted)] transition hover:opacity-80"
          >
            Close
          </button>
        </div>

        {/* Highlighted Next-Step Instruction */}
        <div className="mt-3.5 rounded-2xl border-2 border-red-500/50 bg-red-50 px-3.5 py-2.5 dark:border-red-500/60 dark:bg-red-950/40">
          <p className="text-[11px] font-black uppercase tracking-wider text-red-700 dark:text-red-300">
            Next Step: Forward Your Order
          </p>
          <p className="mt-0.5 text-xs font-semibold text-red-950 dark:text-red-100">
            Tap{' '}
            <span className="font-black underline decoration-red-500 underline-offset-2">
              Open WhatsApp to Send
            </span>{' '}
            below to message the seller and start your room-to-room delivery.
          </p>
        </div>

        {/* Retailer Phone & Order Summary */}
        <div className="mt-4 rounded-2xl border border-[#0C831F]/40 bg-[#0C831F]/5 p-3.5 dark:border-[#06B6D4]/40 dark:bg-[#06B6D4]/10">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-[10px] font-extrabold uppercase tracking-wider text-[var(--hd-text-secondary)]">
                Retailer Phone ({orderView.retailer_name || 'Seller'})
              </p>
              <p className="mt-0.5 font-mono text-base font-black text-[#0C831F] dark:text-[#06B6D4]">
                {phoneDisplay}
              </p>
            </div>
            {orderView.secret_letter && (
              <div className="rounded-xl bg-[#F8CB46] px-3 py-1 text-center text-[#1C1C1C] dark:bg-[#06B6D4] dark:text-[#0B1120]">
                <p className="text-[9px] font-extrabold uppercase tracking-wider">
                  Code
                </p>
                <p className="text-lg font-black leading-none">
                  {orderView.secret_letter}
                </p>
              </div>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-current/10 pt-2 text-[11px] font-semibold text-[var(--hd-text-secondary)]">
            <span>
              Deliver to Room{' '}
              <strong className="text-[var(--hd-text)]">
                {orderView.order.consumer_room || 'Hostel'}
              </strong>
            </span>
            <span>
              Total:{' '}
              <strong className="text-[var(--hd-text)]">
                ₹{orderView.order.total_payable_inr}
              </strong>{' '}
              (incl. ₹{orderView.order.delivery_fee_inr} fee)
            </span>
          </div>
        </div>

        {/* Pre-Filled Message Preview */}
        <div className="mt-3">
          <p className="text-[11px] font-bold uppercase tracking-wider text-[var(--hd-text-secondary)]">
            Pre-Filled WhatsApp Message
          </p>
          <pre className="mt-1.5 max-h-44 overflow-y-auto whitespace-pre-wrap rounded-xl border border-[var(--hd-border)] bg-[var(--hd-surface-muted)] p-3 font-sans text-xs leading-relaxed text-[var(--hd-text)]">
            {message}
          </pre>
        </div>

        {/* Actions */}
        <div className="mt-4 flex flex-col gap-2.5">
          {waUrl ? (
            <a
              href={waUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-2 rounded-2xl bg-[#0C831F] px-5 py-3.5 text-base font-black text-white shadow-lg shadow-[#0C831F]/30 ring-2 ring-[#0C831F]/40 transition hover:brightness-110 active:scale-[0.99] dark:bg-[#06B6D4] dark:text-[#0B1120] dark:shadow-[#06B6D4]/30 dark:ring-[#06B6D4]/50"
            >
              <span>Open WhatsApp to Send</span>
              <span aria-hidden="true">→</span>
            </a>
          ) : (
            <p className="rounded-xl border border-amber-400/50 bg-[var(--hd-amber-soft)] p-2.5 text-center text-xs font-semibold text-amber-900 dark:text-amber-200">
              Retailer phone number is missing — copy the message below or use
              order details to coordinate.
            </p>
          )}
          <button
            type="button"
            onClick={() => void handleCopyMessage()}
            className="w-full rounded-xl border border-[var(--hd-border)] bg-[var(--hd-bg)] px-4 py-2.5 text-xs font-extrabold text-[var(--hd-text)] transition hover:opacity-90 active:scale-[0.99]"
          >
            {copied ? 'Copied!' : 'Copy Message'}
          </button>
        </div>
      </div>
    </div>
  );
}
