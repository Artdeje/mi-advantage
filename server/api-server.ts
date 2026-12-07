import "dotenv/config";
import express from "express";
import crypto from "crypto";
import nodemailer from "nodemailer";
import path from "path";
import fs from "fs";
import zlib from "zlib";
import {
  getDb,
  getDbConfig,
  poolQuery,
  sendDbError,
  dbErrorMessage,
  coerceNumerics,
  escapeLike,
  uid,
  isEmailNotNullError,
} from "./db";
import { registerReferralRoutes, safeSettle, assertRefereeChangeAllowed } from "./referrals";
import { registerDepositRoutes } from "./deposits";
import {
  clientIpOf,
  createLockoutTracker,
  createRateLimiter,
  generateOtpCode,
  generatePin,
  hashPassword,
  isBcryptHash,
  sanitizeRows,
  signPinToken,
  timingSafeEqualStr,
  verifyPassword,
  verifyPinToken,
} from "./security";

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Scoped JSON payload limits: 5 MB only for routes accepting base64 images/PDFs;
// 256 KB everywhere else to limit memory/DoS surface on auth and small endpoints.
const LARGE_BODY_PREFIXES = [
  "/api/db/auth/register-shop",
  "/api/db/shops",
  "/api/db/products",
  "/api/db/customization",
];
const jsonSmall = express.json({ limit: "256kb" });
const jsonLarge = express.json({ limit: "5mb" });
app.use((req, res, next) => {
  const needsLarge = LARGE_BODY_PREFIXES.some((p) => req.path === p || req.path.startsWith(`${p}/`));
  return (needsLarge ? jsonLarge : jsonSmall)(req, res, next);
});

// Configurable CORS allowlist (same-origin requests need no CORS header).
const ALLOWED_ORIGINS = new Set<string>(
  [
    ...(process.env.ALLOWED_ORIGINS || "").split(","),
    process.env.APP_URL || "",
  ]
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => /^https?:\/\//i.test(s)),
);

app.use((req, res, next) => {
  // Standard HTTP security headers
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  const origin = String(req.headers.origin || "").replace(/\/+$/, "");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  // Live API data must never be served from the browser cache — a revalidated
  // 304 used to wipe the admin lists. Hashed build assets are handled by the
  // static layer below and keep their long-lived immutable cache.
  if (req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  }
  if (req.method === "OPTIONS") { res.sendStatus(204); return; }
  next();
});

// gzip for JSON API responses.
app.use((req, res, next) => {
  if (req.method !== "GET") return next();
  if (!req.path.startsWith("/api/")) return next();
  if (!/\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""))) return next();
  if (res.getHeader("Content-Encoding")) return next();

  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let gzip: zlib.Gzip | null = null;
  let decided = false;

  const compressible = () => {
    const ct = String(res.getHeader("Content-Type") || "");
    return /^(application\/(json|javascript|xml)|text\/|image\/svg)/i.test(ct);
  };

  const startGzip = () => {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.removeHeader("Content-Length");
    gzip = zlib.createGzip({ level: 6 });
    gzip.on("data", (chunk: Buffer) => originalWrite(chunk));
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (res as any).write = function (chunk: any, encoding?: any, cb?: any) {
    if (!decided) {
      decided = true;
      if (res.statusCode === 200 && compressible()) startGzip();
    }
    if (!gzip) return originalWrite(chunk, encoding, cb);
    return gzip.write(chunk, encoding, cb);
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (res as any).end = function (chunk?: any, encoding?: any, cb?: any) {
    if (typeof chunk === "function") { cb = chunk; chunk = undefined; encoding = undefined; }
    if (!decided) {
      decided = true;
      if (res.statusCode === 200 && compressible()) startGzip();
    }
    if (!gzip) return originalEnd(chunk, encoding, cb);
    gzip.once("end", () => originalEnd(undefined, undefined, cb));
    if (chunk !== undefined && chunk !== null) gzip.end(chunk, encoding);
    else gzip.end();
    return res;
  };

  next();
});

// ==========================================
// DATABASE — MySQL (Hostinger) via mysql2.
// Schema lives in mysql-schema.sql (apply with `npm run db:init`).
// The API server is the only data accessor; the browser never sees DB credentials.
// ==========================================

const ALLOWED_TABLES = new Set([
  "admins", "shops", "customers", "sales", "products",
  "audit_logs", "customization", "verification_codes",
]);
function validateTable(t: string) { return ALLOWED_TABLES.has(t); }

const PUBLIC_CHECK_COLUMN_TABLES = new Set([
  "shops", "customers", "products", "sales", "customization",
]);

function isSafeIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

// --- Rate limiters (with automatic stale-entry cleanup) ---
const authRateLimit = createRateLimiter({ windowMs: 60_000, max: 10 });
const signupRateLimit = createRateLimiter({ windowMs: 60_000, max: 5 });
const cardPinIpLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const cardPinLockout = createLockoutTracker({ maxFailures: 5, lockoutMs: 15 * 60_000 });
const guestSaleRateLimit = createRateLimiter({ windowMs: 60_000, max: 20 });
const emailRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });

// ==========================================
// SESSION STORE (in-memory token map with idle + absolute expiry & revocation)
// ==========================================

interface Session {
  token: string;
  userId: string;
  role: "admin" | "shop";
  email: string;
  name: string;
  adminRole?: string;
  shopId?: string;
  issuedAt: number;
  lastActiveAt: number;
}

const sessions = new Map<string, Session>();
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24h idle timeout (sliding)
const MAX_SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7-day absolute max lifetime

function createSession(user: Omit<Session, "token" | "issuedAt" | "lastActiveAt">): Session {
  const token = crypto.randomBytes(32).toString("hex");
  const now = Date.now();
  const session: Session = { ...user, token, issuedAt: now, lastActiveAt: now };
  sessions.set(token, session);
  return session;
}

function getSession(token: string): Session | null {
  const s = sessions.get(token);
  if (!s) return null;
  const now = Date.now();
  if (now - s.lastActiveAt > SESSION_TTL || now - s.issuedAt > MAX_SESSION_TTL) {
    sessions.delete(token);
    return null;
  }
  s.lastActiveAt = now;
  return s;
}

function destroySession(token: string) { sessions.delete(token); }

function revokeUserSessions(userId: string, exceptToken?: string) {
  for (const [token, s] of sessions) {
    if (s.userId === userId && token !== exceptToken) {
      sessions.delete(token);
    }
  }
}

const sessionPurgeTimer = setInterval(() => {
  const now = Date.now();
  for (const [token, s] of sessions) {
    if (now - s.lastActiveAt > SESSION_TTL || now - s.issuedAt > MAX_SESSION_TTL) {
      sessions.delete(token);
    }
  }
}, 60 * 60 * 1000);
if (typeof (sessionPurgeTimer as any).unref === "function") (sessionPurgeTimer as any).unref();

function extractBearer(req: express.Request): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  return authHeader.substring(7);
}

// ==========================================
// AUTH MIDDLEWARE — Explicit allowlist only
// ==========================================

const PUBLIC_POST_PATHS = new Set([
  "/api/db/auth/login",
  "/api/db/auth/logout",
  "/api/db/auth/register-admin", // self-enforces super_admin or empty-DB bootstrap
  "/api/db/auth/register-shop",
  "/api/db/auth/verify-email",
  "/api/db/auth/resend-verification",
  "/api/db/auth/request-reset",
  "/api/db/auth/reset-password",
  "/api/db/auth/register-customer",
  "/api/db/auth/activate-subscription",
  "/api/db/auth/referrals",
  "/api/db/auth/verify-card-pin",
  "/api/db/auth/guest-sale",
  "/api/db/auth/predict-deposit-provider",
  "/api/db/auth/initiate-deposit",
  "/api/db/auth/deposit-status",
  "/api/pawapay/callback", // self-verifies by re-fetching status from PawaPay (deposits & payouts)
]);

declare global {
  namespace Express {
    interface Request {
      session?: Session;
    }
  }
}

function authMiddleware(req: express.Request, res: express.Response, next: express.NextFunction) {
  // Attach session opportunistically if a valid Bearer token is provided
  const rawToken = extractBearer(req);
  if (rawToken) {
    const maybe = getSession(rawToken);
    if (maybe) req.session = maybe;
  }

  // Non-API traffic (the React frontend, static assets) never needs auth.
  if (!req.path.startsWith("/api/")) { next(); return; }

  // Liveness health probe only (NOT /api/health/smtp which requires admin auth)
  if (req.method === "GET" && (req.path === "/api/health" || req.path === "/health" || req.path === "/api/health/")) {
    next(); return;
  }
  // /api/db/test returns { ok } publicly and detailed DB diagnostics only for admins
  if (req.method === "GET" && req.path === "/api/db/test") { next(); return; }

  // Public sanitized deposit fee & provider availability for /join card registration
  if (req.method === "GET" && req.path === "/api/db/auth/deposit-config") { next(); return; }

  // Explicitly public auth & guest-flow POST routes (NOT /api/db/auth/validate or /change-password!)
  if (req.method === "POST" && PUBLIC_POST_PATHS.has(req.path)) { next(); return; }

  // Public schema column check (restricted inside handler to non-sensitive tables)
  if (req.method === "GET" && req.path.startsWith("/api/db/check-column/")) { next(); return; }

  // Public branding, approved partners directory, and sanitized shop list
  if (req.method === "GET" && req.path === "/api/db/customization") { next(); return; }
  if (req.method === "GET" && req.path === "/api/db/partners") { next(); return; }
  if (req.method === "GET" && req.path === "/api/db/shops" && !req.query.single) { next(); return; }

  // Public customer card lookup: EXACT qr_code match only (no wildcard ilike dumps);
  // response is strictly stripped of activation_pin, email, phone, and referee_number.
  if (
    req.method === "GET" &&
    req.path === "/api/db/customers" &&
    typeof req.query.qr_code === "string" &&
    req.query.qr_code.trim().length >= 3 &&
    !req.query.qr_code_ilike
  ) {
    next(); return;
  }

  // Everything else requires a valid authenticated session
  if (!req.session) {
    res.status(401).json({ error: "Authentication required. Please log in." });
    return;
  }
  next();
}

app.use(authMiddleware);
registerReferralRoutes(app);
registerDepositRoutes(app);

// ==========================================
// RBAC & ERROR HELPERS
// ==========================================

function safeInternalError(res: express.Response, err: any, context: string) {
  console.error(`${context}:`, err?.message || err);
  if (err?.code === "ER_DUP_ENTRY") {
    res.status(409).json({ error: "A record with this unique value already exists." });
    return;
  }
  res.status(500).json({ error: "Internal server error." });
}

type CrudAction = "read" | "create" | "update" | "delete" | "bulk";

function canAccessTable(session: Session | undefined, table: string, action: CrudAction): boolean {
  // verification_codes is strictly internal to server auth routes.
  if (table === "verification_codes") return false;

  if (!session) {
    // Public reads already filtered by authMiddleware
    return action === "read" && (table === "customization" || table === "shops" || table === "customers");
  }

  if (session.role === "admin") {
    const r = session.adminRole || "admin";
    if (r === "super_admin") return true;
    if (r === "admin") {
      if (table === "admins") return action === "read";
      if (table === "audit_logs" && action === "delete") return false;
      return true;
    }
    // Manager: operational access (shops, customers, products, sales, audit_logs);
    // no admins access, read-only customization, no deleting audit logs.
    if (r === "manager") {
      if (table === "admins") return false;
      if (table === "customization") return action === "read";
      if (table === "audit_logs" && (action === "delete" || action === "update" || action === "bulk")) return false;
      return true;
    }
    return false;
  }

  // Shop account
  if (session.role === "shop") {
    if (table === "admins") return false;
    if (table === "customization") return action === "read";
    if (table === "customers") return action === "read";
    if (table === "shops") return action === "read" || action === "update"; // single-ID ownership enforced in handler
    if (table === "products") return action === "read" || action === "create" || action === "update" || action === "delete";
    if (table === "sales") return action === "read" || action === "create";
    if (table === "audit_logs") return action === "read" || action === "create";
    return false;
  }

  return false;
}

async function hashPasswordsInPayload(table: string, rows: Record<string, any>[]) {
  if (table !== "admins" && table !== "shops") return;
  for (const row of rows) {
    if (typeof row.password === "string" && row.password.trim().length > 0 && !isBcryptHash(row.password)) {
      row.password = await hashPassword(row.password);
    }
  }
}

// ==========================================
// AUTH ROUTES
// ==========================================

app.post("/api/db/auth/login", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many authentication attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { email, password } = req.body || {};
    if (!email || !password || typeof password !== "string") {
      res.status(400).json({ error: "Email and password required." }); return;
    }
    const lowerEmail = String(email).toLowerCase().trim();

    // Check admins
    const { data: adminRows, error: adminErr } = await getDb()
      .from("admins").select("*").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (adminErr) throw adminErr;
    const admin = (adminRows || [])[0];
    if (admin) {
      const passwordMatch = await verifyPassword(password, admin.password);
      if (!passwordMatch) { res.status(401).json({ error: "Invalid email or password." }); return; }
      // Auto-upgrade legacy plaintext password to bcrypt on successful login
      if (!isBcryptHash(admin.password)) {
        try {
          await getDb().from("admins").update({ password: await hashPassword(password) }).eq("id", admin.id);
        } catch { /* best-effort upgrade */ }
      }
      if (admin.status === "suspended") { res.status(403).json({ error: "Account suspended." }); return; }
      if (admin.email_verified === false) {
        res.status(403).json({ error: "Email not verified.", code: "EMAIL_NOT_VERIFIED", userType: "admin" });
        return;
      }
      const session = createSession({
        userId: admin.id, role: "admin", email: admin.email,
        name: admin.name, adminRole: admin.role,
      });
      try {
        await getDb().from("audit_logs").insert({
          id: uid("log"), action: "Admin Login", user_role: "Admin",
          user_email: admin.email, details: `Admin ${admin.name} logged in.`,
        });
      } catch (logErr) { console.warn("Login audit log failed:", (logErr as any)?.message); }
      res.json({
        token: session.token,
        user: { id: admin.id, name: admin.name, email: admin.email, role: "admin", admin_role: admin.role },
      });
      return;
    }

    // Check shops
    const { data: shopRows, error: shopErr } = await getDb()
      .from("shops").select("*").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (shopErr) throw shopErr;
    const shop = (shopRows || [])[0];
    if (shop) {
      const passwordMatch = await verifyPassword(password, shop.password);
      if (!passwordMatch) { res.status(401).json({ error: "Invalid email or password." }); return; }
      if (!isBcryptHash(shop.password)) {
        try {
          await getDb().from("shops").update({ password: await hashPassword(password) }).eq("id", shop.id);
        } catch { /* best-effort upgrade */ }
      }
      if (shop.email_verified === false) {
        res.status(403).json({ error: "Email not verified.", code: "EMAIL_NOT_VERIFIED", userType: "shop" });
        return;
      }
      if (shop.status === "pending") {
        res.status(403).json({ error: "Shop application pending admin approval.", code: "ACCOUNT_PENDING" });
        return;
      }
      if (shop.status === "rejected") {
        res.status(403).json({ error: "Shop application was not approved.", code: "ACCOUNT_REJECTED" });
        return;
      }
      const session = createSession({
        userId: shop.id, role: "shop", email: shop.email,
        name: shop.shop_name, shopId: shop.id,
      });
      try {
        await getDb().from("audit_logs").insert({
          id: uid("log"), action: "Shop Login", user_role: "Shop",
          user_email: shop.email, details: `Shop ${shop.shop_name} logged in.`,
        });
      } catch (logErr) { console.warn("Login audit log failed:", (logErr as any)?.message); }
      res.json({
        token: session.token,
        user: { id: shop.id, name: shop.shop_name, email: shop.email, role: "shop", shop_id: shop.id },
      });
      return;
    }

    // Uniform message prevents account email enumeration
    res.status(401).json({ error: "Invalid email or password." });
  } catch (err: any) {
    sendDbError(res, err);
  }
});

app.post("/api/db/auth/logout", (req, res) => {
  const token = extractBearer(req);
  if (token) destroySession(token);
  res.json({ ok: true });
});

// Session validation: protected by authMiddleware — only reachable with a valid token.
app.get("/api/db/auth/validate", (req, res) => {
  res.json({
    valid: true,
    user: {
      id: req.session!.userId,
      role: req.session!.role,
      admin_role: req.session!.adminRole,
      email: req.session!.email,
    },
  });
});

// Authenticated password change for both admin/manager and shop accounts.
app.post("/api/db/auth/change-password", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
    return;
  }
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || typeof newPassword !== "string") {
      res.status(400).json({ error: "Current password and new password are required." }); return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: "New password must be at least 6 characters." }); return;
    }
    const session = req.session!;
    const table = session.role === "admin" ? "admins" : "shops";
    const { data: user, error: fetchErr } = await getDb()
      .from(table).select("id, password").eq("id", session.userId).maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!user) { res.status(404).json({ error: "Account not found." }); return; }

    const matches = await verifyPassword(String(currentPassword), user.password);
    if (!matches) { res.status(401).json({ error: "Current password is incorrect." }); return; }

    const hashed = await hashPassword(newPassword);
    const { error: updErr } = await getDb().from(table).update({ password: hashed }).eq("id", session.userId);
    if (updErr) throw updErr;

    // Revoke all other sessions for this user
    revokeUserSessions(session.userId, session.token);

    try {
      await getDb().from("audit_logs").insert({
        id: uid("log"), action: "Password Changed",
        user_role: session.role === "admin" ? "Admin" : "Shop",
        user_email: session.email,
        details: `${session.email} updated their account password.`,
      });
    } catch { /* best-effort */ }

    res.json({ ok: true });
  } catch (err: any) { safeInternalError(res, err, "change-password"); }
});

// Outbound email from auth flows (best effort — never blocks auth flow).
async function sendMailBestEffort(to: string, subject: string, html: string): Promise<boolean> {
  if (!SMTP_USER || !SMTP_PASS) return false;
  try {
    await transporter.sendMail({ from: `"Mi Advantage" <${SMTP_FROM}>`, to, subject, html });
    return true;
  } catch {
    return false;
  }
}

// --- Restricted: Admin registration ---
// Disabled publicly to prevent unauthenticated super_admin takeover.
// Allowed ONLY when:
//   (a) caller is an authenticated super_admin, OR
//   (b) the admins table is completely empty (initial bootstrap -> super_admin).
app.post("/api/db/auth/register-admin", async (req, res) => {
  const rl = signupRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many registration attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { data: anyAdmin, error: countErr } = await getDb().from("admins").select("id").limit(1);
    if (countErr) throw countErr;
    const isBootstrap = !anyAdmin || anyAdmin.length === 0;
    const isSuperAdmin = req.session?.role === "admin" && req.session?.adminRole === "super_admin";

    if (!isBootstrap && !isSuperAdmin) {
      res.status(403).json({
        error: "Public administrator registration is disabled. Ask a super administrator to create your account.",
      });
      return;
    }

    const { name, email, password, role } = req.body || {};
    if (!name || !email || !password || typeof password !== "string") {
      res.status(400).json({ error: "Name, email, and password are required." }); return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: "Password must be at least 6 characters." }); return;
    }
    const lowerEmail = String(email).toLowerCase().trim();
    if (!isValidEmail(lowerEmail)) {
      res.status(400).json({ error: "Invalid email address." }); return;
    }
    const adminRole = isBootstrap
      ? "super_admin"
      : (role && ["super_admin", "admin", "manager"].includes(role) ? role : "admin");

    const hashedPassword = await hashPassword(password);
    const { data: existing, error: existingErr } = await getDb()
      .from("admins").select("id").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (existingErr) throw existingErr;
    if ((existing || []).length > 0) {
      res.status(409).json({ error: "An administrator with this email already exists." }); return;
    }
    const id = uid("admin");
    const { error: insertErr } = await getDb().from("admins").insert({
      id, name: String(name).trim(), email: lowerEmail, password: hashedPassword,
      role: adminRole, status: "active", email_verified: isSuperAdmin,
    });
    if (insertErr) throw insertErr;

    if (!isSuperAdmin) {
      const code = generateOtpCode();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const { error: vcErr } = await getDb().from("verification_codes").insert({
        id: uid("vcode"), email: lowerEmail, code, purpose: "signup", user_type: "admin",
        expires_at: expiresAt, used: false,
      });
      if (vcErr) throw vcErr;
      await sendMailBestEffort(
        lowerEmail,
        "Verify your Mi Advantage account",
        `<p>Your verification code is: <strong>${code}</strong></p><p>This code expires in 15 minutes.</p>`,
      );
    }
    res.json({ ok: true, message: isSuperAdmin ? "Administrator account created." : "Account created. Check your email for the verification code." });
  } catch (err: any) { safeInternalError(res, err, "register-admin"); }
});

// --- Public: Dedicated Shop Self-Registration ---
// Always forces status="pending", discount_percent=10, email_verified=false,
// hashes the password server-side, and sends the verification OTP server-side.
app.post("/api/db/auth/register-shop", async (req, res) => {
  const rl = signupRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many shop registration attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const {
      shop_name, email, password, contract, rdb_certificate,
      business_type, discount_scope, description,
    } = req.body || {};

    const cleanName = String(shop_name || "").trim();
    const lowerEmail = String(email || "").toLowerCase().trim();
    if (!cleanName || !lowerEmail || !password || typeof password !== "string") {
      res.status(400).json({ error: "Business name, email, and password are required." }); return;
    }
    if (!isValidEmail(lowerEmail)) {
      res.status(400).json({ error: "Invalid email address." }); return;
    }
    if (password.length < 6) {
      res.status(400).json({ error: "Password must be at least 6 characters." }); return;
    }

    const { data: existing, error: existingErr } = await getDb()
      .from("shops").select("id").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (existingErr) throw existingErr;
    if ((existing || []).length > 0) {
      res.status(409).json({ error: "A shop with this email is already registered. Sign in or use password recovery." });
      return;
    }

    const { data: existingCodes } = await getDb().from("shops").select("qr_code");
    const taken = new Set((existingCodes || []).map((r: any) => String(r.qr_code || "").toUpperCase()));
    let qrCode = "";
    for (let i = 0; i < 40; i++) {
      const candidate = `SHOP-${crypto.randomInt(1000, 10000)}`;
      if (!taken.has(candidate)) { qrCode = candidate; break; }
    }
    if (!qrCode) qrCode = `SHOP-${Date.now().toString().slice(-6)}`;

    const allowedBiz = new Set(["retail", "restaurant", "cafe", "hotel", "services", "other"]);
    const allowedScope = new Set(["all", "drinks", "food", "rooms", "services"]);
    const biz = allowedBiz.has(String(business_type || "").toLowerCase()) ? String(business_type).toLowerCase() : "retail";
    const scope = allowedScope.has(String(discount_scope || "").toLowerCase()) ? String(discount_scope).toLowerCase() : "all";

    const hashedPassword = await hashPassword(password);
    const id = uid("shop");
    const { error: insertErr } = await getDb().from("shops").insert({
      id,
      shop_name: cleanName,
      discount_percent: 10,
      email: lowerEmail,
      password: hashedPassword,
      qr_code: qrCode,
      description: String(description || "").trim().slice(0, 1000),
      business_type: biz,
      discount_scope: scope,
      status: "pending",
      contract: typeof contract === "string" ? contract : null,
      rdb_certificate: typeof rdb_certificate === "string" ? rdb_certificate : null,
      email_verified: false,
    });
    if (insertErr) throw insertErr;

    const code = generateOtpCode();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await getDb().from("verification_codes").insert({
      id: uid("vcode"), email: lowerEmail, code, purpose: "signup", user_type: "shop",
      expires_at: expiresAt, used: false,
    });

    const emailSent = await sendMailBestEffort(
      lowerEmail,
      "Verify Your Email - Mi Advantage",
      `<div style="font-family:Inter,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:16px;"><h2 style="color:#059669;margin-top:0;">Mi Advantage</h2><p>Thank you for registering your shop! Use the code below to verify your email address:</p><div style="background:#f8fafc;border:2px dashed #059669;border-radius:12px;padding:18px;text-align:center;margin:20px 0;"><span style="font-size:28px;font-weight:900;letter-spacing:4px;color:#0f172a;font-family:monospace;">${code}</span></div><p style="font-size:12px;color:#64748b;">This code expires in 15 minutes.</p></div>`,
    );

    try {
      await getDb().from("audit_logs").insert({
        id: uid("log"), action: "Shop Application Submitted", user_role: "Shop",
        user_email: lowerEmail, details: `New shop "${cleanName}" submitted registration awaiting approval.`,
      });
    } catch { /* best-effort */ }

    res.json({ ok: true, emailSent });
  } catch (err: any) { safeInternalError(res, err, "register-shop"); }
});

// --- Public: Resend signup verification code (server-side only, rate-limited) ---
app.post("/api/db/auth/resend-verification", async (req, res) => {
  const rl = signupRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many verification requests. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { email, userType } = req.body || {};
    const lowerEmail = String(email || "").toLowerCase().trim();
    if (!lowerEmail || !isValidEmail(lowerEmail)) {
      res.status(400).json({ error: "Valid email is required." }); return;
    }

    let foundType: "admin" | "shop" | null = null;
    if (userType !== "shop") {
      const { data: a } = await getDb().from("admins").select("id, email_verified").ilike("email", escapeLike(lowerEmail)).limit(1);
      if (a && a[0] && a[0].email_verified === false) foundType = "admin";
    }
    if (!foundType) {
      const { data: s } = await getDb().from("shops").select("id, email_verified").ilike("email", escapeLike(lowerEmail)).limit(1);
      if (s && s[0] && s[0].email_verified === false) foundType = "shop";
    }

    if (foundType) {
      const code = generateOtpCode();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      await getDb().from("verification_codes").insert({
        id: uid("vcode"), email: lowerEmail, code, purpose: "signup", user_type: foundType,
        expires_at: expiresAt, used: false,
      });
      await sendMailBestEffort(
        lowerEmail,
        "Verify Your Email - Mi Advantage",
        `<p>Your verification code is: <strong>${code}</strong></p><p>This code expires in 15 minutes.</p>`,
      );
    }

    // Generic response prevents email enumeration
    res.json({ ok: true, message: "If an unverified account exists for this email, a verification code has been sent." });
  } catch (err: any) { safeInternalError(res, err, "resend-verification"); }
});

// --- Public: Verify email code ---
app.post("/api/db/auth/verify-email", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many verification attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { email, code, purpose } = req.body || {};
    if (!email || !code) {
      res.status(400).json({ error: "Email and code are required." }); return;
    }
    const lowerEmail = String(email).toLowerCase().trim();
    const p = purpose || "signup";
    const { data: rows, error: lookupErr } = await getDb()
      .from("verification_codes").select("*")
      .ilike("email", escapeLike(lowerEmail)).eq("code", String(code).trim()).eq("purpose", p).eq("used", false)
      .order("created_at", { ascending: false }).limit(1);
    if (lookupErr) throw lookupErr;
    const record = (rows || [])[0];
    if (!record) {
      res.status(400).json({ error: "Invalid verification code." }); return;
    }
    if (new Date(record.expires_at) < new Date()) {
      res.status(400).json({ error: "Verification code expired. Request a new one." }); return;
    }
    const { error: usedErr } = await getDb()
      .from("verification_codes").update({ used: true }).eq("id", record.id);
    if (usedErr) throw usedErr;
    if (p === "signup") {
      const table = record.user_type === "admin" ? "admins" : "shops";
      if (!validateTable(table)) { res.status(400).json({ error: "Invalid user type." }); return; }
      const { error: verifyErr } = await getDb()
        .from(table).update({ email_verified: true }).ilike("email", escapeLike(lowerEmail));
      if (verifyErr) throw verifyErr;
    }
    res.json({ ok: true, userType: record.user_type });
  } catch (err: any) { safeInternalError(res, err, "verify-email"); }
});

// --- Public: Request password reset (generic response — no account enumeration) ---
app.post("/api/db/auth/request-reset", async (req, res) => {
  const rl = signupRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many password reset requests. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { email } = req.body || {};
    if (!email) { res.status(400).json({ error: "Email is required." }); return; }
    const lowerEmail = String(email).toLowerCase().trim();
    const { data: admins, error: adminErr } = await getDb()
      .from("admins").select("id").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (adminErr) throw adminErr;
    const { data: shops, error: shopErr } = await getDb()
      .from("shops").select("id").ilike("email", escapeLike(lowerEmail)).limit(1);
    if (shopErr) throw shopErr;
    const isAdmin = (admins || []).length > 0;
    const isShop = (shops || []).length > 0;
    if (isAdmin || isShop) {
      const userType = isAdmin ? "admin" : "shop";
      const code = generateOtpCode();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const { error: vcErr } = await getDb().from("verification_codes").insert({
        id: uid("vcode"), email: lowerEmail, code, purpose: "password_reset", user_type: userType,
        expires_at: expiresAt, used: false,
      });
      if (vcErr) throw vcErr;
      await sendMailBestEffort(
        lowerEmail,
        "Mi Advantage password reset code",
        `<p>Your password reset code is: <strong>${code}</strong></p><p>Use this code to reset your account password.</p><p>This code expires in 15 minutes.</p>`,
      );
    }
    res.json({ ok: true, message: "If an account exists for this email, a password reset code has been sent." });
  } catch (err: any) { safeInternalError(res, err, "request-reset"); }
});

// --- Public: Reset password with code (hashes password + revokes active sessions) ---
app.post("/api/db/auth/reset-password", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many password reset attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { email, code, newPassword } = req.body || {};
    if (!email || !code || !newPassword || typeof newPassword !== "string") {
      res.status(400).json({ error: "Email, code, and new password are required." }); return;
    }
    if (newPassword.length < 6) {
      res.status(400).json({ error: "New password must be at least 6 characters." }); return;
    }
    const lowerEmail = String(email).toLowerCase().trim();
    const { data: rows, error: lookupErr } = await getDb()
      .from("verification_codes").select("*")
      .ilike("email", escapeLike(lowerEmail)).eq("code", String(code).trim()).eq("purpose", "password_reset").eq("used", false)
      .order("created_at", { ascending: false }).limit(1);
    if (lookupErr) throw lookupErr;
    const record = (rows || [])[0];
    if (!record) { res.status(400).json({ error: "Invalid reset code." }); return; }
    if (new Date(record.expires_at) < new Date()) {
      res.status(400).json({ error: "Reset code expired." }); return;
    }
    const { error: usedErr } = await getDb()
      .from("verification_codes").update({ used: true }).eq("id", record.id);
    if (usedErr) throw usedErr;
    const table = record.user_type === "admin" ? "admins" : "shops";
    const hashed = await hashPassword(newPassword);
    const { data: updated, error: pwErr } = await getDb()
      .from(table).update({ password: hashed }).ilike("email", escapeLike(lowerEmail)).select();
    if (pwErr) throw pwErr;
    for (const u of (updated || []) as any[]) {
      if (u?.id) revokeUserSessions(u.id);
    }
    res.json({ ok: true });
  } catch (err: any) { safeInternalError(res, err, "reset-password"); }
});

// --- Public: Customer self-registration (rate-limited, crypto PIN) ---
app.post("/api/db/auth/register-customer", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many registration attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { name, phone, customer_type, student_id, university, referee_number, activation_pin } = req.body || {};
    const cleanName = String(name || "").trim();
    const cleanPhone = String(phone || "").trim();
    if (!cleanName || !cleanPhone) {
      res.status(400).json({ error: "Full name and phone number are required." }); return;
    }
    if (cleanName.length > 120 || cleanPhone.length > 30) {
      res.status(400).json({ error: "Name or phone number is too long." }); return;
    }
    const type = customer_type === "student" ? "student" : "other";
    const cleanStudentId = String(student_id || "").trim();
    const cleanUniversity = String(university || "").trim();
    if (type === "student" && (!cleanStudentId || !cleanUniversity)) {
      res.status(400).json({ error: "Student ID and university are required for student members." }); return;
    }
    const { data: dup, error: dupErr } = await getDb()
      .from("customers").select("id").eq("phone", cleanPhone).limit(1);
    if (dupErr) throw dupErr;
    if ((dup || []).length > 0) {
      res.status(409).json({ error: "This phone number is already registered. Use your Card ID at the scan terminal." }); return;
    }
    let refCode = String(referee_number || "").trim().toUpperCase();
    if (refCode) {
      if (!/^CUST-\d{3,}$/.test(refCode) && !/^CUST-\d{4}$/.test(refCode)) {
        res.status(400).json({ error: "Referrer code must be a valid CARD ID (e.g. CUST-001)." }); return;
      }
      const { data: refRows, error: refErr } = await getDb()
        .from("customers").select("id").ilike("qr_code", escapeLike(refCode)).limit(1);
      if (refErr) throw refErr;
      if ((refRows || []).length === 0) {
        res.status(400).json({ error: `Referrer ${refCode} not found. Check the CARD ID and retry.` }); return;
      }
    } else {
      refCode = "";
    }
    const taken = new Set<string>();
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data: codeRows, error: codeErr } = await getDb()
        .from("customers").select("qr_code").range(from, from + PAGE - 1);
      if (codeErr) throw codeErr;
      const batch = codeRows || [];
      for (const r of batch) taken.add(String((r as any).qr_code || "").toUpperCase().trim());
      if (batch.length < PAGE) break;
    }
    const usedNums = new Set<number>();
    for (const c of taken) {
      const m = /^CUST-(\d+)$/.exec(c);
      if (m) usedNums.add(parseInt(m[1], 10));
    }
    let n = 1;
    let code = "";
    while (true) {
      const candidate = `CUST-${String(n).padStart(3, "0")}`;
      if (!taken.has(candidate) && !usedNums.has(n)) { code = candidate; break; }
      n++;
      if (n > 99999) { code = `CUST-${Date.now().toString().slice(-6)}`; break; }
    }
    const id = uid("cust");
    const onlineUntil = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
    const cleanPin = String(activation_pin || "").trim();
    const activationPin = /^\d{4}$/.test(cleanPin) ? cleanPin : generatePin();
    const customerRow: Record<string, any> = {
      id, name: cleanName, phone: cleanPhone, qr_code: code, valid_until: onlineUntil,
      customer_type: type, student_id: type === "student" ? cleanStudentId : "",
      university: type === "student" ? cleanUniversity : "", referee_number: refCode,
      card_status: "suspended", credit_status: "pending", subscription_status: "unpaid",
      activation_pin: activationPin,
    };
    let { error: custErr } = await getDb().from("customers").insert(customerRow);
    if (custErr && isEmailNotNullError(custErr)) {
      customerRow.email = `card-${code.toLowerCase()}@cards.mi-advantage.local`;
      const retry = await getDb().from("customers").insert(customerRow);
      custErr = retry.error;
    }
    if (custErr) throw custErr;
    try {
      await getDb().from("audit_logs").insert({
        id: uid("log"), action: "Customer Self-Registered", user_role: "System",
        user_email: "self-registration",
        details: `Online card ${code} issued to ${cleanName} (${cleanPhone}). 14-day online access, subscription unpaid.`,
      });
    } catch { /* audit is best-effort */ }
    const { data: created, error: createdErr } = await getDb()
      .from("customers").select("*").eq("id", id).maybeSingle();
    if (createdErr) throw createdErr;
    // Member just registered — return their own newly issued record (including their chosen PIN)
    res.json({ customer: created ? { ...created, has_pin: true } : null });
  } catch (err: any) { safeInternalError(res, err, "register-customer"); }
});

// --- Public: Subscription payment claim submission ---
// Security fix (#2): Submitting an unverified mobile-money transaction code
// records a pending payment claim (`subscription_status = 'pending_verification'`)
// instead of automatically activating the card & minting referral credits.
// An administrator or manager confirms the payment under Referrers -> Confirm 1st payment.
app.post("/api/db/auth/activate-subscription", async (req, res) => {
  const rl = authRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many payment submissions. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { customerId, provider, senderPhone, txCode } = req.body || {};
    const cleanTx = String(txCode || "").trim().slice(0, 80);
    const cleanSender = String(senderPhone || "").trim().slice(0, 30);
    if (!customerId || !provider || !cleanSender || !cleanTx) {
      res.status(400).json({ error: "Payment provider, sender phone, and transaction code are required." }); return;
    }
    const allowedProviders = ["MTN MoMo", "Airtel Money"];
    if (!allowedProviders.includes(String(provider))) {
      res.status(400).json({ error: "Unsupported payment provider." }); return;
    }
    const { data: cust, error: custErr } = await getDb()
      .from("customers").select("*").eq("id", customerId).maybeSingle();
    if (custErr) throw custErr;
    if (!cust) { res.status(404).json({ error: "Card record not found." }); return; }
    if (cust.subscription_status === "paid" && cust.card_status === "active") {
      res.json({ customer: sanitizeRows("customers", cust, undefined), pending_verification: false });
      return;
    }

    const { error: updErr } = await getDb()
      .from("customers")
      .update({ subscription_status: "pending_verification" })
      .eq("id", customerId);
    if (updErr) throw updErr;

    try {
      await getDb().from("audit_logs").insert({
        id: uid("log"),
        action: "Subscription Payment Submitted",
        user_role: "System",
        user_email: "self-registration",
        customer_id: customerId,
        details: `Payment claim for ${cust.qr_code} (${cust.name}): ${provider}, sender ${cleanSender}, Tx ${cleanTx}. Awaiting admin/manager confirmation.`,
      });
    } catch { /* audit is best-effort */ }

    const { data: updated, error: updatedErr } = await getDb()
      .from("customers").select("*").eq("id", customerId).maybeSingle();
    if (updatedErr) throw updatedErr;
    res.json({
      customer: updated ? sanitizeRows("customers", updated, undefined) : null,
      pending_verification: true,
      message: "Payment reference submitted. An administrator or manager will verify your transaction and activate your 1-year card shortly.",
    });
  } catch (err: any) { safeInternalError(res, err, "activate-subscription"); }
});

// --- Public/Shop: Server-side card PIN verification (with rate limit + per-card lockout) ---
app.post("/api/db/auth/verify-card-pin", async (req, res) => {
  const rl = cardPinIpLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many PIN attempts. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const code = String(req.body?.qr_code || "").trim().toUpperCase();
    const pin = String(req.body?.pin || "").trim();
    if (!code || !pin) {
      res.status(400).json({ error: "Card ID and PIN are required." }); return;
    }
    const lock = cardPinLockout.isLocked(code);
    if (lock.locked) {
      res.status(429).json({ error: `Too many incorrect PIN attempts for this card. Try again in ${Math.ceil(lock.retryAfterSec / 60)} min.` });
      return;
    }

    const [rows]: any = await poolQuery(
      "SELECT id, qr_code, activation_pin FROM customers WHERE UPPER(qr_code) = ? LIMIT 1",
      [code],
    );
    const cust = rows[0];
    if (!cust || !cust.activation_pin || !timingSafeEqualStr(String(cust.activation_pin).trim(), pin)) {
      cardPinLockout.recordFailure(code);
      res.status(403).json({ error: "Incorrect PIN. Please try again." });
      return;
    }

    cardPinLockout.clear(code);
    const pinToken = signPinToken(cust.id, cust.qr_code);
    res.json({ valid: true, pin_token: pinToken });
  } catch (err: any) { safeInternalError(res, err, "verify-card-pin"); }
});

// --- Public: Validated Guest Checkout Sale ---
// Replaces unauthenticated POST /api/db/sales. Verifies the shop is approved,
// the member card is valid/paid/in-date, and the card's PIN (or signed pin_token)
// matches, then computes the discount strictly on the server.
app.post("/api/db/auth/guest-sale", async (req, res) => {
  const rl = guestSaleRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ error: `Too many checkout requests. Try again in ${rl.retryAfterSec}s.` });
    return;
  }

  try {
    const { shop_id, customer_id, qr_code, amount_before_discount, pin, pin_token } = req.body || {};
    const amount = Number(amount_before_discount);
    if (!shop_id || (!customer_id && !qr_code) || !Number.isFinite(amount) || amount <= 0 || amount > 100_000_000) {
      res.status(400).json({ error: "Valid shop, member card, and purchase amount are required." });
      return;
    }

    const { data: shop, error: shopErr } = await getDb()
      .from("shops").select("id, shop_name, email, discount_percent, status").eq("id", String(shop_id)).maybeSingle();
    if (shopErr) throw shopErr;
    if (!shop || shop.status !== "approved") {
      res.status(400).json({ error: "Approved partner shop not found." });
      return;
    }

    const custQuery = customer_id
      ? getDb().from("customers").select("*").eq("id", String(customer_id)).maybeSingle()
      : getDb().from("customers").select("*").eq("qr_code", String(qr_code).trim().toUpperCase()).maybeSingle();
    const { data: cust, error: custErr } = await custQuery;
    if (custErr) throw custErr;
    if (!cust) { res.status(404).json({ error: "Member card not found." }); return; }

    if (cust.card_status === "suspended" || cust.card_status === "renew") {
      res.status(403).json({ error: "This card is not active." }); return;
    }
    if (cust.valid_until) {
      const exp = new Date(String(cust.valid_until).length === 10 ? `${cust.valid_until}T23:59:59Z` : String(cust.valid_until));
      if (!isNaN(exp.getTime()) && exp.getTime() < Date.now()) {
        res.status(403).json({ error: "Card expired — renew subscription." }); return;
      }
    }

    // Enforce activation PIN if set on the card
    if (cust.activation_pin && String(cust.activation_pin).trim()) {
      const tokenOk = typeof pin_token === "string" && verifyPinToken(pin_token, cust.id, cust.qr_code);
      let pinOk = tokenOk;
      if (!pinOk && typeof pin === "string" && pin.trim()) {
        const codeKey = String(cust.qr_code).toUpperCase();
        const lock = cardPinLockout.isLocked(codeKey);
        if (lock.locked) {
          res.status(429).json({ error: "Card temporarily locked due to incorrect PIN attempts." }); return;
        }
        pinOk = timingSafeEqualStr(String(cust.activation_pin).trim(), pin.trim());
        if (!pinOk) cardPinLockout.recordFailure(codeKey);
        else cardPinLockout.clear(codeKey);
      }
      if (!pinOk) {
        res.status(403).json({ error: "Valid card PIN is required to apply a discount." }); return;
      }
    }

    const discountPercent = Number(shop.discount_percent) || 0;
    const discountApplied = Math.round((amount * discountPercent) / 100);
    const finalAmount = amount - discountApplied;
    const sale = {
      id: uid("sale"),
      shop_id: shop.id,
      customer_id: cust.id,
      shop_name: shop.shop_name,
      customer_name: cust.name,
      amount_before_discount: amount,
      discount_percent: discountPercent,
      discount_applied: discountApplied,
      final_amount: finalAmount,
      created_at: new Date().toISOString(),
    };

    const { error: saleErr } = await getDb().from("sales").insert([sale]);
    if (saleErr) throw saleErr;

    try {
      await getDb().from("audit_logs").insert({
        id: uid("log"),
        action: "Transaction Recorded",
        user_role: "Shop",
        user_email: shop.email || "guest-checkout",
        shop_id: shop.id,
        customer_id: cust.id,
        details: `Discount transaction for ${cust.name} (${cust.qr_code}) at ${shop.shop_name}. Amount: ${amount} RWF, Saved: ${discountApplied} RWF.`,
      });
    } catch { /* best-effort */ }

    res.json({ sale });
  } catch (err: any) { safeInternalError(res, err, "guest-sale"); }
});

// ==========================================
// DIAGNOSTICS & PUBLIC HELPER ROUTES
// ==========================================

app.get("/api/db/test", async (req, res) => {
  try {
    const db = getDb();
    const tableStatus: Record<string, boolean> = {};
    for (const t of ALLOWED_TABLES) {
      const { error } = await db.from(t).select("id", { head: true, count: "exact" });
      tableStatus[t] = !error;
    }
    for (const t of ["referral_rewards", "referral_payouts", "payment_settings", "subscription_deposits"]) {
      try {
        await poolQuery(`SELECT 1 FROM \`${t}\` LIMIT 1`);
        tableStatus[t] = true;
      } catch {
        tableStatus[t] = false;
      }
    }
    const ok = Object.values(tableStatus).every(Boolean);
    // Only authenticated admins/managers receive internal DB host/table diagnostics.
    if (req.session?.role === "admin") {
      const cfg = getDbConfig();
      res.json({
        ok,
        db: { host: cfg.host, port: cfg.port, database: cfg.database, ssl: cfg.ssl },
        tables: tableStatus,
      });
      return;
    }
    res.json({ ok });
  } catch (err: any) {
    sendDbError(res, err);
  }
});

app.get("/api/db/check-column/:table/:column", async (req, res) => {
  const { table, column } = req.params;
  if (!PUBLIC_CHECK_COLUMN_TABLES.has(table) && req.session?.role !== "admin") {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!isSafeIdentifier(column)) { res.status(400).json({ error: "Invalid column" }); return; }
  try {
    const { error } = await getDb().from(table).select(column).limit(1);
    if (error) {
      if (/unknown column|column .* does not exist|does not exist/i.test(error.message)) {
        res.json({ exists: false }); return;
      }
      throw error;
    }
    res.json({ exists: true });
  } catch (err: any) { safeInternalError(res, err, "check-column"); }
});

// ==========================================
// HELPER: Shop-scoped query builder
// ==========================================

function scopeQuery<T>(table: string, session: Session | undefined, q: T): T {
  if (!session || session.role !== "shop") return q;
  const b = q as any;
  if (table === "sales" || table === "products") return b.eq("shop_id", session.shopId);
  if (table === "shops") return b.eq("id", session.shopId);
  if (table === "audit_logs") return b.eq("user_email", session.email);
  return q;
}

// ==========================================
// AUTHENTICATED CRUD ROUTES (RBAC-enforced)
// ==========================================

app.post("/api/db/batch-update/:table", async (req, res) => {
  const { table } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "bulk")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  const { ids, data } = req.body || {};
  if (!Array.isArray(ids) || ids.length === 0 || !data || typeof data !== "object") {
    res.status(400).json({ error: "Missing ids array or data" }); return;
  }
  if (ids.length > 500) { res.status(400).json({ error: "Too many ids (max 500)." }); return; }
  try {
    const keys = Object.keys(data);
    if (keys.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    for (const k of keys) {
      if (!isSafeIdentifier(k)) { res.status(400).json({ error: `Invalid column: ${k}` }); return; }
    }
    await hashPasswordsInPayload(table, [data]);
    const { error } = await getDb().from(table).update(data).in("id", ids);
    if (error) throw error;
    if (table === "admins" && (data.status === "suspended" || "password" in data)) {
      for (const id of ids) revokeUserSessions(String(id));
    }
    if (table === "shops" && (data.status === "rejected" || "password" in data)) {
      for (const id of ids) revokeUserSessions(String(id));
    }
    if (table === "customers") await safeSettle();
    res.json({ updated: ids.length });
  } catch (err: any) { safeInternalError(res, err, "batch-update"); }
});

app.post("/api/db/:table/upsert", async (req, res) => {
  const { table } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "bulk")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  const body = req.body;
  const rows = Array.isArray(body) ? body : [body];
  try {
    if (rows.length === 0) { res.json({ upserted: 0 }); return; }
    if (rows.length > 500) { res.status(400).json({ error: "Too many rows (max 500)." }); return; }
    const keys = Object.keys(rows[0]);
    if (keys.length === 0) { res.status(400).json({ error: "No fields provided" }); return; }
    for (const k of keys) {
      if (!isSafeIdentifier(k)) { res.status(400).json({ error: `Invalid column: ${k}` }); return; }
    }
    await hashPasswordsInPayload(table, rows);
    const { error } = await getDb().from(table).upsert(rows, { onConflict: "id" });
    if (error) throw error;
    if (table === "customers") await safeSettle();
    res.json({ upserted: rows.length });
  } catch (err: any) { safeInternalError(res, err, "upsert"); }
});

// Public partner directory: approved shops only, with a strict whitelist of display fields.
const PUBLIC_PARTNER_FIELDS = [
  "id", "shop_name", "discount_percent", "business_type", "discount_scope",
  "description", "profile_picture", "qr_code", "status", "created_at",
] as const;

app.get("/api/db/partners", async (_req, res) => {
  try {
    const { data, error } = await getDb()
      .from("shops")
      .select("*")
      .eq("status", "approved")
      .order("created_at", { ascending: false });
    if (error) throw error;
    const rows = coerceNumerics("shops", (data || []) as any[]);
    const out = (rows as any[]).map((row) => {
      const safe: Record<string, unknown> = {};
      for (const key of PUBLIC_PARTNER_FIELDS) safe[key] = row?.[key] ?? null;
      return safe;
    });
    res.json(out);
  } catch (err: any) { safeInternalError(res, err, "partners"); }
});

app.get("/api/db/:table", async (req, res) => {
  const { table } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "read")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  try {
    const rawSelect = String(req.query.select || "*").trim();
    const selectList = rawSelect === "*"
      ? []
      : rawSelect.split(",").map((c) => c.trim()).filter(Boolean);
    if (rawSelect !== "*" && (selectList.length === 0 || selectList.some((c) => !isSafeIdentifier(c)))) {
      res.status(400).json({ error: "Invalid select columns" }); return;
    }
    // Always include activation_pin internally when querying customers so sanitizeRows
    // can compute `has_pin` accurately before stripping activation_pin for public/shop callers.
    const effectiveSelect =
      table === "customers" && selectList.length > 0 && !selectList.includes("activation_pin")
        ? [...selectList, "activation_pin"].join(",")
        : selectList.length
          ? selectList.join(",")
          : "*";

    let q = getDb().from(table).select(effectiveSelect);
    const metaKeys = new Set(["order", "ascending", "limit", "offset", "single", "select"]);
    const filters = Object.entries(req.query).filter(([k]) => !metaKeys.has(k));
    for (const [key, value] of filters) {
      const v = String(value);
      const cmp = key.match(/^(.*)_(gte|gt|lte|lt)$/);
      if (cmp) {
        const [, col, op] = cmp;
        if (!isSafeIdentifier(col)) { res.status(400).json({ error: `Invalid column: ${col}` }); return; }
        if (op === "gte") q = q.gte(col, v);
        else if (op === "gt") q = q.gt(col, v);
        else if (op === "lte") q = q.lte(col, v);
        else q = q.lt(col, v);
      } else if (key.endsWith("_ilike")) {
        const col = key.replace(/_ilike$/, "");
        if (!isSafeIdentifier(col)) { res.status(400).json({ error: `Invalid column: ${col}` }); return; }
        const pattern = v.includes("%") ? v : `%${escapeLike(v)}%`;
        q = q.ilike(col, pattern);
      } else if (key === "used") {
        q = q.eq("used", v === "true");
      } else {
        if (!isSafeIdentifier(key)) { res.status(400).json({ error: `Invalid column: ${key}` }); return; }
        q = q.eq(key, v);
      }
    }
    q = scopeQuery(table, req.session, q);

    const orderCol = req.query.order as string;
    if (orderCol) {
      if (!isSafeIdentifier(orderCol)) { res.status(400).json({ error: `Invalid order column: ${orderCol}` }); return; }
      q = q.order(orderCol, { ascending: req.query.ascending === "true" });
    }
    const limit = req.query.limit as string;
    const offset = req.query.offset as string;
    let lim = 1000;
    if (limit) {
      const n = parseInt(limit, 10);
      if (!Number.isFinite(n) || n <= 0 || n > 1000) { res.status(400).json({ error: "Invalid limit (1-1000)." }); return; }
      lim = n;
    }
    if (offset) {
      const o = parseInt(offset, 10);
      if (!Number.isFinite(o) || o < 0 || o > 1000000) { res.status(400).json({ error: "Invalid offset (0-1000000)." }); return; }
      q = q.range(o, o + lim - 1);
    } else if (limit) {
      q = q.limit(lim);
    }
    const { data: rows, error } = await q;
    if (error) throw error;
    const coerced = coerceNumerics(table, rows || []);
    const out = sanitizeRows(table, coerced, req.session);
    if (req.query.single === "true") res.json((out as any[])[0] || null);
    else res.json(out);
  } catch (err: any) { safeInternalError(res, err, `GET /api/db/${table}`); }
});

app.get("/api/db/:table/:id", async (req, res) => {
  const { table, id } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "read")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  try {
    const q = scopeQuery(table, req.session,
      getDb().from(table).select("*").eq("id", id));
    const { data: row, error } = await q.maybeSingle();
    if (error) throw error;
    res.json(sanitizeRows(table, coerceNumerics(table, row || null), req.session));
  } catch (err: any) { safeInternalError(res, err, `GET /api/db/${table}/:id`); }
});

app.post("/api/db/:table", async (req, res) => {
  const { table } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "create")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  if (table === "customers") {
    res.status(400).json({
      error: "New cards require payment confirmation (CASH or PawaPay). Use the Register New Card form.",
    });
    return;
  }

  const body = req.body;
  const rows = Array.isArray(body) ? body : [body];

  // Shop ownership & server-authoritative discount enforcement
  if (req.session?.role === "shop" && table === "sales") {
    const { data: shopRow } = await getDb()
      .from("shops").select("id, shop_name, discount_percent").eq("id", req.session.shopId).maybeSingle();
    if (!shopRow) { res.status(403).json({ error: "Shop account not found." }); return; }
    const realDiscount = Number(shopRow.discount_percent) || 0;
    for (const row of rows) {
      if (row.shop_id && row.shop_id !== req.session.shopId) {
        res.status(403).json({ error: "Cannot create sales for another shop." }); return;
      }
      const amt = Number(row.amount_before_discount);
      if (!Number.isFinite(amt) || amt <= 0) {
        res.status(400).json({ error: "Invalid sale amount." }); return;
      }
      const applied = Math.round((amt * realDiscount) / 100);
      row.shop_id = req.session.shopId;
      row.shop_name = shopRow.shop_name;
      row.discount_percent = realDiscount;
      row.discount_applied = applied;
      row.final_amount = amt - applied;
    }
  }
  if (req.session?.role === "shop" && table === "products") {
    for (const row of rows) {
      if (row.shop_id && row.shop_id !== req.session.shopId) {
        res.status(403).json({ error: "Cannot create products for another shop." }); return;
      }
      row.shop_id = req.session.shopId;
    }
  }
  if (req.session?.role === "shop" && table === "audit_logs") {
    for (const row of rows) {
      row.user_role = "Shop";
      row.user_email = req.session.email;
    }
  }

  try {
    if (rows.length === 0) { res.json({ inserted: 0 }); return; }
    if (rows.length > 500) { res.status(400).json({ error: "Too many rows (max 500)." }); return; }
    const keys = Object.keys(rows[0]);
    if (keys.length === 0) { res.status(400).json({ error: "No fields provided" }); return; }
    for (const k of keys) {
      if (!isSafeIdentifier(k)) { res.status(400).json({ error: `Invalid column: ${k}` }); return; }
    }
    const clean = rows.map((row: any) => {
      const o: any = {};
      for (const k of keys) o[k] = row[k] ?? null;
      return o;
    });
    await hashPasswordsInPayload(table, clean);
    let { error } = await getDb().from(table).insert(clean);
    if (error && table === "customers" && isEmailNotNullError(error)) {
      const patched = clean.map((row: any) => ({
        ...row,
        email:
          row.email ||
          `card-${String(row.qr_code || row.id || "unknown").toLowerCase()}@cards.mi-advantage.local`,
      }));
      const retry = await getDb().from(table).insert(patched);
      error = retry.error;
    }
    if (error) throw error;
    if (table === "customers") await safeSettle();
    res.json({ inserted: rows.length });
  } catch (err: any) { safeInternalError(res, err, `POST /api/db/${table}`); }
});

app.put("/api/db/:table/:id", async (req, res) => {
  const { table, id } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "update")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  if (req.session?.role === "shop" && table === "products") {
    try {
      const { data: existing, error: ownerErr } = await getDb()
        .from("products").select("shop_id").eq("id", id).maybeSingle();
      if (ownerErr) throw ownerErr;
      const owner = (existing as any)?.shop_id;
      if (!owner || owner !== req.session?.shopId) {
        res.status(403).json({ error: "Cannot modify another shop's product." }); return;
      }
    } catch (err: any) { safeInternalError(res, err, "PUT product owner"); return; }
  }
  try {
    const data = { ...(req.body || {}) };
    const keys = Object.keys(data);
    if (keys.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }

    if (req.session?.role === "shop" && table === "shops") {
      if (id !== req.session?.shopId) {
        res.status(403).json({ error: "Cannot modify another shop's record." }); return;
      }
      delete data.status;
      delete data.discount_percent;
      delete data.email_verified;
      delete data.qr_code;
      delete data.password; // shops change passwords via POST /api/db/auth/change-password
    }
    if (req.session?.role === "shop" && table === "products") {
      delete data.shop_id;
    }
    if (table === "customers" && "referee_number" in data) {
      const deny = await assertRefereeChangeAllowed(id, data.referee_number);
      if (deny) { res.status(400).json({ error: deny }); return; }
    }

    const finalKeys = Object.keys(data);
    if (finalKeys.length === 0) { res.json(null); return; }
    for (const k of finalKeys) {
      if (!isSafeIdentifier(k)) { res.status(400).json({ error: `Invalid column: ${k}` }); return; }
    }
    await hashPasswordsInPayload(table, [data]);
    const { data: updated, error } = await getDb()
      .from(table).update(data).eq("id", id).select();
    if (error) throw error;

    // Revoke active sessions if credentials changed or account was suspended/rejected
    if (table === "admins" && (data.status === "suspended" || "password" in data)) {
      revokeUserSessions(id);
    }
    if (table === "shops" && (data.status === "rejected" || "password" in data)) {
      revokeUserSessions(id);
    }
    if (table === "customers") await safeSettle();

    res.json(sanitizeRows(table, coerceNumerics(table, (updated || [])[0] || null), req.session));
  } catch (err: any) { safeInternalError(res, err, `PUT /api/db/${table}/:id`); }
});

app.put("/api/db/:table", async (req, res) => {
  const { table } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "bulk")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  try {
    const { data, filters } = req.body || {};
    if (!data || !filters || typeof filters !== "object") {
      res.status(400).json({ error: "Missing data or filters" }); return;
    }
    const dataKeys = Object.keys(data);
    const filterKeys = Object.keys(filters);
    if (dataKeys.length === 0) { res.status(400).json({ error: "No fields to update" }); return; }
    if (filterKeys.length === 0) { res.status(400).json({ error: "No filters provided" }); return; }
    for (const k of [...dataKeys, ...filterKeys]) {
      if (!isSafeIdentifier(k)) { res.status(400).json({ error: `Invalid column: ${k}` }); return; }
    }
    await hashPasswordsInPayload(table, [data]);
    const { error } = await getDb().from(table).update(data).match(filters);
    if (error) throw error;
    if (table === "customers") await safeSettle();
    res.json({ updated: true });
  } catch (err: any) { safeInternalError(res, err, `PUT /api/db/${table}`); }
});

app.delete("/api/db/:table/:id", async (req, res) => {
  const { table, id } = req.params;
  if (!validateTable(table)) { res.status(400).json({ error: "Invalid table" }); return; }
  if (!canAccessTable(req.session, table, "delete")) {
    res.status(403).json({ error: "Insufficient permissions." }); return;
  }
  if (req.session?.role === "shop" && table === "products") {
    try {
      const { data: existing, error: ownerErr } = await getDb()
        .from("products").select("shop_id").eq("id", id).maybeSingle();
      if (ownerErr) throw ownerErr;
      const owner = (existing as any)?.shop_id;
      if (!owner || owner !== req.session?.shopId) {
        res.status(403).json({ error: "Cannot delete another shop's product." }); return;
      }
    } catch (err: any) { safeInternalError(res, err, "DELETE product owner"); return; }
  }
  try {
    const { error } = await getDb().from(table).delete().eq("id", id);
    if (error) throw error;
    if (table === "admins" || table === "shops") revokeUserSessions(id);
    res.json({ deleted: true });
  } catch (err: any) { safeInternalError(res, err, `DELETE /api/db/${table}/:id`); }
});

// ==========================================
// EMAIL (authenticated admin/manager only)
// ==========================================

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = (process.env.SMTP_PASS || "").replace(/\s+/g, "");
const SMTP_FROM = process.env.SMTP_FROM_EMAIL || SMTP_USER;

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_PORT === 465,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
  connectionTimeout: 10000,
  greetingTimeout: 10000,
  socketTimeout: 15000,
});

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

// Liveness probe: minimal public info (no SMTP_FROM email leak)
app.get(["/api/health", "/health", "/api/health/"], (_req, res) => {
  res.json({
    ok: true,
    smtp: Boolean(SMTP_USER && SMTP_PASS),
    uptime: Math.round(process.uptime()),
  });
});

// Deep SMTP check — admin/manager authenticated only.
app.get("/api/health/smtp", async (req, res) => {
  if (req.session?.role !== "admin") {
    res.status(403).json({ error: "Administrator session required." }); return;
  }
  if (!SMTP_USER || !SMTP_PASS) {
    res.status(503).json({ ok: false, smtp: false, error: "SMTP credentials not configured." });
    return;
  }
  try {
    await transporter.verify();
    res.json({ ok: true, smtp: true, from: SMTP_FROM });
  } catch (err: any) {
    console.error("SMTP verify error:", err?.message || err);
    res.status(503).json({ ok: false, smtp: false, error: "SMTP verification failed." });
  }
});

// Authenticated admin/manager outbound email (shop approval/rejection notices, etc.).
// Public auth flows send emails strictly server-side from their own routes.
app.post("/api/send-email", async (req, res) => {
  if (req.session?.role !== "admin") {
    res.status(403).json({ success: false, error: "Administrator or manager session required." });
    return;
  }
  const { to, subject, html } = req.body || {};
  if (!to || !subject || !html) {
    res.status(400).json({ success: false, error: "Missing to, subject or html." });
    return;
  }
  if (typeof to !== "string" || !isValidEmail(to)) {
    res.status(400).json({ success: false, error: "Invalid recipient email address." });
    return;
  }
  if (typeof subject !== "string" || subject.length === 0 || subject.length > 200) {
    res.status(400).json({ success: false, error: "Invalid subject (1-200 chars)." });
    return;
  }
  if (typeof html !== "string" || html.length === 0 || html.length > 50000) {
    res.status(400).json({ success: false, error: "Invalid email body (1-50000 chars)." });
    return;
  }
  const rl = emailRateLimit.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ success: false, error: "Too many email requests. Please try again later." });
    return;
  }
  if (!SMTP_USER || !SMTP_PASS) {
    res.status(500).json({ success: false, error: "SMTP credentials not configured." });
    return;
  }
  try {
    await transporter.sendMail({
      from: `"Mi Advantage" <${SMTP_FROM}>`,
      to,
      subject,
      html,
    });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Email send failure:", err?.message || err);
    res.status(500).json({ success: false, error: "Failed to send email." });
  }
});

// ==========================================
// STATIC FRONTEND (production single-service)
// ==========================================

app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

const DIST_DIR = path.join(process.cwd(), "dist");
if (fs.existsSync(path.join(DIST_DIR, "index.html"))) {
  const ASSET_GZIP_CACHE = new Map<string, Buffer>();
  const COMPRESSIBLE_ASSET = /\.(js|mjs|css|svg|json|map|txt)$/i;

  app.get("/assets/:file", (req, res, next) => {
    if (!/\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""))) return next();
    const file = String(req.params.file || "");
    if (!COMPRESSIBLE_ASSET.test(file) || file.includes("..") || /[\\/]/.test(file)) {
      return next();
    }
    let gz = ASSET_GZIP_CACHE.get(file);
    if (!gz) {
      try {
        gz = zlib.gzipSync(fs.readFileSync(path.join(DIST_DIR, "assets", file)), { level: 9 });
      } catch {
        return next();
      }
      ASSET_GZIP_CACHE.set(file, gz);
    }
    const ext = path.extname(file).toLowerCase();
    const type =
      ext === ".js" || ext === ".mjs" ? "text/javascript; charset=utf-8"
      : ext === ".css" ? "text/css; charset=utf-8"
      : ext === ".svg" ? "image/svg+xml"
      : ext === ".json" ? "application/json; charset=utf-8"
      : "text/plain; charset=utf-8";
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Length", String(gz.length));
    res.end(gz);
  });

  app.use(
    "/assets",
    express.static(path.join(DIST_DIR, "assets"), {
      maxAge: "1y",
      immutable: true,
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      },
    }),
  );
  app.use(
    express.static(DIST_DIR, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith("index.html")) {
          res.setHeader("Cache-Control", "no-cache, must-revalidate");
        } else {
          res.setHeader("Cache-Control", "public, max-age=3600");
        }
      },
    }),
  );
  app.get("*", (_req, res) => {
    res.setHeader("Cache-Control", "no-cache, must-revalidate");
    res.sendFile(path.join(DIST_DIR, "index.html"));
  });
} else {
  console.warn("Frontend dist/ not found — API-only mode. Run: npm run build");
}

// ==========================================
// GLOBAL ERROR HANDLING
// ==========================================

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("API unhandled error:", err?.message || err);
  if (res.headersSent) return;
  sendDbError(res, err);
});

process.on("unhandledRejection", (reason: any) => {
  console.error("API unhandledRejection:", reason?.message || reason);
});

process.on("uncaughtException", (err: any) => {
  console.error("API uncaughtException:", err?.message || err);
});

// ==========================================
// START
// ==========================================

const PORT = Number(process.env.PORT || process.env.API_SERVER_PORT || 3002);
const server = app.listen(PORT, "0.0.0.0", async () => {
  const cfg = getDbConfig();
  console.log(`Mi Advantage API server running on http://localhost:${PORT}`);
  console.log(`DB: MySQL ${cfg.host || "(not configured)"}:${cfg.port}/${cfg.database || ""} (tls: ${cfg.ssl ? "on" : "off"})`);
  console.log(`Auth: token-based sessions (${SESSION_TTL / 3600000}h idle / ${MAX_SESSION_TTL / 86400000}d max)`);
  try {
    const { error } = await getDb().from("customization").select("id", { head: true });
    if (error) throw error;
    console.log("MySQL: connection OK.");
    const { data: admins } = await getDb().from("admins").select("id").limit(1);
    if (!admins || admins.length === 0) {
      console.warn("MySQL: no admin accounts exist. Insert one (bcrypt-hashed password) or run npm run db:migrate-supabase.");
    }
  } catch (err: any) {
    console.error(`MySQL: ${dbErrorMessage(err)}`);
  }
});
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} already in use.`);
    process.exit(1);
  }
  throw err;
});
