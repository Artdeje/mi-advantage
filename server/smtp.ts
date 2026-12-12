// ============================================================
// Transactional SMTP email delivery (OTP verification, resets, notices).
//
// Configuration resolution order:
//   1. Super Admin Dashboard -> Settings -> Admins -> Email / SMTP Settings
//      (stored encrypted with AES-256-GCM in server-only `email_settings`).
//   2. Fallback environment variables:
//        SMTP_HOST        (default "smtp.gmail.com")
//        SMTP_PORT        (default 587; 465 enables implicit TLS)
//        SMTP_USER
//        SMTP_PASS        (Gmail 16-char App Password or SMTP password)
//        SMTP_FROM_EMAIL  (defaults to SMTP_USER)
//
// Raw SMTP passwords are NEVER logged or sent back to the browser.
// ============================================================
import nodemailer from "nodemailer";
import { getDbConfig, poolQuery } from "./db";
import { decryptSecret, encryptSecret, hasExplicitEncryptionKey, maskSecret } from "./security";

export interface SmtpConfig {
  configured: boolean;
  enabled: boolean;
  source: "database" | "env" | "none";
  host: string;
  port: number;
  username: string;
  fromEmail: string;
  fromName: string;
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

export function cleanSmtpPassword(raw: unknown, host = ""): string {
  const s = String(raw ?? "").trim();
  // Gmail App Passwords are often copied as 4x4 groups with spaces ("abcd efgh ijkl mnop").
  if (!host || /gmail|googlemail/i.test(host)) {
    return s.replace(/\s+/g, "");
  }
  return s;
}

export async function ensureEmailSchema(): Promise<void> {
  if (schemaReadyPromise) return schemaReadyPromise;
  schemaReadyPromise = (async () => {
    await poolQuery(
      `CREATE TABLE IF NOT EXISTS email_settings (
        id VARCHAR(50) PRIMARY KEY,
        host VARCHAR(255) NOT NULL DEFAULT 'smtp.gmail.com',
        port INT NOT NULL DEFAULT 587,
        username VARCHAR(255) NOT NULL DEFAULT '',
        password_enc TEXT NULL,
        pass_hint VARCHAR(32) NOT NULL DEFAULT '',
        from_email VARCHAR(255) NOT NULL DEFAULT '',
        from_name VARCHAR(120) NOT NULL DEFAULT 'Mi Advantage',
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
    }
  })().catch((err) => {
    schemaReadyPromise = null;
    throw err;
  });
  return schemaReadyPromise;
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

  const envHost = String(process.env.SMTP_HOST || "smtp.gmail.com").trim() || "smtp.gmail.com";
  const envPortNum = Number(process.env.SMTP_PORT || 587);
  const envPort = Number.isInteger(envPortNum) && envPortNum > 0 ? envPortNum : 587;
  const envUser = String(process.env.SMTP_USER || "").trim();
  const envPass = cleanSmtpPassword(process.env.SMTP_PASS || "", envHost);
  const envFrom = String(process.env.SMTP_FROM_EMAIL || envUser).trim();
  const hasEnvPassword = Boolean(envUser && envPass);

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

  const dbUser = String(row?.username || "").trim();
  const dbHost = String(row?.host || envHost).trim() || envHost;
  const dbPortNum = Number(row?.port || envPort);
  const dbPort = Number.isInteger(dbPortNum) && dbPortNum > 0 ? dbPortNum : envPort;
  const dbFrom = String(row?.from_email || dbUser || envFrom).trim();
  const dbFromName = String(row?.from_name || "Mi Advantage").trim() || "Mi Advantage";
  const dbEnabled = row ? row.enabled === 1 || row.enabled === true : true;

  const useDb = Boolean(dbUser && dbPassword);
  const useEnv = !useDb && hasEnvPassword;
  const source: "database" | "env" | "none" = useDb ? "database" : useEnv ? "env" : "none";

  const host = useDb ? dbHost : useEnv ? envHost : (row?.host ? dbHost : envHost);
  const port = useDb ? dbPort : useEnv ? envPort : (row?.port ? dbPort : envPort);
  const username = useDb ? dbUser : useEnv ? envUser : dbUser;
  const password = useDb ? dbPassword : useEnv ? envPass : "";
  const fromEmail = useDb ? dbFrom : useEnv ? envFrom : (dbFrom || envFrom);
  const enabled = useDb ? dbEnabled : true;
  const configured = Boolean(host && username && password);

  const config: SmtpConfig = {
    configured,
    enabled,
    source,
    host,
    port,
    username,
    fromEmail,
    fromName: dbFromName,
    hasSavedPassword,
    hasEnvPassword,
    passHint: useDb
      ? String(row?.pass_hint || maskSecret(dbPassword))
      : useEnv
        ? maskSecret(envPass)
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
    auth: { user: opts.username.trim(), pass: opts.password },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    ...(localTest ? { ignoreTLS: true, tls: { rejectUnauthorized: false } } : {}),
  });
}

function formatSmtpFailure(err: any): { status: number; code: string; message: string } {
  const raw = String(err?.response || err?.message || err || "");
  const errCode = String(err?.code || "").toUpperCase();
  if (errCode === "EAUTH" || /\b(535|534)\b|Username and Password not accepted|Invalid login|Application-specific password required/i.test(raw)) {
    return {
      status: 502,
      code: "SMTP_AUTH_FAILED",
      message: "SMTP authentication failed. Verify the email username and App Password in SMTP Settings.",
    };
  }
  if (errCode === "ETIMEDOUT" || errCode === "ECONNREFUSED" || errCode === "ENOTFOUND" || errCode === "EHOSTUNREACH") {
    return {
      status: 502,
      code: "SMTP_UNREACHABLE",
      message: `Could not connect to SMTP server (${errCode}). Check SMTP host and port (587 or 465).`,
    };
  }
  return {
    status: 502,
    code: "SMTP_SEND_FAILED",
    message: "Failed to deliver verification email via SMTP. Check SMTP settings and recipient address.",
  };
}

export async function sendSmtpMailStrict(opts: {
  to: string;
  subject: string;
  html: string;
}): Promise<{ accepted: string[] }> {
  const { config, password } = await loadSmtpRuntime();
  if (!config.configured || !password) {
    throw new SmtpDeliveryError(
      "Email verification (SMTP) is not configured yet. Ask the administrator to configure SMTP credentials.",
      503,
      "SMTP_NOT_CONFIGURED",
    );
  }
  if (!config.enabled) {
    throw new SmtpDeliveryError(
      "SMTP email delivery is currently paused by the administrator.",
      503,
      "SMTP_DISABLED",
    );
  }

  const transporter = createTransport({
    host: config.host,
    port: config.port,
    username: config.username,
    password,
  });

  try {
    const info = await transporter.sendMail({
      from: `"${config.fromName}" <${config.fromEmail || config.username}>`,
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
    });
    const accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : [];
    return { accepted };
  } catch (err: any) {
    console.error("SMTP sendMail failure:", err?.code || "", err?.message || err);
    const formatted = formatSmtpFailure(err);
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
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  fromEmail?: string;
  fromName?: string;
  testTo?: string;
}): Promise<{
  ok: boolean;
  host: string;
  port: number;
  username: string;
  fromEmail: string;
  source: string;
  testEmailSent?: boolean;
  error?: string;
}> {
  const current = await loadSmtpRuntime(true);
  const host = String(override?.host || current.config.host || "smtp.gmail.com").trim();
  const port = Number(override?.port || current.config.port || 587);
  const username = String(override?.username || current.config.username || "").trim();
  const rawPass = override?.password !== undefined && String(override.password).trim() !== ""
    ? cleanSmtpPassword(override.password, host)
    : current.password;
  const fromEmail = String(override?.fromEmail || current.config.fromEmail || username).trim();
  const fromName = String(override?.fromName || current.config.fromName || "Mi Advantage").trim() || "Mi Advantage";

  if (!host || !username || !rawPass) {
    return {
      ok: false,
      host,
      port,
      username,
      fromEmail,
      source: override?.password ? "draft" : current.config.source,
      error: "SMTP credentials not configured (host, username/email, and password are required).",
    };
  }

  const transporter = createTransport({ host, port, username, password: rawPass });
  try {
    await transporter.verify();
    let testEmailSent = false;
    const target = String(override?.testTo || "").trim();
    if (target) {
      await transporter.sendMail({
        from: `"${fromName}" <${fromEmail || username}>`,
        to: target,
        subject: "Mi Advantage — SMTP Verification Test",
        html: `<div style="font-family:Inter,Arial,sans-serif;max-width:480px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:12px;"><h2 style="color:#059669;margin-top:0;">Mi Advantage</h2><p>Your SMTP configuration is verified and ready to send real signup OTP emails.</p><p style="font-size:12px;color:#64748b;">Host: ${host}:${port} · From: ${fromEmail || username}</p></div>`,
      });
      testEmailSent = true;
    }
    return {
      ok: true,
      host,
      port,
      username,
      fromEmail,
      source: override?.password ? "draft" : current.config.source,
      ...(testEmailSent ? { testEmailSent: true } : {}),
    };
  } catch (err: any) {
    console.error("SMTP verify error:", err?.code || "", err?.message || err);
    const formatted = formatSmtpFailure(err);
    return {
      ok: false,
      host,
      port,
      username,
      fromEmail,
      source: override?.password ? "draft" : current.config.source,
      error: formatted.message,
    };
  }
}

export async function saveSmtpSettings(
  input: {
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    fromEmail?: string;
    fromName?: string;
    enabled?: boolean;
  },
  updatedBy: string,
): Promise<SmtpConfig> {
  await ensureEmailSchema();
  const [existingRows]: any = await poolQuery("SELECT * FROM email_settings WHERE id = 'default' LIMIT 1");
  const prev = existingRows?.[0] || null;

  const host = String(input.host ?? prev?.host ?? process.env.SMTP_HOST ?? "smtp.gmail.com").trim();
  if (!host || host.length > 255 || /\s/.test(host)) {
    throw new SmtpDeliveryError("Valid SMTP host is required (e.g. smtp.gmail.com).", 400, "INVALID_HOST");
  }

  const port = Number(input.port ?? prev?.port ?? process.env.SMTP_PORT ?? 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SmtpDeliveryError("SMTP port must be between 1 and 65535 (typically 587 or 465).", 400, "INVALID_PORT");
  }

  const username = String(input.username ?? prev?.username ?? "").trim();
  const fromEmail = String(input.fromEmail ?? prev?.from_email ?? username).trim();
  const fromName = String(input.fromName ?? prev?.from_name ?? "Mi Advantage").trim().slice(0, 120) || "Mi Advantage";
  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : prev ? Boolean(prev.enabled) : true;

  let encPass: string | null = prev?.password_enc || null;
  let passHint: string = prev?.pass_hint || "";
  if (input.password !== undefined && String(input.password).trim() !== "") {
    const clean = cleanSmtpPassword(input.password, host);
    if (clean.length < 4) {
      throw new SmtpDeliveryError("SMTP password looks too short.", 400, "INVALID_PASSWORD");
    }
    encPass = encryptSecret(clean);
    passHint = maskSecret(clean);
  }

  if (prev) {
    await poolQuery(
      `UPDATE email_settings
          SET host = ?, port = ?, username = ?, password_enc = ?, pass_hint = ?,
              from_email = ?, from_name = ?, enabled = ?, updated_by = ?
        WHERE id = 'default'`,
      [host, port, username, encPass, passHint, fromEmail, fromName, enabled ? 1 : 0, updatedBy],
    );
  } else {
    await poolQuery(
      `INSERT INTO email_settings
         (id, host, port, username, password_enc, pass_hint, from_email, from_name, enabled, updated_by)
       VALUES ('default', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [host, port, username, encPass, passHint, fromEmail, fromName, enabled ? 1 : 0, updatedBy],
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
