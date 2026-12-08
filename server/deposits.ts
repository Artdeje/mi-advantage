// ============================================================
// Member card subscription payments via PawaPay Merchant API v2 & Cash.
//   - Server ALWAYS determines amount from payment_settings.subscription_fee_rwf
//     (never trusts client-supplied amounts).
//   - Self-registration (/join): member verifies ownership of their newly
//     issued unpaid card via customer_id (or qr_code) + 4-digit activation_pin.
//   - Admin registration (POST /api/db/customers/register-paid):
//       * CASH: atomically saves active/paid card + completed CASH ledger row.
//       * PawaPay: stores draft in pending_card_json (customer_id = NULL) and
//         ONLY creates the customer row once PawaPay verifies COMPLETED.
//         On REJECTED / FAILED / AMOUNT_MISMATCH, clears pending_card_json and
//         never inserts into `customers`.
//   - Never trusts webhook payloads: always re-fetches real status from
//     GET /v2/deposits/{depositId}.
//   - On COMPLETED: runs `safeSettle()` so any referrer earns their credit.
// ============================================================
import type { Express, Request, Response } from "express";
import { getPool, poolQuery, uid, dbErrorMessage, isDbConnectionError, isEmailNotNullError } from "./db";
import {
  clientIpOf,
  createLockoutTracker,
  createRateLimiter,
  generatePin,
  sanitizeRow,
  signPinToken,
  timingSafeEqualStr,
  verifyPinToken,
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

interface PendingCardDraft {
  name: string;
  email: string | null;
  phone: string;
  activation_pin: string;
  valid_until: string;
  customer_type: "other";
  referee_number: string;
  initiated_by: string;
}

const NOT_FOUND_GRACE_MS = 3 * 60_000;
const DEPOSIT_CONFIG_CACHE_MS = 60_000;
const DEDUPE_WINDOW_MS = 90_000;
const DEPOSIT_RECONCILE_THROTTLE_MS = 15_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
let lastDepositLogReconcileAt = 0;

const predictIpLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const depositInitIpLimit = createRateLimiter({ windowMs: 60_000, max: 8 });
const depositInitPhoneLimit = createRateLimiter({ windowMs: 5 * 60_000, max: 4 });
const adminDepositInitIpLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const adminDepositInitPhoneLimit = createRateLimiter({ windowMs: 5 * 60_000, max: 6 });
const depositStatusIpLimit = createRateLimiter({ windowMs: 60_000, max: 90 });
const depositPinLockout = createLockoutTracker({ maxFailures: 5, lockoutMs: 15 * 60_000 });

let depositSchemaReady: Promise<void> | null = null;
export function ensureDepositSchema(): Promise<void> {
  if (!depositSchemaReady) {
    depositSchemaReady = (async () => {
      await poolQuery(`
        CREATE TABLE IF NOT EXISTS subscription_deposits (
          id VARCHAR(100) PRIMARY KEY,
          customer_id VARCHAR(100) NULL,
          qr_code VARCHAR(50) NOT NULL DEFAULT '',
          customer_name VARCHAR(255) NOT NULL DEFAULT '',
          amount_rwf INT NOT NULL,
          currency VARCHAR(10) NOT NULL DEFAULT 'RWF',
          payment_method VARCHAR(20) NOT NULL DEFAULT 'pawapay',
          cash_reference VARCHAR(120) NOT NULL DEFAULT '',
          initiated_by VARCHAR(255) NOT NULL DEFAULT '',
          phone VARCHAR(30) NOT NULL DEFAULT '',
          provider VARCHAR(40) NOT NULL DEFAULT '',
          pawapay_id VARCHAR(64) NULL,
          env VARCHAR(20) NOT NULL DEFAULT 'live',
          status VARCHAR(20) NOT NULL DEFAULT 'processing',
          provider_status VARCHAR(30) NOT NULL DEFAULT 'SUBMITTING',
          provider_txn_id VARCHAR(100) NOT NULL DEFAULT '',
          failure_code VARCHAR(80) NOT NULL DEFAULT '',
          failure_reason VARCHAR(500) NOT NULL DEFAULT '',
          pending_card_json TEXT NULL,
          created_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),
          completed_at DATETIME(3) NULL,
          UNIQUE KEY uq_deposits_pawapay (pawapay_id),
          INDEX idx_deposits_customer (customer_id, created_at),
          INDEX idx_deposits_status (status, created_at),
          FOREIGN KEY (customer_id) REFERENCES customers(id) ON UPDATE CASCADE ON DELETE SET NULL
        ) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
      `);

      // Idempotent auto-migration for tables created before admin pay-before-save support.
      const addCols: [string, string][] = [
        ["payment_method", "VARCHAR(20) NOT NULL DEFAULT 'pawapay'"],
        ["cash_reference", "VARCHAR(120) NOT NULL DEFAULT ''"],
        ["initiated_by", "VARCHAR(255) NOT NULL DEFAULT ''"],
        ["pending_card_json", "TEXT NULL"],
      ];
      for (const [col, def] of addCols) {
        const [exists]: any = await poolQuery(
          `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'subscription_deposits' AND COLUMN_NAME = ?`,
          [col],
        );
        if (!exists?.length) {
          await poolQuery(`ALTER TABLE \`subscription_deposits\` ADD COLUMN \`${col}\` ${def}`);
        }
      }

      const [fkRows]: any = await poolQuery(
        `SELECT k.CONSTRAINT_NAME AS name, r.DELETE_RULE AS rule
           FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
           JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
             ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
          WHERE k.TABLE_SCHEMA = DATABASE()
            AND k.TABLE_NAME = 'subscription_deposits'
            AND k.COLUMN_NAME = 'customer_id'`,
      );
      for (const fk of fkRows || []) {
        if (fk.rule !== "SET NULL") {
          await poolQuery(`ALTER TABLE \`subscription_deposits\` DROP FOREIGN KEY \`${fk.name}\``);
          await poolQuery("ALTER TABLE `subscription_deposits` MODIFY COLUMN `customer_id` VARCHAR(100) NULL");
          await poolQuery(
            "ALTER TABLE `subscription_deposits` ADD CONSTRAINT `fk_subscription_deposits_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE CASCADE ON DELETE SET NULL",
          );
        }
      }

      const [nullRows]: any = await poolQuery(
        `SELECT COLUMN_NAME AS col, IS_NULLABLE AS nullable
           FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE()
            AND TABLE_NAME = 'subscription_deposits'
            AND COLUMN_NAME IN ('customer_id', 'pawapay_id')`,
      );
      for (const nr of nullRows || []) {
        if (nr.col === "customer_id" && nr.nullable === "NO") {
          await poolQuery("ALTER TABLE `subscription_deposits` MODIFY COLUMN `customer_id` VARCHAR(100) NULL");
        }
        if (nr.col === "pawapay_id" && nr.nullable === "NO") {
          await poolQuery("ALTER TABLE `subscription_deposits` MODIFY COLUMN `pawapay_id` VARCHAR(64) NULL");
        }
      }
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

function normalizeValidUntilDate(raw: unknown): { ok: boolean; value?: string; error?: string } {
  const s = String(raw ?? "").trim();
  if (!s) {
    return { ok: true, value: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0] };
  }
  const datePart = s.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    return { ok: false, error: "Expiry date must be a valid YYYY-MM-DD date." };
  }
  const [y, m, d] = datePart.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return { ok: false, error: "Expiry date is not a valid calendar date." };
  }
  return { ok: true, value: datePart };
}

function phoneDigitsKey(raw: string): string {
  const norm = normalizeRwandaMsisdn(raw);
  if (norm.length >= 11) return norm;
  return String(raw || "").replace(/\D/g, "");
}

function samePhone(a: string, b: string): boolean {
  const ta = String(a || "").trim();
  const tb = String(b || "").trim();
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const ka = phoneDigitsKey(ta);
  const kb = phoneDigitsKey(tb);
  return ka.length >= 7 && ka === kb;
}

async function allocateNextCustomerCode(conn: any, minNumber = 1): Promise<{ code: string; num: number }> {
  const [rows]: any = await conn.query("SELECT qr_code FROM customers FOR UPDATE");
  const taken = new Set<string>();
  const usedNums = new Set<number>();
  for (const r of rows || []) {
    const c = String(r.qr_code || "").toUpperCase().trim();
    if (!c) continue;
    taken.add(c);
    const m = /^CUST-(\d+)$/.exec(c);
    if (m) usedNums.add(parseInt(m[1], 10));
  }
  let n = Math.max(1, minNumber);
  while (n <= 99999) {
    const candidate = `CUST-${String(n).padStart(3, "0")}`;
    if (!taken.has(candidate) && !usedNums.has(n)) {
      return { code: candidate, num: n };
    }
    n++;
  }
  return { code: `CUST-${Date.now().toString().slice(-6)}`, num: n };
}

async function insertPaidCustomer(
  conn: any,
  draft: PendingCardDraft,
  opts?: { fallbackOnDupEmail?: boolean },
): Promise<{ id: string; qr_code: string; valid_until: string; emailFallbackNote: string }> {
  let minNum = 1;
  let emailFallbackNote = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const { code, num } = await allocateNextCustomerCode(conn, minNum);
    const id = uid("cust");
    let emailVal: string | null = draft.email ? draft.email.toLowerCase().trim() : null;
    const validUntil = draft.valid_until.slice(0, 10);

    const doInsert = (emailToUse: string | null) =>
      conn.query(
        `INSERT INTO customers
           (id, name, email, phone, qr_code, activation_pin, valid_until,
            customer_type, student_id, university, referee_number,
            card_status, credit_status, subscription_status)
         VALUES (?,?,?,?,?,?,?, 'other', '', '', ?, 'active', 'pending', 'paid')`,
        [id, draft.name, emailToUse, draft.phone, code, draft.activation_pin, validUntil, draft.referee_number || ""],
      );

    try {
      await doInsert(emailVal);
      return { id, qr_code: code, valid_until: validUntil, emailFallbackNote };
    } catch (err: any) {
      if (!emailVal && isEmailNotNullError(err)) {
        emailVal = `card-${code.toLowerCase()}@cards.mi-advantage.local`;
        await doInsert(emailVal);
        return { id, qr_code: code, valid_until: validUntil, emailFallbackNote };
      }
      if (err?.code === "ER_DUP_ENTRY") {
        const msg = String(err?.sqlMessage || err?.message || "").toLowerCase();
        if (msg.includes("qr_code")) {
          minNum = num + 1;
          continue;
        }
        if (opts?.fallbackOnDupEmail && emailVal && msg.includes("email")) {
          // Money was already collected by PawaPay before a concurrent card claimed this email.
          // Preserve the paid card without the duplicate email and log a clear note for staff.
          emailFallbackNote = ` (requested email ${emailVal} was claimed during payment; saved without email)`;
          try {
            await doInsert(null);
          } catch (innerErr: any) {
            if (isEmailNotNullError(innerErr)) {
              await doInsert(`card-${code.toLowerCase()}@cards.mi-advantage.local`);
            } else {
              throw innerErr;
            }
          }
          return { id, qr_code: code, valid_until: validUntil, emailFallbackNote };
        }
      }
      throw err;
    }
  }
  throw new Error("Could not allocate a unique customer card code.");
}

/** Applies a verified PawaPay deposit status lookup atomically. Idempotent. */
export async function applyDepositStatus(
  row: Row,
  st: Awaited<ReturnType<typeof checkDepositStatus>>,
): Promise<{
  status: DepositOutcome;
  providerStatus: string;
  failureCode: string;
  failureReason: string;
  providerTxnId: string;
  customerId?: string | null;
  qrCode?: string;
}> {
  const depositId = String(row.id);
  const label = String(row.qr_code || row.customer_name || depositId);

  if (st.lookup === "UNKNOWN") {
    return {
      status: (row.status as DepositOutcome) || "processing",
      providerStatus: String(row.provider_status || "PROCESSING"),
      failureCode: String(row.failure_code || ""),
      failureReason: String(row.failure_reason || ""),
      providerTxnId: String(row.provider_txn_id || ""),
      customerId: row.customer_id || null,
      qrCode: String(row.qr_code || ""),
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
        customerId: row.customer_id || null,
        qrCode: String(row.qr_code || ""),
      };
    }
    const reason = "Deposit request never reached PawaPay.";
    await poolQuery(
      "UPDATE subscription_deposits SET status = 'failed', provider_status = 'NOT_FOUND', failure_code = 'NOT_FOUND', failure_reason = ?, pending_card_json = NULL WHERE id = ? AND status = 'processing'",
      [reason, depositId],
    );
    return { status: "failed", providerStatus: "NOT_FOUND", failureCode: "NOT_FOUND", failureReason: reason, providerTxnId: "", customerId: null, qrCode: "" };
  }

  const pStatus = String(st.status || "").toUpperCase();
  const txnId = String(st.providerTransactionId || "").slice(0, 100);

  if (pStatus === "COMPLETED") {
    // Defensive verification of amount & currency before creating/activating the card.
    const expectedAmount = Number(row.amount_rwf);
    const paidAmount = st.amount !== undefined ? Number(st.amount) : expectedAmount;
    const paidCurrency = String(st.currency || "RWF").toUpperCase();
    if (paidCurrency !== "RWF" || !Number.isFinite(paidAmount) || paidAmount < expectedAmount) {
      const reason = `Paid amount mismatch (expected ${expectedAmount} RWF, got ${st.amount} ${paidCurrency}).`;
      const [upd]: any = await poolQuery(
        "UPDATE subscription_deposits SET status = 'failed', provider_status = 'AMOUNT_MISMATCH', failure_code = 'AMOUNT_MISMATCH', failure_reason = ?, provider_txn_id = ?, pending_card_json = NULL WHERE id = ? AND status = 'processing'",
        [reason.slice(0, 500), txnId, depositId],
      );
      if (upd.affectedRows > 0) {
        await audit(
          "Subscription Deposit Mismatch",
          "System",
          "pawapay",
          `${label}: ${reason} (txn ${txnId || "n/a"}). Card was NOT saved/activated.`,
          row.customer_id || undefined,
        );
      }
      return { status: "failed", providerStatus: "AMOUNT_MISMATCH", failureCode: "AMOUNT_MISMATCH", failureReason: reason, providerTxnId: txnId, customerId: row.customer_id || null, qrCode: String(row.qr_code || "") };
    }

    let activated = false;
    let createdAdminCard = false;
    let finalCustomerId: string | null = row.customer_id || null;
    let finalQrCode = String(row.qr_code || "");
    let nextValidUntil = "";
    let actorEmail = String(row.initiated_by || "pawapay");
    let emailFallbackNote = "";
    let resolvedStatus: DepositOutcome = "completed";
    let resolvedProviderStatus = "COMPLETED";
    let resolvedTxnId = txnId;
    let resolvedFailureCode = "";
    let resolvedFailureReason = "";

    let conn: any;
    try {
      conn = await getPool().getConnection();
      await conn.beginTransaction();
      const [depRows]: any = await conn.query(
        "SELECT * FROM subscription_deposits WHERE id = ? LIMIT 1 FOR UPDATE",
        [depositId],
      );
      const locked = depRows?.[0];
      if (!locked) {
        await conn.commit();
        return { status: "failed", providerStatus: "NOT_FOUND", failureCode: "NOT_FOUND", failureReason: "Deposit record not found.", providerTxnId: txnId };
      }

      if (locked.status !== "processing") {
        // Already settled by a concurrent webhook or poll — return authoritative DB row.
        resolvedStatus = locked.status as DepositOutcome;
        resolvedProviderStatus = String(locked.provider_status || "COMPLETED");
        resolvedTxnId = String(locked.provider_txn_id || txnId);
        resolvedFailureCode = String(locked.failure_code || "");
        resolvedFailureReason = String(locked.failure_reason || "");
        finalCustomerId = locked.customer_id || null;
        finalQrCode = String(locked.qr_code || "");
      } else if (!locked.customer_id && locked.pending_card_json) {
        // Admin pay-before-save card registration: create customer row atomically ONLY now.
        const draft = JSON.parse(String(locked.pending_card_json)) as PendingCardDraft;
        const created = await insertPaidCustomer(conn, draft, { fallbackOnDupEmail: true });
        finalCustomerId = created.id;
        finalQrCode = created.qr_code;
        nextValidUntil = created.valid_until;
        emailFallbackNote = created.emailFallbackNote;
        actorEmail = draft.initiated_by || String(locked.initiated_by || "admin");

        await conn.query(
          `UPDATE subscription_deposits
              SET status = 'completed',
                  provider_status = 'COMPLETED',
                  provider_txn_id = ?,
                  customer_id = ?,
                  qr_code = ?,
                  pending_card_json = NULL,
                  completed_at = CURRENT_TIMESTAMP(3)
            WHERE id = ? AND status = 'processing'`,
          [txnId, finalCustomerId, finalQrCode, depositId],
        );
        createdAdminCard = true;
      } else {
        // Existing /join self-registered unpaid customer: activate 1-year subscription.
        await conn.query(
          `UPDATE subscription_deposits
              SET status = 'completed',
                  provider_status = 'COMPLETED',
                  provider_txn_id = ?,
                  pending_card_json = NULL,
                  completed_at = CURRENT_TIMESTAMP(3)
            WHERE id = ? AND status = 'processing'`,
          [txnId, depositId],
        );
        if (locked.customer_id) {
          const [custRows]: any = await conn.query(
            "SELECT id, card_status, subscription_status, valid_until FROM customers WHERE id = ? LIMIT 1 FOR UPDATE",
            [locked.customer_id],
          );
          const cust = custRows?.[0];
          if (cust && cust.subscription_status !== "paid") {
            const oneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
            nextValidUntil = cust.card_status === "active" && cust.valid_until ? String(cust.valid_until).slice(0, 10) : oneYear;
            await conn.query(
              "UPDATE customers SET subscription_status = 'paid', card_status = 'active', valid_until = ? WHERE id = ?",
              [nextValidUntil, locked.customer_id],
            );
            activated = true;
          }
          finalCustomerId = locked.customer_id;
          finalQrCode = String(locked.qr_code || "");
        }
      }
      await conn.commit();
    } catch (e) {
      try { await conn?.rollback(); } catch { /* ignore */ }
      throw e;
    } finally {
      conn?.release();
    }

    if (createdAdminCard && finalCustomerId) {
      const isSelfReg = actorEmail === "self-registration";
      await audit(
        isSelfReg ? "Customer Self-Registered (PawaPay)" : "Card Registered (PawaPay)",
        isSelfReg ? "System" : "Admin",
        actorEmail,
        `Verified PawaPay deposit of ${row.amount_rwf} RWF via ${row.provider} (+${row.phone}, txn ${txnId || "n/a"}). Issued active paid card ${finalQrCode} to ${row.customer_name}, valid until ${nextValidUntil}.${emailFallbackNote}`,
        finalCustomerId,
      );
      await safeSettle();
    } else if (activated && finalCustomerId) {
      await audit(
        "Subscription Paid (PawaPay)",
        "System",
        "pawapay",
        `Verified PawaPay deposit of ${row.amount_rwf} RWF for ${row.customer_name} (${finalQrCode}) via ${row.provider} (${row.phone}) — txn ${txnId || "n/a"}. Card active until ${nextValidUntil}.`,
        finalCustomerId,
      );
      await safeSettle();
    }
    return {
      status: resolvedStatus,
      providerStatus: resolvedProviderStatus,
      failureCode: resolvedFailureCode,
      failureReason: resolvedFailureReason,
      providerTxnId: resolvedTxnId,
      customerId: finalCustomerId,
      qrCode: finalQrCode,
    };
  }

  if (pStatus === "FAILED") {
    const code = String(st.failureCode || "FAILED").slice(0, 80);
    const reason = friendlyDepositFailure(code, st.failureMessage).slice(0, 500);
    const [upd]: any = await poolQuery(
      "UPDATE subscription_deposits SET status = 'failed', provider_status = 'FAILED', failure_code = ?, failure_reason = ?, provider_txn_id = ?, pending_card_json = NULL WHERE id = ? AND status = 'processing'",
      [code, reason, txnId, depositId],
    );
    if (upd.affectedRows > 0) {
      const isPendingAdminCard = !row.customer_id;
      await audit(
        isPendingAdminCard ? "Card Registration Payment Failed" : "Subscription Deposit Failed",
        isPendingAdminCard ? "Admin" : "System",
        isPendingAdminCard ? String(row.initiated_by || "admin") : "pawapay",
        `PawaPay deposit of ${row.amount_rwf} RWF for ${label} (+${row.phone}) failed: ${code} — ${st.failureMessage || reason}.${isPendingAdminCard ? " Card was NOT saved." : ""}`,
        row.customer_id || undefined,
      );
    }
    return { status: "failed", providerStatus: "FAILED", failureCode: code, failureReason: reason, providerTxnId: txnId, customerId: row.customer_id || null, qrCode: String(row.qr_code || "") };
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
    customerId: row.customer_id || null,
    qrCode: String(row.qr_code || ""),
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
    "SELECT * FROM subscription_deposits WHERE status = 'processing' AND pawapay_id IS NOT NULL ORDER BY created_at ASC LIMIT ?",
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
        "SELECT * FROM subscription_deposits WHERE customer_id = ? AND status = 'processing' AND pawapay_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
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

      if (status === "processing" && row.pawapay_id) {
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

  // ---- Staff: Pay-before-save member card registration (CASH or PawaPay) ----
  app.post("/api/db/customers/register-paid", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const staffEmail = String((req as any).session?.email || "admin");
      const paymentMethod = String(req.body?.payment_method || "").trim().toLowerCase();
      if (paymentMethod !== "cash" && paymentMethod !== "pawapay") {
        res.status(400).json({ error: "Select a payment method: cash or pawapay." });
        return;
      }

      const cleanName = String(req.body?.name || "").trim();
      const cleanPhone = String(req.body?.phone || "").trim();
      const cleanEmailRaw = String(req.body?.email || "").trim().toLowerCase();
      const cleanPinRaw = String(req.body?.activation_pin || "").trim();
      const cleanReferee = String(req.body?.referee_number || "").trim().toUpperCase();

      if (cleanName.length < 2 || cleanName.length > 200) {
        res.status(400).json({ error: "Please enter the customer's full name (at least 2 characters)." });
        return;
      }
      if (cleanPhone.length < 7 || cleanPhone.length > 50) {
        res.status(400).json({ error: "Please enter a valid customer phone number." });
        return;
      }
      if (cleanEmailRaw && !EMAIL_RE.test(cleanEmailRaw)) {
        res.status(400).json({ error: "Please enter a valid email address or leave it blank." });
        return;
      }
      if (cleanPinRaw && !/^\d{4}$/.test(cleanPinRaw)) {
        res.status(400).json({ error: "Card PIN must be exactly 4 digits." });
        return;
      }

      const dateCheck = normalizeValidUntilDate(req.body?.valid_until);
      if (!dateCheck.ok || !dateCheck.value) {
        res.status(400).json({ error: dateCheck.error || "Invalid expiry date." });
        return;
      }
      const validUntil = dateCheck.value;
      const activationPin = cleanPinRaw || generatePin();

      // Amount is ALWAYS read from server-side payment_settings (never client body).
      const cfg = await loadPawapayConfig();
      const amountRwf = cfg.subscriptionFeeRwf;
      await ensureDepositSchema();

      // Prevent duplicate member card by phone (normalized equivalence) or email.
      // Note: payer_phone is NOT checked here — admins can pay for multiple cards using one MoMo/Airtel line.
      const [allPhones]: any = await poolQuery("SELECT id, phone, qr_code FROM customers");
      const dupPhone = (allPhones || []).find((r: Row) => samePhone(String(r.phone || ""), cleanPhone));
      if (dupPhone) {
        res.status(409).json({
          error: `A member card (${dupPhone.qr_code}) is already registered with this phone number.`,
        });
        return;
      }

      if (cleanEmailRaw) {
        const [dupEmail]: any = await poolQuery(
          "SELECT id, qr_code FROM customers WHERE LOWER(email) = ? LIMIT 1",
          [cleanEmailRaw],
        );
        if (dupEmail?.length) {
          res.status(409).json({
            error: `A member card (${dupEmail[0].qr_code}) is already registered with this email address.`,
          });
          return;
        }
      }

      // Validate optional referrer card code (format, existence, no self-referral).
      if (cleanReferee) {
        if (!/^CUST-\d{3,}$/.test(cleanReferee)) {
          res.status(400).json({ error: "Referee ID must be a valid CARD ID (e.g. CUST-001)." });
          return;
        }
        const [refRows]: any = await poolQuery(
          "SELECT id, email, phone FROM customers WHERE UPPER(qr_code) = ? LIMIT 1",
          [cleanReferee],
        );
        const refCust = refRows?.[0];
        if (!refCust) {
          res.status(400).json({ error: `Referee ID ${cleanReferee} not found. Enter a registered CARD ID.` });
          return;
        }
        if (
          (cleanEmailRaw && String(refCust.email || "").toLowerCase() === cleanEmailRaw) ||
          samePhone(String(refCust.phone || ""), cleanPhone)
        ) {
          res.status(400).json({ error: "A customer cannot refer themselves." });
          return;
        }
      }

      const draft: PendingCardDraft = {
        name: cleanName,
        email: cleanEmailRaw || null,
        phone: cleanPhone,
        activation_pin: activationPin,
        valid_until: validUntil,
        customer_type: "other",
        referee_number: cleanReferee,
        initiated_by: staffEmail,
      };

      // ---- Branch A: CASH payment — confirm receipt and save card atomically ----
      if (paymentMethod === "cash") {
        const cashReference = String(req.body?.cash_reference || "").trim().slice(0, 120);
        const depositId = uid("dep");
        let createdCust: Row | null = null;
        let createdCode = "";
        let conn: any;
        try {
          conn = await getPool().getConnection();
          await conn.beginTransaction();
          const inserted = await insertPaidCustomer(conn, draft);
          createdCode = inserted.qr_code;
          await conn.query(
            `INSERT INTO subscription_deposits
               (id, customer_id, qr_code, customer_name, amount_rwf, currency,
                payment_method, cash_reference, initiated_by, phone, provider,
                pawapay_id, env, status, provider_status, provider_txn_id,
                pending_card_json, completed_at)
             VALUES (?,?,?,?,?, 'RWF', 'cash', ?,?,?, 'CASH', NULL, 'cash', 'completed', 'CASH_RECEIVED', ?, NULL, CURRENT_TIMESTAMP(3))`,
            [
              depositId,
              inserted.id,
              inserted.qr_code,
              cleanName,
              amountRwf,
              cashReference,
              staffEmail,
              cleanPhone.slice(0, 30),
              cashReference.slice(0, 100),
            ],
          );
          const [custRows]: any = await conn.query("SELECT * FROM customers WHERE id = ? LIMIT 1", [inserted.id]);
          createdCust = custRows?.[0] || null;
          await conn.commit();
        } catch (err: any) {
          try { await conn?.rollback(); } catch { /* ignore */ }
          if (err?.code === "ER_DUP_ENTRY") {
            res.status(409).json({ error: "A member card with this unique value already exists." });
            return;
          }
          throw err;
        } finally {
          conn?.release();
        }

        await audit(
          "Card Registered (Cash)",
          "Admin",
          staffEmail,
          `Confirmed ${amountRwf} RWF CASH payment${cashReference ? ` (ref: ${cashReference})` : ""}. Issued active paid card ${createdCode} to ${cleanName} (${cleanPhone}), valid until ${validUntil}.`,
          createdCust?.id,
        );
        await safeSettle();

        res.json({
          ok: true,
          status: "completed",
          payment_method: "cash",
          deposit_id: depositId,
          amount_rwf: amountRwf,
          cash_reference: cashReference,
          card_saved: true,
          customer: createdCust,
          message: `Cash payment (${amountRwf.toLocaleString()} RWF) confirmed. Card ${createdCode} saved!`,
        });
        return;
      }

      // ---- Branch B: PawaPay mobile-money deposit — DO NOT save customer until COMPLETED ----
      const ipRl = adminDepositInitIpLimit.check(clientIpOf(req));
      if (!ipRl.allowed) {
        res.status(429).json({ error: `Too many payment prompts. Try again in ${ipRl.retryAfterSec}s.` });
        return;
      }
      if (!cfg.depositsConfigured) {
        res.status(503).json({
          error: "PawaPay card deposits are not enabled. Configure a token and enable deposits under Settings → Payment API, or choose CASH.",
        });
        return;
      }

      const rawPayerPhone = normalizeRwandaMsisdn(req.body?.payer_phone || cleanPhone);
      if (rawPayerPhone.length < 11) {
        res.status(400).json({
          error: "Enter a valid Rwandan Mobile Money payer number (e.g. +25078... or +25072...).",
        });
        return;
      }

      const phoneRl = adminDepositInitPhoneLimit.check(rawPayerPhone);
      if (!phoneRl.allowed) {
        res.status(429).json({
          error: `Too many payment prompts sent to +${rawPayerPhone}. Wait ${Math.ceil(phoneRl.retryAfterSec / 60)} min and retry.`,
        });
        return;
      }

      // 1. Validate payer phone & predict provider with PawaPay
      const predicted = await predictProvider(rawPayerPhone, { forDeposit: true });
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
        res.status(503).json({ error: "Mobile-money deposits are not currently enabled on the PawaPay account." });
        return;
      }
      if (!cap) {
        const available = depositProviders.map((p) => p.displayName).join(", ");
        res.status(400).json({ error: `${provider} is not enabled for deposits. Available: ${available}.` });
        return;
      }
      if (cap.status === "CLOSED") {
        res.status(503).json({ error: `${cap.displayName} deposits are temporarily unavailable. Please try again or use CASH.` });
        return;
      }
      if (cap.minAmount !== undefined && amountRwf < cap.minAmount) {
        res.status(400).json({
          error: `Configured card fee (${amountRwf.toLocaleString()} RWF) is below ${cap.displayName}'s minimum of ${cap.minAmount.toLocaleString()} RWF. Adjust it under Settings → Payment API.`,
        });
        return;
      }
      if (cap.maxAmount !== undefined && amountRwf > cap.maxAmount) {
        res.status(400).json({
          error: `Configured card fee (${amountRwf.toLocaleString()} RWF) exceeds ${cap.displayName}'s maximum of ${cap.maxAmount.toLocaleString()} RWF.`,
        });
        return;
      }

      // 3. Persist pending card draft inside subscription_deposits (customer_id = NULL) BEFORE calling PawaPay
      const depositId = uid("dep");
      const pawapayId = newPayoutUuid();
      await poolQuery(
        `INSERT INTO subscription_deposits
           (id, customer_id, qr_code, customer_name, amount_rwf, currency,
            payment_method, cash_reference, initiated_by, phone, provider,
            pawapay_id, env, status, provider_status, pending_card_json)
         VALUES (?, NULL, '', ?, ?, 'RWF', 'pawapay', '', ?, ?, ?, ?, ?, 'processing', 'SUBMITTING', ?)`,
        [depositId, cleanName, amountRwf, staffEmail, phoneNumber, provider, pawapayId, cfg.env, JSON.stringify(draft)],
      );

      await audit(
        "Card Registration Deposit Initiated",
        "Admin",
        staffEmail,
        `Requested ${amountRwf} RWF PawaPay/${provider} [${cfg.env}] deposit from +${phoneNumber} before saving card for ${cleanName} (${cleanPhone}).`,
      );

      // 4. Call PawaPay POST /v2/deposits (triggers PIN prompt on payer phone)
      let outcome: DepositOutcome = "processing";
      let providerStatus = "ACCEPTED";
      let failureCode = "";
      let failureReason = "";
      let providerTxnId = "";
      let createdCustomer: Row | null = null;
      try {
        const init = await initiateDeposit({
          depositId: pawapayId,
          amountRwf,
          phoneNumber,
          provider,
          clientReferenceId: depositId,
          message: cfg.depositMessage,
          metadata: [{ source: "admin-card-register" }],
        });
        if (init.outcome === "REJECTED") {
          const code = String(init.failureCode || "REJECTED").slice(0, 80);
          const reason = friendlyDepositFailure(code, init.failureMessage).slice(0, 500);
          await poolQuery(
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'REJECTED', failure_code = ?, failure_reason = ?, pending_card_json = NULL WHERE id = ?",
            [code, reason, depositId],
          );
          await audit(
            "Card Registration Payment Failed",
            "Admin",
            staffEmail,
            `PawaPay rejected ${amountRwf} RWF deposit from +${phoneNumber} for ${cleanName}: ${code} — ${init.failureMessage || reason}. Card was NOT saved.`,
          );
          res.status(400).json({
            ok: false,
            error: reason,
            failure_code: code,
            deposit_id: depositId,
            status: "failed",
            card_saved: false,
          });
          return;
        }
        if (init.outcome === "UNKNOWN") {
          const [rowRes]: any = await poolQuery("SELECT * FROM subscription_deposits WHERE id = ?", [depositId]);
          const applied = await applyDepositStatus(rowRes[0], await checkDepositStatus(pawapayId));
          outcome = applied.status;
          providerStatus = applied.providerStatus;
          failureCode = applied.failureCode;
          failureReason = applied.failureReason;
          providerTxnId = applied.providerTxnId;
          if (outcome === "failed") {
            res.status(400).json({
              ok: false,
              error: failureReason || "Payment failed. Card was NOT saved.",
              failure_code: failureCode || "FAILED",
              deposit_id: depositId,
              status: "failed",
              card_saved: false,
            });
            return;
          }
          if (outcome === "completed" && applied.customerId) {
            const [cRows]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [applied.customerId]);
            createdCustomer = cRows?.[0] || null;
          }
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
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'ERROR', failure_code = ?, failure_reason = ?, pending_card_json = NULL WHERE id = ?",
            [code, err.message.slice(0, 500), depositId],
          );
          await audit(
            "Card Registration Payment Failed",
            "Admin",
            staffEmail,
            `PawaPay error during ${amountRwf} RWF deposit from +${phoneNumber} for ${cleanName}: ${code} — ${err.message}. Card was NOT saved.`,
          );
          res.status(err.status === 429 ? 429 : 502).json({
            ok: false,
            error: err.message,
            failure_code: code,
            deposit_id: depositId,
            status: "failed",
            card_saved: false,
          });
          return;
        }
        throw err;
      }

      const ussdCode = cap.ussdCode || defaultUssdFor(provider);
      res.json({
        ok: true,
        payment_method: "pawapay",
        deposit_id: depositId,
        status: outcome,
        provider_status: providerStatus,
        provider_txn_id: providerTxnId || undefined,
        amount_rwf: amountRwf,
        phone: phoneNumber,
        provider,
        provider_name: cap.displayName,
        ussd_code: ussdCode,
        env: cfg.env,
        card_saved: Boolean(createdCustomer),
        customer: createdCustomer || undefined,
        message:
          outcome === "completed" && createdCustomer
            ? `Payment confirmed! Card ${createdCustomer.qr_code} saved.`
            : `Payment prompt for ${amountRwf.toLocaleString()} RWF sent to +${phoneNumber} (${cap.displayName}). Enter the Mobile Money PIN on the phone — the card will be saved automatically once paid.`,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Staff: Poll status of an admin pay-before-save card registration ----
  app.get("/api/db/customers/register-paid/:depositId", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const depositId = String(req.params.depositId || "").trim();
      if (!depositId) {
        res.status(400).json({ error: "depositId is required." });
        return;
      }
      await ensureDepositSchema();
      const [rows]: any = await poolQuery(
        "SELECT * FROM subscription_deposits WHERE id = ? LIMIT 1",
        [depositId],
      );
      const row = rows?.[0];
      if (!row) {
        res.status(404).json({ error: "Payment record not found." });
        return;
      }

      if (row.status === "processing" && row.pawapay_id) {
        const cfg = await loadPawapayConfig();
        if (hasActivePawapayToken(cfg)) {
          await applyDepositStatus(row, await checkDepositStatus(String(row.pawapay_id)));
        }
      }

      const [freshRows]: any = await poolQuery(
        `SELECT id, customer_id, qr_code, customer_name, amount_rwf, currency,
                payment_method, cash_reference, initiated_by, phone, provider, env,
                status, provider_status, provider_txn_id, failure_code, failure_reason,
                created_at, completed_at
           FROM subscription_deposits
          WHERE id = ?
          LIMIT 1`,
        [depositId],
      );
      const fresh = freshRows?.[0];
      if (!fresh) {
        res.status(404).json({ error: "Payment record not found." });
        return;
      }

      let customer: Row | undefined;
      if (fresh.status === "completed" && fresh.customer_id) {
        const [cRows]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [fresh.customer_id]);
        if (cRows?.[0]) customer = cRows[0];
      }

      res.json({
        ok: true,
        deposit_id: fresh.id,
        payment_method: fresh.payment_method || "pawapay",
        status: fresh.status,
        provider_status: String(fresh.provider_status || ""),
        provider_txn_id: String(fresh.provider_txn_id || ""),
        cash_reference: String(fresh.cash_reference || ""),
        failure_code: String(fresh.failure_code || ""),
        failure_reason: String(fresh.failure_reason || ""),
        amount_rwf: Number(fresh.amount_rwf),
        phone: String(fresh.phone || ""),
        provider: String(fresh.provider || ""),
        ussd_code: defaultUssdFor(String(fresh.provider || "")),
        env: String(fresh.env || ""),
        card_saved: Boolean(customer),
        customer,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Public (/join): Pay-before-save self-registration via PawaPay ----
  // Stores draft in subscription_deposits.pending_card_json (customer_id = NULL)
  // and ONLY creates the active 1-year customer row once PawaPay verifies COMPLETED.
  app.post("/api/db/auth/register-paid", async (req, res) => {
    const ipRl = depositInitIpLimit.check(clientIpOf(req));
    if (!ipRl.allowed) {
      res.status(429).json({ error: `Too many registration attempts. Try again in ${ipRl.retryAfterSec}s.` });
      return;
    }
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.depositsConfigured) {
        res.status(503).json({
          error: "Online Mobile Money payments are temporarily unavailable. Please try again shortly or register at an office.",
        });
        return;
      }

      const cleanName = String(req.body?.name || "").trim();
      const cleanPhone = String(req.body?.phone || "").trim();
      const cleanPin = String(req.body?.activation_pin || "").trim();
      const cleanReferee = String(req.body?.referee_number || "").trim().toUpperCase();

      if (cleanName.length < 2 || cleanName.length > 120) {
        res.status(400).json({ error: "Please enter your full name (2–120 characters)." });
        return;
      }
      if (cleanPhone.length < 7 || cleanPhone.length > 30) {
        res.status(400).json({ error: "Please enter a valid phone number." });
        return;
      }
      if (!/^\d{4}$/.test(cleanPin)) {
        res.status(400).json({ error: "Choose a 4-digit activation PIN." });
        return;
      }

      const rawPayerPhone = normalizeRwandaMsisdn(req.body?.payer_phone || cleanPhone);
      if (rawPayerPhone.length < 11) {
        res.status(400).json({
          error: "Enter a valid Rwandan Mobile Money number (e.g. +25078... or +25072...).",
        });
        return;
      }

      const phoneRl = depositInitPhoneLimit.check(rawPayerPhone);
      if (!phoneRl.allowed) {
        res.status(429).json({
          error: `Too many payment prompts sent to +${rawPayerPhone}. Wait ${Math.ceil(phoneRl.retryAfterSec / 60)} min and retry.`,
        });
        return;
      }

      const amountRwf = cfg.subscriptionFeeRwf;
      await ensureDepositSchema();

      // Prevent duplicate member card by normalized customer phone.
      // payer_phone is NOT required to be unique (e.g. family/friend can pay for a member).
      const [allPhones]: any = await poolQuery("SELECT id, phone, qr_code FROM customers");
      const dupPhone = (allPhones || []).find((r: Row) => samePhone(String(r.phone || ""), cleanPhone));
      if (dupPhone) {
        res.status(409).json({
          error: "This phone number is already registered. Use your Card ID at the scan terminal.",
        });
        return;
      }

      if (cleanReferee) {
        if (!/^CUST-\d{3,}$/.test(cleanReferee)) {
          res.status(400).json({ error: "Referrer code must be a valid CARD ID (e.g. CUST-001)." });
          return;
        }
        const [refRows]: any = await poolQuery(
          "SELECT id, phone FROM customers WHERE UPPER(qr_code) = ? LIMIT 1",
          [cleanReferee],
        );
        const refCust = refRows?.[0];
        if (!refCust) {
          res.status(400).json({ error: `Referrer ${cleanReferee} not found. Check the CARD ID and retry.` });
          return;
        }
        if (samePhone(String(refCust.phone || ""), cleanPhone)) {
          res.status(400).json({ error: "You cannot refer yourself." });
          return;
        }
      }

      // 1. Validate payer phone & predict provider with PawaPay
      const predicted = await predictProvider(rawPayerPhone, { forDeposit: true });
      if (predicted.country !== "RWA") {
        res.status(400).json({ error: "Only Rwandan (RWF) mobile-money numbers are supported." });
        return;
      }
      const requested = String(req.body?.provider || "").trim().toUpperCase();
      const provider = /^[A-Z_]+_RWA$/.test(requested) ? requested : predicted.provider;
      const phoneNumber = predicted.phoneNumber;

      // 2. Verify provider is enabled for DEPOSIT & fee fits provider limits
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
        res.status(503).json({ error: `${cap.displayName} deposits are temporarily unavailable. Please try again shortly.` });
        return;
      }
      if (cap.minAmount !== undefined && amountRwf < cap.minAmount) {
        res.status(400).json({
          error: `Configured subscription fee (${amountRwf.toLocaleString()} RWF) is below ${cap.displayName}'s minimum of ${cap.minAmount.toLocaleString()} RWF.`,
        });
        return;
      }
      if (cap.maxAmount !== undefined && amountRwf > cap.maxAmount) {
        res.status(400).json({
          error: `Configured subscription fee (${amountRwf.toLocaleString()} RWF) exceeds ${cap.displayName}'s maximum of ${cap.maxAmount.toLocaleString()} RWF.`,
        });
        return;
      }

      // 3. Persist pending card draft (1-year validity, customer_id = NULL) BEFORE calling PawaPay
      const oneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
      const draft: PendingCardDraft = {
        name: cleanName,
        email: null,
        phone: cleanPhone,
        activation_pin: cleanPin,
        valid_until: oneYear,
        customer_type: "other",
        referee_number: cleanReferee,
        initiated_by: "self-registration",
      };

      const depositId = uid("dep");
      const pawapayId = newPayoutUuid();
      await poolQuery(
        `INSERT INTO subscription_deposits
           (id, customer_id, qr_code, customer_name, amount_rwf, currency,
            payment_method, cash_reference, initiated_by, phone, provider,
            pawapay_id, env, status, provider_status, pending_card_json)
         VALUES (?, NULL, '', ?, ?, 'RWF', 'pawapay', '', 'self-registration', ?, ?, ?, ?, 'processing', 'SUBMITTING', ?)`,
        [depositId, cleanName, amountRwf, phoneNumber, provider, pawapayId, cfg.env, JSON.stringify(draft)],
      );

      await audit(
        "Self-Registration Deposit Initiated",
        "System",
        "self-registration",
        `Requested ${amountRwf} RWF PawaPay/${provider} [${cfg.env}] deposit from +${phoneNumber} before saving online card for ${cleanName} (${cleanPhone}).`,
      );

      // 4. Send deposit request to PawaPay
      let outcome: DepositOutcome = "processing";
      let providerStatus = "ACCEPTED";
      let failureCode = "";
      let failureReason = "";
      let providerTxnId = "";
      let createdCustomer: Row | null = null;
      try {
        const init = await initiateDeposit({
          depositId: pawapayId,
          amountRwf,
          phoneNumber,
          provider,
          clientReferenceId: depositId,
          message: cfg.depositMessage,
          metadata: [{ source: "self-registration" }],
        });
        if (init.outcome === "REJECTED") {
          const code = String(init.failureCode || "REJECTED").slice(0, 80);
          const reason = friendlyDepositFailure(code, init.failureMessage).slice(0, 500);
          await poolQuery(
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'REJECTED', failure_code = ?, failure_reason = ?, pending_card_json = NULL WHERE id = ?",
            [code, reason, depositId],
          );
          await audit(
            "Self-Registration Payment Failed",
            "System",
            "self-registration",
            `PawaPay rejected ${amountRwf} RWF deposit from +${phoneNumber} for ${cleanName}: ${code} — ${init.failureMessage || reason}. Card was NOT saved.`,
          );
          res.status(400).json({
            ok: false,
            error: reason,
            failure_code: code,
            deposit_id: depositId,
            status: "failed",
            card_saved: false,
          });
          return;
        }
        if (init.outcome === "UNKNOWN") {
          const [rowRes]: any = await poolQuery("SELECT * FROM subscription_deposits WHERE id = ?", [depositId]);
          const applied = await applyDepositStatus(rowRes[0], await checkDepositStatus(pawapayId));
          outcome = applied.status;
          providerStatus = applied.providerStatus;
          failureCode = applied.failureCode;
          failureReason = applied.failureReason;
          providerTxnId = applied.providerTxnId;
          if (outcome === "failed") {
            res.status(400).json({
              ok: false,
              error: failureReason || "Payment failed. Your card was not created.",
              failure_code: failureCode || "FAILED",
              deposit_id: depositId,
              status: "failed",
              card_saved: false,
            });
            return;
          }
          if (outcome === "completed" && applied.customerId) {
            const [cRows]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [applied.customerId]);
            if (cRows?.[0]) {
              createdCustomer = { ...sanitizeRow("customers", cRows[0], undefined), has_pin: true };
            }
          }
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
            "UPDATE subscription_deposits SET status = 'failed', provider_status = 'ERROR', failure_code = ?, failure_reason = ?, pending_card_json = NULL WHERE id = ?",
            [code, err.message.slice(0, 500), depositId],
          );
          res.status(err.status === 429 ? 429 : 502).json({
            ok: false,
            error: err.message,
            failure_code: code,
            deposit_id: depositId,
            status: "failed",
            card_saved: false,
          });
          return;
        }
        throw err;
      }

      const statusToken = signPinToken(depositId, "SELFREG");
      const ussdCode = cap.ussdCode || defaultUssdFor(provider);
      res.json({
        ok: true,
        deposit_id: depositId,
        status_token: statusToken,
        status: outcome,
        provider_status: providerStatus,
        provider_txn_id: providerTxnId || undefined,
        amount_rwf: amountRwf,
        phone: phoneNumber,
        provider,
        provider_name: cap.displayName,
        ussd_code: ussdCode,
        env: cfg.env,
        card_saved: Boolean(createdCustomer),
        customer: createdCustomer || undefined,
        message:
          outcome === "completed" && createdCustomer
            ? `Payment received! Your 1-year card (${createdCustomer.qr_code}) is now active.`
            : `Payment request for ${amountRwf.toLocaleString()} RWF sent to +${phoneNumber} (${cap.displayName}). Enter your Mobile Money PIN to issue and activate your 1-year card.`,
      });
    } catch (err: any) {
      fail(res, err);
    }
  });

  // ---- Public (/join): Poll pay-before-save self-registration status (signed status_token) ----
  app.post("/api/db/auth/register-paid/status", async (req, res) => {
    const rl = depositStatusIpLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many status checks. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const depositId = String(req.body?.deposit_id || req.body?.depositId || "").trim();
      const statusToken = String(req.body?.status_token || req.body?.statusToken || "").trim();
      if (!depositId || !statusToken) {
        res.status(400).json({ error: "deposit_id and status_token are required." });
        return;
      }
      if (!verifyPinToken(statusToken, depositId, "SELFREG")) {
        res.status(403).json({ error: "Invalid or expired payment status token." });
        return;
      }

      await ensureDepositSchema();
      const [rows]: any = await poolQuery(
        "SELECT * FROM subscription_deposits WHERE id = ? AND initiated_by = 'self-registration' LIMIT 1",
        [depositId],
      );
      const row = rows?.[0];
      if (!row) {
        res.status(404).json({ error: "Payment record not found." });
        return;
      }

      if (row.status === "processing" && row.pawapay_id) {
        const cfg = await loadPawapayConfig();
        if (hasActivePawapayToken(cfg)) {
          await applyDepositStatus(row, await checkDepositStatus(String(row.pawapay_id)));
        }
      }

      const [freshRows]: any = await poolQuery(
        `SELECT id, customer_id, qr_code, customer_name, amount_rwf, phone, provider, env,
                status, provider_status, provider_txn_id, failure_code, failure_reason
           FROM subscription_deposits
          WHERE id = ?
          LIMIT 1`,
        [depositId],
      );
      const fresh = freshRows?.[0];
      if (!fresh) {
        res.status(404).json({ error: "Payment record not found." });
        return;
      }

      let customer: Row | undefined;
      if (fresh.status === "completed" && fresh.customer_id) {
        const [cRows]: any = await poolQuery("SELECT * FROM customers WHERE id = ? LIMIT 1", [fresh.customer_id]);
        if (cRows?.[0]) {
          customer = {
            ...sanitizeRow("customers", cRows[0], undefined),
            phone: cRows[0].phone,
            has_pin: true,
          };
        }
      }

      res.json({
        ok: true,
        deposit_id: fresh.id,
        status_token: signPinToken(depositId, "SELFREG"),
        status: fresh.status,
        provider_status: String(fresh.provider_status || ""),
        provider_txn_id: String(fresh.provider_txn_id || ""),
        failure_code: String(fresh.failure_code || ""),
        failure_reason: String(fresh.failure_reason || ""),
        amount_rwf: Number(fresh.amount_rwf),
        phone: String(fresh.phone || ""),
        provider: String(fresh.provider || ""),
        ussd_code: defaultUssdFor(String(fresh.provider || "")),
        env: String(fresh.env || ""),
        card_saved: Boolean(customer),
        customer,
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
      const forceReconcile = req.query.reconcile === "1" || req.query.reconcile === "true";
      const now = Date.now();
      if (forceReconcile || now - lastDepositLogReconcileAt >= DEPOSIT_RECONCILE_THROTTLE_MS) {
        lastDepositLogReconcileAt = now;
        await reconcilePendingDeposits(10).catch(() => undefined);
      }
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      const [rows]: any = await poolQuery(
        `SELECT id, customer_id, qr_code, customer_name, amount_rwf, currency,
                payment_method, cash_reference, initiated_by, phone, provider, env,
                status, provider_status, provider_txn_id, failure_code, failure_reason,
                created_at, completed_at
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
      if (row.status !== "processing" || !row.pawapay_id) { res.json({ ok: true, status: row.status }); return; }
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
