// ============================================================
// PawaPay Merchant API v2 client (mobile-money deposits & payouts).
//   Docs:
//     - Deposits: https://docs.pawapay.io/v2/api-reference/deposits/initiate-deposit
//     - Payouts:  https://docs.pawapay.io/v2/docs/payouts
//     - Errors:   https://docs.pawapay.io/v2/docs/failure_codes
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
  /** True when automatic referral payouts are enabled AND a token is present. */
  enabled: boolean;
  /** True when instant card subscription deposits on /join are enabled AND a token is present. */
  depositsConfigured: boolean;
  depositsEnabled: boolean;
  subscriptionFeeRwf: number;
  depositMessage: string;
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
export const DEFAULT_DEPOSIT_MESSAGE = "Mi Advantage Card";
export const DEFAULT_SUBSCRIPTION_FEE_RWF = 1000;
export const MIN_SUBSCRIPTION_FEE_RWF = 5;
export const MAX_SUBSCRIPTION_FEE_RWF = 1_500_000;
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

export function validateCustomerMessage(
  raw: unknown,
  fallback = DEFAULT_CUSTOMER_MESSAGE,
  label = "Payout statement message",
): { value: string; error?: string } {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return { value: fallback };
  if (trimmed.length < 4 || trimmed.length > 22) {
    return { value: trimmed, error: `${label} must be 4 to 22 characters.` };
  }
  if (!/^[A-Za-z0-9 ]+$/.test(trimmed)) {
    return { value: trimmed, error: `${label} may only use letters, numbers, and spaces.` };
  }
  return { value: trimmed };
}

export function validateSubscriptionFee(raw: unknown): { value: number; error?: string } {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: DEFAULT_SUBSCRIPTION_FEE_RWF };
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < MIN_SUBSCRIPTION_FEE_RWF || n > MAX_SUBSCRIPTION_FEE_RWF) {
    return {
      value: DEFAULT_SUBSCRIPTION_FEE_RWF,
      error: `Card subscription fee must be a whole number between ${MIN_SUBSCRIPTION_FEE_RWF} and ${MAX_SUBSCRIPTION_FEE_RWF.toLocaleString()} RWF (note: Airtel Money minimum is 100 RWF).`,
    };
  }
  return { value: n };
}

/** Normalises a Rwandan number typed locally (078…, +250…, 250…) to digits with country code. */
export function normalizeRwandaMsisdn(raw: unknown): string {
  let d = String(raw ?? "").replace(/\D+/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("250")) return d;
  if (d.length === 10 && d.startsWith("0")) return "250" + d.slice(1);
  if (d.length === 9) return "250" + d;
  return d;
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
          deposits_enabled TINYINT(1) NOT NULL DEFAULT 1,
          subscription_fee_rwf INT NOT NULL DEFAULT 1000,
          deposit_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card',
          updated_by VARCHAR(255) NOT NULL DEFAULT '',
          updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
        ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
      `);
      const extraCols: [string, string][] = [
        ["deposits_enabled", "TINYINT(1) NOT NULL DEFAULT 1"],
        ["subscription_fee_rwf", "INT NOT NULL DEFAULT 1000"],
        ["deposit_message", "VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card'"],
      ];
      const [have]: any = await poolQuery(
        "SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'payment_settings'",
      );
      const existing = new Set((have || []).map((r: any) => String(r.c).toLowerCase()));
      for (const [col, def] of extraCols) {
        if (!existing.has(col)) {
          try { await poolQuery(`ALTER TABLE payment_settings ADD COLUMN \`${col}\` ${def}`); }
          catch (e: any) { if (e?.code !== "ER_DUP_FIELDNAME") throw e; }
        }
      }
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
      "SELECT env, api_token_enc, token_hint, enabled, customer_message, deposits_enabled, subscription_fee_rwf, deposit_message, updated_by, updated_at FROM payment_settings WHERE id = 'pawapay' LIMIT 1",
    );
    row = rows?.[0] || null;
  } catch (e: any) {
    if (opts?.skipCache) throw e;
    row = null;
  }

  let enabled = true;
  let depositsEnabled = true;
  let subscriptionFeeRwf = DEFAULT_SUBSCRIPTION_FEE_RWF;
  let depositMessage = DEFAULT_DEPOSIT_MESSAGE;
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
    depositsEnabled = row.deposits_enabled === undefined ? true : Number(row.deposits_enabled) !== 0;
    const fee = Number(row.subscription_fee_rwf);
    subscriptionFeeRwf =
      Number.isInteger(fee) && fee >= MIN_SUBSCRIPTION_FEE_RWF && fee <= MAX_SUBSCRIPTION_FEE_RWF
        ? fee
        : DEFAULT_SUBSCRIPTION_FEE_RWF;
    depositMessage = validateCustomerMessage(row.deposit_message, DEFAULT_DEPOSIT_MESSAGE, "Deposit statement message").value;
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
    depositsConfigured: depositsEnabled && Boolean(token),
    depositsEnabled,
    subscriptionFeeRwf,
    depositMessage,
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
      depositsConfigured: Boolean(testToken),
    },
    token: testToken,
  };
}

export async function loadPawapayConfig(skipCache = false): Promise<PawapayConfig> {
  const { config } = await resolveRuntime({ skipCache });
  return config;
}

export function hasActivePawapayToken(cfg: PawapayConfig): boolean {
  return (cfg.hasSavedToken && !cfg.decryptError) || (!cfg.hasSavedToken && cfg.hasEnvToken);
}

export async function savePawapaySettings(input: {
  env: PawapayEnv;
  enabled: boolean;
  depositsEnabled?: boolean;
  subscriptionFeeRwf?: number;
  depositMessage?: string;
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
    "SELECT api_token_enc, token_hint, deposits_enabled, subscription_fee_rwf, deposit_message FROM payment_settings WHERE id = 'pawapay' LIMIT 1",
  );
  const existing = existingRows?.[0] || null;

  const depositsEnabledFlag =
    input.depositsEnabled !== undefined
      ? input.depositsEnabled ? 1 : 0
      : existing ? (Number(existing.deposits_enabled) !== 0 ? 1 : 0) : 1;

  const feeRaw =
    input.subscriptionFeeRwf !== undefined
      ? input.subscriptionFeeRwf
      : existing?.subscription_fee_rwf ?? DEFAULT_SUBSCRIPTION_FEE_RWF;
  const feeCheck = validateSubscriptionFee(feeRaw);
  if (feeCheck.error) throw new PawapayError(feeCheck.error, 400);

  const depMsgRaw =
    input.depositMessage !== undefined
      ? input.depositMessage
      : existing?.deposit_message ?? DEFAULT_DEPOSIT_MESSAGE;
  const depMsgCheck = validateCustomerMessage(depMsgRaw, DEFAULT_DEPOSIT_MESSAGE, "Deposit statement message");
  if (depMsgCheck.error) throw new PawapayError(depMsgCheck.error, 400);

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
    `INSERT INTO payment_settings
       (id, provider, env, api_token_enc, token_hint, enabled, customer_message, deposits_enabled, subscription_fee_rwf, deposit_message, updated_by, updated_at)
     VALUES ('pawapay', 'pawapay', ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))
     ON DUPLICATE KEY UPDATE
       env = VALUES(env),
       api_token_enc = VALUES(api_token_enc),
       token_hint = VALUES(token_hint),
       enabled = VALUES(enabled),
       customer_message = VALUES(customer_message),
       deposits_enabled = VALUES(deposits_enabled),
       subscription_fee_rwf = VALUES(subscription_fee_rwf),
       deposit_message = VALUES(deposit_message),
       updated_by = VALUES(updated_by),
       updated_at = CURRENT_TIMESTAMP(3)`,
    [
      env,
      apiTokenEnc,
      tokenHint,
      enabledFlag,
      msgCheck.value,
      depositsEnabledFlag,
      feeCheck.value,
      depMsgCheck.value,
      input.updatedBy.slice(0, 255),
    ],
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
  failureCode?: string;
  body: any;
  constructor(message: string, status: number, body?: any, failureCode?: string) {
    super(message);
    this.name = "PawapayError";
    this.status = status;
    this.body = body;
    this.failureCode = failureCode;
  }
}

/** Formats PawaPay HTTP 401/403 responses using PawaPay's actual failureCode & failureMessage. */
function formatAuthOrPermissionError(httpStatus: number, env: PawapayEnv, json: any): PawapayError {
  const code = String(json?.failureReason?.failureCode || "").toUpperCase();
  const detail = String(json?.failureReason?.failureMessage || "").trim();
  const envLabel = env.toUpperCase();

  if (code === "PAYOUTS_NOT_ALLOWED") {
    return new PawapayError(
      `Payouts are not enabled for this provider on your PawaPay ${envLabel} account (${detail || "PAYOUTS_NOT_ALLOWED"}). Ask PawaPay support to activate Payouts for Rwanda (MTN_MOMO_RWA / AIRTEL_RWA), or use Sandbox mode for testing.`,
      403,
      json,
      code,
    );
  }
  if (code === "DEPOSITS_NOT_ALLOWED") {
    return new PawapayError(
      `Deposits are not enabled for this provider on your PawaPay ${envLabel} account (${detail || "DEPOSITS_NOT_ALLOWED"}).`,
      403,
      json,
      code,
    );
  }
  if (code === "REFUNDS_NOT_ALLOWED") {
    return new PawapayError(
      `Refunds are not enabled for this provider on your PawaPay ${envLabel} account (${detail || "REFUNDS_NOT_ALLOWED"}).`,
      403,
      json,
      code,
    );
  }
  if (code === "HTTP_SIGNATURE_ERROR") {
    return new PawapayError(
      `PawaPay rejected the request signature (${detail || "HTTP_SIGNATURE_ERROR"}). Disable "Only accept signed requests" in PawaPay Dashboard or configure request signing.`,
      403,
      json,
      code,
    );
  }
  if (code === "AUTHORISATION_ERROR") {
    return new PawapayError(
      `Your PawaPay ${envLabel} API token does not have permission for this endpoint (${detail || "AUTHORISATION_ERROR"}). Create a token with the required permissions in PawaPay Dashboard.`,
      403,
      json,
      code,
    );
  }
  if (code === "AUTHENTICATION_ERROR" || code === "NO_AUTHENTICATION" || httpStatus === 401) {
    return new PawapayError(
      `PawaPay rejected the API token for ${envLabel} mode (HTTP ${httpStatus}${detail ? `: ${detail}` : ""}). Check the token and Sandbox/Live selection under Settings → Payment API.`,
      httpStatus,
      json,
      code || "AUTHENTICATION_ERROR",
    );
  }
  // Other 403 error — surface PawaPay's actual message instead of blaming the token blindly.
  const suffix = [code, detail].filter(Boolean).join(": ");
  return new PawapayError(
    suffix
      ? `PawaPay denied the request in ${envLabel} mode (HTTP 403 — ${suffix}).`
      : `PawaPay rejected the request for ${envLabel} mode (HTTP 403). Verify account permissions and API token under Settings → Payment API.`,
    403,
    json,
    code || undefined,
  );
}

interface FetchAuthOpts {
  overrideToken?: string;
  overrideEnv?: PawapayEnv;
  /** Skip checking the payout `enabled` flag (used for deposits, status polling, and connection tests). */
  allowPaused?: boolean;
  /** Require `depositsEnabled` instead of payout `enabled`. */
  forDeposit?: boolean;
}

async function pawapayFetch<T = any>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  authOverride?: FetchAuthOpts,
): Promise<T> {
  const hasExplicitAuth =
    authOverride?.overrideToken !== undefined || authOverride?.overrideEnv !== undefined;
  const { config: cfg, token } = await resolveRuntime(
    hasExplicitAuth
      ? { overrideToken: authOverride?.overrideToken, overrideEnv: authOverride?.overrideEnv }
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
  if (!hasExplicitAuth && !authOverride?.allowPaused) {
    if (authOverride?.forDeposit) {
      if (!cfg.depositsEnabled) {
        throw new PawapayError("Card subscription deposits via PawaPay are currently paused.", 0);
      }
    } else if (!cfg.enabled) {
      throw new PawapayError("PawaPay payouts are currently paused under Settings → Payment API.", 0);
    }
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
    if (res.status === 401 || res.status === 403) {
      throw formatAuthOrPermissionError(res.status, cfg.env, json);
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
export async function predictProvider(phone: string, opts?: { forDeposit?: boolean }): Promise<PredictResult> {
  const out: any = await pawapayFetch(
    "POST",
    "/v2/predict-provider",
    { phoneNumber: phone },
    opts?.forDeposit ? { forDeposit: true } : undefined,
  );
  if (out?.__httpStatus >= 400 || !out?.provider || !out?.phoneNumber) {
    throw new PawapayError(
      out?.failureReason?.failureMessage || "That phone number is not a valid mobile-money number.",
      out?.__httpStatus || 400,
      out,
      out?.failureReason?.failureCode,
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

function interpretInitiateResponse(out: any): InitiateResult {
  const http = out?.__httpStatus || 0;
  const status = String(out?.status || "").toUpperCase();
  if (status === "ACCEPTED") return { outcome: "ACCEPTED" };
  if (status === "DUPLICATE_IGNORED") return { outcome: "DUPLICATE_IGNORED" };
  if (status === "REJECTED") {
    return {
      outcome: "REJECTED",
      failureCode: out?.failureReason?.failureCode,
      failureMessage:
        out?.failureReason?.failureMessage || out?.failureReason?.failureCode || "Rejected by PawaPay.",
    };
  }
  if (http >= 500 || out?.failureReason?.failureCode === "UNKNOWN_ERROR") {
    return { outcome: "UNKNOWN", failureMessage: "PawaPay returned an unexpected error." };
  }
  if (http >= 400) {
    return {
      outcome: "REJECTED",
      failureCode: out?.failureReason?.failureCode,
      failureMessage:
        out?.failureReason?.failureMessage || `PawaPay rejected the request (HTTP ${http}).`,
    };
  }
  return { outcome: "UNKNOWN", failureMessage: "Unrecognised PawaPay response." };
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

  try {
    const out: any = await pawapayFetch("POST", "/v2/payouts", payload);
    return interpretInitiateResponse(out);
  } catch (e: any) {
    if (e instanceof PawapayError && (e.status === 401 || e.status === 403)) throw e;
    return { outcome: "UNKNOWN", failureMessage: e?.message };
  }
}

export async function initiateDeposit(d: {
  depositId: string;
  amountRwf: number;
  phoneNumber: string;
  provider: string;
  clientReferenceId?: string;
  message?: string;
  metadata?: Record<string, unknown>[];
}): Promise<InitiateResult> {
  const payload: Record<string, unknown> = {
    depositId: d.depositId,
    amount: String(Math.round(d.amountRwf)),
    currency: "RWF",
    payer: {
      type: "MMO",
      accountDetails: { phoneNumber: d.phoneNumber, provider: d.provider },
    },
  };
  if (d.clientReferenceId) payload.clientReferenceId = d.clientReferenceId.slice(0, 64);
  if (d.message) payload.customerMessage = d.message;
  if (d.metadata && d.metadata.length > 0) payload.metadata = d.metadata.slice(0, 10);

  try {
    const out: any = await pawapayFetch("POST", "/v2/deposits", payload, { forDeposit: true });
    return interpretInitiateResponse(out);
  } catch (e: any) {
    if (e instanceof PawapayError && (e.status === 401 || e.status === 403)) throw e;
    return { outcome: "UNKNOWN", failureMessage: e?.message };
  }
}

export interface PayoutStatusResult {
  /** FOUND | NOT_FOUND | UNKNOWN (lookup failed — leave pending) */
  lookup: "FOUND" | "NOT_FOUND" | "UNKNOWN";
  /** COMPLETED | FAILED | PROCESSING | ENQUEUED | ACCEPTED | SUBMITTED | IN_RECONCILIATION ... */
  status?: string;
  providerTransactionId?: string;
  failureCode?: string;
  failureMessage?: string;
  amount?: string;
  currency?: string;
}

function parseStatusResponse(out: any): PayoutStatusResult {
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

export async function checkPayoutStatus(payoutId: string): Promise<PayoutStatusResult> {
  try {
    const out: any = await pawapayFetch(
      "GET",
      `/v2/payouts/${encodeURIComponent(payoutId)}`,
      undefined,
      { allowPaused: true },
    );
    return parseStatusResponse(out);
  } catch {
    return { lookup: "UNKNOWN" };
  }
}

export async function checkDepositStatus(depositId: string): Promise<PayoutStatusResult> {
  try {
    const out: any = await pawapayFetch(
      "GET",
      `/v2/deposits/${encodeURIComponent(depositId)}`,
      undefined,
      { allowPaused: true },
    );
    return parseStatusResponse(out);
  } catch {
    return { lookup: "UNKNOWN" };
  }
}

export interface WalletBalance {
  country: string;
  currency: string;
  balance: string;
}

/** Best-effort: returns [] when the token lacks permission or the call fails. */
export async function getWalletBalances(authOverride?: FetchAuthOpts): Promise<WalletBalance[]> {
  try {
    const out: any = await pawapayFetch("GET", "/v2/wallet-balances", undefined, authOverride);
    if (out?.__httpStatus >= 400) return [];
    const list = Array.isArray(out?.balances) ? out.balances : [];
    const mapped: WalletBalance[] = list.map((b: any) => ({
      country: String(b.country || ""),
      currency: String(b.currency || ""),
      balance: String(b.balance ?? "0"),
    }));
    // Pin Rwanda (RWF) first so it's immediately visible in UIs.
    mapped.sort((a, b) => {
      const ar = a.country === "RWA" && a.currency === "RWF" ? 0 : 1;
      const br = b.country === "RWA" && b.currency === "RWF" ? 0 : 1;
      if (ar !== br) return ar - br;
      return Number(b.balance) - Number(a.balance);
    });
    return mapped;
  } catch {
    return [];
  }
}

export interface ProviderCapability {
  provider: string;
  displayName: string;
  status: string;
  minAmount?: number;
  maxAmount?: number;
  ussdCode?: string;
  callbackUrl?: string;
}

// Keep alias exported for backwards compatibility
export type PayoutProvider = ProviderCapability;

export interface RwandaCapabilities {
  companyName?: string;
  signedRequestsOnly?: boolean;
  signedCallbacks?: boolean;
  payoutProviders: ProviderCapability[];
  depositProviders: ProviderCapability[];
  enabledOps: string[];
}

function parseLimit(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function extractUssdQuickLink(opObj: any, provider: string): string | undefined {
  const channels = opObj?.pinPromptInstructions?.channels;
  if (Array.isArray(channels)) {
    const ussd = channels.find((c: any) => c?.type === "USSD" && typeof c?.quickLink === "string");
    if (ussd?.quickLink) return ussd.quickLink;
  }
  if (provider === "MTN_MOMO_RWA") return "*182*7*1#";
  if (provider === "AIRTEL_RWA") return "*182*5*6*1#";
  return undefined;
}

/**
 * Fetches full Rwanda (RWA) provider configuration for BOTH DEPOSIT and PAYOUT,
 * handling both real PawaPay v2 detailed `currencies[].operationTypes` responses
 * and lightweight mock `/v2/active-conf` responses used in tests.
 */
export async function fetchRwandaCapabilities(authOverride?: FetchAuthOpts): Promise<RwandaCapabilities> {
  const conf: any = await pawapayFetch("GET", "/v2/active-conf?country=RWA", undefined, authOverride);
  if (conf?.__httpStatus >= 400) {
    throw new PawapayError(
      conf?.failureReason?.failureMessage || `PawaPay returned HTTP ${conf.__httpStatus} while checking configuration.`,
      conf.__httpStatus,
      conf,
      conf?.failureReason?.failureCode,
    );
  }

  const rwa = (conf?.countries || []).find((c: any) => c.country === "RWA");
  const rawProviders: any[] = rwa?.providers || [];

  // Best-effort live availability check (covers both DEPOSIT & PAYOUT)
  const payoutAvail: Record<string, string> = {};
  const depositAvail: Record<string, string> = {};
  try {
    const av: any = await pawapayFetch("GET", "/v2/availability?country=RWA", undefined, authOverride);
    const arr = Array.isArray(av) ? av : [];
    const c = arr.find((x: any) => x.country === "RWA");
    for (const p of c?.providers || []) {
      if (p?.operationTypes?.PAYOUT) payoutAvail[p.provider] = String(p.operationTypes.PAYOUT);
      if (p?.operationTypes?.DEPOSIT) depositAvail[p.provider] = String(p.operationTypes.DEPOSIT);
    }
  } catch { /* availability is best-effort */ }

  const payoutProviders: ProviderCapability[] = [];
  const depositProviders: ProviderCapability[] = [];
  const opsSet = new Set<string>();

  for (const p of rawProviders) {
    const code = String(p.provider || "");
    const displayName = String(p.displayName || code);
    const currencies: any[] = Array.isArray(p.currencies) ? p.currencies : [];
    const rwfCur = currencies.find((cur) => cur?.currency === "RWF") || currencies[0];
    const opTypes = rwfCur?.operationTypes;

    if (opTypes && typeof opTypes === "object") {
      for (const k of Object.keys(opTypes)) opsSet.add(k.toUpperCase());
      if (opTypes.PAYOUT) {
        payoutProviders.push({
          provider: code,
          displayName,
          status: payoutAvail[code] || String(opTypes.PAYOUT.status || "OPERATIONAL"),
          minAmount: parseLimit(opTypes.PAYOUT.minAmount),
          maxAmount: parseLimit(opTypes.PAYOUT.maxAmount),
          callbackUrl: typeof opTypes.PAYOUT.callbackUrl === "string" ? opTypes.PAYOUT.callbackUrl : undefined,
        });
      }
      if (opTypes.DEPOSIT) {
        depositProviders.push({
          provider: code,
          displayName,
          status: depositAvail[code] || String(opTypes.DEPOSIT.status || "OPERATIONAL"),
          minAmount: parseLimit(opTypes.DEPOSIT.minAmount),
          maxAmount: parseLimit(opTypes.DEPOSIT.maxAmount),
          ussdCode: extractUssdQuickLink(opTypes.DEPOSIT, code),
          callbackUrl: typeof opTypes.DEPOSIT.callbackUrl === "string" ? opTypes.DEPOSIT.callbackUrl : undefined,
        });
      }
    } else {
      // Lightweight shape without `currencies` (e.g. minimal mock fixtures)
      if (payoutAvail[code] || !depositAvail[code]) {
        opsSet.add("PAYOUT");
        payoutProviders.push({
          provider: code,
          displayName,
          status: payoutAvail[code] || "OPERATIONAL",
        });
      }
      if (depositAvail[code]) {
        opsSet.add("DEPOSIT");
        depositProviders.push({
          provider: code,
          displayName,
          status: depositAvail[code] || "OPERATIONAL",
          ussdCode: extractUssdQuickLink(null, code),
        });
      }
    }
  }

  return {
    companyName: typeof conf?.companyName === "string" ? conf.companyName : undefined,
    signedRequestsOnly: Boolean(conf?.signatureConfiguration?.signedRequestsOnly),
    signedCallbacks: Boolean(conf?.signatureConfiguration?.signedCallbacks),
    payoutProviders,
    depositProviders,
    enabledOps: Array.from(opsSet).sort(),
  };
}

/** Providers configured for Rwanda payouts + their live availability & limits. */
export async function getRwandaPayoutProviders(authOverride?: FetchAuthOpts): Promise<ProviderCapability[]> {
  const caps = await fetchRwandaCapabilities(authOverride);
  return caps.payoutProviders;
}

/** Providers configured for Rwanda deposits + their live availability, limits, and USSD helper. */
export async function getRwandaDepositProviders(authOverride?: FetchAuthOpts): Promise<ProviderCapability[]> {
  const caps = await fetchRwandaCapabilities(authOverride);
  return caps.depositProviders;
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
  signedRequestsOnly?: boolean;
  enabledOps: string[];
  depositsReady: boolean;
  payoutsReady: boolean;
  depositProviders: ProviderCapability[];
  payoutProviders: ProviderCapability[];
  /** Kept for backwards compatibility with earlier clients (alias of payoutProviders). */
  providers: ProviderCapability[];
  rwaBalance: string | null;
  balances: WalletBalance[];
  warnings: string[];
  error?: string;
}> {
  let overrideToken: string | undefined;
  if (opts?.apiToken !== undefined && opts.apiToken.trim() !== "") {
    const cleaned = cleanApiTokenInput(opts.apiToken);
    const err = validateApiTokenInput(cleaned);
    if (err) {
      const env = normalizePawapayEnv(opts.env);
      return {
        ok: false,
        env,
        baseUrl: resolveBaseUrl(env),
        enabledOps: [],
        depositsReady: false,
        payoutsReady: false,
        depositProviders: [],
        payoutProviders: [],
        providers: [],
        rwaBalance: null,
        balances: [],
        warnings: [],
        error: err,
      };
    }
    overrideToken = cleaned;
  }
  const overrideEnv = opts?.env ? normalizePawapayEnv(opts.env) : undefined;
  const authOverride: FetchAuthOpts = { overrideToken, overrideEnv, allowPaused: true };
  const runtime = await resolveRuntime({ overrideToken, overrideEnv });
  try {
    const [caps, balances] = await Promise.all([
      fetchRwandaCapabilities(authOverride),
      getWalletBalances(authOverride),
    ]);
    const rwaWallet = balances.find((b) => b.country === "RWA" && b.currency === "RWF");
    const rwaBalance = rwaWallet ? rwaWallet.balance : null;
    const depositsReady = caps.depositProviders.length > 0;
    const payoutsReady = caps.payoutProviders.length > 0;
    const warnings: string[] = [];

    if (!payoutsReady) {
      const activeList = caps.enabledOps.length ? caps.enabledOps.join(", ") : "none";
      warnings.push(
        `Rwanda PAYOUTS are NOT enabled on this PawaPay ${runtime.config.env.toUpperCase()} account (active Rwanda ops: ${activeList}). Ask PawaPay support to activate Payouts for MTN_MOMO_RWA and AIRTEL_RWA before using automatic referral payouts.`,
      );
    }
    if (!depositsReady) {
      warnings.push(
        `Rwanda DEPOSITS are NOT enabled on this PawaPay ${runtime.config.env.toUpperCase()} account yet.`,
      );
    }
    if (rwaBalance !== null && Number(rwaBalance) <= 0 && payoutsReady) {
      warnings.push("Your Rwanda (RWF) wallet balance is 0 RWF. Fund the wallet before initiating referral payouts.");
    }
    if (caps.signedRequestsOnly) {
      warnings.push('PawaPay "Only accept signed requests" is enabled — disable it or configure RFC-9421 signing for financial calls.');
    }

    return {
      ok: true,
      env: runtime.config.env,
      baseUrl: runtime.config.baseUrl,
      companyName: caps.companyName,
      signedRequestsOnly: caps.signedRequestsOnly,
      enabledOps: caps.enabledOps,
      depositsReady,
      payoutsReady,
      depositProviders: caps.depositProviders,
      payoutProviders: caps.payoutProviders,
      providers: caps.payoutProviders,
      rwaBalance,
      balances,
      warnings,
    };
  } catch (e: any) {
    return {
      ok: false,
      env: runtime.config.env,
      baseUrl: runtime.config.baseUrl,
      enabledOps: [],
      depositsReady: false,
      payoutsReady: false,
      depositProviders: [],
      payoutProviders: [],
      providers: [],
      rwaBalance: null,
      balances: [],
      warnings: [],
      error: e instanceof PawapayError ? e.message : "Could not connect to PawaPay.",
    };
  }
}
