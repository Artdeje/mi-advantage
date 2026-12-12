// ============================================================
// Transactional email delivery (OTP verification, resets, notices).
//
// Supported providers (`email_settings.provider`):
//   1. "smtp"        — Nodemailer SMTP (IPv4-forced; ports 2525 / 587 / 465).
//                      Note: Render Free Web Services block outbound 25/465/587;
//                      HTTPS 443 providers below bypass that block cleanly.
//   2. "brevo"       — Brevo Transactional Email HTTP API (HTTPS port 443).
//   3. "resend"      — Resend HTTP API (HTTPS port 443).
//   4. "apps_script" — Google Apps Script Web App relay (HTTPS port 443).
//
// Raw passwords / API keys are NEVER logged or sent back to the browser.
// ============================================================
import dns from "dns/promises";
import net from "net";
import nodemailer from "nodemailer";
import { getDbConfig, poolQuery } from "./db";
import { decryptSecret, encryptSecret, hasExplicitEncryptionKey, maskSecret } from "./security";

export type EmailProvider = "smtp" | "brevo" | "resend" | "apps_script";

export interface SmtpConfig {
  configured: boolean;
  enabled: boolean;
  source: "database" | "env" | "none";
  provider: EmailProvider;
  host: string;
  port: number;
  username: string;
  fromEmail: string;
  fromName: string;
  webhookUrl: string;
  hasSavedPassword: boolean;
  hasEnvPassword: boolean;
  passHint: string;
  updatedBy: string;
  updatedAt: string | null;
  decryptError: boolean;
  encryptionKeyConfigured: boolean;
}

export class SmtpDeliveryError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 502, code = "SMTP_ERROR") {
    super(message);
    this.name = "SmtpDeliveryError";
    this.status = status;
    this.code = code;
  }
}

const CACHE_TTL_MS = 30_000;
let schemaReadyPromise: Promise<void> | null = null;
let cachedRuntime: { expiresAt: number; config: SmtpConfig; password: string } | null = null;

export function invalidateSmtpCache() {
  cachedRuntime = null;
}

export function normalizeEmailProvider(raw: unknown): EmailProvider {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "brevo" || s === "resend" || s === "apps_script") return s;
  return "smtp";
}

export function cleanSmtpPassword(raw: unknown, host = "", provider: EmailProvider = "smtp"): string {
  const s = String(raw ?? "").trim();
  // Gmail App Passwords are often copied as 4x4 groups with spaces ("abcd efgh ijkl mnop").
  if (provider === "smtp" && (!host || /gmail|googlemail/i.test(host))) {
    return s.replace(/\s+/g, "");
  }
  return s;
}

function isPrivateIp(ip: string): boolean {
  const clean = ip.replace(/^::ffff:/i, "");
  if (net.isIPv4(clean)) {
    const parts = clean.split(".").map((n) => Number(n));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (net.isIPv6(clean)) {
    const low = clean.toLowerCase();
    if (low === "::" || low === "::1") return true;
    if (low.startsWith("fc") || low.startsWith("fd")) return true; // ULA
    if (low.startsWith("fe8") || low.startsWith("fe9") || low.startsWith("fea") || low.startsWith("feb")) return true; // link-local
    return false;
  }
  return true;
}

export async function validateWebhookUrl(rawUrl: string): Promise<string> {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    throw new SmtpDeliveryError("Apps Script Web App URL is required.", 400, "INVALID_WEBHOOK_URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SmtpDeliveryError("Invalid HTTPS URL for Apps Script relay.", 400, "INVALID_WEBHOOK_URL");
  }
  if (parsed.protocol !== "https:") {
    throw new SmtpDeliveryError("Webhook / Apps Script URL must use https://.", 400, "INVALID_WEBHOOK_URL");
  }
  if (parsed.username || parsed.password) {
    throw new SmtpDeliveryError("URL credentials are not allowed.", 400, "INVALID_WEBHOOK_URL");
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
    throw new SmtpDeliveryError("Private or IP-literal webhook hosts are not allowed.", 400, "INVALID_WEBHOOK_URL");
  }
  let addrs: { address: string }[];
  try {
    addrs = await dns.lookup(hostname, { all: true });
  } catch {
    throw new SmtpDeliveryError(`Could not resolve webhook host "${hostname}".`, 400, "INVALID_WEBHOOK_URL");
  }
  if (!addrs || addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) {
    throw new SmtpDeliveryError("Webhook host resolves to a restricted network address.", 400, "INVALID_WEBHOOK_URL");
  }
  return parsed.toString();
}

export async function ensureEmailSchema(): Promise<void> {
  if (schemaReadyPromise) return schemaReadyPromise;
  schemaReadyPromise = (async () => {
    await poolQuery(
      `CREATE TABLE IF NOT EXISTS email_settings (
        id VARCHAR(50) PRIMARY KEY,
        provider VARCHAR(32) NOT NULL DEFAULT 'smtp',
        host VARCHAR(255) NOT NULL DEFAULT 'smtp.gmail.com',
        port INT NOT NULL DEFAULT 587,
        username VARCHAR(255) NOT NULL DEFAULT '',
        password_enc TEXT NULL,
        pass_hint VARCHAR(32) NOT NULL DEFAULT '',
        from_email VARCHAR(255) NOT NULL DEFAULT '',
        from_name VARCHAR(120) NOT NULL DEFAULT 'Mi Advantage',
        webhook_url VARCHAR(500) NOT NULL DEFAULT '',
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        updated_by VARCHAR(255) NOT NULL DEFAULT '',
        updated_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
    );

    const dbName = getDbConfig().database;
    if (dbName) {
      const [cols]: any = await poolQuery(
        "SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'verification_codes' AND COLUMN_NAME = 'payload_json'",
        [dbName],
      );
      if (!cols || cols.length === 0) {
        await poolQuery("ALTER TABLE `verification_codes` ADD COLUMN `payload_json` MEDIUMTEXT NULL");
      }
      const [esCols]: any = await poolQuery(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'email_settings' AND COLUMN_NAME IN ('provider', 'webhook_url')",
        [dbName],
      );
      const existingEsCols = new Set((esCols || []).map((r: any) => String(r.COLUMN_NAME)));
      if (!existingEsCols.has("provider")) {
        await poolQuery("ALTER TABLE `email_settings` ADD COLUMN `provider` VARCHAR(32) NOT NULL DEFAULT 'smtp'");
      }
      if (!existingEsCols.has("webhook_url")) {
        await poolQuery("ALTER TABLE `email_settings` ADD COLUMN `webhook_url` VARCHAR(500) NOT NULL DEFAULT ''");
      }
    }
  })().catch((err) => {
    schemaReadyPromise = null;
    throw err;
  });
  return schemaReadyPromise;
}

function isProviderConfigured(opts: {
  provider: EmailProvider;
  host: string;
  username: string;
  password: string;
  fromEmail: string;
  webhookUrl: string;
}): boolean {
  if (opts.provider === "smtp") {
    return Boolean(opts.host && opts.username && opts.password);
  }
  if (opts.provider === "brevo" || opts.provider === "resend") {
    return Boolean(opts.password && (opts.fromEmail || opts.username));
  }
  if (opts.provider === "apps_script") {
    return Boolean(opts.webhookUrl);
  }
  return false;
}

export async function loadSmtpRuntime(forceRefresh = false): Promise<{
  config: SmtpConfig;
  password: string;
}> {
  const now = Date.now();
  if (!forceRefresh && cachedRuntime && cachedRuntime.expiresAt > now) {
    return { config: cachedRuntime.config, password: cachedRuntime.password };
  }

  await ensureEmailSchema();

  const envBrevoKey = String(process.env.BREVO_API_KEY || "").trim();
  const envResendKey = String(process.env.RESEND_API_KEY || "").trim();
  const envWebhookUrl = String(process.env.APPS_SCRIPT_URL || process.env.EMAIL_WEBHOOK_URL || "").trim();
  const envWebhookSecret = String(process.env.APPS_SCRIPT_SECRET || process.env.EMAIL_WEBHOOK_SECRET || "").trim();

  const envHost = String(process.env.SMTP_HOST || "smtp.gmail.com").trim() || "smtp.gmail.com";
  const envPortNum = Number(process.env.SMTP_PORT || 587);
  const envPort = Number.isInteger(envPortNum) && envPortNum > 0 ? envPortNum : 587;
  const envUser = String(process.env.SMTP_USER || "").trim();
  const envPass = cleanSmtpPassword(process.env.SMTP_PASS || "", envHost, "smtp");
  const envFrom = String(process.env.SMTP_FROM_EMAIL || process.env.EMAIL_FROM || envUser).trim();

  let envProvider: EmailProvider = "smtp";
  let envSecret = envPass;
  if (envBrevoKey && envFrom) {
    envProvider = "brevo";
    envSecret = envBrevoKey;
  } else if (envResendKey && envFrom) {
    envProvider = "resend";
    envSecret = envResendKey;
  } else if (envWebhookUrl) {
    envProvider = "apps_script";
    envSecret = envWebhookSecret;
  }

  const hasEnvPassword =
    envProvider === "apps_script"
      ? Boolean(envWebhookUrl)
      : Boolean(envSecret && (envProvider === "smtp" ? envUser : envFrom));

  let row: any = null;
  try {
    const [rows]: any = await poolQuery("SELECT * FROM email_settings WHERE id = 'default' LIMIT 1");
    row = rows?.[0] || null;
  } catch {
    row = null;
  }

  let dbPassword = "";
  let decryptError = false;
  const hasSavedPassword = Boolean(row?.password_enc && String(row.password_enc).trim());
  if (hasSavedPassword) {
    const dec = decryptSecret(row.password_enc);
    if (dec === null) decryptError = true;
    else dbPassword = dec;
  }

  const dbProvider: EmailProvider = normalizeEmailProvider(row?.provider);
  const dbUser = String(row?.username || "").trim();
  const dbHost = String(row?.host || envHost).trim() || envHost;
  const dbPortNum = Number(row?.port || envPort);
  const dbPort = Number.isInteger(dbPortNum) && dbPortNum > 0 ? dbPortNum : envPort;
  const dbFrom = String(row?.from_email || dbUser || envFrom).trim();
  const dbFromName = String(row?.from_name || "Mi Advantage").trim() || "Mi Advantage";
  const dbWebhookUrl = String(row?.webhook_url || "").trim();
  const dbEnabled = row ? row.enabled === 1 || row.enabled === true : true;

  const dbConfigured = isProviderConfigured({
    provider: dbProvider,
    host: dbHost,
    username: dbUser,
    password: dbPassword,
    fromEmail: dbFrom,
    webhookUrl: dbWebhookUrl,
  });

  const useDb = dbConfigured;
  const useEnv = !useDb && hasEnvPassword;
  const source: "database" | "env" | "none" = useDb ? "database" : useEnv ? "env" : "none";

  const provider = useDb ? dbProvider : useEnv ? envProvider : (row ? dbProvider : "smtp");
  const host = useDb ? dbHost : useEnv ? envHost : (row?.host ? dbHost : envHost);
  const port = useDb ? dbPort : useEnv ? envPort : (row?.port ? dbPort : envPort);
  const username = useDb ? dbUser : useEnv ? envUser : dbUser;
  const password = useDb ? dbPassword : useEnv ? envSecret : "";
  const fromEmail = useDb ? dbFrom : useEnv ? envFrom : (dbFrom || envFrom);
  const webhookUrl = useDb ? dbWebhookUrl : useEnv ? envWebhookUrl : dbWebhookUrl;
  const enabled = useDb ? dbEnabled : true;
  const configured = useDb || useEnv;

  const config: SmtpConfig = {
    configured,
    enabled,
    source,
    provider,
    host,
    port,
    username,
    fromEmail,
    fromName: dbFromName,
    webhookUrl,
    hasSavedPassword,
    hasEnvPassword,
    passHint: useDb
      ? String(row?.pass_hint || (dbPassword ? maskSecret(dbPassword) : ""))
      : useEnv && envSecret
        ? maskSecret(envSecret)
        : String(row?.pass_hint || ""),
    updatedBy: String(row?.updated_by || ""),
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    decryptError,
    encryptionKeyConfigured: hasExplicitEncryptionKey(),
  };

  cachedRuntime = { expiresAt: now + CACHE_TTL_MS, config, password };
  return { config, password };
}

export async function loadSmtpConfig(forceRefresh = false): Promise<SmtpConfig> {
  const { config } = await loadSmtpRuntime(forceRefresh);
  return config;
}

export async function isSmtpConfigured(): Promise<boolean> {
  const cfg = await loadSmtpConfig();
  return Boolean(cfg.configured && cfg.enabled);
}

function createTransport(opts: { host: string; port: number; username: string; password: string }) {
  const localTest = /^(127\.0\.0\.1|localhost|::1)$/i.test(opts.host.trim());
  return nodemailer.createTransport({
    host: opts.host.trim(),
    port: opts.port,
    secure: opts.port === 465,
    family: 4, // Force IPv4 DNS resolution so cloud hosts without outbound IPv6 never hang
    auth: { user: opts.username.trim(), pass: opts.password },
    connectionTimeout: 7000,
    greetingTimeout: 7000,
    socketTimeout: 12000,
    ...(localTest ? { ignoreTLS: true, tls: { rejectUnauthorized: false } } : {}),
  } as any);
}

function isRenderHost(): boolean {
  return Boolean(
    process.env.RENDER ||
    process.env.RENDER_SERVICE_ID ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.RENDER_INTERNAL_HOSTNAME,
  );
}

function isConnectTimeoutOrRefused(err: any): boolean {
  const code = String(err?.code || "").toUpperCase();
  return code === "ETIMEDOUT" || code === "ECONNREFUSED" || code === "ENETUNREACH" || code === "EHOSTUNREACH";
}

function shouldFallbackToPort465(host: string, port: number, err: any): boolean {
  if (port !== 587) return false;
  if (/^(127\.0\.0\.1|localhost|::1)$/i.test(host.trim())) return false;
  return isConnectTimeoutOrRefused(err);
}

function formatSmtpFailure(err: any, host = "", port = 587): { status: number; code: string; message: string } {
  if (err instanceof SmtpDeliveryError) {
    return { status: err.status, code: err.code, message: err.message };
  }
  const raw = String(err?.response || err?.message || err || "");
  const errCode = String(err?.code || "").toUpperCase();
  if (errCode === "EAUTH" || /\b(535|534)\b|Username and Password not accepted|Invalid login|Application-specific password required/i.test(raw)) {
    return {
      status: 502,
      code: "SMTP_AUTH_FAILED",
      message: "SMTP authentication failed. Verify the email username and App Password in Email Settings.",
    };
  }
  if (errCode === "ETIMEDOUT" || errCode === "ECONNREFUSED" || errCode === "ENOTFOUND" || errCode === "EHOSTUNREACH" || errCode === "ENETUNREACH") {
    const blockedStandardPort = [25, 465, 587].includes(Number(port));
    const onRender = isRenderHost();
    if (errCode === "ETIMEDOUT" && blockedStandardPort && (onRender || /gmail|hostinger/i.test(host))) {
      return {
        status: 502,
        code: "SMTP_UNREACHABLE",
        message: onRender
          ? `SMTP connection timed out (${errCode} on ${host}:${port}). Render Free Web Services block outbound SMTP ports 25, 465, and 587 even when your App Password is valid. Switch Email Delivery in Edit to Brevo API, Resend API, or Gmail Apps Script (HTTPS port 443), use SMTP port 2525, or upgrade Render to a paid instance.`
          : `Could not connect to SMTP server (${errCode} on ${host}:${port}). If hosted on Render Free tier (which blocks ports 25/465/587), switch Email Delivery to Brevo API, Resend API, or Gmail Apps Script (HTTPS 443). Otherwise check host and port (587, 465, or 2525).`,
      };
    }
    return {
      status: 502,
      code: "SMTP_UNREACHABLE",
      message: `Could not connect to SMTP server (${errCode}). Check SMTP host and port (587, 465, or 2525).`,
    };
  }
  return {
    status: 502,
    code: "SMTP_SEND_FAILED",
    message: "Failed to deliver verification email. Check Email Settings and recipient address.",
  };
}

async function postAppsScriptWebhook(
  rawUrl: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  let currentUrl = await validateWebhookUrl(rawUrl);
  let method: "POST" | "GET" = "POST";
  let body: string | undefined = JSON.stringify(payload);

  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(currentUrl, {
      method,
      headers: method === "POST" ? { "Content-Type": "application/json", Accept: "application/json" } : { Accept: "application/json" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = await validateWebhookUrl(nextUrl);
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        method = "GET";
        body = undefined;
      }
      continue;
    }

    const text = await res.text().catch(() => "");
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      return {
        ok: false,
        error: parsed?.error || `Apps Script relay returned HTTP ${res.status}.`,
      };
    }
    if (parsed && parsed.ok === false) {
      return { ok: false, error: parsed.error || "Apps Script relay rejected the request." };
    }
    if (!parsed && /Sign in|ServiceLogin|accounts\.google\.com/i.test(text)) {
      return {
        ok: false,
        error: "Apps Script Web App requires 'Who has access: Anyone' in Deploy -> Manage deployments.",
      };
    }
    return { ok: true };
  }
  return { ok: false, error: "Too many redirects from Apps Script Web App URL." };
}

async function sendViaBrevoApi(opts: {
  apiKey: string;
  fromEmail: string;
  fromName: string;
  to: string;
  subject: string;
  html: string;
}): Promise<{ accepted: string[] }> {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      "api-key": opts.apiKey.trim(),
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      sender: { name: opts.fromName, email: opts.fromEmail },
      to: [{ email: opts.to }],
      subject: opts.subject,
      htmlContent: opts.html,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new SmtpDeliveryError("Brevo API key was rejected (HTTP 401/403). Check your Brevo v3 API key.", 502, "BREVO_AUTH_FAILED");
    }
    throw new SmtpDeliveryError(
      data?.message || `Brevo API error (HTTP ${res.status}). Check your verified sender email (${opts.fromEmail}).`,
      502,
      "BREVO_SEND_FAILED",
    );
  }
  return { accepted: [opts.to] };
}

async function verifyBrevoApi(apiKey: string): Promise<void> {
  const res = await fetch("https://api.brevo.com/v3/account", {
    headers: { "api-key": apiKey.trim(), Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (res.status === 401 || res.status === 403) {
    throw new SmtpDeliveryError("Brevo API key was rejected (HTTP 401/403). Paste a Brevo v3 API key (xkeysib-...).", 502, "BREVO_AUTH_FAILED");
  }
  if (!res.ok) {
    throw new SmtpDeliveryError(`Brevo API account check failed (HTTP ${res.status}).`, 502, "BREVO_VERIFY_FAILED");
  }
}

async function sendViaResendApi(opts: {
  apiKey: string;
  fromEmail: string;
  fromName: string;
  to: string;
  subject: string;
  html: string;
}): Promise<{ accepted: string[] }> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.apiKey.trim()}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      from: `${opts.fromName} <${opts.fromEmail}>`,
      to: [opts.to],
      subject: opts.subject,
      html: opts.html,
    }),
    signal: AbortSignal.timeout(15000),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new SmtpDeliveryError("Resend API key was rejected (HTTP 401/403). Check your Resend API key.", 502, "RESEND_AUTH_FAILED");
    }
    throw new SmtpDeliveryError(
      data?.message || `Resend API error (HTTP ${res.status}). Check sender domain/address (${opts.fromEmail}).`,
      502,
      "RESEND_SEND_FAILED",
    );
  }
  return { accepted: [opts.to] };
}

async function verifyResendApi(apiKey: string): Promise<void> {
  const res = await fetch("https://api.resend.com/domains", {
    headers: { Authorization: `Bearer ${apiKey.trim()}`, Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (res.status === 401) {
    throw new SmtpDeliveryError("Resend API key was rejected (HTTP 401). Check your Resend API key.", 502, "RESEND_AUTH_FAILED");
  }
  if (res.status === 403) {
    // Resend "sending-only" scoped API keys legitimately return 403 or restricted on /domains — allow and verify by sending test email if needed.
    return;
  }
  if (!res.ok) {
    throw new SmtpDeliveryError(`Resend API check failed (HTTP ${res.status}).`, 502, "RESEND_VERIFY_FAILED");
  }
}

export async function sendSmtpMailStrict(opts: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ accepted: string[] }> {
  const { config, password } = await loadSmtpRuntime();
  if (!config.configured) {
    throw new SmtpDeliveryError(
      "Email verification is not configured yet. Ask the administrator to configure Email Settings.",
      503,
      "SMTP_NOT_CONFIGURED",
    );
  }
  if (!config.enabled) {
    throw new SmtpDeliveryError(
      "Email delivery is currently paused by the administrator.",
      503,
      "SMTP_DISABLED",
    );
  }

  const fromEmail = config.fromEmail || config.username;

  if (config.provider === "brevo") {
    return sendViaBrevoApi({
      apiKey: password,
      fromEmail,
      fromName: config.fromName,
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
    });
  }

  if (config.provider === "resend") {
    return sendViaResendApi({
      apiKey: password,
      fromEmail,
      fromName: config.fromName,
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
    });
  }

  if (config.provider === "apps_script") {
    const out = await postAppsScriptWebhook(config.webhookUrl, {
      action: "send",
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      fromName: config.fromName,
      ...(password ? { secret: password } : {}),
    });
    if (!out.ok) {
      throw new SmtpDeliveryError(out.error || "Apps Script relay failed.", 502, "APPS_SCRIPT_SEND_FAILED");
    }
    return { accepted: [opts.to] };
  }

  // Default: SMTP via Nodemailer (IPv4 forced, with automatic 587 -> 465 retry on connect timeout)
  const mail = {
    from: `"${config.fromName}" <${fromEmail}>`,
    to: opts.to,
    subject: opts.subject,
    html: opts.html,
  };

  try {
    const info = await createTransport({
      host: config.host,
      port: config.port,
      username: config.username,
      password,
    }).sendMail(mail);
    const accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : [];
    return { accepted };
  } catch (err: any) {
    if (shouldFallbackToPort465(config.host, config.port, err)) {
      try {
        const info = await createTransport({
          host: config.host,
          port: 465,
          username: config.username,
          password,
        }).sendMail(mail);
        const accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : [];
        return { accepted };
      } catch (err465: any) {
        console.error("SMTP sendMail failure (587 & 465):", err465?.code || "", err465?.message || err465);
        const formatted = formatSmtpFailure(err465, config.host, 465);
        throw new SmtpDeliveryError(formatted.message, formatted.status, formatted.code);
      }
    }
    console.error("SMTP sendMail failure:", err?.code || "", err?.message || err);
    const formatted = formatSmtpFailure(err, config.host, config.port);
    throw new SmtpDeliveryError(formatted.message, formatted.status, formatted.code);
  }
}

export async function sendSmtpMailBestEffort(opts: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ sent: boolean; error: string | null; code?: string }> {
  try {
    await sendSmtpMailStrict(opts);
    return { sent: true, error: null };
  } catch (err: any) {
    return {
      sent: false,
      error: err?.message || "Failed to send email.",
      code: err?.code || "SMTP_ERROR",
    };
  }
}

export async function verifySmtpConnection(override?: {
  provider?: EmailProvider;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  fromEmail?: string;
  fromName?: string;
  webhookUrl?: string;
  testTo?: string;
}): Promise<{
  ok: boolean;
  provider: EmailProvider;
  host: string;
  port: number;
  username: string;
  fromEmail: string;
  webhookUrl?: string;
  source: string;
  testEmailSent?: boolean;
  error?: string;
}> {
  const current = await loadSmtpRuntime(true);
  const provider = override?.provider ? normalizeEmailProvider(override.provider) : current.config.provider;
  const host = String(override?.host || current.config.host || "smtp.gmail.com").trim();
  const port = Number(override?.port || current.config.port || 587);
  const username = String(override?.username || current.config.username || "").trim();
  const sameProvider = provider === current.config.provider;
  const rawPass = override?.password !== undefined && String(override.password).trim() !== ""
    ? cleanSmtpPassword(override.password, host, provider)
    : sameProvider
      ? current.password
      : "";
  const fromEmail = String(override?.fromEmail || current.config.fromEmail || username).trim();
  const fromName = String(override?.fromName || current.config.fromName || "Mi Advantage").trim() || "Mi Advantage";
  const webhookUrl = String(override?.webhookUrl ?? current.config.webhookUrl ?? "").trim();
  const target = String(override?.testTo || "").trim();
  const src = override?.password || override?.webhookUrl ? "draft" : current.config.source;

  const testHtml = `<div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;"><h2 style="color:#059669;margin-top:0;">Mi Advantage</h2><p>Your email configuration (${provider}) is verified and ready to send real signup OTP emails.</p><p style="font-size:12px;color:#64748b;">From: ${fromEmail || username || "Apps Script Gmail"}</p></div>`;

  if (provider === "brevo") {
    if (!rawPass || !fromEmail) {
      return {
        ok: false, provider, host, port, username, fromEmail, source: src,
        error: "Brevo API key and verified From Email are required.",
      };
    }
    try {
      await verifyBrevoApi(rawPass);
      let testEmailSent = false;
      if (target) {
        await sendViaBrevoApi({
          apiKey: rawPass,
          fromEmail,
          fromName,
          to: target,
          subject: "Mi Advantage — Brevo API Verification Test",
          html: testHtml,
        });
        testEmailSent = true;
      }
      return { ok: true, provider, host, port, username, fromEmail, source: src, ...(testEmailSent ? { testEmailSent: true } : {}) };
    } catch (err: any) {
      return { ok: false, provider, host, port, username, fromEmail, source: src, error: err?.message || "Brevo API check failed." };
    }
  }

  if (provider === "resend") {
    if (!rawPass || !fromEmail) {
      return {
        ok: false, provider, host, port, username, fromEmail, source: src,
        error: "Resend API key and verified From Email are required.",
      };
    }
    try {
      await verifyResendApi(rawPass);
      let testEmailSent = false;
      if (target) {
        await sendViaResendApi({
          apiKey: rawPass,
          fromEmail,
          fromName,
          to: target,
          subject: "Mi Advantage — Resend API Verification Test",
          html: testHtml,
        });
        testEmailSent = true;
      }
      return { ok: true, provider, host, port, username, fromEmail, source: src, ...(testEmailSent ? { testEmailSent: true } : {}) };
    } catch (err: any) {
      return { ok: false, provider, host, port, username, fromEmail, source: src, error: err?.message || "Resend API check failed." };
    }
  }

  if (provider === "apps_script") {
    try {
      const validUrl = await validateWebhookUrl(webhookUrl);
      const res = await postAppsScriptWebhook(validUrl, {
        action: target ? "send" : "ping",
        ...(target ? { to: target, subject: "Mi Advantage — Apps Script Verification Test", html: testHtml, fromName } : {}),
        ...(rawPass ? { secret: rawPass } : {}),
      });
      if (!res.ok) {
        return { ok: false, provider, host, port, username, fromEmail, webhookUrl: validUrl, source: src, error: res.error || "Apps Script verification failed." };
      }
      return {
        ok: true,
        provider,
        host,
        port,
        username,
        fromEmail,
        webhookUrl: validUrl,
        source: src,
        ...(target ? { testEmailSent: true } : {}),
      };
    } catch (err: any) {
      return { ok: false, provider, host, port, username, fromEmail, webhookUrl, source: src, error: err?.message || "Apps Script verification failed." };
    }
  }

  if (!host || !username || !rawPass) {
    return {
      ok: false,
      provider,
      host,
      port,
      username,
      fromEmail,
      source: src,
      error: "SMTP credentials not configured (host, username/email, and password are required).",
    };
  }

  const runVerifyOnPort = async (tryPort: number) => {
    const transporter = createTransport({ host, port: tryPort, username, password: rawPass });
    await transporter.verify();
    let testEmailSent = false;
    if (target) {
      await transporter.sendMail({
        from: `"${fromName}" <${fromEmail || username}>`,
        to: target,
        subject: "Mi Advantage — SMTP Verification Test",
        html: testHtml,
      });
      testEmailSent = true;
    }
    return { testEmailSent, usedPort: tryPort };
  };

  try {
    const out = await runVerifyOnPort(port);
    return {
      ok: true,
      provider,
      host,
      port: out.usedPort,
      username,
      fromEmail,
      source: src,
      ...(out.testEmailSent ? { testEmailSent: true } : {}),
    };
  } catch (err: any) {
    if (shouldFallbackToPort465(host, port, err)) {
      try {
        const out465 = await runVerifyOnPort(465);
        return {
          ok: true,
          provider,
          host,
          port: out465.usedPort,
          username,
          fromEmail,
          source: src,
          ...(out465.testEmailSent ? { testEmailSent: true } : {}),
        };
      } catch (err465: any) {
        console.error("SMTP verify error (587 & 465):", err465?.code || "", err465?.message || err465);
        const formatted = formatSmtpFailure(err465, host, port);
        return { ok: false, provider, host, port, username, fromEmail, source: src, error: formatted.message };
      }
    }
    console.error("SMTP verify error:", err?.code || "", err?.message || err);
    const formatted = formatSmtpFailure(err, host, port);
    return { ok: false, provider, host, port, username, fromEmail, source: src, error: formatted.message };
  }
}

export async function saveSmtpSettings(
  input: {
    provider?: EmailProvider;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    fromEmail?: string;
    fromName?: string;
    webhookUrl?: string;
    enabled?: boolean;
  },
  updatedBy: string,
): Promise<SmtpConfig> {
  await ensureEmailSchema();
  const [existingRows]: any = await poolQuery("SELECT * FROM email_settings WHERE id = 'default' LIMIT 1");
  const prev = existingRows?.[0] || null;
  const prevProvider = normalizeEmailProvider(prev?.provider);
  const provider = input.provider ? normalizeEmailProvider(input.provider) : prevProvider;

  const host = String(input.host ?? prev?.host ?? process.env.SMTP_HOST ?? "smtp.gmail.com").trim() || "smtp.gmail.com";
  if (provider === "smtp" && (!host || host.length > 255 || /\s/.test(host))) {
    throw new SmtpDeliveryError("Valid SMTP host is required (e.g. smtp.gmail.com).", 400, "INVALID_HOST");
  }

  const port = Number(input.port ?? prev?.port ?? process.env.SMTP_PORT ?? 587);
  if (provider === "smtp" && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new SmtpDeliveryError("SMTP port must be between 1 and 65535 (e.g. 587, 465, or 2525).", 400, "INVALID_PORT");
  }

  const username = String(input.username ?? prev?.username ?? "").trim();
  const fromEmail = String(input.fromEmail ?? prev?.from_email ?? username).trim();
  const fromName = String(input.fromName ?? prev?.from_name ?? "Mi Advantage").trim().slice(0, 120) || "Mi Advantage";
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : prev ? Boolean(prev.enabled) : true;

  let webhookUrl = String(input.webhookUrl ?? prev?.webhook_url ?? "").trim();
  if (provider === "apps_script") {
    webhookUrl = await validateWebhookUrl(webhookUrl);
  }

  if ((provider === "brevo" || provider === "resend") && !fromEmail) {
    throw new SmtpDeliveryError("Verified From Email address is required.", 400, "INVALID_FROM_EMAIL");
  }

  // Only keep previous encrypted password if staying on the same provider.
  let encPass: string | null = provider === prevProvider ? (prev?.password_enc || null) : null;
  let passHint: string = provider === prevProvider ? (prev?.pass_hint || "") : "";
  if (input.password !== undefined && String(input.password).trim() !== "") {
    const clean = cleanSmtpPassword(input.password, host, provider);
    if (clean.length < 4) {
      throw new SmtpDeliveryError("Credential / API key looks too short.", 400, "INVALID_PASSWORD");
    }
    encPass = encryptSecret(clean);
    passHint = maskSecret(clean);
  }

  if (prev) {
    await poolQuery(
      `UPDATE email_settings
          SET provider = ?, host = ?, port = ?, username = ?, password_enc = ?, pass_hint = ?,
              from_email = ?, from_name = ?, webhook_url = ?, enabled = ?, updated_by = ?
        WHERE id = 'default'`,
      [provider, host, port, username, encPass, passHint, fromEmail, fromName, webhookUrl, enabled ? 1 : 0, updatedBy],
    );
  } else {
    await poolQuery(
      `INSERT INTO email_settings
         (id, provider, host, port, username, password_enc, pass_hint, from_email, from_name, webhook_url, enabled, updated_by)
       VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [provider, host, port, username, encPass, passHint, fromEmail, fromName, webhookUrl, enabled ? 1 : 0, updatedBy],
    );
  }

  invalidateSmtpCache();
  return loadSmtpConfig(true);
}

export async function clearSavedSmtpPassword(updatedBy: string): Promise<SmtpConfig> {
  await ensureEmailSchema();
  await poolQuery(
    "UPDATE email_settings SET password_enc = NULL, pass_hint = '', updated_by = ? WHERE id = 'default'",
    [updatedBy],
  );
  invalidateSmtpCache();
  return loadSmtpConfig(true);
}
