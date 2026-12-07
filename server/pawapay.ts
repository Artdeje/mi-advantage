// ============================================================
// PawaPay Merchant API v2 client (mobile-money payouts).
//   Docs: https://docs.pawapay.io/v2/docs/payouts
//
// Env:
//   PAWAPAY_API_TOKEN  API token from the PawaPay dashboard (sandbox OR live).
//   PAWAPAY_ENV        "sandbox" (default) | "live". Selects the base URL.
//   PAWAPAY_BASE_URL   Optional explicit override (used by automated tests).
//
// The token is never logged or sent to the browser.
// ============================================================
import { randomUUID } from "crypto";

export type PawapayEnv = "sandbox" | "live";

export interface PawapayConfig {
  configured: boolean;
  env: PawapayEnv;
  baseUrl: string;
}

const SANDBOX_URL = "https://api.sandbox.pawapay.io";
const LIVE_URL = "https://api.pawapay.io";

export function getPawapayConfig(): PawapayConfig {
  const token = (process.env.PAWAPAY_API_TOKEN || "").trim();
  const envRaw = (process.env.PAWAPAY_ENV || "sandbox").trim().toLowerCase();
  const env: PawapayEnv = envRaw === "live" || envRaw === "production" ? "live" : "sandbox";
  const override = (process.env.PAWAPAY_BASE_URL || "").trim().replace(/\/+$/, "");
  return {
    configured: Boolean(token),
    env,
    baseUrl: override || (env === "live" ? LIVE_URL : SANDBOX_URL),
  };
}

export class PawapayError extends Error {
  status: number;
  body: any;
  constructor(message: string, status: number, body?: any) {
    super(message);
    this.name = "PawapayError";
    this.status = status;
    this.body = body;
  }
}

async function pawapayFetch<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const cfg = getPawapayConfig();
  const token = (process.env.PAWAPAY_API_TOKEN || "").trim();
  if (!token) throw new PawapayError("PawaPay is not configured (PAWAPAY_API_TOKEN is missing).", 0);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25_000);
  try {
    const res = await fetch(`${cfg.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
    // PawaPay returns structured JSON (with its own status field) on 4xx too; callers interpret it.
    if (res.status === 401 || res.status === 403) {
      throw new PawapayError("PawaPay rejected the API token (unauthorised). Check PAWAPAY_API_TOKEN and PAWAPAY_ENV.", res.status, json);
    }
    if (res.status === 429) {
      throw new PawapayError("PawaPay rate limit reached. Try again shortly.", res.status, json);
    }
    const result: any = Array.isArray(json) ? json : json ?? {};
    if (!Array.isArray(result)) result.__httpStatus = res.status;
    return result as T;
  } catch (e: any) {
    if (e instanceof PawapayError) throw e;
    if (e?.name === "AbortError") throw new PawapayError("PawaPay did not respond in time.", 0);
    throw new PawapayError(`Could not reach PawaPay: ${e?.message || e}`, 0);
  } finally {
    clearTimeout(timer);
  }
}

export function newPayoutUuid(): string {
  return randomUUID();
}

export interface PredictResult {
  country: string;
  provider: string;
  phoneNumber: string;
}

/** Validates + normalises an MSISDN and predicts the mobile-money provider. */
export async function predictProvider(phone: string): Promise<PredictResult> {
  const out: any = await pawapayFetch("POST", "/v2/predict-provider", { phoneNumber: phone });
  if (out?.__httpStatus >= 400 || !out?.provider || !out?.phoneNumber) {
    throw new PawapayError(
      out?.failureReason?.failureMessage || "That phone number is not a valid mobile-money number.",
      out?.__httpStatus || 400,
      out,
    );
  }
  return { country: out.country, provider: out.provider, phoneNumber: out.phoneNumber };
}

export interface InitiateResult {
  /** ACCEPTED | REJECTED | DUPLICATE_IGNORED | UNKNOWN (network/5xx — must reconcile) */
  outcome: "ACCEPTED" | "REJECTED" | "DUPLICATE_IGNORED" | "UNKNOWN";
  failureCode?: string;
  failureMessage?: string;
}

export async function initiatePayout(p: {
  payoutId: string;
  amountRwf: number;
  phoneNumber: string;
  provider: string;
  message?: string;
}): Promise<InitiateResult> {
  const payload: Record<string, unknown> = {
    payoutId: p.payoutId,
    amount: String(Math.round(p.amountRwf)),
    currency: "RWF",
    recipient: {
      type: "MMO",
      accountDetails: { phoneNumber: p.phoneNumber, provider: p.provider },
    },
  };
  if (p.message) payload.customerMessage = p.message;

  let out: any;
  try {
    out = await pawapayFetch("POST", "/v2/payouts", payload);
  } catch (e: any) {
    // Auth/network/timeouts: we cannot be sure whether PawaPay received it.
    if (e instanceof PawapayError && (e.status === 401 || e.status === 403)) throw e;
    return { outcome: "UNKNOWN", failureMessage: e?.message };
  }
  const http = out?.__httpStatus || 0;
  const status = String(out?.status || "").toUpperCase();
  if (status === "ACCEPTED") return { outcome: "ACCEPTED" };
  if (status === "DUPLICATE_IGNORED") return { outcome: "DUPLICATE_IGNORED" };
  if (status === "REJECTED") {
    return {
      outcome: "REJECTED",
      failureCode: out?.failureReason?.failureCode,
      failureMessage: out?.failureReason?.failureMessage || out?.failureReason?.failureCode || "Rejected by PawaPay.",
    };
  }
  // HTTP 5xx / UNKNOWN_ERROR / unexpected shape: safe handling is to reconcile.
  if (http >= 500 || out?.failureReason?.failureCode === "UNKNOWN_ERROR") return { outcome: "UNKNOWN", failureMessage: "PawaPay returned an unexpected error." };
  if (http >= 400) {
    return {
      outcome: "REJECTED",
      failureCode: out?.failureReason?.failureCode,
      failureMessage: out?.failureReason?.failureMessage || `PawaPay rejected the request (HTTP ${http}).`,
    };
  }
  return { outcome: "UNKNOWN", failureMessage: "Unrecognised PawaPay response." };
}

export interface PayoutStatusResult {
  /** FOUND | NOT_FOUND | UNKNOWN (lookup failed — leave pending) */
  lookup: "FOUND" | "NOT_FOUND" | "UNKNOWN";
  /** COMPLETED | FAILED | PROCESSING | ENQUEUED | ACCEPTED | IN_RECONCILIATION ... */
  status?: string;
  providerTransactionId?: string;
  failureCode?: string;
  failureMessage?: string;
  amount?: string;
  currency?: string;
}

export async function checkPayoutStatus(payoutId: string): Promise<PayoutStatusResult> {
  let out: any;
  try {
    out = await pawapayFetch("GET", `/v2/payouts/${encodeURIComponent(payoutId)}`);
  } catch {
    return { lookup: "UNKNOWN" };
  }
  const lookup = String(out?.status || "").toUpperCase();
  if (lookup === "NOT_FOUND") return { lookup: "NOT_FOUND" };
  if (lookup === "FOUND" && out?.data) {
    const d = out.data;
    return {
      lookup: "FOUND",
      status: String(d.status || "").toUpperCase(),
      providerTransactionId: d.providerTransactionId,
      failureCode: d.failureReason?.failureCode,
      failureMessage: d.failureReason?.failureMessage,
      amount: d.amount,
      currency: d.currency,
    };
  }
  return { lookup: "UNKNOWN" };
}

export interface WalletBalance {
  country: string;
  currency: string;
  balance: string;
}

/** Best-effort: returns [] when the token lacks permission or the call fails. */
export async function getWalletBalances(): Promise<WalletBalance[]> {
  try {
    const out: any = await pawapayFetch("GET", "/v2/wallet-balances");
    const list = Array.isArray(out?.balances) ? out.balances : [];
    return list.map((b: any) => ({ country: b.country, currency: b.currency, balance: b.balance }));
  } catch {
    return [];
  }
}

export interface PayoutProvider {
  provider: string;
  displayName: string;
  status: string;
}

/** Providers configured for Rwanda payouts + their live availability. */
export async function getRwandaPayoutProviders(): Promise<PayoutProvider[]> {
  const conf: any = await pawapayFetch("GET", "/v2/active-conf?country=RWA&operationType=PAYOUT");
  const country = (conf?.countries || []).find((c: any) => c.country === "RWA");
  const providers: any[] = country?.providers || [];
  let availability: Record<string, string> = {};
  try {
    const av: any = await pawapayFetch("GET", "/v2/availability?country=RWA&operationType=PAYOUT");
    const arr = Array.isArray(av) ? av : [];
    const c = arr.find((x: any) => x.country === "RWA");
    for (const p of c?.providers || []) availability[p.provider] = p?.operationTypes?.PAYOUT || "OPERATIONAL";
  } catch { availability = {}; }
  return providers.map((p) => ({
    provider: p.provider,
    displayName: p.displayName || p.provider,
    status: availability[p.provider] || "OPERATIONAL",
  }));
}
