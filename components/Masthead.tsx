'use client';

import Link from 'next/link';
import { useTheme } from './ThemeProvider';

interface MastheadProps {
  variant?: 'consumer' | 'retailer' | 'admin';
  mode?: 'consumer' | 'retailer' | 'admin';
  onlineSellersCount?: number | null;
  rightSlot?: React.ReactNode;
}

export function Masthead({
  variant,
  mode,
  onlineSellersCount,
  rightSlot,
}: MastheadProps) {
  const activeVariant = variant ?? mode ?? 'consumer';
  const { theme, mounted, toggleTheme } = useTheme();
  const isOnline = (onlineSellersCount ?? 0) > 0;

  return (
    <header className="sticky top-0 z-30 border-b border-[var(--hd-border)] bg-[#F8CB46] text-[#1C1C1C] shadow-xs transition-colors dark:bg-[#131C31] dark:text-[#F1F5F9]">
      <div className="mx-auto flex max-w-2xl items-center justify-between gap-2 px-3.5 py-2.5 sm:px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href="/"
            className="flex items-center gap-2 text-lg font-extrabold tracking-tight"
          >
            <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#1C1C1C] text-xs font-black text-[#F8CB46] dark:bg-[#06B6D4] dark:text-[#0B1120]">
              KK
            </span>
            <span className="truncate">KNOCK-KNOCK</span>
          </Link>

          {activeVariant === 'consumer' && onlineSellersCount !== undefined && (
            <span
              className="inline-flex items-center gap-1.5 rounded-full border border-black/10 bg-white/80 px-2.5 py-0.5 text-[11px] font-bold text-[#1C1C1C] dark:border-[#1E293B] dark:bg-[#0B1120]/80 dark:text-[#F1F5F9]"
              title={
                isOnline
                  ? `${onlineSellersCount} seller room(s) online right now`
                  : 'No seller rooms online right now'
              }
            >
              <span className="relative flex h-2 w-2">
                {isOnline && (
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#0C831F] opacity-75 dark:bg-[#06B6D4]" />
                )}
                <span
                  className={`relative inline-flex h-2 w-2 rounded-full ${
                    isOnline
                      ? 'bg-[#0C831F] dark:bg-[#06B6D4]'
                      : 'bg-red-500 dark:bg-[#F59E0B]'
                  }`}
                />
              </span>
              <span>
                {onlineSellersCount === null
                  ? 'Checking...'
                  : isOnline
                    ? `${onlineSellersCount} Online`
                    : '0 Online'}
              </span>
            </span>
          )}

          {activeVariant === 'retailer' && (
            <span className="rounded-full bg-[#1C1C1C]/10 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide dark:bg-[#06B6D4]/20 dark:text-[#06B6D4]">
              Retailer
            </span>
          )}

          {activeVariant === 'admin' && (
            <span className="rounded-full bg-[#1C1C1C]/10 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wide dark:bg-[#F59E0B]/20 dark:text-[#F59E0B]">
              Admin
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {rightSlot}

          {activeVariant === 'consumer' && (
            <Link
              href="/retailer"
              className="rounded-lg border border-black/15 bg-white/85 px-2.5 py-1.5 text-xs font-bold text-[#1C1C1C] transition hover:bg-white dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9] dark:hover:border-[#06B6D4]"
            >
              Seller Hub
            </Link>
          )}

          {activeVariant !== 'consumer' && (
            <Link
              href="/"
              className="rounded-lg border border-black/15 bg-white/85 px-2.5 py-1.5 text-xs font-bold text-[#1C1C1C] transition hover:bg-white dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9]"
            >
              Store
            </Link>
          )}

          {activeVariant === 'admin' && (
            <Link
              href="/retailer"
              className="rounded-lg border border-black/15 bg-white/85 px-2.5 py-1.5 text-xs font-bold text-[#1C1C1C] transition hover:bg-white dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9]"
            >
              Retailer
            </Link>
          )}

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={
              mounted && theme === 'dark'
                ? 'Switch to light mode'
                : 'Switch to dark mode'
            }
            title={
              mounted && theme === 'dark'
                ? 'Light Mode'
                : 'Late-Night Dark Mode'
            }
            className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-black/15 bg-white/85 text-sm transition hover:bg-white dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F59E0B]"
          >
            {mounted ? (theme === 'dark' ? '☀️' : '🌙') : '◐'}
          </button>
        </div>
      </div>
    </header>
  );
}
