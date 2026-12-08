import React, { useEffect, useState } from "react";
import { RefreshCw } from "./AdminIcons";
import CircularLoader from "./CircularLoader";
import type { LiveRefreshState } from "../lib/useLiveRefresh";

/**
 * Small live-data indicator for dashboards.
 * Shows a pulsing dot, the 2s sync status, and how long ago data synced.
 * Clicking toggles the user pause; the refresh icon forces an immediate poll.
 */
export default function LiveBadge({
  live,
  compact = false,
}: {
  live: LiveRefreshState;
  compact?: boolean;
}) {
  const { lastUpdated, isRefreshing, error, paused, userPaused, toggleUserPause, refreshNow } = live;
  const [, tick] = useState(0);

  // Keep "x s ago" honest even when a poll returned identical data.
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, []);

  const secondsAgo = lastUpdated ? Math.max(0, Math.round((Date.now() - lastUpdated) / 1000)) : null;
  const tone = error
    ? "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900"
    : paused
      ? "bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700"
      : "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-900";

  const label = error
    ? "Reconnecting"
    : userPaused
      ? "Paused"
      : secondsAgo === null
        ? "Live · 2s"
        : secondsAgo <= 2
          ? "Live · 2s"
          : `Live · ${secondsAgo}s`;

  return (
    <span className="inline-flex items-center gap-1 shrink-0">
      <button
        type="button"
        onClick={toggleUserPause}
        title={
          userPaused
            ? "Resume 2-second live sync"
            : error
              ? `Live sync error: ${error}. Click to pause.`
              : `Synced every 2s · updated ${secondsAgo ?? 0}s ago. Click to pause.`
        }
        aria-label={userPaused ? "Resume live sync" : "Pause live sync"}
        className={`inline-flex items-center gap-1.5 rounded-full border font-bold uppercase tracking-wider whitespace-nowrap cursor-pointer active:scale-95 transition-all ${
          compact ? "px-2 py-0.5 text-[9px] sm:text-[10px]" : "px-2.5 py-1 text-[10px]"
        } ${tone}`}
      >
        <span className="relative flex h-1.5 w-1.5 shrink-0">
          {!paused && !error && (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
          )}
          <span
            className={`relative inline-flex h-1.5 w-1.5 rounded-full ${
              error ? "bg-amber-500" : paused ? "bg-slate-400" : "bg-emerald-500"
            }`}
          />
        </span>
        <span>{label}</span>
      </button>
      <button
        type="button"
        onClick={refreshNow}
        disabled={isRefreshing}
        title="Sync now"
        aria-label="Sync data now"
        className="p-1.5 rounded-full text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-slate-100 dark:hover:bg-slate-800 active:scale-95 transition-all cursor-pointer inline-flex items-center justify-center"
      >
        {isRefreshing ? (
          <CircularLoader inline size="xs" tone="emerald" />
        ) : (
          <RefreshCw className="w-3.5 h-3.5" />
        )}
      </button>
    </span>
  );
}
