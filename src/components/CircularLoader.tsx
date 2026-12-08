import React from "react";

export type CircularLoaderSize = "xs" | "sm" | "md" | "lg" | "xl";
export type CircularLoaderTone = "emerald" | "amber" | "blue" | "white" | "slate";

const SIZE_MAP: Record<CircularLoaderSize, { px: number; stroke: number }> = {
  xs: { px: 14, stroke: 3.2 },
  sm: { px: 18, stroke: 3 },
  md: { px: 30, stroke: 3 },
  lg: { px: 46, stroke: 3.2 },
  xl: { px: 62, stroke: 3.2 },
};

const TONE_MAP: Record<CircularLoaderTone, { track: string; arc: string; text: string }> = {
  emerald: {
    track: "text-emerald-200/80 dark:text-emerald-900/70",
    arc: "text-emerald-600 dark:text-emerald-400",
    text: "text-slate-700 dark:text-slate-200",
  },
  amber: {
    track: "text-amber-200/90 dark:text-amber-900/70",
    arc: "text-amber-600 dark:text-amber-400",
    text: "text-amber-900 dark:text-amber-200",
  },
  blue: {
    track: "text-blue-200/80 dark:text-blue-900/70",
    arc: "text-blue-600 dark:text-blue-400",
    text: "text-slate-700 dark:text-slate-200",
  },
  white: {
    track: "text-white/30",
    arc: "text-white",
    text: "text-white",
  },
  slate: {
    track: "text-slate-200 dark:text-slate-700",
    arc: "text-slate-600 dark:text-slate-300",
    text: "text-slate-600 dark:text-slate-300",
  },
};

export interface CircularLoaderProps {
  /** Ring size preset. Defaults to "md". */
  size?: CircularLoaderSize;
  /** Color tone preset. Defaults to "emerald". */
  tone?: CircularLoaderTone;
  /** Primary waiting label displayed beside or below the ring. */
  label?: string;
  /** Secondary hint line displayed below `label` (vertical layout only). */
  sublabel?: string;
  /** Render as inline span + optional side label (ideal inside buttons). */
  inline?: boolean;
  /** Render centered in a full-viewport container. */
  fullScreen?: boolean;
  /** Render optional center icon or badge inside lg/xl rings. */
  center?: React.ReactNode;
  className?: string;
}

/**
 * Reusable fluid SVG circular progress/waiting spinner.
 * Uses a continuous dual-keyframe indeterminate arc over a soft circular track.
 */
export default function CircularLoader({
  size = "md",
  tone = "emerald",
  label,
  sublabel,
  inline = false,
  fullScreen = false,
  center,
  className = "",
}: CircularLoaderProps) {
  const { px, stroke } = SIZE_MAP[size];
  const palette = TONE_MAP[tone];
  const radius = 20 - stroke / 2;

  const ring = (
    <span
      className="relative inline-flex items-center justify-center shrink-0"
      style={{ width: px, height: px }}
      aria-hidden="true"
    >
      <svg
        width={px}
        height={px}
        viewBox="0 0 40 40"
        fill="none"
        className="mi-circular-svg"
      >
        <circle
          cx="20"
          cy="20"
          r={radius}
          stroke="currentColor"
          strokeWidth={stroke}
          className={palette.track}
        />
        <circle
          cx="20"
          cy="20"
          r={radius}
          stroke="currentColor"
          strokeWidth={stroke}
          strokeLinecap="round"
          className={`mi-circular-arc ${palette.arc}`}
        />
      </svg>
      {center && (
        <span className="absolute inset-0 flex items-center justify-center pointer-events-none">
          {center}
        </span>
      )}
    </span>
  );

  if (inline) {
    return (
      <span
        role="status"
        aria-live="polite"
        className={`inline-flex items-center gap-2 ${className}`}
      >
        {ring}
        {label ? <span>{label}</span> : <span className="sr-only">Loading…</span>}
      </span>
    );
  }

  const content = (
    <div
      role="status"
      aria-live="polite"
      className={`flex flex-col items-center justify-center text-center gap-3 ${className}`}
    >
      {ring}
      {label ? (
        <div className="space-y-0.5 max-w-xs">
          <p className={`text-sm font-bold tracking-tight ${palette.text}`}>{label}</p>
          {sublabel && (
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
              {sublabel}
            </p>
          )}
        </div>
      ) : (
        <span className="sr-only">Loading…</span>
      )}
    </div>
  );

  if (fullScreen) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6">
        <div className="rounded-3xl bg-white/90 dark:bg-slate-900/90 border border-slate-200/80 dark:border-slate-800 shadow-sm px-10 py-8">
          {content}
        </div>
      </div>
    );
  }

  return content;
}
