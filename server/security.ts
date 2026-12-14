// ============================================================
// Shared security primitives:
//  - Rate limiter with automatic stale-entry eviction
//  - Cryptographically secure OTP / PIN generation (crypto.randomInt)
//  - Timing-safe string comparison & HMAC short-lived PIN verification tokens
//  - bcrypt password hashing & verification
//  - Response field sanitization (never leak passwords or public PINs/PII)
// ============================================================
import crypto from "crypto";
import bcrypt from "bcryptjs";

export const SALT_ROUNDS = 10;

// Ephemeral HMAC signing key (or env override) for short-lived card PIN tokens.
const PIN_TOKEN_SECRET =
  process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const PIN_TOKEN_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function isBcryptHash(value: unknown): boolean {
  return typeof value === "string" && /^\$2[aby]\$\d{2}\$/.test(value);
}

export async function hashPassword(plain: string): Promise<string> {
  if (isBcryptHash(plain)) return plain;
  return bcrypt.hash(plain, SALT_ROUNDS);
}

export async function verifyPassword(plain: string, stored: string | null | undefined): Promise<boolean> {
  const s = String(stored || "");
  if (!s) return false;
  if (isBcryptHash(s)) {
    return bcrypt.compare(plain, s);
  }
  // Legacy plaintext fallback (only while migrating; login auto-upgrades to bcrypt).
  return timingSafeEqualStr(plain, s);
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) {
    // Compare against self to keep constant-ish timing before returning false.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function generateOtpCode(): string {
  return `MA-${crypto.randomInt(100000, 1000000)}`;
}

export function generatePin(): string {
  return String(crypto.randomInt(1000, 10000));
}

export function signPinToken(customerId: string, qrCode: string): string {
  const exp = Date.now() + PIN_TOKEN_TTL_MS;
  const payload = `${customerId}|${qrCode.toUpperCase()}|${exp}`;
  const sig = crypto
    .createHmac("sha256", PIN_TOKEN_SECRET)
    .update(payload)
    .digest("hex");
  return Buffer.from(`${payload}|${sig}`, "utf8").toString("base64url");
}

export function verifyPinToken(token: string, customerId: string, qrCode: string): boolean {
  try {
    const raw = Buffer.from(String(token || ""), "base64url").toString("utf8");
    const parts = raw.split("|");
    if (parts.length !== 4) return false;
    const [cid, code, expStr, sig] = parts;
    if (cid !== customerId || code !== qrCode.toUpperCase()) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() > exp) return false;
    const expected = crypto
      .createHmac("sha256", PIN_TOKEN_SECRET)
      .update(`${cid}|${code}|${expStr}`)
      .digest("hex");
    return timingSafeEqualStr(sig, expected);
  } catch {
    return false;
  }
}

// ---------- In-memory sliding-window rate limiter with cleanup ----------
export interface RateLimiter {
  check(key: string): { allowed: boolean; retryAfterSec: number };
  reset(key: string): void;
}

export function createRateLimiter(opts: { windowMs: number; max: number }): RateLimiter {
  const store = new Map<string, number[]>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, hits] of store) {
      const fresh = hits.filter((t) => now - t < opts.windowMs);
      if (fresh.length === 0) store.delete(k);
      else store.set(k, fresh);
    }
  }, Math.max(60_000, opts.windowMs));
  if (typeof (timer as any).unref === "function") (timer as any).unref();

  return {
    check(key: string) {
      const now = Date.now();
      const fresh = (store.get(key) || []).filter((t) => now - t < opts.windowMs);
      if (fresh.length >= opts.max) {
        const oldest = fresh[0] || now;
        const retryAfterSec = Math.max(1, Math.ceil((opts.windowMs - (now - oldest)) / 1000));
        store.set(key, fresh);
        return { allowed: false, retryAfterSec };
      }
      fresh.push(now);
      store.set(key, fresh);
      return { allowed: true, retryAfterSec: 0 };
    },
    reset(key: string) {
      store.delete(key);
    },
  };
}

// Per-card PIN failure lockout (e.g. 5 failed tries -> 15 min lockout).
export function createLockoutTracker(opts: { maxFailures: number; lockoutMs: number }) {
  const failures = new Map<string, { count: number; lockedUntil: number; lastAt: number }>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of failures) {
      if (now - v.lastAt > opts.lockoutMs * 2) failures.delete(k);
    }
  }, 5 * 60_000);
  if (typeof (timer as any).unref === "function") (timer as any).unref();

  return {
    isLocked(key: string): { locked: boolean; retryAfterSec: number } {
      const v = failures.get(key);
      if (!v) return { locked: false, retryAfterSec: 0 };
      const now = Date.now();
      if (v.lockedUntil > now) {
        return { locked: true, retryAfterSec: Math.ceil((v.lockedUntil - now) / 1000) };
      }
      if (v.lockedUntil > 0 && v.lockedUntil <= now) {
        failures.delete(key);
      }
      return { locked: false, retryAfterSec: 0 };
    },
    recordFailure(key: string) {
      const now = Date.now();
      const v = failures.get(key) || { count: 0, lockedUntil: 0, lastAt: now };
      if (now - v.lastAt > opts.lockoutMs) v.count = 0;
      v.count += 1;
      v.lastAt = now;
      if (v.count >= opts.maxFailures) {
        v.lockedUntil = now + opts.lockoutMs;
      }
      failures.set(key, v);
    },
    clear(key: string) {
      failures.delete(key);
    },
  };
}

// ---------- Output sanitization ----------
const PUBLIC_CUSTOMER_FIELDS = [
  "id",
  "name",
  "qr_code",
  "valid_until",
  "card_status",
  "subscription_status",
  "customer_type",
  "created_at",
] as const;

export function sanitizeRow(
  table: string,
  row: any,
  session?: { role: "admin" | "shop"; adminRole?: string },
): any {
  if (!row || typeof row !== "object") return row;
  if (table === "admins") {
    const { password: _pw, ...safe } = row;
    return safe;
  }
  if (table === "shops") {
    if (!session) {
      const { password: _pw, contract: _c, rdb_certificate: _r, ...safe } = row;
      return safe;
    }
    const { password: _pw, ...safe } = row;
    return safe;
  }
  if (table === "customers") {
    const hasPin = Boolean(row.activation_pin && String(row.activation_pin).trim());
    if (!session) {
      // Public scan lookup: never expose activation_pin, email, phone, or referee_number.
      const safe: Record<string, any> = {};
      for (const k of PUBLIC_CUSTOMER_FIELDS) {
        if (k in row) safe[k] = row[k];
      }
      safe.has_pin = hasPin;
      return safe;
    }
    if (session.role === "shop") {
      // Shops verify card PIN server-side — never send raw activation_pin to a shop browser.
      const { activation_pin: _pin, ...safe } = row;
      return { ...safe, has_pin: hasPin };
    }
    // Admin / manager dashboard keeps activation_pin so staff can read/reissue member PINs.
    return { ...row, has_pin: hasPin };
  }
  return row;
}

export function sanitizeRows<T>(
  table: string,
  data: T,
  session?: { role: "admin" | "shop"; adminRole?: string },
): T {
  if (data === null || data === undefined) return data;
  if (Array.isArray(data)) return data.map((r) => sanitizeRow(table, r, session)) as unknown as T;
  return sanitizeRow(table, data, session) as T;
}

export function clientIpOf(req: {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}): string {
  const cfIp = req.headers?.["cf-connecting-ip"];
  if (typeof cfIp === "string" && cfIp.trim()) return cfIp.trim();
  const xff = req.headers?.["x-forwarded-for"];
  const rawXff = Array.isArray(xff) ? xff[0] : xff;
  if (typeof rawXff === "string" && rawXff.trim()) {
    const first = rawXff.split(",")[0].trim();
    if (first) return first;
  }
  return String(req.ip || req.socket?.remoteAddress || "unknown");
}

// ---------- Secret encryption at rest (AES-256-GCM) ----------
function getExplicitSecretKey(): Buffer | null {
  const raw = (process.env.SETTINGS_ENCRYPTION_KEY || process.env.SESSION_SECRET || "").trim();
  if (!raw) return null;
  return crypto
    .createHash("sha256")
    .update(`mi-advantage:settings-key:v1:${raw}`, "utf8")
    .digest();
}

function getFallbackSecretKey(): Buffer {
  // Stable across restarts on the same deployment so tokens stored via the
  // Admin Dashboard remain decryptable even if SETTINGS_ENCRYPTION_KEY isn't set.
  const seed = [
    process.env.MYSQL_PASSWORD || process.env.DB_PASSWORD || "",
    process.env.DATABASE_URL || process.env.MYSQL_URL || "",
    process.env.MYSQL_USER || process.env.DB_USER || "",
    process.env.MYSQL_DATABASE || process.env.DB_NAME || "",
  ].join("|");
  return crypto
    .createHash("sha256")
    .update(`mi-advantage:settings-db:v1:${seed}`, "utf8")
    .digest();
}

export function hasExplicitEncryptionKey(): boolean {
  return Boolean((process.env.SETTINGS_ENCRYPTION_KEY || process.env.SESSION_SECRET || "").trim());
}

export function encryptSecret(plain: string): string {
  const explicit = getExplicitSecretKey();
  const tagMode = explicit ? "v1k" : "v1d";
  const key = explicit || getFallbackSecretKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `enc:${tagMode}:${iv.toString("base64url")}:${authTag.toString("base64url")}:${enc.toString("base64url")}`;
}

/** Returns decrypted string, or null if encrypted data cannot be decrypted with current key. */
export function decryptSecret(stored: string | null | undefined): string | null {
  const s = String(stored || "").trim();
  if (!s) return "";
  if (!s.startsWith("enc:")) return null;
  const parts = s.split(":");
  if (parts.length !== 5) return null;
  const [, mode, ivB64, tagB64, dataB64] = parts;
  const candidates: Buffer[] = [];
  if (mode === "v1k") {
    const k = getExplicitSecretKey();
    if (k) candidates.push(k);
  } else if (mode === "v1d") {
    candidates.push(getFallbackSecretKey());
    const k = getExplicitSecretKey();
    if (k) candidates.push(k);
  } else {
    return null;
  }
  const iv = Buffer.from(ivB64, "base64url");
  const authTag = Buffer.from(tagB64, "base64url");
  const data = Buffer.from(dataB64, "base64url");
  for (const key of candidates) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(authTag);
      const dec = Buffer.concat([decipher.update(data), decipher.final()]);
      return dec.toString("utf8");
    } catch {
      // try next candidate key
    }
  }
  return null;
}

export function maskSecret(secret: string): string {
  const s = String(secret || "").trim();
  if (!s) return "";
  if (s.length >= 12) return `${s.slice(0, 4)}••••${s.slice(-4)}`;
  if (s.length >= 6) return `••••${s.slice(-4)}`;
  return "••••";
}

