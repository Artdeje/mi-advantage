import React, { useState } from "react";
import { WifiOff, Wifi, RefreshCw } from "lucide-react";
import { setNetworkModePreference, useNetworkProfile } from "../lib/networkProfile";

/**
 * Slim network status indicator:
 * - Always visible at the top when completely offline so mobile users see why requests wait and can retry.
 * - When Edge / 2G / Save-Data is detected (or toggled), surfaces a compact dismissible chip with Data Saver toggle.
 */
export default function NetworkStatusBanner() {
  const net = useNetworkProfile();
  const [dismissedSlow, setDismissedSlow] = useState(false);

  if (net.tier === "offline") {
    return (
      <div
        id="network-status-banner"
        role="status"
        className="w-full bg-amber-600 text-white px-3 py-1.5 text-xs font-bold flex items-center justify-center gap-3 z-50"
      >
        <span className="inline-flex items-center gap-1.5">
          <WifiOff className="w-3.5 h-3.5 shrink-0" />
          <span>Offline Mode</span>
        </span>
        <button
          type="button"
          onClick={() => window.location.reload()}
          className="px-2.5 py-0.5 rounded-md bg-white/20 hover:bg-white/30 text-[11px] font-bold uppercase tracking-wider inline-flex items-center gap-1 cursor-pointer"
        >
          <RefreshCw className="w-3 h-3" />
          <span>Retry</span>
        </button>
      </div>
    );
  }

  if (net.lowDataMode && !dismissedSlow) {
    return (
      <div
        id="network-status-banner"
        role="status"
        className="w-full bg-slate-900 text-slate-100 border-b border-slate-800 px-3 py-1 text-[11px] font-semibold flex flex-wrap items-center justify-between gap-2 z-40"
      >
        <span className="inline-flex items-center gap-1.5 text-amber-300">
          <Wifi className="w-3.5 h-3.5 shrink-0" />
          <span>{net.label === "Data Saver" ? "Edge / 2G Data Saver" : net.label}</span>
          {net.label !== "Data Saver" && <span className="text-slate-400">• Data Saver</span>}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() =>
              setNetworkModePreference(net.modePreference === "low-data" ? "auto" : "low-data")
            }
            className="px-2 py-0.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-bold uppercase tracking-wider cursor-pointer"
          >
            {net.modePreference === "low-data" ? "Auto Network" : "Lock Data Saver"}
          </button>
          <button
            type="button"
            onClick={() => setDismissedSlow(true)}
            aria-label="Dismiss network indicator"
            className="px-1.5 py-0.5 text-slate-400 hover:text-white text-[10px] font-bold cursor-pointer"
          >
            ✕
          </button>
        </div>
      </div>
    );
  }

  return null;
}
