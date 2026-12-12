'use client';

import { useEffect, useRef, useState } from 'react';
import type { SpinWheelResult } from '@/lib/engine/types';
import { SPIN_WHEEL_SLICE_COUNT } from '@/lib/engine/constants';

interface SpinWheelModalProps {
  open: boolean;
  deviceId: string;
  streakCount: number;
  rewardTitle: string;
  rewardDescription: string;
  onClose: () => void;
  onSpinComplete: (result: SpinWheelResult) => Promise<void> | void;
}

interface WheelSliceSpec {
  label: string;
  isWin: boolean;
  fill: string;
  textFill: string;
}

const WHEEL_SLICES: WheelSliceSpec[] = [
  {
    label: 'Reward Won!',
    isWin: true,
    fill: '#0C831F',
    textFill: '#FFFFFF',
  },
  {
    label: 'No Reward',
    isWin: false,
    fill: '#F1F5F9',
    textFill: '#334155',
  },
  {
    label: 'Better Luck',
    isWin: false,
    fill: '#FDE68A',
    textFill: '#78350F',
  },
  {
    label: 'No Reward',
    isWin: false,
    fill: '#E2E8F0',
    textFill: '#334155',
  },
  {
    label: 'Better Luck',
    isWin: false,
    fill: '#FED7AA',
    textFill: '#7C2D12',
  },
  {
    label: 'No Reward',
    isWin: false,
    fill: '#F1F5F9',
    textFill: '#334155',
  },
  {
    label: 'Better Luck',
    isWin: false,
    fill: '#FEF08A',
    textFill: '#713F12',
  },
  {
    label: 'No Reward',
    isWin: false,
    fill: '#E2E8F0',
    textFill: '#334155',
  },
];

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function buildWedgePath(
  cx: number,
  cy: number,
  r: number,
  startDeg: number,
  endDeg: number
): string {
  const start = polarToCartesian(cx, cy, r, endDeg);
  const end = polarToCartesian(cx, cy, r, startDeg);
  const largeArc = endDeg - startDeg <= 180 ? '0' : '1';
  return [
    `M ${cx} ${cy}`,
    `L ${start.x.toFixed(3)} ${start.y.toFixed(3)}`,
    `A ${r} ${r} 0 ${largeArc} 0 ${end.x.toFixed(3)} ${end.y.toFixed(3)}`,
    'Z',
  ].join(' ');
}

export function SpinWheelModal({
  open,
  deviceId,
  streakCount,
  rewardTitle,
  rewardDescription,
  onClose,
  onSpinComplete,
}: SpinWheelModalProps) {
  const [phase, setPhase] = useState<'ready' | 'spinning' | 'result'>('ready');
  const [rotationDeg, setRotationDeg] = useState(0);
  const [spinError, setSpinError] = useState<string | null>(null);
  const [result, setResult] = useState<SpinWheelResult | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  if (!open) return null;

  const sliceAngle = 360 / SPIN_WHEEL_SLICE_COUNT;

  const handleClose = () => {
    if (phase === 'spinning') return;
    setPhase('ready');
    setRotationDeg(0);
    setSpinError(null);
    setResult(null);
    onClose();
  };

  const handleStartSpin = async () => {
    if (!deviceId || phase !== 'ready') return;
    setPhase('spinning');
    setSpinError(null);
    setResult(null);

    try {
      const res = await fetch('/api/streak/spin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: deviceId }),
      });
      const json = await res.json();
      if (!res.ok) {
        setPhase('ready');
        setSpinError(json.error ?? 'Could not complete spin.');
        return;
      }

      const spinRes = json as SpinWheelResult;
      const safeSlice = Math.max(
        0,
        Math.min(SPIN_WHEEL_SLICE_COUNT - 1, spinRes.slice_index)
      );
      const centerAngle = safeSlice * sliceAngle + sliceAngle / 2;
      const targetMod = (360 - centerAngle) % 360;
      const targetRotation = 6 * 360 + targetMod;

      setRotationDeg(targetRotation);

      timerRef.current = setTimeout(() => {
        setResult(spinRes);
        setPhase('result');
        void onSpinComplete(spinRes);
      }, 3650);
    } catch {
      setPhase('ready');
      setSpinError('Network error while spinning. Please try again.');
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="20-Order Streak Spin Wheel"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="w-full max-w-md rounded-3xl border border-[var(--hd-border)] bg-[var(--hd-surface)] p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-2">
          <div>
            <span className="inline-flex items-center rounded-full bg-[#F8CB46] px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-[#1C1C1C]">
              20-Order Streak Spin
            </span>
            <h2 className="mt-1.5 text-lg font-black">
              Spin for {rewardTitle}
            </h2>
            {rewardDescription && (
              <p className="mt-0.5 text-xs text-[var(--hd-text-secondary)]">
                {rewardDescription}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={phase === 'spinning'}
            onClick={handleClose}
            className="rounded-xl border border-[var(--hd-border)] px-2.5 py-1 text-xs font-bold text-[var(--hd-text-secondary)] disabled:opacity-40"
          >
            Close
          </button>
        </div>

        {/* Wheel Visual */}
        <div className="relative mx-auto mt-5 flex w-72 max-w-full flex-col items-center justify-center">
          {/* Top Pointer */}
          <div
            aria-hidden="true"
            className="z-20 -mb-2.5 h-0 w-0 border-x-[12px] border-t-[20px] border-x-transparent border-t-red-600 drop-shadow-md"
          />

          <div className="relative h-68 w-68 rounded-full border-4 border-[#1C1C1C] bg-[#1C1C1C] p-1 shadow-xl dark:border-[#06B6D4]">
            <svg
              viewBox="0 0 320 320"
              className="h-full w-full rounded-full"
              style={{
                transform: `rotate(${rotationDeg}deg)`,
                transition:
                  phase === 'spinning'
                    ? 'transform 3.6s cubic-bezier(0.12, 0.88, 0.2, 1)'
                    : 'none',
              }}
            >
              {WHEEL_SLICES.map((slice, idx) => {
                const startDeg = idx * sliceAngle;
                const endDeg = startDeg + sliceAngle;
                const midDeg = startDeg + sliceAngle / 2;
                const labelPos = polarToCartesian(160, 160, 102, midDeg);
                return (
                  <g key={`${slice.label}-${idx}`}>
                    <path
                      d={buildWedgePath(160, 160, 156, startDeg, endDeg)}
                      fill={slice.fill}
                      stroke="#1C1C1C"
                      strokeWidth="2"
                    />
                    <text
                      x={labelPos.x}
                      y={labelPos.y}
                      fill={slice.textFill}
                      fontSize={slice.isWin ? '12.5' : '10.5'}
                      fontWeight="900"
                      textAnchor="middle"
                      dominantBaseline="middle"
                      transform={`rotate(${midDeg - 90}, ${labelPos.x}, ${labelPos.y})`}
                    >
                      {slice.isWin ? '★ REWARD' : slice.label}
                    </text>
                  </g>
                );
              })}

              <circle
                cx="160"
                cy="160"
                r="28"
                fill="#1C1C1C"
                stroke="#F8CB46"
                strokeWidth="4"
              />
              <text
                x="160"
                y="160"
                fill="#F8CB46"
                fontSize="11"
                fontWeight="900"
                textAnchor="middle"
                dominantBaseline="middle"
              >
                SPIN
              </text>
            </svg>
          </div>
        </div>

        {spinError && (
          <p className="mt-4 rounded-xl border border-red-400/50 bg-[var(--hd-danger-soft)] p-2.5 text-center text-xs font-bold text-red-700 dark:text-red-300">
            {spinError}
          </p>
        )}

        {phase === 'result' && result ? (
          <div
            className={`mt-4 rounded-2xl border p-3.5 text-center ${
              result.outcome === 'win'
                ? 'border-emerald-500/60 bg-[var(--hd-success-soft)] text-emerald-900 dark:text-cyan-200'
                : 'border-amber-400/60 bg-[var(--hd-amber-soft)] text-amber-950 dark:text-amber-200'
            }`}
          >
            <p className="text-base font-black">
              {result.outcome === 'win'
                ? `Reward Won: ${result.reward_title}!`
                : 'No Reward — Better Luck Next Time!'}
            </p>
            <p className="mt-1 text-xs opacity-90">
              {result.outcome === 'win'
                ? 'Your win has been logged for Admin fulfillment. Your streak reset to 0/20.'
                : 'Your streak reset to 0/20. Complete 20 more orders for another spin!'}
            </p>
            <button
              type="button"
              onClick={handleClose}
              className="mt-3 w-full rounded-xl bg-[#0C831F] px-4 py-2.5 text-xs font-extrabold text-white dark:bg-[#06B6D4] dark:text-[#0B1120]"
            >
              Done
            </button>
          </div>
        ) : (
          <div className="mt-4 space-y-2">
            <button
              type="button"
              disabled={phase === 'spinning' || streakCount < 20}
              onClick={() => void handleStartSpin()}
              className="w-full rounded-2xl bg-[#0C831F] px-4 py-3 text-sm font-black text-white shadow-md transition active:scale-[0.99] disabled:opacity-50 dark:bg-[#06B6D4] dark:text-[#0B1120]"
            >
              {phase === 'spinning'
                ? 'Spinning the Wheel...'
                : streakCount >= 20
                  ? 'Spin Now!'
                  : `Need 20 Orders (${streakCount}/20)`}
            </button>
            <p className="text-center text-[11px] text-[var(--hd-text-secondary)]">
              Outcome is picked securely on the server. Spinning consumes your
              20-order streak.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
