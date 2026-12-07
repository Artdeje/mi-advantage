// ============================================================
// Member card subscription deposits via PawaPay Merchant API v2.
//   - Server ALWAYS determines amount from payment_settings.subscription_fee_rwf
//     (never trusts client-supplied amounts).
//   - Member verifies ownership of their newly issued/unpaid card via
//     customer_id (or qr_code) + 4-digit activation_pin.
//   - Stores UUIDv4 depositId in `subscription_deposits` BEFORE calling PawaPay.
//   - Never trusts webhook payloads: always re-fetches real status from
//     GET /v2/deposits/{depositId}.
//   - On COMPLETED: atomically activates the member's 1-year card
//     (subscription_status='paid', card_status='active') and triggers
//     `safeSettle()` so the referrer earns their credit immediately.
// ============================================================
import type { Express, Request, Response } from "express";
import { getPool, poolQuery, uid, dbErrorMessage, isDbConnectionError } from "./db";
import {
  clientIpOf,
  createLockoutTracker,
  createRateLimiter,
  sanitizeRow,
  timingSafeEqualStr,
} from "./security";
import {
  PawapayError,
  type ProviderCapability,
  checkDepositStatus,
  getRwandaDepositProviders,
  hasActivePawapayToken,
  initiateDeposit,
  loadPawapayConfig,
  newPayoutUuid,
  normalizeRwandaMsisdn,
  predictProvider,
} from "./pawapay";
import { safeSettle } from "./referrals";

type Row = Record<string, any>;

const NOT_FOUND_GRACE_MS = 3 * 60_000;
const DEPOSIT_CONFIG_CACHE_MS = 60_000;
const DEDUPE_WINDOW_MS = 90_000;

const predictIpLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const depositInitIpLimit = createRateLimiter({ windowMs: 60_000, max: 8 });
const depositInitPhoneLimit = createRateLimiter({ windowMs: 5 * 60_000, max: 4 });
const depositStatusIpLimit = createRateLimiter({ windowMs: 60_000, max: 45 });
const depositPinLockout = createLockoutTracker({ maxFailures: 5, lockoutMs: 15 * 60_000 });

let depositSchemaReady: Promise<void> | null = null;
export function ensureDepositSchema(): Promise<void> {
  if (!depositSchemaReady) {
    depositSchemaReady = (async () => {
      await poolQuery(`
        CREATE TABLE IF NOT EXISTS subscription_deposits (
          id VARCHAR(100) PRIMARY KEY,
          customer_id VARCHAR(100) NOT NULL,
          qr_code VARCHAR(50) NOT NULL DEFAULT '',
          customer_name VARCHAR(255) NOT NULL DEFAULT '',
          amount_rwf INT NOT NULL,
          currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
          phone VARCHAR(30) NOT NULL,
          provider VARCHAR(40) NOT NULL,
          pawapay_id VARCHAR(64) NOT NULL,
          env VARCHAR(20) NOT NULL DEFAULT 'live',
          status VARCHAR(20) NOT NULL DEFAULT 'processing',
          provider_status VARCHAR(30) NOT NULL DEFAULT 'SUBMITTING',
          provider_txn_id VARCHAR(100) NOT NULL DEFAULT '',
          failure_code VARCHAR(80) NOT NULL DEFAULT '',
          failure_reason VARCHAR(500) NOT NULL DEFAULT '',
          created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
          completed_at DATETIME(3) NULL,
          UNIQUE KEY uq_deposits_pawapay (pawapay_id),
          INDEX idx_deposits_customer (customer_id, created_at),
          INDEX idx_deposits_status (status, created_at),
          FOREIGN KEY (customer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE CASCADE
        ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
      `);
    })().catch((e) => {
      depositSchemaReady = null;
      throw e;
    });
  }
  return depositSchemaReady;
}

let cachedDepositProviders: { expiresAt: number; env: string; providers: ProviderCapability[] } | null = null;
export function invalidateDepositProviderCache() {
  cachedDepositProviders = null;
}

async function getCachedDepositProviders(env: string, force = false): Promise<ProviderCapability[]> {
  const now = Date.now();
  if (!force && cachedDepositProviders && cachedDepositProviders.env === env && cachedDepositProviders.expiresAt > now) {
    return cachedDepositProviders.providers;
  }
  const providers = await getRwandaDepositProviders({ allowPaused: true });
  cachedDepositProviders = { expiresAt: now + DEPOSIT_CONFIG_CACHE_MS, env, providers };
  return providers;
}

async function audit(action: string, role: string, email: string, details: string, customerId?: string) {
  try {
    await poolQuery(
      "INSERT INTO audit_logs (id, action, user_role, user_email, details, customer_id) VALUES (?,?,?,?,?,?)",
      [uid("log"), action, role, email, details, customerId || null],
    );
  } catch { /* audit is best-effort */ }
}

function friendlyDepositFailure(code?: string, fallback?: string): string {
  switch (String(code || "").toUpperCase()) {
    case "PAYMENT_NOT_APPROVED":
      return "Payment was not approved in time (or was cancelled). Retry and enter your Mobile Money PIN promptly.";
    case "INSUFFICIENT_BALANCE":
      return "Insufficient Mobile Money balance on this phone number.";
    case "PAYER_NOT_FOUND":
      return "This phone number is not registered for Mobile Money with the selected provider.";
    case "PAYMENT_IN_PROGRESS":
      return "Another payment prompt is still pending on this number. Approve or cancel it first, then try again.";
    case "WALLET_LIMIT_REACHED":
      return "Your Mobile Money wallet transaction limit has been reached.";
    case "DEPOSITS_NOT_ALLOWED":
      return "Deposits are not enabled for this provider right now. Try manual payment instead.";
    case "AMOUNT_OUT_OF_BOUNDS":
      return fallback || "Subscription amount is outside the provider's allowed transaction limits.";
    default:
      return fallback || "Mobile money payment failed. Please try again.";
  }
}

export type DepositOutcome = "completed" | "failed" | "processing";

/** Applies a verified PawaPay deposit status lookup atomically. Idempotent. */
export async function applyDepositStatus(
  row: Row,
  st: Awaited<ReturnType<typeof checkDepositStatus>>,
): Promise<{ status: DepositOutcome; providerStatus: string; failureCode: string; failureReason: string; providerTxnId: string }> {
  const depositId = String(row.id);

  if (st.lookup === "UNKNOWN") {
    return {
      status: (row.status as DepositOutcome) || "processing",
      providerStatus: String(row.provider_status || "PROCESSING"),
      failureCode: String(row.failure_code || ""),
      failureReason: String(row.failure_reason || ""),
      providerTxnId: String(row.provider_txn_id || ""),
    };
  }

  if (st.lookup === "NOT_FOUND") {
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age < NOT_FOUND_GRACE_MS) {
      return {
        status: "processing",
        providerStatus: String(row.provider_status || "SUBMITTING"),
        failureCode: "",
        failureReason: "",
        providerTxnId: "",
      };
    }
    const reason = "Deposit request never reached PawaPay.";
    await poolQuery(
      "UPDATE subscription_deposits SET status = 'failed', provider_status = 'NOT_FOUND', failure_code = 'NOT_FOUND', failure_reason = ? WHERE id = ? AND status = 'processing'",
      [reason, depositId],
    );
    return { status: "failed", providerStatus: "NOT_FOUND", failureCode: "NOT_FOUND", failureReason: reason, providerTxnId: "" };
  }

  const pStatus = String(st.status || "").toUpperCase();
  const txnId = String(st.providerTransactionId || "").slice(0, 100);

  if (pStatus === "COMPLETED") {
    // Defensive verification of amount & currency before activating the 1-year card.
    const expectedAmount = Number(row.amount_rwf);
    const paidAmount = st.amount !== undefined ? Number(st.amount) : expectedAmount;
    const paidCurrency = String(st.currency || "RWF").toUpperCase();
    if (paidCurrency !== "RWF" || !Number.isFinite(paidAmount) || paidAmount < expectedAmount) {
      const reason = `Paid amount mismatch (expected ${expectedAmount} RWF, got ${st.amount} ${paidCurrency}).`;
      await poolQuery(
        "UPDATE subscription_deposits SET status = 'failed', provider_status = 'AMOUNT_MISMATCH', failure_code = 'AMOUNT_MISMATCH', failure_reason = ?, provider_txn_id = ? WHERE id = ? AND status = 'processing'",
        [reason.slice(0, 500), txnId, depositId],
      );
      await audit("Subscription Deposit Mismatch", "System", "pawapay", `${row.qr_code}: ${reason} (txn ${txnId || "n/a"}).`, row.customer_id);
      return { status: "failed", providerStatus: "AMOUNT_MISMATCH", failureCode: "AMOUNT_MISMATCH", failureReason: reason, providerTxnId: txnId };
    }

    let activated = false;
    let nextValidUntil = "";
    let conn: any;
    try {
      conn = await getPool().getConnection();
      await conn.beginTransaction();
      const [upd]: any = await conn.query(
        "UPDATE subscription_deposits SET status = 'completed', provider_status = 'COMPLETED', provider_txn_id = ?, completed_at = CURRENT_TIMESTAMP(3) WHERE id = ? AND status = 'processing'",
        [txnId, depositId],
      );
      if (upd.affectedRows > 0) {
        const [custRows]: any = await conn.query(
          "SELECT id, card_status, subscription_status, valid_until FROM customers WHERE id = ? LIMIT 1 FOR UPDATE",
          [row.customer_id],
        );
        const cust = custRows?.[0];
        if (cust && cust.subscription_status !== "paid") {
          const oneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
          nextValidUntil = cust.card_status === "active" && cust.valid_until ? String(cust.valid_until).slice(0, 10) : oneYear;
          await conn.query(
            "UPDATE customers SET subscription_status = 'paid', card_status = 'active', valid_until = ? WHERE id = ?",
            [nextValidUntil, row.customer_id],
          );
          activated = true;
        }
      }
      await conn.commit();
    } catch (e) {
      try { await conn?.rollback(); } catch { /* ignore */ }
      throw e;
    } finally {
      conn?.release();
    }

    if (activated) {
      await audit(
        "Subscription Paid (PawaPay)",
        "System",
        "pawapay",
        `Verified PawaPay deposit of ${row.amount_rwf} RWF for ${row.customer_name} (${row.qr_code}) via ${row.provider} (${row.phone}) — txn ${txnId || "n/a"}. Card active until ${nextValidUntil}.`,
        row.customer_id,
      );
      await safeSettle();
    }
    return { status: "completed", providerStatus: "COMPLETED", failureCode: "", failureReason: "", providerTxnId: txnId };
  }

  if (pStatus === "FAILED") {
    const code = String(st.failureCode || "FAILED").slice(0, 80);
    const reason = friendlyDepositFailure(code, st.failureMessage).slice(0, 500);
    const [upd]: any = await poolQuery(
      "UPDATE subscription_deposits SET status = 'failed', provider_status = 'FAILED', failure_code = ?, failure_reason = ?, provider_txn_id = ? WHERE id = ? AND status = 'processing'",
      [code, reason, txnId, depositId],
    );
    if (upd.affectedRows > 0) {
      await audit(
        "Subscription Deposit Failed",
        "System",
        "pawapay",
        `PawaPay deposit of ${row.amount_rwf} RWF for ${row.qr_code} (${row.phone}) failed: ${code} — ${st.failureMessage || reason}.`,
        row.customer_id,
      );
    }
    return { status: "failed", providerStatus: "FAILED", failureCode: code, failureReason: reason, providerTxnId: txnId };
  }

  // ACCEPTED / SUBMITTED / PROCESSING / IN_RECONCILIATION
  if (pStatus && pStatus !== row.provider_status) {
    await poolQuery(
      "UPDATE subscription_deposits SET provider_status = ? WHERE id = ? AND status = 'processing'",
      [pStatus.slice(0, 30), depositId],
    );
  }
  return {
    status: "processing",
    providerStatus: pStatus || String(row.provider_status || "PROCESSING"),
    failureCode: "",
    failureReason: "",
    providerTxnId: txnId,
  };
}

/** Called from the shared POST /api/pawapay/callback webhook when payload contains `depositId`. */
export async function handleDepositCallback(pawapayId: string): Promise<boolean> {
  const cfg = await loadPawapayConfig();
  if (!hasActivePawapayToken(cfg)) return false;
  await ensureDepositSchema();
  const [rows]: any = await poolQuery(
    "SELECT * FROM subscription_deposits WHERE pawapay_id = ? LIMIT 1",
    [pawapayId],
  );
  if (!rows?.[0]) return false;
  if (rows[0].status === "processing") {
    await applyDepositStatus(rows[0], await checkDepositStatus(pawapayId));
  }
  return true;
}

/** Polls PawaPay for any still-processing card deposits (webhook safety net). */
export async function reconcilePendingDeposits(limit = 25): Promise<number> {
  const cfg = await loadPawapayConfig();
  if (!hasActivePawapayToken(cfg)) return 0;
  await ensureDepositSchema();
  const [rows]: any = await poolQuery(
    "SELECT * FROM subscription_deposits WHERE status = 'processing' ORDER BY created_at ASC LIMIT ?",
    [limit],
  );
  let resolved = 0;
  await Promise.allSettled(
    (rows as Row[]).map(async (row) => {
      const out = await applyDepositStatus(row, await checkDepositStatus(String(row.pawapay_id)));
      if (out.status !== "processing") resolved++;
    }),
  );
  return resolved;
}

let depositReconcileTimer: NodeJS.Timeout | null = null;
function startDepositReconciler() {
  if (depositReconcileTimer) return;
  depositReconcileTimer = setInterval(() => {
    reconcilePendingDeposits().catch((e) => console.error("Deposit reconcile failed:", e?.message || e));
  }, 2 * 60_000);
  depositReconcileTimer.unref?.();
}

function fail(res: Response, err: any) {
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: dbErrorMessage(err) });
    return;
  }
  if (err instanceof PawapayError) {
    const code =
      err.status === 429 ? 429
        : err.status === 401 || err.status === 403 ? 502
          : err.status >= 400 && err.status < 500 ? 400
            : 502;
    res.status(code).json({ error: err.message });
    return;
  }
  console.error("Deposits API error:", err?.message || err);
  res.status(500).json({ error: "Internal server error." });
}

async function verifyMemberOwnership(
  customerId: string,
  qrCode: string,
  pin: string,
): Promise<{ ok: boolean; customer?: Row; status?: number; error?: string }> {
  const cleanId = customerId.trim();
  const cleanCode = qrCode.trim().toUpperCase();
  const cleanPin = pin.trim();
  if ((!cleanId && !cleanCode) || !cleanPin) {
    return { ok: false, status: 400, error: "Card identifier and 4-digit activation PIN are required." };
  }
  const lockKey = cleanCode || cleanId;
  const lock = depositPinLockout.isLocked(lockKey);
  if (lock.locked) {
    return {
      ok: false,
      status: 429,
      error: `Too many incorrect PIN attempts for this card. Try again in ${Math.ceil(lock.retryAfterSec / 60)} min.`,
    };
  }
  const [rows]: any = cleanId
    ? await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [cleanId])
    : await poolQuery("SELECT * FROM customers WHERE UPPER(qr_code) = ? LIMIT 1", [cleanCode]);
  const cust = rows?.[0];
  if (!cust) return { ok: false, status: 404, error: "Card record not found." };
  if (!cust.activation_pin || !timingSafeEqualStr(String(cust.activation_pin), cleanPin)) {
    depositPinLockout.recordFailure(lockKey);
    return { ok: false, status: 403, error: "Incorrect activation PIN for this card." };
  }
  depositPinLockout.clear(lockKey);
  return { ok: true, customer: cust };
}

function defaultUssdFor(provider: string): string {
  if (provider === "MTN_MOMO_RWA") return "*182*7*1#";
  if (provider === "AIRTEL_RWA") return "*182*5*6*1#";
  return "";
}

function requireStaff(req: Request, res: Response): boolean {
  const s = (req as any).session;
  if (!s || s.role !== "admin") {
    res.status(403).json({ error: "Administrator or manager session required." });
    return false;
  }
  return true;
}

export function registerDepositRoutes(app: Express) {
  startDepositReconciler();

  // ---- Public: Sanitized deposit availability & fee for /join ----
  app.get("/api/db/auth/deposit-config", async (_req, res) => {
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.depositsConfigured) {
        res.json({ enabled: false, env: cfg.env, amount_rwf: cfg.subscriptionFeeRwf, providers: [] });
        return;
      }
      let providers: ProviderCapability[] = [];
      try {
        providers = await getCachedDepositProviders(cfg.env);
      } catch {
        providers = [];
      }
      const active = providers.map((p) => ({
        provider: p.provider,
        displayName: p.displayName,
        status: p.status,
        minAmount: p.minAmount,
        maxAmount: p.maxAmount,
        ussdCode: p.ussdCode || defaultUssdFor(p.provider),
      }));
      res.json({
        enabled: active.length > 0,
        env: cfg.env,
        amount_rwf: cfg.subscriptionFeeRwf,
        providers: active,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Public: Predict mobile-money provider for a Rwandan phone number ----
  app.post("/api/db/auth/predict-deposit-provider", async (req, res) => {
    const rl = predictIpLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.depositsConfigured) {
        res.status(503).json({ error: "Instant mobile-money payment is currently unavailable." });
        return;
      }
      const phone = normalizeRwandaMsisdn(req.body?.phone);
      if (phone.length < 11) {
        res.status(400).json({ error: "Enter a valid Rwandan mobile number (e.g. 0788 123 456 or +250722...)." });
        return;
      }
      const predicted = await predictProvider(phone, { forDeposit: true });
      if (predicted.country !== "RWA") {
        res.status(400).json({ error: "Only Rwandan (RWF) mobile-money numbers are supported." });
        return;
      }
      res.json({
        phone: predicted.phoneNumber,
        provider: predicted.provider,
        ussd_code: defaultUssdFor(predicted.provider),
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Public (PIN-verified): Initiate PawaPay mobile-money deposit for card subscription ----
  app.post("/api/db/auth/initiate-deposit", async (req, res) => {
    const ipRl = depositInitIpLimit.check(clientIpOf(req));
    if (!ipRl.allowed) {
      res.status(429).json({ error: `Too many payment attempts. Try again in ${ipRl.retryAfterSec}s.` });
      return;
    }
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.depositsConfigured) {
        res.status(503).json({ error: "Instant mobile-money payments are not enabled right now. Submit a manual transaction code instead." });
        return;
      }

      const auth = await verifyMemberOwnership(
        String(req.body?.customer_id || req.body?.customerId || ""),
        String(req.body?.qr_code || req.body?.qrCode || ""),
        String(req.body?.activation_pin || req.body?.pin || ""),
      );
      if (!auth.ok || !auth.customer) {
        res.status(auth.status || 403).json({ error: auth.error || "Forbidden." });
        return;
      }
      const cust = auth.customer;

      if (cust.subscription_status === "paid" && cust.card_status === "active") {
        res.json({
          ok: true,
          already_paid: true,
          status: "completed",
          customer: sanitizeRow("customers", cust, undefined),
          message: "Your subscription is already active.",
        });
        return;
      }

      // Amount is ALWAYS read from server-side payment_settings (never client body).
      const amountRwf = cfg.subscriptionFeeRwf;

      const rawPhone = normalizeRwandaMsisdn(req.body?.phone || cust.phone);
      if (rawPhone.length < 11) {
        res.status(400).json({ error: "Enter a valid Rwandan mobile-money number (e.g. +25078... or +25072...)." });
        return;
      }

      const phoneRl = depositInitPhoneLimit.check(rawPhone);
      if (!phoneRl.allowed) {
        res.status(429).json({
          error: `Too many payment prompts sent to this phone number. Wait ${Math.ceil(phoneRl.retryAfterSec / 60)} min and retry.`,
        });
        return;
      }

      await ensureDepositSchema();

      // Deduplicate against an active recent deposit prompt for this card.
      const [recentRows]: any = await poolQuery(
        "SELECT * FROM subscription_deposits WHERE customer_id = ? AND status = 'processing' ORDER BY created_at DESC LIMIT 1",
        [cust.id],
      );
      if (recentRows?.[0]) {
        const recent = recentRows[0];
        const ageMs = Date.now() - new Date(recent.created_at).getTime();
        const checked = await applyDepositStatus(recent, await checkDepositStatus(String(recent.pawapay_id)));
        if (checked.status === "completed") {
          const [fresh]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [cust.id]);
          res.json({
            ok: true,
            deposit_id: recent.id,
            status: "completed",
            already_paid: true,
            amount_rwf: Number(recent.amount_rwf),
            phone: recent.phone,
            provider: recent.provider,
            provider_txn_id: checked.providerTxnId,
            customer: fresh?.[0] ? sanitizeRow("customers", fresh[0], undefined) : undefined,
            message: "Payment already completed! Your 1-year card is active.",
          });
          return;
        }
        if (checked.status === "processing" && ageMs < DEDUPE_WINDOW_MS) {
          res.json({
            ok: true,
            existing: true,
            deposit_id: recent.id,
            status: "processing",
            provider_status: checked.providerStatus,
            amount_rwf: Number(recent.amount_rwf),
            phone: recent.phone,
            provider: recent.provider,
            ussd_code: defaultUssdFor(String(recent.provider)),
            env: recent.env || cfg.env,
            message: `A payment prompt for ${Number(recent.amount_rwf).toLocaleString()} RWF is already pending on +${recent.phone}. Check your phone to enter your Mobile Money PIN.`,
          });
          return;
        }
      }

      // 1. Validate phone & predict provider with PawaPay
      const predicted = await predictProvider(rawPhone, { forDeposit: true });
      if (predicted.country !== "RWA") {
        res.status(400).json({ error: "Only Rwandan (RWF) mobile-money numbers are supported." });
        return;
      }
      const requested = String(req.body?.provider || "").trim().toUpperCase();
      const provider = /^[A-Z_]+_RWA$/.test(requested) ? requested : predicted.provider;
      const phoneNumber = predicted.phoneNumber;

      // 2. Verify provider is enabled for DEPOSIT & amount fits provider limits
      const depositProviders = await getCachedDepositProviders(cfg.env);
      const cap = depositProviders.find((p) => p.provider === provider);
      if (depositProviders.length === 0) {
        res.status(503).json({ error: "Mobile-money deposits are not currently enabled on the merchant account." });
        return;
      }
      if (!cap) {
        const available = depositProviders.map((p) => p.displayName).join(", ");
        res.status(400).json({ error: `${provider} is not enabled for deposits. Available: ${available}.` });
        return;
      }
      if (cap.status === "CLOSED") {
        res.status(503).json({ error: `${cap.displayName} deposits are temporarily unavailable. Please try again later.` });
        return;
      }
      if (cap.minAmount !== undefined && amountRwf < cap.minAmount) {
        res.status(400).json({
          error: `Configured subscription fee (${amountRwf.toLocaleString()} RWF) is below ${cap.displayName}'s minimum of ${cap.minAmount.toLocaleString()} RWF. An administrator can adjust this under Settings → Payment API.`,
        });
        return;
      }
      if (cap.maxAmount !== undefined && amountRwf > cap.maxAmount) {
        res.status(400).json({
          error: `Configured subscription fee (${amountRwf.toLocaleString()} RWF) exceeds ${cap.displayName}'s maximum of ${cap.maxAmount.toLocaleString()} RWF.`,
        });
        return;
      }

      // 3. Persist deposit UUID BEFORE calling PawaPay (crash/timeout reconciliation safety)
      const depositId = uid("dep");
      const pawapayId = newPayoutUuid();
      await poolQuery(
        `INSERT INTO subscription_deposits
           (id, customer_id, qr_code, customer_name, amount_rwf, currency, phone, provider, pawapay_id, env, status, provider_status)
         VALUES (?,?,?,?,?, 'RWF', ?,?,?,?, 'processing', 'SUBMITTING')`,
        [depositId, cust.id, String(cust.qr_code || ""), String(cust.name || ""), amountRwf, phoneNumber, provider, pawapayId, cfg.env],
      );

      await audit(
        "Subscription Deposit Initiated",
        "System",
        "self-registration",
        `Requested ${amountRwf} RWF deposit for ${cust.name} (${cust.qr_code}) from +${phoneNumber} via PawaPay/${provider} [${cfg.env}].`,
        cust.id,
      );

      // 4. Send deposit request to PawaPay (triggers PIN push on member's phone)
      let outcome: DepositOutcome = "processing";
      let providerStatus = "ACCEPTED";
      let failureReason = "";
      try {
        const init = await initiateDeposit({
          depositId: pawapayId,
          amountRwf,
          phoneNumber,
          provider,
          clientReferenceId: String(cust.qr_code || cust.id),
          message: cfg.depositMessage,
          metadata: [{ cardId: String(cust.qr_code || "") }],
        });
        if (init.outcome === "REJECTED") {
          const code = String(init.failureCode || "REJECTED").slice(0, 80);
          const reason = friendlyDepositFailure(code, init.failureMessage).slice(0, 500);
          await poolQuery(
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'REJECTED', failure_code = ?, failure_reason = ? WHERE id = ?",
            [code, reason, depositId],
          );
          await audit(
            "Subscription Deposit Rejected",
            "System",
            "pawapay",
            `PawaPay rejected ${amountRwf} RWF deposit for ${cust.qr_code} (+${phoneNumber}): ${code} — ${init.failureMessage || reason}.`,
            cust.id,
          );
          res.status(400).json({ error: reason, failure_code: code, deposit_id: depositId, status: "failed" });
          return;
        }
        if (init.outcome === "UNKNOWN") {
          const [rowRes]: any = await poolQuery("SELECT * FROM subscription_deposits WHERE id = ?", [depositId]);
          const applied = await applyDepositStatus(rowRes[0], await checkDepositStatus(pawapayId));
          outcome = applied.status;
          providerStatus = applied.providerStatus;
          failureReason = applied.failureReason;
        } else {
          await poolQuery(
            "UPDATE subscription_deposits SET provider_status = 'ACCEPTED' WHERE id = ? AND status = 'processing'",
            [depositId],
          );
        }
      } catch (err: any) {
        if (err instanceof PawapayError) {
          const code = String(err.failureCode || "ERROR").slice(0, 80);
          await poolQuery(
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'ERROR', failure_code = ?, failure_reason = ? WHERE id = ?",
            [code, err.message.slice(0, 500), depositId],
          );
          res.status(err.status === 429 ? 429 : 502).json({ error: err.message, failure_code: code, deposit_id: depositId, status: "failed" });
          return;
        }
        throw err;
      }

      const ussdCode = cap.ussdCode || defaultUssdFor(provider);
      res.json({
        ok: true,
        deposit_id: depositId,
        status: outcome,
        provider_status: providerStatus,
        amount_rwf: amountRwf,
        phone: phoneNumber,
        provider,
        provider_name: cap.displayName,
        ussd_code: ussdCode,
        env: cfg.env,
        failure_reason: failureReason || undefined,
        message:
          outcome === "completed"
            ? "Payment completed! Your 1-year card is now active."
            : outcome === "failed"
              ? failureReason || "Payment failed."
              : `Payment request sent to +${phoneNumber} (${cap.displayName}). Enter your Mobile Money PIN on your phone to pay ${amountRwf.toLocaleString()} RWF.`,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Public (PIN-verified): Poll status of a card subscription deposit ----
  app.post("/api/db/auth/deposit-status", async (req, res) => {
    const rl = depositStatusIpLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many status checks. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const depositId = String(req.body?.deposit_id || req.body?.depositId || "").trim();
      if (!depositId) {
        res.status(400).json({ error: "deposit_id is required." });
        return;
      }
      const auth = await verifyMemberOwnership(
        String(req.body?.customer_id || req.body?.customerId || ""),
        String(req.body?.qr_code || req.body?.qrCode || ""),
        String(req.body?.activation_pin || req.body?.pin || ""),
      );
      if (!auth.ok || !auth.customer) {
        res.status(auth.status || 403).json({ error: auth.error || "Forbidden." });
        return;
      }
      await ensureDepositSchema();
      const [rows]: any = await poolQuery(
        "SELECT * FROM subscription_deposits WHERE id = ? AND customer_id = ? LIMIT 1",
        [depositId, auth.customer.id],
      );
      const row = rows?.[0];
      if (!row) {
        res.status(404).json({ error: "Deposit record not found." });
        return;
      }

      let status: DepositOutcome = row.status as DepositOutcome;
      let providerStatus = String(row.provider_status || "");
      let failureCode = String(row.failure_code || "");
      let failureReason = String(row.failure_reason || "");
      let providerTxnId = String(row.provider_txn_id || "");

      if (status === "processing") {
        const cfg = await loadPawapayConfig();
        if (hasActivePawapayToken(cfg)) {
          const applied = await applyDepositStatus(row, await checkDepositStatus(String(row.pawapay_id)));
          status = applied.status;
          providerStatus = applied.providerStatus;
          failureCode = applied.failureCode;
          failureReason = applied.failureReason;
          providerTxnId = applied.providerTxnId;
        }
      }

      const [freshCust]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [auth.customer.id]);
      res.json({
        ok: true,
        deposit_id: row.id,
        status,
        provider_status: providerStatus,
        provider_txn_id: providerTxnId,
        failure_code: failureCode,
        failure_reason: failureReason,
        amount_rwf: Number(row.amount_rwf),
        phone: row.phone,
        provider: row.provider,
        ussd_code: defaultUssdFor(String(row.provider)),
        customer: freshCust?.[0] ? sanitizeRow("customers", freshCust[0], undefined) : undefined,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Staff (Admin / Super Admin / Manager): List recent card deposits ----
  app.get("/api/db/settings/payment/deposits", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      await ensureDepositSchema();
      await reconcilePendingDeposits(10).catch(() => undefined);
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      const [rows]: any = await poolQuery(
        `SELECT id, customer_id, qr_code, customer_name, amount_rwf, currency, phone, provider, env,
                status, provider_status, provider_txn_id, failure_code, failure_reason, created_at, completed_at
           FROM subscription_deposits
          ORDER BY created_at DESC
          LIMIT ?`,
        [limit],
      );
      res.json({ deposits: rows || [] });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Staff: Manually refresh one processing card deposit from PawaPay ----
  app.post("/api/db/settings/payment/deposits/:id/refresh", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      await ensureDepositSchema();
      const [rows]: any = await poolQuery(
        "SELECT * FROM subscription_deposits WHERE id = ? LIMIT 1",
        [req.params.id],
      );
      const row = rows?.[0];
      if (!row) { res.status(404).json({ error: "Deposit not found." }); return; }
      if (row.status !== "processing") { res.json({ ok: true, status: row.status }); return; }
      const cfg = await loadPawapayConfig();
      if (!hasActivePawapayToken(cfg)) {
        res.status(503).json({ error: "PawaPay is not configured under Settings → Payment API." });
        return;
      }
      const applied = await applyDepositStatus(row, await checkDepositStatus(String(row.pawapay_id)));
      res.json({ ok: true, status: applied.status, provider_status: applied.providerStatus, failure_reason: applied.failureReason });
    } catch (err: any) {
      fail(res, err);
    }
  });
}
