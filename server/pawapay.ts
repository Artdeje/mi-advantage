// ============================================================
// PawaPay Merchant API v2 client (mobile-money payouts).
//   Docs: https://docs.pawapay.io/v2/docs/payouts
//
// Configuration resolution order:
//   1. Admin Dashboard -> Settings -> Payment API (stored encrypted
//      with AES-256-GCM in server-only `payment_settings` table).
//   2. Fallback environment variables:
//        PAWAPAY_API_TOKEN  API token (sandbox OR live).
//        PAWAPAY_ENV        "sandbox" (default) | "live".
//   Optional server-only override (for automated tests):
//        PAWAPAY_BASE_URL
//
// Raw API tokens are NEVER logged or sent back to the browser.
// ============================================================
import { randomUUID } from "crypto";
import { poolQuery } from "./db";
import { decryptSecret, encryptSecret, hasExplicitEncryptionKey, maskSecret } from "./security";

export type PawapayEnv = "sandbox" | "live";

export interface PawapayConfig {
  configured: boolean;
  enabled: boolean;
  env: PawapayEnv;
  baseUrl: string;
  source: "database" | "env" | "none";
  hasSavedToken: boolean;
  hasEnvToken: boolean;
  tokenHint: string;
  customerMessage: string;
  updatedBy: string;
  updatedAt: string | null;
  decryptError: boolean;
  encryptionKeyConfigured: boolean;
}

const SANDBOX_URL = "https://api.sandbox.pawapay.io";
const LIVE_URL = "https://api.pawapay.io";
export const DEFAULT_CUSTOMER_MESSAGE = "Mi Advantage Referral";
const CACHE_TTL_MS = 30_000;

interface CachedRuntime {
  expiresAt: number;
  config: PawapayConfig;
  token: string;
}

let cachedRuntime: CachedRuntime | null = null;
let tableReadyPromise: Promise<void> | null = null;

export function normalizePawapayEnv(raw: unknown): PawapayEnv {
  const s = String(raw || "").trim().toLowerCase();
  return s === "live" || s === "production" ? "live" : "sandbox";
}

export function cleanApiTokenInput(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .trim();
}

export function validateApiTokenInput(token: string): string | null {
  if (token.length < 8) return "API token looks too short (minimum 8 characters).";
  if (token.length > 8192) return "API token is too long (maximum 8192 characters).";
  if (/[\s\r\n\x00-\x1f]/.test(token)) return "API token must not contain spaces or line breaks.";
  return null;
}

export function validateCustomerMessage(raw: unknown): { value: string; error?: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { value: DEFAULT_CUSTOMER_MESSAGE };
  if (trimmed.length < 4 || trimmed.length > 22) {
    return { value: trimmed, error: "Payout statement message must be 4 to 22 characters." };
  }
  if (!/^[A-Za-z0-9 ]+$/.test(trimmed)) {
    return { value: trimmed, error: "Payout statement message may only use letters, numbers, and spaces." };
  }
  return { value: trimmed };
}

export function invalidatePawapayCache() {
  cachedRuntime = null;
}

export function ensurePaymentSettingsTable(): Promise<void> {
  if (!tableReadyPromise) {
    tableReadyPromise = (async () => {
      await poolQuery(`
        CREATE TABLE IF NOT EXISTS payment_settings (
          id VARCHAR(50) PRIMARY KEY,
          provider VARCHAR(50) NOT NULL DEFAULT 'pawapay',
          env VARCHAR(20) NOT NULL DEFAULT 'sandbox',
          api_token_enc TEXT NULL,
          token_hint VARCHAR(32) NOT NULL DEFAULT '',
          enabled TINYINT(1) NOT NULL DEFAULT 1,
          customer_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Referral',
          updated_by VARCHAR(255) NOT NULL DEFAULT '',
          updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
        ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
      `);
    })().catch((e) => {
      tableReadyPromise = null;
      throw e;
    });
  }
  return tableReadyPromise;
}

function resolveBaseUrl(env: PawapayEnv): string {
  // Base URL override is strictly server-side env (never accepted from dashboard input to prevent SSRF).
  const override = (process.env.PAWAPAY_BASE_URL || "").trim().replace(/\/+$/, "");
  return override || (env === "live" ? LIVE_URL : SANDBOX_URL);
}

/** Synchronous snapshot of env-only fallback (prefer `loadPawapayConfig()` for DB + env). */
export function getPawapayConfig(): { configured: boolean; env: PawapayEnv; baseUrl: string } {
  if (cachedRuntime && cachedRuntime.expiresAt > Date.now()) {
    return {
      configured: cachedRuntime.config.configured,
      env: cachedRuntime.config.env,
      baseUrl: cachedRuntime.config.baseUrl,
    };
  }
  const token = cleanApiTokenInput(process.env.PAWAPAY_API_TOKEN || "");
  const env = normalizePawapayEnv(process.env.PAWAPAY_ENV);
  return { configured: Boolean(token), env, baseUrl: resolveBaseUrl(env) };
}

async function resolveRuntime(opts?: {
  skipCache?: boolean;
  overrideToken?: string;
  overrideEnv?: PawapayEnv;
}): Promise<{ config: PawapayConfig; token: string }> {
  const now = Date.now();
  const hasOverride = opts?.overrideToken !== undefined || opts?.overrideEnv !== undefined;

  if (!hasOverride && !opts?.skipCache && cachedRuntime && cachedRuntime.expiresAt > now) {
    return { config: cachedRuntime.config, token: cachedRuntime.token };
  }

  const envToken = cleanApiTokenInput(process.env.PAWAPAY_API_TOKEN || "");
  const envMode = normalizePawapayEnv(process.env.PAWAPAY_ENV);

  let row: Record<string, any> | null = null;
  try {
    await ensurePaymentSettingsTable();
    const [rows]: any = await poolQuery(
      "SELECT env, api_token_enc, token_hint, enabled, customer_message, updated_by, updated_at FROM payment_settings WHERE id = 'pawapay' LIMIT 1",
    );
    row = rows?.[0] || null;
  } catch (e: any) {
    // If DB temporarily fails, fall back cleanly to env vars instead of crashing non-settings reads.
    if (opts?.skipCache) throw e;
    row = null;
  }

  let enabled = true;
  let env: PawapayEnv = envMode;
  let token = envToken;
  let source: "database" | "env" | "none" = envToken ? "env" : "none";
  let hasSavedToken = false;
  let tokenHint = envToken ? maskSecret(envToken) : "";
  let customerMessage = DEFAULT_CUSTOMER_MESSAGE;
  let updatedBy = "";
  let updatedAt: string | null = null;
  let decryptError = false;

  if (row) {
    enabled = Number(row.enabled) !== 0;
    env = normalizePawapayEnv(row.env || envMode);
    customerMessage = validateCustomerMessage(row.customer_message).value;
    updatedBy = String(row.updated_by || "");
    updatedAt = row.updated_at ? new Date(row.updated_at).toISOString() : null;
    const rawEnc = String(row.api_token_enc || "").trim();
    hasSavedToken = Boolean(rawEnc);
    if (hasSavedToken) {
      const dec = decryptSecret(rawEnc);
      if (dec === null) {
        decryptError = true;
        token = "";
        source = "database";
        tokenHint = String(row.token_hint || "••••");
      } else {
        token = dec;
        source = "database";
        tokenHint = String(row.token_hint || maskSecret(dec));
      }
    } else if (envToken) {
      token = envToken;
      source = "env";
      tokenHint = maskSecret(envToken);
    } else {
      token = "";
      source = "none";
      tokenHint = "";
    }
  }

  const baseConfig: PawapayConfig = {
    configured: enabled && Boolean(token),
    enabled,
    env,
    baseUrl: resolveBaseUrl(env),
    source,
    hasSavedToken,
    hasEnvToken: Boolean(envToken),
    tokenHint,
    customerMessage,
    updatedBy,
    updatedAt,
    decryptError,
    encryptionKeyConfigured: hasExplicitEncryptionKey(),
  };

  if (!hasOverride) {
    cachedRuntime = { expiresAt: now + CACHE_TTL_MS, config: baseConfig, token };
    return { config: baseConfig, token };
  }

  const testEnv = opts?.overrideEnv ?? baseConfig.env;
  const testToken = opts?.overrideToken !== undefined ? opts.overrideToken : token;
  return {
    config: {
      ...baseConfig,
      env: testEnv,
      baseUrl: resolveBaseUrl(testEnv),
      configured: Boolean(testToken),
    },
    token: testToken,
  };
}

export async function loadPawapayConfig(skipCache = false): Promise<PawapayConfig> {
  const { config } = await resolveRuntime({ skipCache });
  return config;
}

export async function savePawapaySettings(input: {
  env: PawapayEnv;
  enabled: boolean;
  apiToken?: string;
  customerMessage?: string;
  updatedBy: string;
}): Promise<{ config: PawapayConfig; tokenUpdated: boolean }> {
  await ensurePaymentSettingsTable();
  const env = normalizePawapayEnv(input.env);
  const enabledFlag = input.enabled ? 1 : 0;
  const msgCheck = validateCustomerMessage(input.customerMessage);
  if (msgCheck.error) throw new PawapayError(msgCheck.error, 400);

  const [existingRows]: any = await poolQuery(
    "SELECT api_token_enc, token_hint FROM payment_settings WHERE id = 'pawapay' LIMIT 1",
  );
  const existing = existingRows?.[0] || null;

  let apiTokenEnc: string | null = existing?.api_token_enc ?? null;
  let tokenHint: string = String(existing?.token_hint || "");
  let tokenUpdated = false;

  if (input.apiToken !== undefined && input.apiToken.trim() !== "") {
    const cleaned = cleanApiTokenInput(input.apiToken);
    const err = validateApiTokenInput(cleaned);
    if (err) throw new PawapayError(err, 400);
    apiTokenEnc = encryptSecret(cleaned);
    tokenHint = maskSecret(cleaned);
    tokenUpdated = true;
  }

  await poolQuery(
    `INSERT INTO payment_settings (id, provider, env, api_token_enc, token_hint, enabled, customer_message, updated_by, updated_at)
     VALUES ('pawapay', 'pawapay', ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE
       env = VALUES(env),
       api_token_enc = VALUES(api_token_enc),
       token_hint = VALUES(token_hint),
       enabled = VALUES(enabled),
       customer_message = VALUES(customer_message),
       updated_by = VALUES(updated_by),
       updated_at = CURRENT_TIMESTAMP(3)`,
    [env, apiTokenEnc, tokenHint, enabledFlag, msgCheck.value, input.updatedBy.slice(0, 255)],
  );

  invalidatePawapayCache();
  const config = await loadPawapayConfig(true);
  return { config, tokenUpdated };
}

export async function clearPawapayToken(updatedBy: string): Promise<PawapayConfig> {
  await ensurePaymentSettingsTable();
  await poolQuery(
    `UPDATE payment_settings
       SET api_token_enc = NULL, token_hint = '', updated_by = ?, updated_at = CURRENT_TIMESTAMP(3)
     WHERE id = 'pawapay'`,
    [updatedBy.slice(0, 255)],
  );
  invalidatePawapayCache();
  return loadPawapayConfig(true);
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

async function pawapayFetch<T = any>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  authOverride?: { overrideToken?: string; overrideEnv?: PawapayEnv; allowPaused?: boolean },
): Promise<T> {
  const { config: cfg, token } = await resolveRuntime(
    authOverride?.overrideToken !== undefined || authOverride?.overrideEnv !== undefined
      ? { overrideToken: authOverride.overrideToken, overrideEnv: authOverride.overrideEnv }
      : undefined,
  );
  if (!token) {
    throw new PawapayError(
      cfg.decryptError
        ? "Saved PawaPay token could not be decrypted (encryption key changed). Re-enter it under Settings → Payment API."
        : "PawaPay is not configured. Add your API token under Settings → Payment API.",
      0,
    );
  }
  const hasExplicitAuth = authOverride?.overrideToken !== undefined || authOverride?.overrideEnv !== undefined;
  if (!hasExplicitAuth && !authOverride?.allowPaused && !cfg.enabled) {
    throw new PawapayError("PawaPay payouts are currently paused under Settings → Payment API.", 0);
  }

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
      throw new PawapayError(
        `PawaPay rejected the API token for ${cfg.env.toUpperCase()} mode (HTTP ${res.status}). Check the token and Sandbox/Live selection under Settings → Payment API.`,
        res.status,
        json,
      );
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
  if (http >= 500 || out?.failureReason?.failureCode === "UNKNOWN_ERROR") {
    return { outcome: "UNKNOWN", failureMessage: "PawaPay returned an unexpected error." };
  }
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

export function hasActivePawapayToken(cfg: PawapayConfig): boolean {
  return (cfg.hasSavedToken && !cfg.decryptError) || (!cfg.hasSavedToken && cfg.hasEnvToken);
}

export async function checkPayoutStatus(payoutId: string): Promise<PayoutStatusResult> {
  let out: any;
  try {
    out = await pawapayFetch("GET", `/v2/payouts/${encodeURIComponent(payoutId)}`, undefined, { allowPaused: true });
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
export async function getWalletBalances(
  authOverride?: { overrideToken?: string; overrideEnv?: PawapayEnv; allowPaused?: boolean },
): Promise<WalletBalance[]> {
  try {
    const out: any = await pawapayFetch("GET", "/v2/wallet-balances", undefined, authOverride);
    if (out?.__httpStatus >= 400) return [];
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

async function fetchActiveConfAndProviders(
  authOverride?: { overrideToken?: string; overrideEnv?: PawapayEnv; allowPaused?: boolean },
): Promise<{ companyName?: string; providers: PayoutProvider[] }> {
  const conf: any = await pawapayFetch(
    "GET",
    "/v2/active-conf?country=RWA&operationType=PAYOUT",
    undefined,
    authOverride,
  );
  if (conf?.__httpStatus >= 400) {
    throw new PawapayError(
      conf?.failureReason?.failureMessage || `PawaPay returned HTTP ${conf.__httpStatus} while checking configuration.`,
      conf.__httpStatus,
      conf,
    );
  }
  const country = (conf?.countries || []).find((c: any) => c.country === "RWA");
  const providers: any[] = country?.providers || [];
  let availability: Record<string, string> = {};
  try {
    const av: any = await pawapayFetch(
      "GET",
      "/v2/availability?country=RWA&operationType=PAYOUT",
      undefined,
      authOverride,
    );
    const arr = Array.isArray(av) ? av : [];
    const c = arr.find((x: any) => x.country === "RWA");
    for (const p of c?.providers || []) availability[p.provider] = p?.operationTypes?.PAYOUT || "OPERATIONAL";
  } catch { availability = {}; }
  return {
    companyName: typeof conf?.companyName === "string" ? conf.companyName : undefined,
    providers: providers.map((p) => ({
      provider: p.provider,
      displayName: p.displayName || p.provider,
      status: availability[p.provider] || "OPERATIONAL",
    })),
  };
}

/** Providers configured for Rwanda payouts + their live availability. */
export async function getRwandaPayoutProviders(): Promise<PayoutProvider[]> {
  const { providers } = await fetchActiveConfAndProviders();
  return providers;
}

/** Tests either a supplied draft token/env (before saving) or the currently configured credentials. */
export async function testPawapayConnection(opts?: {
  apiToken?: string;
  env?: PawapayEnv;
}): Promise<{
  ok: boolean;
  env: PawapayEnv;
  baseUrl: string;
  companyName?: string;
  providers: PayoutProvider[];
  balances: WalletBalance[];
  error?: string;
}> {
  let overrideToken: string | undefined;
  if (opts?.apiToken !== undefined && opts.apiToken.trim() !== "") {
    const cleaned = cleanApiTokenInput(opts.apiToken);
    const err = validateApiTokenInput(cleaned);
    if (err) {
      const env = normalizePawapayEnv(opts.env);
      return { ok: false, env, baseUrl: resolveBaseUrl(env), providers: [], balances: [], error: err };
    }
    overrideToken = cleaned;
  }
  const overrideEnv = opts?.env ? normalizePawapayEnv(opts.env) : undefined;
  const authOverride = { overrideToken, overrideEnv, allowPaused: true };
  const runtime = await resolveRuntime({ overrideToken, overrideEnv });
  try {
    const [conf, balances] = await Promise.all([
      fetchActiveConfAndProviders(authOverride),
      getWalletBalances(authOverride),
    ]);
    return {
      ok: true,
      env: runtime.config.env,
      baseUrl: runtime.config.baseUrl,
      companyName: conf.companyName,
      providers: conf.providers,
      balances,
    };
  } catch (e: any) {
    return {
      ok: false,
      env: runtime.config.env,
      baseUrl: runtime.config.baseUrl,
      providers: [],
      balances: [],
      error: e instanceof PawapayError ? e.message : "Could not connect to PawaPay.",
    };
  }
}
