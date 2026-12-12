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
import dns from "dns/promises";
import net from "net";
import { getPool, poolQuery } from "./db";
import { decryptSecret, encryptSecret, hasExplicitEncryptionKey, maskSecret } from "./security";

export type PawapayEnv = "sandbox" | "live";
export type PaymentProviderId =
  | "pawapay"
  | "mtn"
  | "airtel"
  | "stripe"
  | "irembopay"
  | "urubutopay"
  | "custom";

export interface ProviderMeta {
  id: PaymentProviderId;
  label: string;
  sandboxUrl: string;
  liveUrl: string;
}

export const PAYMENT_PROVIDERS: Record<PaymentProviderId, ProviderMeta> = {
  pawapay: {
    id: "pawapay",
    label: "PawaPay",
    sandboxUrl: "https://api.sandbox.pawapay.io",
    liveUrl: "https://api.pawapay.io",
  },
  mtn: {
    id: "mtn",
    label: "MTN MoMo",
    sandboxUrl: "https://sandbox.momodeveloper.mtn.com",
    liveUrl: "https://momodeveloper.mtn.com",
  },
  airtel: {
    id: "airtel",
    label: "Airtel Money",
    sandboxUrl: "https://openapiuat.airtel.africa",
    liveUrl: "https://openapi.airtel.africa",
  },
  stripe: {
    id: "stripe",
    label: "Stripe",
    sandboxUrl: "https://api.stripe.com",
    liveUrl: "https://api.stripe.com",
  },
  irembopay: {
    id: "irembopay",
    label: "IremboPay",
    sandboxUrl: "https://api.sandbox.irembopay.com",
    liveUrl: "https://api.irembopay.com",
  },
  urubutopay: {
    id: "urubutopay",
    label: "UrubutoPay",
    sandboxUrl: "https://sandbox.urubutopay.rw",
    liveUrl: "https://urubutopay.rw",
  },
  custom: {
    id: "custom",
    label: "Custom Provider",
    sandboxUrl: "",
    liveUrl: "",
  },
};

export function normalizePaymentProvider(raw: unknown): PaymentProviderId {
  const s = String(raw || "").trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (s === "mtn" || s === "mtnmomo") return "mtn";
  if (s === "airtel" || s === "airtelmoney") return "airtel";
  if (s === "stripe") return "stripe";
  if (s === "irembopay" || s === "irembo") return "irembopay";
  if (s === "urubutopay" || s === "urubuto") return "urubutopay";
  if (s === "custom" || s === "other") return "custom";
  return "pawapay";
}

function isPrivateIpAddress(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "");
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(clean)) {
    const low = clean.toLowerCase();
    if (low === "::" || low === "::1") return true;
    if (low.startsWith("fc") || low.startsWith("fd")) return true;
    if (/^fe[89ab]/.test(low)) return true;
    return false;
  }
  return true;
}

export async function validateProviderBaseUrl(raw: unknown): Promise<string> {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new PawapayError("Base URL must be a valid https:// URL.", 400);
  }
  if (parsed.protocol !== "https:") {
    throw new PawapayError("Provider Base URL must start with https://.", 400);
  }
  if (parsed.username || parsed.password) {
    throw new PawapayError("Provider Base URL must not contain credentials.", 400);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localhost") ||
    net.isIP(hostname) !== 0
  ) {
    throw new PawapayError("Private or IP-literal Base URLs are not allowed.", 400);
  }
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(hostname, { all: true });
  } catch {
    throw new PawapayError(`Could not resolve provider host "${hostname}".`, 400);
  }
  if (!addrs || addrs.length === 0 || addrs.some((a) => isPrivateIpAddress(a.address))) {
    throw new PawapayError("Provider Base URL resolves to a restricted network address.", 400);
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

export interface PawapayConfig {
  id?: string;
  name?: string;
  provider?: PaymentProviderId | string;
  providerLabel?: string;
  apiUser?: string;
  hasSavedSecret?: boolean;
  secretHint?: string;
  customBaseUrl?: string;
  isActive?: boolean;
  feePercent?: number;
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

export interface PaymentApiEntry extends PawapayConfig {
  id: string;
  name: string;
  provider: PaymentProviderId | string;
  providerLabel: string;
  apiUser: string;
  hasSavedSecret: boolean;
  secretHint: string;
  customBaseUrl: string;
  isActive: boolean;
  feePercent: number;
  createdAt: string | null;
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
  secret: string;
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
  if (token.length < 8) return "API key/token looks too short (minimum 8 characters).";
  if (token.length > 8192) return "API key/token is too long (maximum 8192 characters).";
  if (/[\s\r\n\x00-\x1f]/.test(token)) return "API key/token must not contain spaces or line breaks.";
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

export function validateFeePercent(raw: unknown): { value: number; error?: string } {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { value: 0 };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    return { value: 0, error: "API service fee (%) must be between 0 and 100." };
  }
  return { value: Math.round(n * 100) / 100 };
}

export function validateApiName(raw: unknown, fallback = "PawaPay"): { value: string; error?: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { value: fallback, error: "API name is required." };
  if (s.length < 2 || s.length > 120) {
    return { value: s, error: "API name must be between 2 and 120 characters." };
  }
  return { value: s };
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
          name VARCHAR(120) NOT NULL DEFAULT '',
          provider VARCHAR(50) NOT NULL DEFAULT 'pawapay',
          provider_label VARCHAR(120) NOT NULL DEFAULT '',
          base_url VARCHAR(255) NOT NULL DEFAULT '',
          api_user VARCHAR(255) NOT NULL DEFAULT '',
          env VARCHAR(20) NOT NULL DEFAULT 'sandbox',
          api_token_enc TEXT NULL,
          token_hint VARCHAR(32) NOT NULL DEFAULT '',
          api_secret_enc TEXT NULL,
          secret_hint VARCHAR(32) NOT NULL DEFAULT '',
          enabled TINYINT(1) NOT NULL DEFAULT 1,
          customer_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Referral',
          deposits_enabled TINYINT(1) NOT NULL DEFAULT 1,
          subscription_fee_rwf INT NOT NULL DEFAULT 1000,
          deposit_message VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card',
          fee_percent DECIMAL(5,2) NOT NULL DEFAULT 0.00,
          is_active TINYINT(1) NOT NULL DEFAULT 0,
          updated_by VARCHAR(255) NOT NULL DEFAULT '',
          created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
          updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
        ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
      `);
      const extraCols: [string, string][] = [
        ["name", "VARCHAR(120) NOT NULL DEFAULT ''"],
        ["provider_label", "VARCHAR(120) NOT NULL DEFAULT ''"],
        ["base_url", "VARCHAR(255) NOT NULL DEFAULT ''"],
        ["api_user", "VARCHAR(255) NOT NULL DEFAULT ''"],
        ["api_secret_enc", "TEXT NULL"],
        ["secret_hint", "VARCHAR(32) NOT NULL DEFAULT ''"],
        ["deposits_enabled", "TINYINT(1) NOT NULL DEFAULT 1"],
        ["subscription_fee_rwf", "INT NOT NULL DEFAULT 1000"],
        ["deposit_message", "VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card'"],
        ["fee_percent", "DECIMAL(5,2) NOT NULL DEFAULT 0.00"],
        ["is_active", "TINYINT(1) NOT NULL DEFAULT 0"],
        ["created_at", "DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)"],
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
      // Backfill names & ensure one row is active when migrating existing setups.
      await poolQuery(
        "UPDATE payment_settings SET name = CONCAT('PawaPay ', IF(LOWER(env) = 'live', 'Live', 'Sandbox')) WHERE name IS NULL OR TRIM(name) = ''",
      ).catch(() => undefined);
      const [activeRows]: any = await poolQuery(
        "SELECT id FROM payment_settings WHERE is_active = 1 LIMIT 1",
      );
      if (!activeRows?.length) {
        const [firstRows]: any = await poolQuery(
          "SELECT id FROM payment_settings ORDER BY (id = 'pawapay') DESC, updated_at DESC LIMIT 1",
        );
        if (firstRows?.[0]?.id) {
          await poolQuery("UPDATE payment_settings SET is_active = 1 WHERE id = ?", [firstRows[0].id]);
        }
      }
    })().catch((e) => {
      tableReadyPromise = null;
      throw e;
    });
  }
  return tableReadyPromise;
}

function resolveProviderBaseUrl(provider: PaymentProviderId, env: PawapayEnv, customBaseUrl = ""): string {
  if (provider === "pawapay") {
    const override = (process.env.PAWAPAY_BASE_URL || "").trim().replace(/\/+$/, "");
    if (override) return override;
  }
  if (customBaseUrl.trim()) return customBaseUrl.trim().replace(/\/+$/, "");
  const meta = PAYMENT_PROVIDERS[provider] || PAYMENT_PROVIDERS.pawapay;
  return env === "live" ? meta.liveUrl : meta.sandboxUrl;
}

function resolveBaseUrl(env: PawapayEnv): string {
  return resolveProviderBaseUrl("pawapay", env, "");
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

function mapRowToConfigAndToken(
  row: Record<string, any> | null,
  envMode: PawapayEnv,
  envToken: string,
  allowEnvFallback: boolean,
): { entry: PaymentApiEntry; token: string; secret: string } {
  let id = "pawapay";
  let provider: PaymentProviderId = "pawapay";
  let providerLabel = PAYMENT_PROVIDERS.pawapay.label;
  let customBaseUrl = "";
  let apiUser = "";
  let enabled = true;
  let depositsEnabled = true;
  let subscriptionFeeRwf = DEFAULT_SUBSCRIPTION_FEE_RWF;
  let depositMessage = DEFAULT_DEPOSIT_MESSAGE;
  let env: PawapayEnv = envMode;
  let token = allowEnvFallback ? envToken : "";
  let secret = "";
  let source: "database" | "env" | "none" = allowEnvFallback && envToken ? "env" : "none";
  let hasSavedToken = false;
  let hasSavedSecret = false;
  let tokenHint = allowEnvFallback && envToken ? maskSecret(envToken) : "";
  let secretHint = "";
  let customerMessage = DEFAULT_CUSTOMER_MESSAGE;
  let updatedBy = "";
  let updatedAt: string | null = null;
  let createdAt: string | null = null;
  let decryptError = false;
  let isActive = true;
  let feePercent = 0;
  let name = env === "live" ? "PawaPay Live" : "PawaPay Sandbox";

  if (row) {
    id = String(row.id || "pawapay");
    provider = normalizePaymentProvider(row.provider);
    providerLabel =
      String(row.provider_label || "").trim() || PAYMENT_PROVIDERS[provider].label;
    customBaseUrl = String(row.base_url || "").trim();
    apiUser = String(row.api_user || "").trim();
    enabled = Number(row.enabled) !== 0;
    depositsEnabled = row.deposits_enabled === undefined ? true : Number(row.deposits_enabled) !== 0;
    const fee = Number(row.subscription_fee_rwf);
    subscriptionFeeRwf =
      Number.isInteger(fee) && fee >= MIN_SUBSCRIPTION_FEE_RWF && fee <= MAX_SUBSCRIPTION_FEE_RWF
        ? fee
        : DEFAULT_SUBSCRIPTION_FEE_RWF;
    const fp = Number(row.fee_percent);
    feePercent = Number.isFinite(fp) && fp >= 0 && fp <= 100 ? Math.round(fp * 100) / 100 : 0;
    depositMessage = validateCustomerMessage(row.deposit_message, DEFAULT_DEPOSIT_MESSAGE, "Deposit statement message").value;
    env = normalizePawapayEnv(row.env || envMode);
    name = String(row.name || "").trim() || `${providerLabel} ${env === "live" ? "Live" : "Sandbox"}`;
    isActive = row.is_active === undefined ? id === "pawapay" : Number(row.is_active) !== 0;
    customerMessage = validateCustomerMessage(row.customer_message).value;
    updatedBy = String(row.updated_by || "");
    updatedAt = row.updated_at ? new Date(row.updated_at).toISOString() : null;
    createdAt = row.created_at ? new Date(row.created_at).toISOString() : null;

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
    } else if (provider === "pawapay" && allowEnvFallback && envToken) {
      token = envToken;
      source = "env";
      tokenHint = maskSecret(envToken);
    } else {
      token = "";
      source = "none";
      tokenHint = "";
    }

    const rawSecretEnc = String(row.api_secret_enc || "").trim();
    hasSavedSecret = Boolean(rawSecretEnc);
    if (hasSavedSecret) {
      const decSec = decryptSecret(rawSecretEnc);
      if (decSec === null) {
        decryptError = true;
        secret = "";
        secretHint = String(row.secret_hint || "••••");
      } else {
        secret = decSec;
        secretHint = String(row.secret_hint || maskSecret(decSec));
      }
    }
  }

  const hasCredential = Boolean(token || secret || (provider !== "pawapay" && apiUser));
  if (hasSavedSecret && source === "none") source = "database";

  return {
    entry: {
      id,
      name,
      provider,
      providerLabel,
      apiUser,
      hasSavedSecret,
      secretHint,
      customBaseUrl,
      isActive,
      feePercent,
      configured: enabled && hasCredential,
      enabled,
      depositsConfigured: depositsEnabled && hasCredential,
      depositsEnabled,
      subscriptionFeeRwf,
      depositMessage,
      env,
      baseUrl: resolveProviderBaseUrl(provider, env, customBaseUrl),
      source,
      hasSavedToken,
      hasEnvToken: provider === "pawapay" && Boolean(envToken),
      tokenHint,
      customerMessage,
      updatedBy,
      updatedAt,
      createdAt,
      decryptError,
      encryptionKeyConfigured: hasExplicitEncryptionKey(),
    },
    token,
    secret,
  };
}

const SELECT_API_COLS =
  "id, name, provider, provider_label, base_url, api_user, env, api_token_enc, token_hint, api_secret_enc, secret_hint, enabled, customer_message, deposits_enabled, subscription_fee_rwf, deposit_message, fee_percent, is_active, updated_by, created_at, updated_at";

async function resolveRuntime(opts?: {
  skipCache?: boolean;
  overrideToken?: string;
  overrideSecret?: string;
  overrideEnv?: PawapayEnv;
  overrideProvider?: PaymentProviderId;
  overrideBaseUrl?: string;
  overrideApiUser?: string;
  apiId?: string;
}): Promise<{ config: PawapayConfig; token: string; secret: string }> {
  const now = Date.now();
  const hasExplicitRow = Boolean(opts?.apiId);
  const hasOverride =
    opts?.overrideToken !== undefined ||
    opts?.overrideSecret !== undefined ||
    opts?.overrideEnv !== undefined ||
    opts?.overrideProvider !== undefined ||
    opts?.overrideBaseUrl !== undefined ||
    opts?.overrideApiUser !== undefined ||
    hasExplicitRow;

  if (!hasOverride && !opts?.skipCache && cachedRuntime && cachedRuntime.expiresAt > now) {
    return { config: cachedRuntime.config, token: cachedRuntime.token, secret: cachedRuntime.secret };
  }

  const envToken = cleanApiTokenInput(process.env.PAWAPAY_API_TOKEN || "");
  const envMode = normalizePawapayEnv(process.env.PAWAPAY_ENV);

  let row: Record<string, any> | null = null;
  try {
    await ensurePaymentSettingsTable();
    const [rows]: any = hasExplicitRow
      ? await poolQuery(`SELECT ${SELECT_API_COLS} FROM payment_settings WHERE id = ? LIMIT 1`, [opts!.apiId])
      : await poolQuery(
          `SELECT ${SELECT_API_COLS} FROM payment_settings ORDER BY is_active DESC, (id = 'pawapay') DESC, updated_at DESC LIMIT 1`,
        );
    row = rows?.[0] || null;
  } catch (e: any) {
    if (opts?.skipCache || hasExplicitRow) throw e;
    row = null;
  }

  if (hasExplicitRow && !row) {
    throw new PawapayError("Payment API configuration not found.", 404);
  }

  const { entry: baseConfig, token, secret } = mapRowToConfigAndToken(
    row,
    envMode,
    envToken,
    !hasExplicitRow || Boolean(row?.is_active),
  );

  if (!hasOverride) {
    cachedRuntime = { expiresAt: now + CACHE_TTL_MS, config: baseConfig, token, secret };
    return { config: baseConfig, token, secret };
  }

  const testProvider = opts?.overrideProvider ?? normalizePaymentProvider(baseConfig.provider);
  const testEnv = opts?.overrideEnv ?? baseConfig.env;
  const testCustomBase = opts?.overrideBaseUrl !== undefined ? opts.overrideBaseUrl : (baseConfig.customBaseUrl || "");
  const testToken = opts?.overrideToken !== undefined ? opts.overrideToken : token;
  const testSecret = opts?.overrideSecret !== undefined ? opts.overrideSecret : secret;
  const testApiUser = opts?.overrideApiUser !== undefined ? opts.overrideApiUser : (baseConfig.apiUser || "");
  const hasCred = Boolean(testToken || testSecret || (testProvider !== "pawapay" && testApiUser));
  return {
    config: {
      ...baseConfig,
      provider: testProvider,
      providerLabel: baseConfig.providerLabel || PAYMENT_PROVIDERS[testProvider].label,
      apiUser: testApiUser,
      customBaseUrl: testCustomBase,
      env: testEnv,
      baseUrl: resolveProviderBaseUrl(testProvider, testEnv, testCustomBase),
      configured: hasCred,
      depositsConfigured: hasCred,
    },
    token: testToken,
    secret: testSecret,
  };
}

export async function loadPawapayConfig(skipCache = false): Promise<PawapayConfig> {
  const { config } = await resolveRuntime({ skipCache });
  return config;
}

export function hasActivePawapayToken(cfg: PawapayConfig): boolean {
  if (cfg.provider && cfg.provider !== "pawapay") return false;
  return (cfg.hasSavedToken && !cfg.decryptError) || (!cfg.hasSavedToken && cfg.hasEnvToken);
}

export async function listPaymentApis(): Promise<PaymentApiEntry[]> {
  await ensurePaymentSettingsTable();
  const envToken = cleanApiTokenInput(process.env.PAWAPAY_API_TOKEN || "");
  const envMode = normalizePawapayEnv(process.env.PAWAPAY_ENV);
  const [rows]: any = await poolQuery(
    `SELECT ${SELECT_API_COLS} FROM payment_settings ORDER BY is_active DESC, (id = 'pawapay') DESC, updated_at DESC`,
  );
  if (!rows || rows.length === 0) {
    const defaultName = envMode === "live" ? "PawaPay Live" : "PawaPay Sandbox";
    await poolQuery(
      `INSERT IGNORE INTO payment_settings
         (id, name, provider, provider_label, env, api_token_enc, token_hint, enabled, customer_message, deposits_enabled, subscription_fee_rwf, deposit_message, fee_percent, is_active, updated_by)
       VALUES ('pawapay', ?, 'pawapay', 'PawaPay', ?, NULL, '', 1, ?, 1, ?, ?, 0.00, 1, '')`,
      [defaultName, envMode, DEFAULT_CUSTOMER_MESSAGE, DEFAULT_SUBSCRIPTION_FEE_RWF, DEFAULT_DEPOSIT_MESSAGE],
    );
    const [seeded]: any = await poolQuery(
      `SELECT ${SELECT_API_COLS} FROM payment_settings ORDER BY is_active DESC, updated_at DESC`,
    );
    return (seeded || []).map((r: any) => mapRowToConfigAndToken(r, envMode, envToken, Number(r.is_active) === 1).entry);
  }
  return (rows as Record<string, any>[]).map((r) =>
    mapRowToConfigAndToken(r, envMode, envToken, Number(r.is_active) === 1).entry,
  );
}

export async function savePaymentApiEntry(input: {
  id?: string;
  name?: string;
  provider?: string;
  providerLabel?: string;
  baseUrl?: string;
  apiUser?: string;
  apiSecret?: string;
  env: PawapayEnv;
  enabled: boolean;
  depositsEnabled?: boolean;
  subscriptionFeeRwf?: number;
  feePercent?: number;
  depositMessage?: string;
  apiToken?: string;
  customerMessage?: string;
  isActive?: boolean;
  updatedBy: string;
}): Promise<{ entry: PaymentApiEntry; config: PawapayConfig; tokenUpdated: boolean }> {
  await ensurePaymentSettingsTable();
  const env = normalizePawapayEnv(input.env);
  const enabledFlag = input.enabled ? 1 : 0;
  const msgCheck = validateCustomerMessage(input.customerMessage);
  if (msgCheck.error) throw new PawapayError(msgCheck.error, 400);

  let targetId = String(input.id || "").trim();
  const isCreate = !targetId;
  let existing: Record<string, any> | null = null;

  if (!isCreate) {
    const [existingRows]: any = await poolQuery(
      `SELECT ${SELECT_API_COLS} FROM payment_settings WHERE id = ? LIMIT 1`,
      [targetId],
    );
    existing = existingRows?.[0] || null;
    if (!existing && targetId !== "pawapay") {
      throw new PawapayError("Payment API entry not found.", 404);
    }
  } else {
    targetId = `api-${randomUUID().slice(0, 8)}`;
  }

  const provider =
    input.provider !== undefined
      ? normalizePaymentProvider(input.provider)
      : normalizePaymentProvider(existing?.provider);

  const rawLabel =
    input.providerLabel !== undefined
      ? String(input.providerLabel).trim().slice(0, 120)
      : String(existing?.provider_label || "").trim();
  const providerLabel =
    provider === "custom"
      ? rawLabel || PAYMENT_PROVIDERS.custom.label
      : PAYMENT_PROVIDERS[provider].label;

  const baseUrl =
    input.baseUrl !== undefined
      ? await validateProviderBaseUrl(input.baseUrl)
      : String(existing?.base_url || "").trim();
  if (provider === "custom" && !baseUrl) {
    throw new PawapayError("Custom Provider requires a valid https:// Base URL.", 400);
  }

  const apiUser =
    input.apiUser !== undefined
      ? String(input.apiUser).trim().slice(0, 255)
      : String(existing?.api_user || "").trim();

  const defaultName = `${providerLabel} ${env === "live" ? "Live" : "Sandbox"}`;
  const nameRaw = input.name !== undefined ? input.name : existing?.name || defaultName;
  const nameCheck = validateApiName(nameRaw, defaultName);
  if (nameCheck.error) throw new PawapayError(nameCheck.error, 400);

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

  const feePctRaw =
    input.feePercent !== undefined
      ? input.feePercent
      : existing?.fee_percent ?? 0;
  const feePctCheck = validateFeePercent(feePctRaw);
  if (feePctCheck.error) throw new PawapayError(feePctCheck.error, 400);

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

  let apiSecretEnc: string | null = existing?.api_secret_enc ?? null;
  let secretHint: string = String(existing?.secret_hint || "");
  if (input.apiSecret !== undefined && input.apiSecret.trim() !== "") {
    const cleanedSec = input.apiSecret.trim();
    const err = validateApiTokenInput(cleanedSec);
    if (err) throw new PawapayError(err.replace("API key/token", "API secret"), 400);
    apiSecretEnc = encryptSecret(cleanedSec);
    secretHint = maskSecret(cleanedSec);
    tokenUpdated = true;
  }

  const [activeRows]: any = await poolQuery("SELECT id FROM payment_settings WHERE is_active = 1 LIMIT 1");
  const hasAnyActive = Boolean(activeRows?.length);
  const nextActiveFlag =
    input.isActive === true || !hasAnyActive
      ? 1
      : input.isActive === false
        ? existing && Number(existing.is_active) === 1
          ? 1 // cannot deactivate sole active without activating another
          : 0
        : existing
          ? Number(existing.is_active) === 1 ? 1 : 0
          : 0;

  let conn: any;
  try {
    conn = await getPool().getConnection();
    await conn.beginTransaction();
    if (nextActiveFlag === 1) {
      await conn.query("UPDATE payment_settings SET is_active = 0 WHERE id <> ?", [targetId]);
    }
    await conn.query(
      `INSERT INTO payment_settings
         (id, name, provider, provider_label, base_url, api_user, env, api_token_enc, token_hint, api_secret_enc, secret_hint, enabled, customer_message, deposits_enabled, subscription_fee_rwf, deposit_message, fee_percent, is_active, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE
         name = VALUES(name),
         provider = VALUES(provider),
         provider_label = VALUES(provider_label),
         base_url = VALUES(base_url),
         api_user = VALUES(api_user),
         env = VALUES(env),
         api_token_enc = VALUES(api_token_enc),
         token_hint = VALUES(token_hint),
         api_secret_enc = VALUES(api_secret_enc),
         secret_hint = VALUES(secret_hint),
         enabled = VALUES(enabled),
         customer_message = VALUES(customer_message),
         deposits_enabled = VALUES(deposits_enabled),
         subscription_fee_rwf = VALUES(subscription_fee_rwf),
         deposit_message = VALUES(deposit_message),
         fee_percent = VALUES(fee_percent),
         is_active = VALUES(is_active),
         updated_by = VALUES(updated_by),
         updated_at = CURRENT_TIMESTAMP(3)`,
      [
        targetId,
        nameCheck.value,
        provider,
        providerLabel,
        baseUrl,
        apiUser,
        env,
        apiTokenEnc,
        tokenHint,
        apiSecretEnc,
        secretHint,
        enabledFlag,
        msgCheck.value,
        depositsEnabledFlag,
        feeCheck.value,
        depMsgCheck.value,
        feePctCheck.value,
        nextActiveFlag,
        input.updatedBy.slice(0, 255),
      ],
    );
    await conn.commit();
  } catch (e) {
    try { await conn?.rollback(); } catch { /* ignore */ }
    throw e;
  } finally {
    conn?.release();
  }

  invalidatePawapayCache();
  const apis = await listPaymentApis();
  const savedEntry = apis.find((a) => a.id === targetId) || apis[0];
  const config = await loadPawapayConfig(true);
  return { entry: savedEntry, config, tokenUpdated };
}

export async function savePawapaySettings(input: {
  env: PawapayEnv;
  enabled: boolean;
  depositsEnabled?: boolean;
  subscriptionFeeRwf?: number;
  feePercent?: number;
  name?: string;
  provider?: string;
  providerLabel?: string;
  baseUrl?: string;
  apiUser?: string;
  apiSecret?: string;
  depositMessage?: string;
  apiToken?: string;
  customerMessage?: string;
  updatedBy: string;
}): Promise<{ config: PawapayConfig; tokenUpdated: boolean }> {
  await ensurePaymentSettingsTable();
  const [activeRows]: any = await poolQuery(
    "SELECT id FROM payment_settings ORDER BY is_active DESC, (id = 'pawapay') DESC, updated_at DESC LIMIT 1",
  );
  const targetId = String(activeRows?.[0]?.id || "pawapay");
  const { config, tokenUpdated } = await savePaymentApiEntry({
    ...input,
    id: targetId,
    isActive: true,
  });
  return { config, tokenUpdated };
}

export async function activatePaymentApi(id: string, updatedBy: string): Promise<PaymentApiEntry> {
  await ensurePaymentSettingsTable();
  let conn: any;
  try {
    conn = await getPool().getConnection();
    await conn.beginTransaction();
    const [rows]: any = await conn.query("SELECT id FROM payment_settings WHERE id = ? LIMIT 1", [id]);
    if (!rows?.length) {
      await conn.rollback();
      throw new PawapayError("Payment API entry not found.", 404);
    }
    await conn.query("UPDATE payment_settings SET is_active = 0");
    await conn.query(
      "UPDATE payment_settings SET is_active = 1, updated_by = ?, updated_at = CURRENT_TIMESTAMP(3) WHERE id = ?",
      [updatedBy.slice(0, 255), id],
    );
    await conn.commit();
  } catch (e) {
    try { await conn?.rollback(); } catch { /* ignore */ }
    throw e;
  } finally {
    conn?.release();
  }
  invalidatePawapayCache();
  const apis = await listPaymentApis();
  const entry = apis.find((a) => a.id === id);
  if (!entry) throw new PawapayError("Payment API entry not found.", 404);
  return entry;
}

export async function clearPaymentApiToken(id: string, updatedBy: string): Promise<PaymentApiEntry> {
  await ensurePaymentSettingsTable();
  const [upd]: any = await poolQuery(
    `UPDATE payment_settings
        SET api_token_enc = NULL, token_hint = '', api_secret_enc = NULL, secret_hint = '', updated_by = ?, updated_at = CURRENT_TIMESTAMP(3)
      WHERE id = ?`,
    [updatedBy.slice(0, 255), id],
  );
  if (!upd?.affectedRows) throw new PawapayError("Payment API entry not found.", 404);
  invalidatePawapayCache();
  const apis = await listPaymentApis();
  const entry = apis.find((a) => a.id === id);
  if (!entry) throw new PawapayError("Payment API entry not found.", 404);
  return entry;
}

export async function clearPawapayToken(updatedBy: string): Promise<PawapayConfig> {
  await ensurePaymentSettingsTable();
  const [activeRows]: any = await poolQuery(
    "SELECT id FROM payment_settings ORDER BY is_active DESC, (id = 'pawapay') DESC, updated_at DESC LIMIT 1",
  );
  const targetId = String(activeRows?.[0]?.id || "pawapay");
  await poolQuery(
    `UPDATE payment_settings
        SET api_token_enc = NULL, token_hint = '', updated_by = ?, updated_at = CURRENT_TIMESTAMP(3)
      WHERE id = ?`,
    [updatedBy.slice(0, 255), targetId],
  );
  invalidatePawapayCache();
  return loadPawapayConfig(true);
}

export async function deletePaymentApi(id: string): Promise<{ deletedId: string; name: string }> {
  await ensurePaymentSettingsTable();
  const [rows]: any = await poolQuery("SELECT id, name, is_active FROM payment_settings");
  const target = (rows || []).find((r: any) => String(r.id) === id);
  if (!target) throw new PawapayError("Payment API entry not found.", 404);
  if ((rows || []).length <= 1) {
    throw new PawapayError("Cannot delete the only Payment API configuration.", 400);
  }
  if (Number(target.is_active) === 1) {
    throw new PawapayError("Cannot delete the active Payment API. Activate another API first.", 400);
  }
  await poolQuery("DELETE FROM payment_settings WHERE id = ?", [id]);
  invalidatePawapayCache();
  return { deletedId: id, name: String(target.name || id) };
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
      `PawaPay rejected the API token for ${envLabel} mode (HTTP ${httpStatus}${detail ? `: ${detail}` : ""}). Check the token and Sandbox/Live selection under Payments.`,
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
      : `PawaPay rejected the request for ${envLabel} mode (HTTP 403). Verify account permissions and API token under Payments.`,
    403,
    json,
    code || undefined,
  );
}

interface FetchAuthOpts {
  apiId?: string;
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
    authOverride?.apiId !== undefined ||
    authOverride?.overrideToken !== undefined ||
    authOverride?.overrideEnv !== undefined;
  const { config: cfg, token } = await resolveRuntime(
    hasExplicitAuth
      ? {
          apiId: authOverride?.apiId,
          overrideToken: authOverride?.overrideToken,
          overrideEnv: authOverride?.overrideEnv,
        }
      : undefined,
  );
  if (!token) {
    throw new PawapayError(
      cfg.decryptError
        ? "Saved PawaPay token could not be decrypted (encryption key changed). Re-enter it under Payments."
        : "PawaPay is not configured. Add your API token under Payments.",
      0,
    );
  }
  if (!hasExplicitAuth && !authOverride?.allowPaused) {
    if (authOverride?.forDeposit) {
      if (!cfg.depositsEnabled) {
        throw new PawapayError("Card subscription deposits via PawaPay are currently paused.", 0);
      }
    } else if (!cfg.enabled) {
      throw new PawapayError("PawaPay payouts are currently paused under Payments.", 0);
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

/** Tests either a supplied draft token/env (before saving) or the currently configured / specific saved credentials. */
export async function testPawapayConnection(opts?: {
  apiId?: string;
  apiToken?: string;
  apiSecret?: string;
  apiUser?: string;
  baseUrl?: string;
  provider?: string;
  env?: PawapayEnv;
}): Promise<{
  ok: boolean;
  provider?: string;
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
  const overrideProvider = opts?.provider ? normalizePaymentProvider(opts.provider) : undefined;
  let overrideToken: string | undefined;
  if (opts?.apiToken !== undefined && opts.apiToken.trim() !== "") {
    const cleaned = cleanApiTokenInput(opts.apiToken);
    const err = validateApiTokenInput(cleaned);
    if (err) {
      const env = normalizePawapayEnv(opts.env);
      return {
        ok: false,
        provider: overrideProvider,
        env,
        baseUrl: resolveProviderBaseUrl(overrideProvider || "pawapay", env),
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

  let overrideSecret: string | undefined;
  if (opts?.apiSecret !== undefined && opts.apiSecret.trim() !== "") {
    const cleanedSec = opts.apiSecret.trim();
    const err = validateApiTokenInput(cleanedSec);
    if (err) {
      const env = normalizePawapayEnv(opts.env);
      return {
        ok: false,
        provider: overrideProvider,
        env,
        baseUrl: resolveProviderBaseUrl(overrideProvider || "pawapay", env),
        enabledOps: [],
        depositsReady: false,
        payoutsReady: false,
        depositProviders: [],
        payoutProviders: [],
        providers: [],
        rwaBalance: null,
        balances: [],
        warnings: [],
        error: err.replace("API key/token", "API secret"),
      };
    }
    overrideSecret = cleanedSec;
  }

  let overrideBaseUrl: string | undefined;
  if (opts?.baseUrl !== undefined && opts.baseUrl.trim() !== "") {
    overrideBaseUrl = await validateProviderBaseUrl(opts.baseUrl);
  }

  const overrideEnv = opts?.env ? normalizePawapayEnv(opts.env) : undefined;
  const runtime = await resolveRuntime({
    apiId: opts?.apiId,
    overrideToken,
    overrideSecret,
    overrideEnv,
    overrideProvider,
    overrideBaseUrl,
    overrideApiUser: opts?.apiUser,
  });

  const provider = normalizePaymentProvider(runtime.config.provider);
  const providerLabel = runtime.config.providerLabel || PAYMENT_PROVIDERS[provider].label;
  const baseUrl = runtime.config.baseUrl;
  const token = runtime.token;
  const secret = runtime.secret;
  const apiUser = runtime.config.apiUser || "";

  if (provider === "stripe") {
    if (!token) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: "Stripe Secret Key (sk_test_... / sk_live_...) is required.",
      };
    }
    try {
      const res = await fetch(`${baseUrl}/v1/balance`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false, provider, env: runtime.config.env, baseUrl,
          enabledOps: [], depositsReady: false, payoutsReady: false,
          depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
          error: data?.error?.message || `Stripe rejected the Secret Key (HTTP ${res.status}).`,
        };
      }
      const balances: WalletBalance[] = Array.isArray(data?.available)
        ? data.available.map((b: any) => ({
            country: "GLOBAL",
            currency: String(b.currency || "USD").toUpperCase(),
            balance: String((Number(b.amount) || 0) / 100),
          }))
        : [];
      return {
        ok: true,
        provider,
        env: runtime.config.env,
        baseUrl,
        companyName: "Stripe",
        enabledOps: ["DEPOSIT"],
        depositsReady: true,
        payoutsReady: false,
        depositProviders: [{ provider: "STRIPE", displayName: "Stripe Cards", status: "OPERATIONAL" }],
        payoutProviders: [],
        providers: [],
        rwaBalance: null,
        balances,
        warnings: [],
      };
    } catch (e: any) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: e?.message || "Could not reach Stripe API.",
      };
    }
  }

  if (provider === "mtn") {
    if (!token) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: "MTN Subscription Key (Ocp-Apim-Subscription-Key) is required.",
      };
    }
    if (apiUser && secret) {
      try {
        const auth = Buffer.from(`${apiUser}:${secret}`, "utf8").toString("base64");
        const res = await fetch(`${baseUrl}/collection/token/`, {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": token,
            Authorization: `Basic ${auth}`,
            Accept: "application/json",
          },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          return {
            ok: false, provider, env: runtime.config.env, baseUrl,
            enabledOps: [], depositsReady: false, payoutsReady: false,
            depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
            error: `MTN MoMo rejected credentials (HTTP ${res.status})${txt ? `: ${txt.slice(0, 120)}` : "."}`,
          };
        }
        return {
          ok: true, provider, env: runtime.config.env, baseUrl, companyName: "MTN MoMo OpenAPI",
          enabledOps: ["DEPOSIT"], depositsReady: true, payoutsReady: false,
          depositProviders: [{ provider: "MTN_MOMO_RWA", displayName: "MTN MoMo", status: "OPERATIONAL" }],
          payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        };
      } catch (e: any) {
        return {
          ok: false, provider, env: runtime.config.env, baseUrl,
          enabledOps: [], depositsReady: false, payoutsReady: false,
          depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
          error: e?.message || "Could not reach MTN MoMo API.",
        };
      }
    }
    return {
      ok: true, provider, env: runtime.config.env, baseUrl, companyName: "MTN MoMo (Credentials Saved)",
      enabledOps: ["DEPOSIT"], depositsReady: true, payoutsReady: false,
      depositProviders: [{ provider: "MTN_MOMO_RWA", displayName: "MTN MoMo", status: "OPERATIONAL" }],
      payoutProviders: [], providers: [], rwaBalance: null, balances: [],
      warnings: ["Add API User (UUID) and API Key/Secret to verify live MTN OAuth token generation."],
    };
  }

  if (provider === "airtel") {
    if (!apiUser || !secret) {
      if (!token) {
        return {
          ok: false, provider, env: runtime.config.env, baseUrl,
          enabledOps: [], depositsReady: false, payoutsReady: false,
          depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
          error: "Airtel Client ID and Client Secret (or API Token) are required.",
        };
      }
      return {
        ok: true, provider, env: runtime.config.env, baseUrl, companyName: "Airtel Money (Token Saved)",
        enabledOps: ["DEPOSIT"], depositsReady: true, payoutsReady: false,
        depositProviders: [{ provider: "AIRTEL_RWA", displayName: "Airtel Money", status: "OPERATIONAL" }],
        payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
      };
    }
    try {
      const res = await fetch(`${baseUrl}/auth/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ client_id: apiUser, client_secret: secret, grant_type: "client_credentials" }),
        signal: AbortSignal.timeout(12000),
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || !data?.access_token) {
        return {
          ok: false, provider, env: runtime.config.env, baseUrl,
          enabledOps: [], depositsReady: false, payoutsReady: false,
          depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
          error: data?.error_description || data?.message || `Airtel Money rejected Client ID / Secret (HTTP ${res.status}).`,
        };
      }
      return {
        ok: true, provider, env: runtime.config.env, baseUrl, companyName: "Airtel Money OpenAPI",
        enabledOps: ["DEPOSIT"], depositsReady: true, payoutsReady: false,
        depositProviders: [{ provider: "AIRTEL_RWA", displayName: "Airtel Money", status: "OPERATIONAL" }],
        payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
      };
    } catch (e: any) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: e?.message || "Could not reach Airtel Money API.",
      };
    }
  }

  if (provider === "irembopay" || provider === "urubutopay" || provider === "custom") {
    if (!token && !secret && !apiUser) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: `Enter ${providerLabel} credentials before testing.`,
      };
    }
    if (!baseUrl) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl: "",
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: "Provider Base URL is required.",
      };
    }
    try {
      const res = await fetch(baseUrl, { method: "HEAD", signal: AbortSignal.timeout(8000) });
      return {
        ok: true,
        provider,
        env: runtime.config.env,
        baseUrl,
        companyName: `${providerLabel} (HTTP ${res.status})`,
        enabledOps: ["DEPOSIT"],
        depositsReady: true,
        payoutsReady: false,
        depositProviders: [{ provider: provider.toUpperCase(), displayName: providerLabel, status: "OPERATIONAL" }],
        payoutProviders: [],
        providers: [],
        rwaBalance: null,
        balances: [],
        warnings: [],
      };
    } catch (e: any) {
      return {
        ok: false, provider, env: runtime.config.env, baseUrl,
        enabledOps: [], depositsReady: false, payoutsReady: false,
        depositProviders: [], payoutProviders: [], providers: [], rwaBalance: null, balances: [], warnings: [],
        error: e?.message || `Could not reach ${providerLabel} (${baseUrl}).`,
      };
    }
  }

  // Default: PawaPay Merchant API v2
  const authOverride: FetchAuthOpts = {
    apiId: opts?.apiId,
    overrideToken,
    overrideEnv,
    allowPaused: true,
  };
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
      provider,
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
      provider,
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
