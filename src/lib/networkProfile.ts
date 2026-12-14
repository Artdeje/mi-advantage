import { useEffect, useState } from "react";
import { safeGetItem, safeSetItem } from "./safeStorage";

export type NetworkTier = "offline" | "edge-2g" | "3g" | "4g-lte";
export type NetworkModePreference = "auto" | "low-data";

export interface NetworkSnapshot {
  tier: NetworkTier;
  label: string;
  online: boolean;
  effectiveType: string;
  saveData: boolean;
  downlinkMbps: number | null;
  rttMs: number | null;
  observedRttMs: number | null;
  modePreference: NetworkModePreference;
  lowDataMode: boolean;
  getTimeoutMs: number;
  authTimeoutMs: number;
  writeTimeoutMs: number;
  getRetries: number;
  pollIntervalMs: (baseMs: number) => number;
}

interface NavigatorConnectionLike {
  effectiveType?: string;
  downlink?: number;
  rtt?: number;
  saveData?: boolean;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

const PREF_KEY = "mi_network_mode";
const listeners = new Set<() => void>();

let observedRttEma: number | null = null;
let failureStreak = 0;
let initialized = false;

function readConnection(): NavigatorConnectionLike | null {
  if (typeof navigator === "undefined") return null;
  const nav = navigator as any;
  return nav.connection || nav.mozConnection || nav.webkitConnection || null;
}

let urlOverrideApplied = false;
export function getNetworkModePreference(): NetworkModePreference {
  if (!urlOverrideApplied && typeof window !== "undefined") {
    urlOverrideApplied = true;
    try {
      const param = new URLSearchParams(window.location.search).get("network");
      if (param === "low-data" || param === "auto") {
        safeSetItem(PREF_KEY, param);
        return param;
      }
    } catch {
      /* ignore invalid URL */
    }
  }
  return safeGetItem(PREF_KEY) === "low-data" ? "low-data" : "auto";
}

export function setNetworkModePreference(mode: NetworkModePreference): void {
  safeSetItem(PREF_KEY, mode);
  emitChange();
}

function classifyTier(
  online: boolean,
  effectiveType: string,
  saveData: boolean,
  downlinkMbps: number | null,
  rttMs: number | null,
  pref: NetworkModePreference,
): NetworkTier {
  if (!online) return "offline";
  if (pref === "low-data" || saveData) return "edge-2g";
  const eff = effectiveType.toLowerCase();
  if (eff === "slow-2g" || eff === "2g") return "edge-2g";
  if (eff === "3g") return "3g";

  // Fallback for iOS Safari / Firefox / browsers without NetworkInformation API,
  // or when carrier reports 4G while actual cellular throughput is Edge/2G/3G.
  const effectiveRtt = observedRttEma ?? rttMs;
  if (failureStreak >= 2) return "edge-2g";
  if (downlinkMbps !== null && downlinkMbps > 0 && downlinkMbps <= 0.25) return "edge-2g";
  if (effectiveRtt !== null && effectiveRtt >= 2000) return "edge-2g";
  if (downlinkMbps !== null && downlinkMbps > 0 && downlinkMbps < 1.4) return "3g";
  if (effectiveRtt !== null && effectiveRtt >= 750) return "3g";

  return "4g-lte";
}

function buildSnapshot(): NetworkSnapshot {
  const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
  const conn = readConnection();
  const effectiveType = String(conn?.effectiveType || "");
  const saveData = Boolean(conn?.saveData);
  const downlinkMbps = typeof conn?.downlink === "number" && Number.isFinite(conn.downlink) ? conn.downlink : null;
  const rttMs = typeof conn?.rtt === "number" && Number.isFinite(conn.rtt) ? conn.rtt : null;
  const modePreference = getNetworkModePreference();

  const tier = classifyTier(online, effectiveType, saveData, downlinkMbps, rttMs, modePreference);
  const lowDataMode = tier === "edge-2g" || tier === "offline" || modePreference === "low-data";

  const label =
    tier === "offline"
      ? "Offline"
      : tier === "edge-2g"
        ? effectiveType === "slow-2g"
          ? "Slow 2G"
          : modePreference === "low-data" && effectiveType !== "2g"
            ? "Data Saver"
            : "Edge / 2G"
        : tier === "3g"
          ? "3G"
          : "4G / LTE";

  const getTimeoutMs = tier === "edge-2g" || tier === "offline" ? 45_000 : tier === "3g" ? 30_000 : 20_000;
  const authTimeoutMs = tier === "edge-2g" || tier === "offline" ? 45_000 : tier === "3g" ? 35_000 : 30_000;
  const writeTimeoutMs = tier === "edge-2g" || tier === "offline" ? 60_000 : tier === "3g" ? 40_000 : 30_000;
  const getRetries = tier === "edge-2g" ? 3 : tier === "3g" ? 2 : 1;

  const pollIntervalMs = (baseMs: number): number => {
    if (tier === "edge-2g" || modePreference === "low-data") {
      return Math.max(15_000, Math.round(baseMs * 7.5));
    }
    if (tier === "3g") {
      return Math.max(6_000, Math.round(baseMs * 3));
    }
    return baseMs;
  };

  return {
    tier,
    label,
    online,
    effectiveType,
    saveData,
    downlinkMbps,
    rttMs,
    observedRttMs: observedRttEma !== null ? Math.round(observedRttEma) : null,
    modePreference,
    lowDataMode,
    getTimeoutMs,
    authTimeoutMs,
    writeTimeoutMs,
    getRetries,
    pollIntervalMs,
  };
}

let currentSnapshot: NetworkSnapshot = buildSnapshot();

function emitChange() {
  currentSnapshot = buildSnapshot();
  for (const cb of listeners) {
    try {
      cb();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

function ensureListeners() {
  if (initialized || typeof window === "undefined") return;
  initialized = true;
  window.addEventListener("online", () => {
    failureStreak = 0;
    emitChange();
  });
  window.addEventListener("offline", emitChange);
  const conn = readConnection();
  conn?.addEventListener?.("change", emitChange);
}

export function getNetworkSnapshot(): NetworkSnapshot {
  ensureListeners();
  return currentSnapshot;
}

export function reportNetworkSample(rttMs: number, ok: boolean): void {
  ensureListeners();
  const prevTier = currentSnapshot.tier;
  if (ok) {
    failureStreak = 0;
    if (Number.isFinite(rttMs) && rttMs > 0) {
      observedRttEma =
        observedRttEma === null ? rttMs : Math.round(observedRttEma * 0.65 + rttMs * 0.35);
    }
  } else {
    failureStreak = Math.min(failureStreak + 1, 5);
  }
  const next = buildSnapshot();
  if (next.tier !== prevTier || ok !== (failureStreak === 0)) {
    currentSnapshot = next;
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
  } else {
    currentSnapshot = next;
  }
}

export function subscribeNetwork(cb: () => void): () => void {
  ensureListeners();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useNetworkProfile(): NetworkSnapshot {
  const [snap, setSnap] = useState<NetworkSnapshot>(() => getNetworkSnapshot());
  useEffect(() => {
    setSnap(getNetworkSnapshot());
    return subscribeNetwork(() => setSnap(getNetworkSnapshot()));
  }, []);
  return snap;
}
