// ============================================================
// Referral credits & work metrics.
//   - 1 credit = `credit_value_rwf` RWF (customization row, default 500).
//   - A referrer earns `credits_per_referral` (default 1) when the referred
//     member's FIRST subscription is paid (customers.subscription_status='paid').
//   - One reward per referred member (UNIQUE referee_id) => retries can't double-pay.
//   - Deleting a referred member after earning keeps the reward (referee_id -> NULL)
//     so audit & payout balances never drift.
//   - Admins and managers can view referral work metrics (with date filtering),
//     confirm 1st subscription payments, and record cash payouts (FIFO deduction).
//   - Global credit-rate settings remain restricted to admin / super_admin.
// Balances are always computed from the ledger tables, never stored.
// ============================================================
import type { Express, Request, Response } from "express";
import { getPool, poolQuery, uid, dbErrorMessage, isDbConnectionError } from "./db";
import {
  createLockoutTracker,
  createRateLimiter,
  clientIpOf,
  timingSafeEqualStr,
  signPinToken,
  verifyPinToken,
} from "./security";
import {
  loadPawapayConfig,
  savePawapaySettings,
  clearPawapayToken,
  listPaymentApis,
  savePaymentApiEntry,
  activatePaymentApi,
  clearPaymentApiToken,
  deletePaymentApi,
  testPawapayConnection,
  hasActivePawapayToken,
  normalizePawapayEnv,
  PawapayError,
  newPayoutUuid,
  predictProvider,
  initiatePayout,
  checkPayoutStatus,
  getWalletBalances,
  fetchRwandaCapabilities,
} from "./pawapay";
import { ensureDepositSchema, handleDepositCallback, invalidateDepositProviderCache } from "./deposits";

const referralPinIpLimit = createRateLimiter({ windowMs: 60_000, max: 15 });
const referralPollIpLimit = createRateLimiter({ windowMs: 60_000, max: 120 });
const referralPinLockout = createLockoutTracker({ maxFailures: 5, lockoutMs: 15 * 60_000 });
const PAYOUT_RECONCILE_THROTTLE_MS = 15_000;
const READ_SETTLE_THROTTLE_MS = 5_000;
let lastSummaryReconcileAt = 0;
let lastReadSettleAt = 0;

async function safeSettleThrottled() {
  const now = Date.now();
  if (now - lastReadSettleAt < READ_SETTLE_THROTTLE_MS) return;
  lastReadSettleAt = now;
  await safeSettle();
}

type Row = Record<string, any>;

async function getSettings(): Promise<{ credit_value_rwf: number; credits_per_referral: number }> {
  const [rows]: any = await poolQuery(
    "SELECT credit_value_rwf, credits_per_referral FROM customization WHERE id = 'global-config' LIMIT 1",
  );
  const r = rows[0] || {};
  const value = Number(r.credit_value_rwf);
  const per = Number(r.credits_per_referral);
  return {
    credit_value_rwf: Number.isFinite(value) && value > 0 ? value : 500,
    credits_per_referral: Number.isFinite(per) && per > 0 ? Math.floor(per) : 1,
  };
}

async function audit(action: string, role: string, email: string, details: string, extra: Row = {}) {
  try {
    await poolQuery(
      "INSERT INTO audit_logs (id, action, user_role, user_email, details, customer_id) VALUES (?,?,?,?,?,?)",
      [uid("log"), action, role, email, details, extra.customer_id || null],
    );
  } catch { /* audit is best-effort */ }
}

// Guard edits to customers.referee_number:
//  - Reject self-referral.
//  - Reject changing/clearing a referrer once an earned or paid reward already exists.
export async function assertRefereeChangeAllowed(
  customerId: string,
  nextRefereeNumber: unknown,
): Promise<string | null> {
  const [custRows]: any = await poolQuery(
    "SELECT id, qr_code, referee_number FROM customers WHERE id = ? LIMIT 1",
    [customerId],
  );
  const current = custRows[0];
  if (!current) return null;

  const oldCode = String(current.referee_number || "").trim().toUpperCase();
  const newCode = String(nextRefereeNumber || "").trim().toUpperCase();
  if (oldCode === newCode) return null;

  if (newCode && newCode === String(current.qr_code || "").trim().toUpperCase()) {
    return "A member cannot refer themselves.";
  }

  const [rwRows]: any = await poolQuery(
    "SELECT status FROM referral_rewards WHERE referee_id = ? AND status IN ('earned', 'paid') LIMIT 1",
    [customerId],
  );
  if (rwRows.length > 0) {
    const st = rwRows[0].status;
    return st === "paid"
      ? "Cannot change or remove the referrer after the referral reward has already been paid out."
      : "Cannot change or remove the referrer after a reward has already been earned. Void the unpaid reward in Referrers first.";
  }
  return null;
}

// Idempotent: creates the reward for every referred member who has paid and
// has no reward row yet. Safe to call after any customer write.
export async function settleAllPendingReferrals(): Promise<number> {
  const [due]: any = await poolQuery(
    `SELECT c.id, c.name, c.qr_code, c.referee_number FROM customers c
      WHERE c.subscription_status = 'paid' AND c.referee_number IS NOT NULL AND TRIM(c.referee_number) <> ''
        AND NOT EXISTS (SELECT 1 FROM referral_rewards r WHERE r.referee_id = c.id)`,
  );
  if (!due.length) return 0;
  const settings = await getSettings();
  let created = 0;
  for (const c of due as Row[]) {
    const code = String(c.referee_number).trim().toUpperCase();
    const [refs]: any = await poolQuery("SELECT id, name FROM customers WHERE UPPER(qr_code) = ? LIMIT 1", [code]);
    const referrer = refs[0];
    if (!referrer || referrer.id === c.id) continue; // unknown referrer / self-referral
    const [res]: any = await poolQuery(
      `INSERT IGNORE INTO referral_rewards
         (id, referrer_id, referee_id, referee_name, referee_qr_code, credits, credit_value_rwf, status, earned_at)
       VALUES (?,?,?,?,?,?,?, 'earned', CURRENT_TIMESTAMP(3))`,
      [uid("rwd"), referrer.id, c.id, c.name || "", c.qr_code || "", settings.credits_per_referral, settings.credit_value_rwf],
    );
    if (res.affectedRows) {
      created++;
      await audit(
        "Referral Credit Earned", "System", "referrals",
        `${referrer.name} earned ${settings.credits_per_referral} credit(s) (${settings.credits_per_referral * settings.credit_value_rwf} RWF) — ${c.name} (${c.qr_code}) paid the first subscription.`,
        { customer_id: referrer.id },
      );
    }
  }
  return created;
}

export async function safeSettle() {
  try { await settleAllPendingReferrals(); } catch (e: any) { console.error("Referral settle failed:", e?.message); }
}

function maskName(name: string): string {
  const parts = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "Member";
  return parts.map((p, i) => (i === 0 ? p : p[0] + ".")).join(" ");
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseDateBounds(rawFrom?: unknown, rawTo?: unknown) {
  const fromStr = typeof rawFrom === "string" && DATE_RE.test(rawFrom.trim()) ? rawFrom.trim() : null;
  const toStr = typeof rawTo === "string" && DATE_RE.test(rawTo.trim()) ? rawTo.trim() : null;
  const fromMs = fromStr ? Date.parse(`${fromStr}T00:00:00.000Z`) : null;
  const toMs = toStr ? Date.parse(`${toStr}T23:59:59.999Z`) : null;
  const active = fromMs !== null || toMs !== null;
  const inRange = (ts: unknown): boolean => {
    if (!active) return true;
    if (!ts) return false;
    const ms = ts instanceof Date ? ts.getTime() : Date.parse(String(ts));
    if (!Number.isFinite(ms)) return false;
    if (fromMs !== null && ms < fromMs) return false;
    if (toMs !== null && ms > toMs) return false;
    return true;
  };
  return { from: fromStr, to: toStr, active, inRange };
}

function dayKey(ts: unknown): string | null {
  if (!ts) return null;
  const d = ts instanceof Date ? ts : new Date(String(ts));
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

type Ledger = {
  referrer_id: string | null;
  code: string;
  name: string | null;
  phone: string | null;
  referred: Row[];
  unpaid_rewards: { id: string; credits: number; credit_value_rwf: number; earned_at: string | null }[];
  waiting: number;
  earned_credits: number;
  paid_credits: number;
  balance_credits: number;
  balance_rwf: number;
  paid_rwf: number;
  period_referred: number;
  period_qualified: number;
  period_waiting: number;
  period_earned_credits: number;
  period_earned_rwf: number;
  period_paid_credits: number;
  period_paid_rwf: number;
  payouts: Row[];
};

async function buildLedgers(opts?: { code?: string; from?: unknown; to?: unknown }) {
  const settings = await getSettings();
  const bounds = parseDateBounds(opts?.from, opts?.to);

  const [customers]: any = await poolQuery(
    "SELECT id, name, phone, qr_code, referee_number, subscription_status, created_at FROM customers",
  );
  const byCode = new Map<string, Row>();
  const byId = new Map<string, Row>();
  for (const c of customers as Row[]) { byCode.set(String(c.qr_code).toUpperCase(), c); byId.set(c.id, c); }
  const [rewards]: any = await poolQuery("SELECT * FROM referral_rewards ORDER BY earned_at ASC, id ASC");
  const rewardByReferee = new Map<string, Row>();
  for (const r of rewards as Row[]) {
    if (r.referee_id) rewardByReferee.set(r.referee_id, r);
  }
  const [payouts]: any = await poolQuery("SELECT * FROM referral_payouts ORDER BY created_at DESC");

  const ledgers = new Map<string, Ledger>();
  const get = (code: string): Ledger => {
    let l = ledgers.get(code);
    if (!l) {
      const ref = byCode.get(code);
      l = {
        referrer_id: ref?.id || null,
        code,
        name: ref?.name || null,
        phone: ref?.phone || null,
        referred: [],
        unpaid_rewards: [],
        waiting: 0,
        earned_credits: 0,
        paid_credits: 0,
        balance_credits: 0,
        balance_rwf: 0,
        paid_rwf: 0,
        period_referred: 0,
        period_qualified: 0,
        period_waiting: 0,
        period_earned_credits: 0,
        period_earned_rwf: 0,
        period_paid_credits: 0,
        period_paid_rwf: 0,
        payouts: [],
      };
      ledgers.set(code, l);
    }
    return l;
  };

  const seenRewardIds = new Set<string>();
  const allReferrals: Row[] = [];
  const timelineMap = new Map<string, { date: string; referred: number; qualified: number; earned_rwf: number; paid_rwf: number }>();
  const touchDay = (k: string | null) => {
    if (!k) return null;
    let bucket = timelineMap.get(k);
    if (!bucket) {
      bucket = { date: k, referred: 0, qualified: 0, earned_rwf: 0, paid_rwf: 0 };
      timelineMap.set(k, bucket);
    }
    return bucket;
  };

  // 1. Live customers linked via referee_number (covers waiting + live rewarded members).
  for (const c of customers as Row[]) {
    const code = String(c.referee_number || "").trim().toUpperCase();
    if (!code || (opts?.code && opts.code !== code)) continue;
    const l = get(code);
    const rw = rewardByReferee.get(c.id);
    const matchingRw = rw && rw.referrer_id === l.referrer_id ? rw : null;
    if (matchingRw) seenRewardIds.add(matchingRw.id);
    const status: "waiting" | "earned" | "paid" | "void" = matchingRw ? matchingRw.status : "waiting";
    if (status === "waiting") l.waiting++;

    const regInRange = bounds.inRange(c.created_at);
    const earnInRange = matchingRw ? bounds.inRange(matchingRw.earned_at) : false;

    const item = {
      id: c.id,
      name: c.name,
      qr_code: c.qr_code,
      referrer_id: l.referrer_id,
      referrer_code: l.code,
      referrer_name: l.name || "Unregistered referrer",
      subscription_status: c.subscription_status || "unpaid",
      status,
      reward_id: matchingRw?.id || null,
      credits: matchingRw ? Number(matchingRw.credits) : 0,
      credit_value_rwf: matchingRw ? Number(matchingRw.credit_value_rwf) : settings.credit_value_rwf,
      rwf_value: matchingRw && status !== "void" ? Number(matchingRw.credits) * Number(matchingRw.credit_value_rwf) : 0,
      earned_at: matchingRw?.earned_at || null,
      paid_at: matchingRw?.paid_at || null,
      registered_at: c.created_at,
      deleted: false,
    };

    if (!bounds.active || regInRange || earnInRange) {
      l.referred.push(item);
      allReferrals.push(item);
    }
    if (regInRange) {
      l.period_referred++;
      if (status === "waiting") l.period_waiting++;
      const b = touchDay(dayKey(c.created_at));
      if (b) b.referred++;
    }
  }

  // 2. Tally all-time & period rewards + include rewards whose referred member was deleted or detached.
  for (const r of rewards as Row[]) {
    const referrer = byId.get(r.referrer_id);
    if (!referrer) continue;
    const code = String(referrer.qr_code).toUpperCase();
    if (opts?.code && opts.code !== code) continue;
    const l = get(code);
    const earnInRange = bounds.inRange(r.earned_at);
    const credits = Number(r.credits);
    const unitRwf = Number(r.credit_value_rwf);

    if (!seenRewardIds.has(r.id)) {
      const liveRef = r.referee_id ? byId.get(r.referee_id) : null;
      const item = {
        id: r.referee_id || r.id,
        name: liveRef?.name || r.referee_name || "Deleted member",
        qr_code: liveRef?.qr_code || r.referee_qr_code || "—",
        referrer_id: l.referrer_id,
        referrer_code: l.code,
        referrer_name: l.name || "Unregistered referrer",
        subscription_status: "paid",
        status: r.status,
        reward_id: r.id,
        credits,
        credit_value_rwf: unitRwf,
        rwf_value: r.status !== "void" ? credits * unitRwf : 0,
        earned_at: r.earned_at || null,
        paid_at: r.paid_at || null,
        registered_at: r.earned_at || null,
        deleted: !liveRef,
      };
      if (!bounds.active || earnInRange) {
        l.referred.push(item);
        allReferrals.push(item);
      }
      if (earnInRange) {
        l.period_referred++;
        const b = touchDay(dayKey(r.earned_at));
        if (b) b.referred++;
      }
    }

    if (r.status === "void") continue;

    // All-time live balance accounting (always exact for payouts)
    l.earned_credits += credits;
    if (r.status === "paid") {
      l.paid_credits += credits;
    } else {
      l.balance_rwf += credits * unitRwf;
      l.unpaid_rewards.push({
        id: r.id,
        credits,
        credit_value_rwf: unitRwf,
        earned_at: r.earned_at || null,
      });
    }

    // Period earned metrics
    if (earnInRange) {
      l.period_qualified++;
      l.period_earned_credits += credits;
      l.period_earned_rwf += credits * unitRwf;
      const b = touchDay(dayKey(r.earned_at));
      if (b) {
        b.qualified++;
        b.earned_rwf += credits * unitRwf;
      }
    }
  }

  // 3. Attach payouts (all-time total + period-filtered list).
  const allPayouts: Row[] = [];
  for (const p of payouts as Row[]) {
    const referrer = byId.get(p.referrer_id);
    if (!referrer) continue;
    const code = String(referrer.qr_code).toUpperCase();
    if (opts?.code && opts.code !== code) continue;
    const l = get(code);
    const credits = Number(p.credits);
    const amountRwf = Number(p.amount_rwf);
    // Failed mobile-money payouts are shown in the log for audit but never count as paid.
    const counted = p.status !== "failed";
    if (counted) l.paid_rwf += amountRwf;

    if (bounds.inRange(p.created_at)) {
      const entry = {
        ...p,
        status: p.status || "completed",
        credits,
        amount_rwf: amountRwf,
        referrer_code: l.code,
        referrer_name: l.name || l.code,
        referrer_phone: l.phone || "",
      };
      delete (entry as Row).pawapay_id; // internal reference — not needed by the UI
      l.payouts.push(entry);
      allPayouts.push(entry);
      if (counted) {
        l.period_paid_credits += credits;
        l.period_paid_rwf += amountRwf;
        const b = touchDay(dayKey(p.created_at));
        if (b) b.paid_rwf += amountRwf;
      }
    }
  }

  let allTimeBalanceCredits = 0;
  let allTimeBalanceRwf = 0;
  for (const l of ledgers.values()) {
    l.balance_credits = l.earned_credits - l.paid_credits;
    allTimeBalanceCredits += l.balance_credits;
    allTimeBalanceRwf += l.balance_rwf;
    l.referred.sort((a, b) =>
      String(b.earned_at || b.registered_at || "").localeCompare(String(a.earned_at || a.registered_at || "")),
    );
  }

  let outLedgers = Array.from(ledgers.values());
  if (bounds.active) {
    outLedgers = outLedgers.filter(
      (l) => l.period_referred > 0 || l.period_qualified > 0 || l.payouts.length > 0,
    );
  }

  allReferrals.sort((a, b) =>
    String(b.registered_at || b.earned_at || "").localeCompare(String(a.registered_at || a.earned_at || "")),
  );
  allPayouts.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  const timeline = Array.from(timelineMap.values()).sort((a, b) => a.date.localeCompare(b.date));

  return {
    settings,
    filter: { from: bounds.from, to: bounds.to, active: bounds.active },
    ledgers: outLedgers,
    allReferrals,
    allPayouts,
    timeline,
    allTimeBalanceCredits,
    allTimeBalanceRwf,
  };
}

// Staff check: super_admin, admin, and manager all authenticate with role === "admin"
// (distinguished by session.adminRole).
function requireStaff(req: Request, res: Response): boolean {
  const s = (req as any).session;
  if (!s || s.role !== "admin") {
    res.status(403).json({ error: "Administrator or manager session required." });
    return false;
  }
  return true;
}

function requireAdminOnly(req: Request, res: Response, message = "Only administrators can change these settings."): boolean {
  if (!requireStaff(req, res)) return false;
  const role = (req as any).session?.adminRole || "admin";
  if (role === "manager") {
    res.status(403).json({ error: message });
    return false;
  }
  return true;
}

function staffActor(req: Request): { email: string; role: string; label: string } {
  const s = (req as any).session || {};
  const email = String(s.email || "admin");
  const role = String(s.adminRole || "admin");
  const roleTag = role === "manager" ? "manager" : role === "super_admin" ? "super_admin" : "admin";
  return { email, role: roleTag, label: `${email} (${roleTag})` };
}

function fail(res: Response, err: any) {
  if (isDbConnectionError(err)) {
    res.status(503).json({ error: dbErrorMessage(err) });
    return;
  }
  console.error("Referrals API error:", err?.message || err);
  res.status(500).json({ error: "Internal server error." });
}


// ============================================================
// PawaPay mobile-money payouts
//   Flow: reserve FIFO rewards (status 'paid' + payout row 'processing')
//         -> call PawaPay -> final status via callback / polling reconcile.
//   FAILED/REJECTED payouts release the reserved rewards back to the
//   referrer's balance, so money is never lost or double-counted.
// ============================================================
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND_GRACE_MS = 3 * 60_000;
const pawapayIpLimit = createRateLimiter({ windowMs: 60_000, max: 120 });
const payoutInitLimit = createRateLimiter({ windowMs: 60_000, max: 20 });
const paymentSettingsLimit = createRateLimiter({ windowMs: 60_000, max: 20 });

let payoutSchemaReady: Promise<void> | null = null;
export function ensurePayoutSchema(): Promise<void> {
  if (!payoutSchemaReady) {
    payoutSchemaReady = (async () => {
      const cols: [string, string][] = [
        ["status", "VARCHAR(20) NOT NULL DEFAULT 'completed'"],
        ["pawapay_id", "VARCHAR(64) NULL"],
        ["provider", "VARCHAR(40) NOT NULL DEFAULT ''"],
        ["phone", "VARCHAR(30) NOT NULL DEFAULT ''"],
        ["provider_txn_id", "VARCHAR(100) NOT NULL DEFAULT ''"],
        ["provider_status", "VARCHAR(30) NOT NULL DEFAULT ''"],
        ["failure_reason", "VARCHAR(500) NOT NULL DEFAULT ''"],
      ];
      const [have]: any = await poolQuery(
        "SELECT COLUMN_NAME AS c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'referral_payouts'",
      );
      const existing = new Set((have as Row[]).map((r) => String(r.c).toLowerCase()));
      for (const [name, def] of cols) {
        if (!existing.has(name)) {
          try { await poolQuery(`ALTER TABLE referral_payouts ADD COLUMN \`${name}\` ${def}`); }
          catch (e: any) { if (e?.code !== "ER_DUP_FIELDNAME") throw e; }
        }
      }
      const [idx]: any = await poolQuery(
        "SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'referral_payouts' AND INDEX_NAME = 'uq_payouts_pawapay' LIMIT 1",
      );
      if (!(idx as Row[]).length) {
        try { await poolQuery("ALTER TABLE referral_payouts ADD UNIQUE KEY uq_payouts_pawapay (pawapay_id)"); }
        catch (e: any) { if (e?.code !== "ER_DUP_KEYNAME") throw e; }
      }
    })().catch((e) => { payoutSchemaReady = null; throw e; });
  }
  return payoutSchemaReady;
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

type PayoutOutcome = "completed" | "failed" | "processing";

async function releaseFailedPayout(payoutId: string, reason: string, providerStatus: string, txnId = ""): Promise<boolean> {
  let conn: any;
  try {
    conn = await getPool().getConnection();
    await conn.beginTransaction();
    const [upd]: any = await conn.query(
      "UPDATE referral_payouts SET status = 'failed', provider_status = ?, failure_reason = ?, provider_txn_id = ? WHERE id = ? AND status = 'processing'",
      [providerStatus.slice(0, 30), reason.slice(0, 500), txnId.slice(0, 100), payoutId],
    );
    if (!upd.affectedRows) { await conn.rollback(); return false; }
    await conn.query(
      "UPDATE referral_rewards SET status = 'earned', payout_id = NULL, paid_at = NULL WHERE payout_id = ? AND status = 'paid'",
      [payoutId],
    );
    await conn.commit();
    return true;
  } catch (e) {
    try { await conn?.rollback(); } catch { /* ignore */ }
    throw e;
  } finally { conn?.release(); }
}

/** Applies a PawaPay status lookup to the local payout row. Idempotent. */
async function applyPayoutStatus(row: Row, st: Awaited<ReturnType<typeof checkPayoutStatus>>): Promise<PayoutOutcome> {
  const payoutId = String(row.id);
  const log = async (action: string, details: string) =>
    audit(action, "System", "pawapay", details, { customer_id: row.referrer_id });

  if (st.lookup === "UNKNOWN") return "processing";

  if (st.lookup === "NOT_FOUND") {
    const age = Date.now() - new Date(row.created_at).getTime();
    if (age < NOT_FOUND_GRACE_MS) return "processing"; // initiation may still be in flight
    if (await releaseFailedPayout(payoutId, "Payout never reached PawaPay.", "NOT_FOUND")) {
      await log("Referral Payout Failed", `PawaPay payout ${row.amount_rwf} RWF to ${row.phone} never reached PawaPay — credits returned to the referrer's balance.`);
    }
    return "failed";
  }

  const status = String(st.status || "");
  if (status === "COMPLETED") {
    const [upd]: any = await poolQuery(
      "UPDATE referral_payouts SET status = 'completed', provider_status = 'COMPLETED', provider_txn_id = ?, reference = CASE WHEN reference = '' THEN ? ELSE reference END WHERE id = ? AND status = 'processing'",
      [String(st.providerTransactionId || "").slice(0, 100), String(st.providerTransactionId || "").slice(0, 255), payoutId],
    );
    if (upd.affectedRows) {
      await log("Referral Payout Completed", `PawaPay delivered ${row.amount_rwf} RWF to ${row.phone} (${row.provider}) — txn ${st.providerTransactionId || "n/a"}.`);
    }
    return "completed";
  }
  if (status === "FAILED") {
    const reason = st.failureMessage || st.failureCode || "Payout failed at the mobile-money provider.";
    if (await releaseFailedPayout(payoutId, reason, "FAILED", String(st.providerTransactionId || ""))) {
      await log("Referral Payout Failed", `PawaPay payout ${row.amount_rwf} RWF to ${row.phone} failed: ${reason} — credits returned to the referrer's balance.`);
    }
    return "failed";
  }
  // ACCEPTED / PROCESSING / ENQUEUED / IN_RECONCILIATION → keep waiting
  if (status && status !== row.provider_status) {
    await poolQuery("UPDATE referral_payouts SET provider_status = ? WHERE id = ? AND status = 'processing'", [status.slice(0, 30), payoutId]);
  }
  return "processing";
}

/** Polls PawaPay for every still-processing payout (webhook safety net). */
export async function reconcilePendingPayouts(limit = 25): Promise<number> {
  const cfg = await loadPawapayConfig();
  if (!hasActivePawapayToken(cfg)) return 0;
  await ensurePayoutSchema();
  const [rows]: any = await poolQuery(
    "SELECT * FROM referral_payouts WHERE status = 'processing' AND pawapay_id IS NOT NULL ORDER BY created_at ASC LIMIT ?",
    [limit],
  );
  let resolved = 0;
  await Promise.allSettled(
    (rows as Row[]).map(async (row) => {
      const out = await applyPayoutStatus(row, await checkPayoutStatus(String(row.pawapay_id)));
      if (out !== "processing") resolved++;
    }),
  );
  return resolved;
}

let reconcileTimer: NodeJS.Timeout | null = null;
function startPayoutReconciler() {
  if (reconcileTimer) return;
  reconcileTimer = setInterval(() => {
    reconcilePendingPayouts().catch((e) => console.error("Payout reconcile failed:", e?.message || e));
  }, 2 * 60_000);
  reconcileTimer.unref?.();
}

function pawapayFail(res: Response, err: any) {
  if (err instanceof PawapayError) {
    const code = err.status === 401 || err.status === 403 ? 502 : err.status === 429 ? 429 : err.status >= 400 && err.status < 500 ? 400 : 502;
    res.status(code).json({ error: err.message });
    return;
  }
  fail(res, err);
}

export function registerReferralRoutes(app: Express) {
  startPayoutReconciler();

  // ---- Member (public: card code + activation PIN or short-lived referral_token) ----
  app.post("/api/db/auth/referrals", async (req, res) => {
    try {
      const code = String(req.body?.qr_code || "").trim().toUpperCase();
      const pin = String(req.body?.pin || "").trim();
      const refToken = String(req.body?.referral_token || "").trim();
      if (!code || (!pin && !refToken)) {
        res.status(400).json({ error: "Card ID and PIN are required." });
        return;
      }

      const ip = clientIpOf(req);
      let me: Row | undefined;

      if (refToken) {
        const pollRl = referralPollIpLimit.check(ip);
        if (!pollRl.allowed) {
          res.status(429).json({ error: `Too many refresh requests. Try again in ${pollRl.retryAfterSec}s.` });
          return;
        }
        const [rows]: any = await poolQuery(
          "SELECT id, name, qr_code, activation_pin FROM customers WHERE UPPER(qr_code) = ? LIMIT 1",
          [code],
        );
        const candidate = rows?.[0];
        if (candidate && verifyPinToken(refToken, String(candidate.id), `REF:${code}`)) {
          me = candidate;
        } else if (!pin) {
          res.status(401).json({ error: "Session expired. Re-enter your card PIN to continue." });
          return;
        }
      }

      if (!me) {
        const ipCheck = referralPinIpLimit.check(ip);
        if (!ipCheck.allowed) {
          res.status(429).json({ error: `Too many attempts. Try again in ${ipCheck.retryAfterSec}s.` });
          return;
        }
        const lock = referralPinLockout.isLocked(code);
        if (lock.locked) {
          res.status(429).json({
            error: `Too many incorrect PIN attempts for this card. Try again in ${Math.ceil(lock.retryAfterSec / 60)} min.`,
          });
          return;
        }
        const [rows]: any = await poolQuery(
          "SELECT id, name, qr_code, activation_pin FROM customers WHERE UPPER(qr_code) = ? LIMIT 1",
          [code],
        );
        const candidate = rows?.[0];
        if (!candidate || !candidate.activation_pin || !timingSafeEqualStr(String(candidate.activation_pin), pin)) {
          referralPinLockout.recordFailure(code);
          res.status(403).json({ error: "Card ID or PIN is incorrect." });
          return;
        }
        referralPinLockout.clear(code);
        me = candidate;
      }

      await safeSettleThrottled();
      const { settings, ledgers } = await buildLedgers({ code });
      const l = ledgers.find((x) => x.code === code);
      const nextToken = signPinToken(String(me.id), `REF:${code}`);
      res.json({
        referral_token: nextToken,
        member: { name: me.name, qr_code: me.qr_code },
        settings,
        balance_credits: l?.balance_credits || 0,
        balance_rwf: l?.balance_rwf || 0,
        earned_credits: l?.earned_credits || 0,
        paid_credits: l?.paid_credits || 0,
        paid_rwf: l?.paid_rwf || 0,
        waiting: l?.waiting || 0,
        referred: (l?.referred || []).map((r) => ({
          name: maskName(r.name),
          status: r.status,
          credits: r.credits,
          credit_value_rwf: r.credit_value_rwf,
          earned_at: r.earned_at,
          paid_at: r.paid_at,
          registered_at: r.registered_at,
        })),
        payouts: (l?.payouts || []).filter((p) => p.status !== "failed").map((p) => ({
          id: p.id,
          credits: p.credits,
          amount_rwf: p.amount_rwf,
          method: p.method,
          reference: p.reference || "",
          status: p.status,
          created_at: p.created_at,
        })),
      });
    } catch (err: any) { fail(res, err); }
  });

  // ---- Admin & Manager: Referral work metrics + date filter ----
  app.get("/api/db/referrals/summary", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const forceReconcile = req.query.reconcile === "1" || req.query.reconcile === "true";
      if (forceReconcile) {
        await safeSettle();
      } else {
        await safeSettleThrottled();
      }
      const now = Date.now();
      if (forceReconcile || now - lastSummaryReconcileAt >= PAYOUT_RECONCILE_THROTTLE_MS) {
        lastSummaryReconcileAt = now;
        await reconcilePendingPayouts(10).catch(() => undefined);
      }
      const {
        settings,
        filter,
        ledgers,
        allReferrals,
        allPayouts,
        timeline,
        allTimeBalanceCredits,
        allTimeBalanceRwf,
      } = await buildLedgers({ from: req.query.from, to: req.query.to });

      ledgers.sort(
        (a, b) =>
          b.period_referred - a.period_referred ||
          b.balance_rwf - a.balance_rwf ||
          b.referred.length - a.referred.length,
      );

      const sum = (f: (l: Ledger) => number) => ledgers.reduce((a, l) => a + f(l), 0);
      const periodReferred = sum((l) => l.period_referred);
      const periodQualified = sum((l) => l.period_qualified);
      const periodWaiting = sum((l) => l.period_waiting);
      const convertedAmongReferred = allReferrals.filter(
        (r) => r.status === "earned" || r.status === "paid",
      ).length;
      const conversionRate =
        allReferrals.length > 0 ? Math.round((convertedAmongReferred / allReferrals.length) * 100) : 0;

      const actor = staffActor(req);

      res.json({
        filter,
        settings,
        permissions: {
          role: actor.role,
          can_payout: true,
          can_confirm_payment: true,
          can_void: true,
          can_edit_settings: actor.role !== "manager",
        },
        totals: {
          referrers: ledgers.length,
          referred: periodReferred,
          qualified: periodQualified,
          conversion_rate: conversionRate,
          waiting: periodWaiting,
          earned_credits: sum((l) => l.period_earned_credits),
          earned_rwf: sum((l) => l.period_earned_rwf),
          payouts_count: allPayouts.filter((p) => p.status !== "failed").length,
          payouts_pending: allPayouts.filter((p) => p.status === "processing").length,
          paid_credits: sum((l) => l.period_paid_credits),
          paid_rwf: sum((l) => l.period_paid_rwf),
          // Always reflect the real live unpaid balance owed across referrers
          balance_credits: allTimeBalanceCredits,
          balance_rwf: allTimeBalanceRwf,
        },
        referrers: ledgers,
        recent_referrals: allReferrals,
        recent_payouts: allPayouts,
        timeline,
      });
    } catch (err: any) { fail(res, err); }
  });

  // ---- Admin & Manager: Confirm a waiting member's first subscription payment ----
  app.post("/api/db/referrals/confirm-subscription/:customerId", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const customerId = req.params.customerId;
          const [rows]: any = await poolQuery(
        "SELECT id, name, qr_code, card_status, subscription_status, valid_until FROM customers WHERE id = ? LIMIT 1",
        [customerId],
      );
      const cust = rows[0];
      if (!cust) { res.status(404).json({ error: "Member not found." }); return; }
      if (cust.subscription_status !== "paid") {
        const oneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
        const nextValidUntil = cust.card_status === "active" && cust.valid_until ? cust.valid_until : oneYear;
        await poolQuery(
          "UPDATE customers SET subscription_status = 'paid', card_status = 'active', valid_until = ? WHERE id = ?",
          [nextValidUntil, customerId],
        );
        const actor = staffActor(req);
        await audit(
          "Subscription Paid", "Admin", actor.email,
          `Confirmed 1st subscription payment for ${cust.name} (${cust.qr_code}) by ${actor.label}. Card active until ${nextValidUntil}.`,
          { customer_id: customerId },
        );
      }
      const created = await settleAllPendingReferrals();
      res.json({ ok: true, rewards_created: created });
    } catch (err: any) { fail(res, err); }
  });

  // ---- Admin & Manager: Record cash/MoMo/bank payout (FIFO) ----
  app.post("/api/db/referrals/payouts", async (req, res) => {
    if (!requireStaff(req, res)) return;
    const referrerId = String(req.body?.referrer_id || "");
    const credits = Number(req.body?.credits);
    const method = String(req.body?.method || "cash").slice(0, 30);
    const reference = String(req.body?.reference || "").slice(0, 255);
    const note = String(req.body?.note || "").slice(0, 500);
    if (!referrerId || !Number.isInteger(credits) || credits <= 0) {
      res.status(400).json({ error: "referrer_id and a positive whole number of credits are required." }); return;
    }
    if (method.toLowerCase() === "pawapay") {
      res.status(400).json({ error: "Use the PawaPay payout action to send mobile-money payouts." }); return;
    }
    let conn: any;
    try {
      conn = await getPool().getConnection();
      await conn.beginTransaction();
      const [earned]: any = await conn.query(
        "SELECT id, credits, credit_value_rwf FROM referral_rewards WHERE referrer_id = ? AND status = 'earned' ORDER BY earned_at ASC, id ASC FOR UPDATE",
        [referrerId]);
      const balance = (earned as Row[]).reduce((a, r) => a + Number(r.credits), 0);
      if (credits > balance) {
        await conn.rollback();
        res.status(400).json({ error: `Payout of ${credits} credit(s) exceeds the available balance of ${balance}.` }); return;
      }
      let remaining = credits, amount = 0;
      const ids: string[] = [];
      for (const r of earned as Row[]) {
        if (remaining <= 0) break;
        if (Number(r.credits) > remaining) {
          await conn.rollback();
          res.status(400).json({ error: "Payout must cover whole rewards (reward sizes changed). Pay the full balance instead." }); return;
        }
        remaining -= Number(r.credits);
        amount += Number(r.credits) * Number(r.credit_value_rwf);
        ids.push(r.id);
      }
      const payoutId = uid("pay");
      const actor = staffActor(req);
      await conn.query(
        "INSERT INTO referral_payouts (id, referrer_id, credits, amount_rwf, method, reference, note, paid_by) VALUES (?,?,?,?,?,?,?,?)",
        [payoutId, referrerId, credits, amount, method, reference, note, actor.label]);
      await conn.query(
        "UPDATE referral_rewards SET status = 'paid', payout_id = ?, paid_at = CURRENT_TIMESTAMP(3) WHERE id IN (?)",
        [payoutId, ids]);
      await conn.commit();
      await audit(
        "Referral Payout Recorded", "Admin", actor.email,
        `Paid ${credits} credit(s) = ${amount} RWF to referrer ${referrerId} via ${method}${reference ? ` (${reference})` : ""} — recorded by ${actor.label}.`,
        { customer_id: referrerId },
      );
      res.json({ ok: true, payout_id: payoutId, credits, amount_rwf: amount, paid_by: actor.label });
    } catch (err: any) {
      try { await conn?.rollback(); } catch { /* ignore */ }
      fail(res, err);
    } finally { conn?.release(); }
  });


  // ---- Admin / Super Admin only: Payment API settings (PawaPay v2) ----
  app.get("/api/db/settings/payment", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can view Payment settings.")) return;
    try {
      const cfg = await loadPawapayConfig(true);
      res.json(cfg);
    } catch (err: any) { fail(res, err); }
  });

  app.put("/api/db/settings/payment", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can update Payment settings.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const rawEnv = String(req.body?.env || "").trim().toLowerCase();
      if (rawEnv !== "sandbox" && rawEnv !== "live") {
        res.status(400).json({ error: "Environment must be either 'sandbox' or 'live'." });
        return;
      }
      const enabled = req.body?.enabled !== false;
      const depositsEnabled =
        typeof req.body?.deposits_enabled === "boolean" ? req.body.deposits_enabled : undefined;
      const subscriptionFeeRwf =
        req.body?.subscription_fee_rwf !== undefined && req.body?.subscription_fee_rwf !== ""
          ? Number(req.body.subscription_fee_rwf)
          : undefined;
      const feePercent =
        req.body?.fee_percent !== undefined && req.body?.fee_percent !== ""
          ? Number(req.body.fee_percent)
          : undefined;
      const name = typeof req.body?.name === "string" ? req.body.name : undefined;
      const depositMessage =
        typeof req.body?.deposit_message === "string" ? req.body.deposit_message : undefined;
      const apiToken = typeof req.body?.api_token === "string" ? req.body.api_token : undefined;
      const customerMessage = typeof req.body?.customer_message === "string" ? req.body.customer_message : undefined;
      const actor = staffActor(req);
      const { config, tokenUpdated } = await savePawapaySettings({
        name,
        env: normalizePawapayEnv(rawEnv),
        enabled,
        depositsEnabled,
        subscriptionFeeRwf,
        feePercent,
        depositMessage,
        apiToken,
        customerMessage,
        updatedBy: actor.label,
      });
      invalidateDepositProviderCache();
      // Never log the raw token value!
      await audit(
        "Payment API Settings Updated",
        "Admin",
        actor.email,
        `Updated PawaPay settings: env=${config.env}, payouts=${config.enabled ? "yes" : "no"}, deposits=${config.depositsEnabled ? "yes" : "no"} (${config.subscriptionFeeRwf} RWF), token=${tokenUpdated ? `updated (${config.tokenHint})` : "unchanged"}, message="${config.customerMessage}" — by ${actor.label}.`,
      );
      res.json({ ok: true, tokenUpdated, settings: config });
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.delete("/api/db/settings/payment/token", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can remove Payment API credentials.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const actor = staffActor(req);
      const config = await clearPawapayToken(actor.label);
      invalidateDepositProviderCache();
      await audit(
        "Payment API Token Removed",
        "Admin",
        actor.email,
        `Cleared dashboard-saved PawaPay API token (fallback active: ${config.source}) — by ${actor.label}.`,
      );
      res.json({ ok: true, settings: config });
    } catch (err: any) { fail(res, err); }
  });

  app.post("/api/db/settings/payment/test", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can test Payment API credentials.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const rawEnv = typeof req.body?.env === "string" && req.body.env.trim() ? req.body.env.trim().toLowerCase() : undefined;
      if (rawEnv && rawEnv !== "sandbox" && rawEnv !== "live") {
        res.status(400).json({ error: "Environment must be either 'sandbox' or 'live'." });
        return;
      }
      const apiToken = typeof req.body?.api_token === "string" && req.body.api_token.trim() ? req.body.api_token : undefined;
      const apiSecret = typeof req.body?.api_secret === "string" && req.body.api_secret.trim() ? req.body.api_secret : undefined;
      const apiUser = typeof req.body?.api_user === "string" ? req.body.api_user : undefined;
      const baseUrl = typeof req.body?.base_url === "string" ? req.body.base_url : undefined;
      const provider = typeof req.body?.provider === "string" && req.body.provider.trim() ? req.body.provider : undefined;
      const apiId = typeof req.body?.api_id === "string" && req.body.api_id.trim() ? req.body.api_id.trim() : undefined;
      const result = await testPawapayConnection({
        apiId,
        apiToken,
        apiSecret,
        apiUser,
        baseUrl,
        provider,
        env: rawEnv ? normalizePawapayEnv(rawEnv) : undefined,
      });
      res.json(result);
    } catch (err: any) { pawapayFail(res, err); }
  });

  // ---- Named Payment APIs registry (table + modal CRUD) ----
  app.get("/api/db/settings/payment/apis", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can view Payment APIs.")) return;
    try {
      const apis = await listPaymentApis();
      res.json({ apis });
    } catch (err: any) { fail(res, err); }
  });

  app.post("/api/db/settings/payment/apis", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can add Payment APIs.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const rawEnv = String(req.body?.env || "").trim().toLowerCase();
      if (rawEnv !== "sandbox" && rawEnv !== "live") {
        res.status(400).json({ error: "Environment must be either 'sandbox' or 'live'." });
        return;
      }
      const actor = staffActor(req);
      const { entry, config, tokenUpdated } = await savePaymentApiEntry({
        name: typeof req.body?.name === "string" ? req.body.name : "",
        provider: typeof req.body?.provider === "string" ? req.body.provider : "pawapay",
        providerLabel: typeof req.body?.provider_label === "string" ? req.body.provider_label : undefined,
        baseUrl: typeof req.body?.base_url === "string" ? req.body.base_url : undefined,
        apiUser: typeof req.body?.api_user === "string" ? req.body.api_user : undefined,
        apiSecret: typeof req.body?.api_secret === "string" ? req.body.api_secret : undefined,
        env: normalizePawapayEnv(rawEnv),
        enabled: req.body?.enabled !== false,
        depositsEnabled:
          typeof req.body?.deposits_enabled === "boolean" ? req.body.deposits_enabled : true,
        subscriptionFeeRwf:
          req.body?.subscription_fee_rwf !== undefined && req.body?.subscription_fee_rwf !== ""
            ? Number(req.body.subscription_fee_rwf)
            : undefined,
        feePercent:
          req.body?.fee_percent !== undefined && req.body?.fee_percent !== ""
            ? Number(req.body.fee_percent)
            : 0,
        depositMessage:
          typeof req.body?.deposit_message === "string" ? req.body.deposit_message : undefined,
        apiToken: typeof req.body?.api_token === "string" ? req.body.api_token : undefined,
        customerMessage:
          typeof req.body?.customer_message === "string" ? req.body.customer_message : undefined,
        isActive: req.body?.is_active === true,
        updatedBy: actor.label,
      });
      invalidateDepositProviderCache();
      await audit(
        "Payment API Added",
        "Admin",
        actor.email,
        `Added Payment API "${entry.name}" (${entry.providerLabel || entry.provider}, ${entry.env}, fee=${entry.feePercent}%, active=${entry.isActive ? "yes" : "no"}) — by ${actor.label}.`,
      );
      res.status(201).json({ ok: true, api: entry, tokenUpdated, settings: config });
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.put("/api/db/settings/payment/apis/:id", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can update Payment APIs.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const rawEnv = String(req.body?.env || "").trim().toLowerCase();
      if (rawEnv !== "sandbox" && rawEnv !== "live") {
        res.status(400).json({ error: "Environment must be either 'sandbox' or 'live'." });
        return;
      }
      const actor = staffActor(req);
      const { entry, config, tokenUpdated } = await savePaymentApiEntry({
        id: String(req.params.id || "").trim(),
        name: typeof req.body?.name === "string" ? req.body.name : undefined,
        provider: typeof req.body?.provider === "string" ? req.body.provider : undefined,
        providerLabel: typeof req.body?.provider_label === "string" ? req.body.provider_label : undefined,
        baseUrl: typeof req.body?.base_url === "string" ? req.body.base_url : undefined,
        apiUser: typeof req.body?.api_user === "string" ? req.body.api_user : undefined,
        apiSecret: typeof req.body?.api_secret === "string" ? req.body.api_secret : undefined,
        env: normalizePawapayEnv(rawEnv),
        enabled: req.body?.enabled !== false,
        depositsEnabled:
          typeof req.body?.deposits_enabled === "boolean" ? req.body.deposits_enabled : undefined,
        subscriptionFeeRwf:
          req.body?.subscription_fee_rwf !== undefined && req.body?.subscription_fee_rwf !== ""
            ? Number(req.body.subscription_fee_rwf)
            : undefined,
        feePercent:
          req.body?.fee_percent !== undefined && req.body?.fee_percent !== ""
            ? Number(req.body.fee_percent)
            : undefined,
        depositMessage:
          typeof req.body?.deposit_message === "string" ? req.body.deposit_message : undefined,
        apiToken: typeof req.body?.api_token === "string" ? req.body.api_token : undefined,
        customerMessage:
          typeof req.body?.customer_message === "string" ? req.body.customer_message : undefined,
        isActive: typeof req.body?.is_active === "boolean" ? req.body.is_active : undefined,
        updatedBy: actor.label,
      });
      invalidateDepositProviderCache();
      await audit(
        "Payment API Updated",
        "Admin",
        actor.email,
        `Updated Payment API "${entry.name}" (${entry.providerLabel || entry.provider}, ${entry.env}, fee=${entry.feePercent}%, cardFee=${entry.subscriptionFeeRwf} RWF, token=${tokenUpdated ? `updated (${entry.tokenHint})` : "unchanged"}, active=${entry.isActive ? "yes" : "no"}) — by ${actor.label}.`,
      );
      res.json({ ok: true, api: entry, tokenUpdated, settings: config });
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.post("/api/db/settings/payment/apis/:id/activate", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can switch active Payment APIs.")) return;
    try {
      const actor = staffActor(req);
      const api = await activatePaymentApi(String(req.params.id || "").trim(), actor.label);
      invalidateDepositProviderCache();
      await audit(
        "Payment API Activated",
        "Admin",
        actor.email,
        `Switched active Payment API to "${api.name}" (${api.providerLabel || api.provider}, ${api.env}) — by ${actor.label}.`,
      );
      res.json({ ok: true, api });
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.post("/api/db/settings/payment/apis/:id/test", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can test Payment APIs.")) return;
    const rl = paymentSettingsLimit.check(clientIpOf(req));
    if (!rl.allowed) {
      res.status(429).json({ error: `Too many requests. Try again in ${rl.retryAfterSec}s.` });
      return;
    }
    try {
      const rawEnv = typeof req.body?.env === "string" && req.body.env.trim() ? req.body.env.trim().toLowerCase() : undefined;
      if (rawEnv && rawEnv !== "sandbox" && rawEnv !== "live") {
        res.status(400).json({ error: "Environment must be either 'sandbox' or 'live'." });
        return;
      }
      const apiToken = typeof req.body?.api_token === "string" && req.body.api_token.trim() ? req.body.api_token : undefined;
      const apiSecret = typeof req.body?.api_secret === "string" && req.body.api_secret.trim() ? req.body.api_secret : undefined;
      const apiUser = typeof req.body?.api_user === "string" ? req.body.api_user : undefined;
      const baseUrl = typeof req.body?.base_url === "string" ? req.body.base_url : undefined;
      const provider = typeof req.body?.provider === "string" && req.body.provider.trim() ? req.body.provider : undefined;
      const result = await testPawapayConnection({
        apiId: String(req.params.id || "").trim(),
        apiToken,
        apiSecret,
        apiUser,
        baseUrl,
        provider,
        env: rawEnv ? normalizePawapayEnv(rawEnv) : undefined,
      });
      res.json(result);
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.delete("/api/db/settings/payment/apis/:id/token", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can remove Payment API credentials.")) return;
    try {
      const actor = staffActor(req);
      const api = await clearPaymentApiToken(String(req.params.id || "").trim(), actor.label);
      invalidateDepositProviderCache();
      await audit(
        "Payment API Token Removed",
        "Admin",
        actor.email,
        `Cleared token for Payment API "${api.name}" — by ${actor.label}.`,
      );
      res.json({ ok: true, api });
    } catch (err: any) { pawapayFail(res, err); }
  });

  app.delete("/api/db/settings/payment/apis/:id", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can delete Payment APIs.")) return;
    try {
      const actor = staffActor(req);
      const deleted = await deletePaymentApi(String(req.params.id || "").trim());
      invalidateDepositProviderCache();
      await audit(
        "Payment API Deleted",
        "Admin",
        actor.email,
        `Deleted Payment API "${deleted.name}" (${deleted.deletedId}) — by ${actor.label}.`,
      );
      res.json({ ok: true, ...deleted });
    } catch (err: any) { pawapayFail(res, err); }
  });

  // ---- Admin-only: Financial Mini Dashboard Summary (Collected cards, API payouts/fees, Current & Wallet balance) ----
  app.get("/api/db/settings/payment/summary", async (req, res) => {
    if (!requireAdminOnly(req, res, "Only administrators can view Payment financials.")) return;
    try {
      await Promise.all([ensureDepositSchema(), ensurePayoutSchema()]);
      const cfg = await loadPawapayConfig(true);
      const feePercent = Math.min(100, Math.max(0, Number(cfg.feePercent) || 0));

      const [depAggRows]: any = await poolQuery(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN amount_rwf ELSE 0 END), 0) AS total_collected_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' AND COALESCE(payment_method, 'pawapay') <> 'cash' THEN amount_rwf ELSE 0 END), 0) AS pawapay_collected_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' AND payment_method = 'cash' THEN amount_rwf ELSE 0 END), 0) AS cash_collected_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) AS cards_sold_count,
           COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) AS processing_deposits_count,
           COALESCE(SUM(CASE WHEN status = 'processing' THEN amount_rwf ELSE 0 END), 0) AS processing_deposits_rwf
         FROM subscription_deposits`,
      );

      const [payAggRows]: any = await poolQuery(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'completed' THEN amount_rwf ELSE 0 END), 0) AS total_payouts_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' AND LOWER(COALESCE(method, '')) = 'pawapay' THEN amount_rwf ELSE 0 END), 0) AS api_payouts_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' AND LOWER(COALESCE(method, '')) <> 'pawapay' THEN amount_rwf ELSE 0 END), 0) AS cash_payouts_rwf,
           COALESCE(SUM(CASE WHEN status = 'completed' AND LOWER(COALESCE(method, '')) = 'pawapay' THEN 1 ELSE 0 END), 0) AS api_payouts_count
         FROM referral_payouts`,
      );

      const [recentPayoutRows]: any = await poolQuery(
        `SELECT p.id, p.referrer_id, p.credits, p.amount_rwf, p.method, p.reference, p.status,
                p.provider, p.phone, p.provider_txn_id, p.paid_by, p.created_at,
                c.name AS referrer_name, c.qr_code AS referrer_code
           FROM referral_payouts p
           LEFT JOIN customers c ON c.id = p.referrer_id
          ORDER BY p.created_at DESC
          LIMIT 30`,
      );

      const dep = depAggRows?.[0] || {};
      const pay = payAggRows?.[0] || {};
      const totalCollectedRwf = Number(dep.total_collected_rwf) || 0;
      const pawapayCollectedRwf = Number(dep.pawapay_collected_rwf) || 0;
      const cashCollectedRwf = Number(dep.cash_collected_rwf) || 0;
      const cardsSoldCount = Number(dep.cards_sold_count) || 0;
      const processingDepositsCount = Number(dep.processing_deposits_count) || 0;
      const processingDepositsRwf = Number(dep.processing_deposits_rwf) || 0;

      const totalPayoutsRwf = Number(pay.total_payouts_rwf) || 0;
      const apiPayoutsRwf = Number(pay.api_payouts_rwf) || 0;
      const cashPayoutsRwf = Number(pay.cash_payouts_rwf) || 0;
      const apiPayoutsCount = Number(pay.api_payouts_count) || 0;

      const apiServiceFeesRwf = Math.round((pawapayCollectedRwf + apiPayoutsRwf) * (feePercent / 100));
      const configuredPaidViaApiRwf = apiPayoutsRwf + apiServiceFeesRwf;

      let walletBalanceRwf: number | null = null;
      const includeWallet = req.query.wallet === "1" || req.query.wallet === "true";
      if (includeWallet && hasActivePawapayToken(cfg)) {
        const balances = await getWalletBalances({ allowPaused: true }).catch(() => []);
        const rwa = balances.find((b) => b.country === "RWA" && b.currency === "RWF");
        if (rwa && Number.isFinite(Number(rwa.balance))) {
          walletBalanceRwf = Number(rwa.balance);
        }
      }

      const totalPaidViaApiRwf =
        walletBalanceRwf !== null
          ? Math.round((totalCollectedRwf - walletBalanceRwf) * 100) / 100
          : configuredPaidViaApiRwf;
      const currentBalanceRwf =
        walletBalanceRwf !== null
          ? walletBalanceRwf
          : totalCollectedRwf - totalPaidViaApiRwf - cashPayoutsRwf;
      const apiNetBalanceRwf = pawapayCollectedRwf - totalPaidViaApiRwf;

      res.json({
        summary: {
          total_collected_rwf: totalCollectedRwf,
          pawapay_collected_rwf: pawapayCollectedRwf,
          cash_collected_rwf: cashCollectedRwf,
          cards_sold_count: cardsSoldCount,
          processing_deposits_count: processingDepositsCount,
          processing_deposits_rwf: processingDepositsRwf,
          api_payouts_rwf: apiPayoutsRwf,
          cash_payouts_rwf: cashPayoutsRwf,
          total_payouts_rwf: totalPayoutsRwf,
          api_payouts_count: apiPayoutsCount,
          fee_percent: feePercent,
          api_service_fees_rwf: apiServiceFeesRwf,
          total_paid_via_api_rwf: totalPaidViaApiRwf,
          current_balance_rwf: currentBalanceRwf,
          api_net_balance_rwf: apiNetBalanceRwf,
          wallet_balance_rwf: walletBalanceRwf,
          active_api: {
            id: cfg.id || "pawapay",
            name: cfg.name || (cfg.env === "live" ? "PawaPay Live" : "PawaPay Sandbox"),
            env: cfg.env,
            fee_percent: feePercent,
            configured: cfg.configured || cfg.depositsConfigured,
          },
        },
        recent_payouts: recentPayoutRows || [],
      });
    } catch (err: any) { fail(res, err); }
  });

  // ---- PawaPay: connection status (configured? sandbox/live? providers? wallet balance) ----
  app.get("/api/db/referrals/pawapay/status", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.configured || (cfg.provider && cfg.provider !== "pawapay")) {
        res.json({
          configured: false,
          payoutsReady: false,
          depositsReady: false,
          enabled: cfg.enabled,
          hasSavedToken: cfg.hasSavedToken,
          env: cfg.env,
          source: cfg.source,
          enabledOps: [],
          providers: [],
          depositProviders: [],
          rwaBalance: null,
          balances: [],
        });
        return;
      }
      const [caps, balances] = await Promise.all([
        fetchRwandaCapabilities().catch((e: any) => { throw e; }),
        getWalletBalances(),
      ]);
      const rwaWallet = balances.find((b) => b.country === "RWA" && b.currency === "RWF");
      res.json({
        configured: true,
        payoutsReady: caps.payoutProviders.length > 0,
        depositsReady: caps.depositProviders.length > 0,
        enabled: cfg.enabled,
        env: cfg.env,
        source: cfg.source,
        enabledOps: caps.enabledOps,
        providers: caps.payoutProviders,
        depositProviders: caps.depositProviders,
        rwaBalance: rwaWallet ? rwaWallet.balance : null,
        balances,
      });
    } catch (err: any) {
      if (err instanceof PawapayError) {
        const cfg = await loadPawapayConfig().catch(() => ({ env: "sandbox" as const, enabled: true, source: "none" as const }));
        res.json({
          configured: true,
          payoutsReady: false,
          depositsReady: false,
          enabled: cfg.enabled,
          env: cfg.env,
          source: cfg.source,
          enabledOps: [],
          providers: [],
          depositProviders: [],
          rwaBalance: null,
          balances: [],
          error: err.message,
        });
        return;
      }
      fail(res, err);
    }
  });

  // ---- PawaPay: validate a phone number + predict its mobile-money provider ----
  app.post("/api/db/referrals/pawapay/predict", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const cfg = await loadPawapayConfig();
      if (!cfg.configured) {
        res.status(503).json({ error: cfg.enabled ? "PawaPay is not configured. Add your API token under Payments." : "PawaPay payouts are currently paused under Payments." });
        return;
      }
      const phone = normalizeRwandaMsisdn(req.body?.phone);
      if (phone.length < 11) { res.status(400).json({ error: "Enter a valid Rwandan mobile number." }); return; }
      const p = await predictProvider(phone);
      if (p.country !== "RWA") { res.status(400).json({ error: "Only Rwandan (RWF) mobile-money numbers are supported." }); return; }
      res.json({ phone: p.phoneNumber, provider: p.provider });
    } catch (err: any) { pawapayFail(res, err); }
  });

  // ---- Admin & Manager: Send a payout directly to the referrer's mobile money via PawaPay ----
  app.post("/api/db/referrals/payouts/pawapay", async (req, res) => {
    if (!requireStaff(req, res)) return;
    const ipCheck = payoutInitLimit.check(clientIpOf(req));
    if (!ipCheck.allowed) { res.status(429).json({ error: `Too many payout requests. Try again in ${ipCheck.retryAfterSec}s.` }); return; }
    const cfg = await loadPawapayConfig().catch(() => null);
    if (!cfg || !cfg.configured) {
      res.status(503).json({
        error: cfg && !cfg.enabled
          ? "PawaPay payouts are currently paused. Enable them under Payments."
          : "PawaPay is not configured. Add your API token under Payments.",
      });
      return;
    }
    const referrerId = String(req.body?.referrer_id || "");
    const credits = Number(req.body?.credits);
    const note = String(req.body?.note || "").slice(0, 500);
    if (!referrerId || !Number.isInteger(credits) || credits <= 0) {
      res.status(400).json({ error: "referrer_id and a positive whole number of credits are required." }); return;
    }

    let conn: any;
    try {
      await ensurePayoutSchema();
      const [custRows]: any = await poolQuery("SELECT id, name, qr_code, phone FROM customers WHERE id = ? LIMIT 1", [referrerId]);
      const referrer = custRows[0];
      if (!referrer) { res.status(404).json({ error: "Referrer not found." }); return; }

      // 1. Pre-flight check: verify number + confirm Rwanda PAYOUTS are enabled BEFORE reserving credits.
      const rawPhone = normalizeRwandaMsisdn(req.body?.phone || referrer.phone);
      if (rawPhone.length < 11) { res.status(400).json({ error: "This referrer has no valid mobile-money number. Enter one in the payout form." }); return; }
      const [predicted, caps, balances] = await Promise.all([
        predictProvider(rawPhone),
        fetchRwandaCapabilities(),
        getWalletBalances(),
      ]);
      if (predicted.country !== "RWA") { res.status(400).json({ error: "Only Rwandan (RWF) mobile-money numbers are supported." }); return; }
      const requested = String(req.body?.provider || "").trim().toUpperCase();
      const provider = /^[A-Z_]+_RWA$/.test(requested) ? requested : predicted.provider;
      const phoneNumber = predicted.phoneNumber;

      if (caps.payoutProviders.length === 0) {
        const activeOps = caps.enabledOps.length ? ` (currently enabled: ${caps.enabledOps.join(", ")})` : "";
        res.status(400).json({
          error: `Payouts are not enabled for Rwanda on your PawaPay ${cfg.env.toUpperCase()} account${activeOps}. Ask PawaPay support to activate Payouts for MTN_MOMO_RWA and AIRTEL_RWA, or record a manual payout instead.`,
        });
        return;
      }
      const provCap = caps.payoutProviders.find((p) => p.provider === provider);
      if (!provCap) {
        res.status(400).json({
          error: `${provider} does not have Payouts enabled on your PawaPay ${cfg.env.toUpperCase()} account.`,
        });
        return;
      }
      if (provCap.status === "CLOSED") {
        res.status(503).json({ error: `${provCap.displayName} payouts are temporarily closed. Try again later.` });
        return;
      }

      // 2. Reserve the oldest unpaid rewards (FIFO) inside a locked transaction.
      conn = await getPool().getConnection();
      await conn.beginTransaction();
      const [earned]: any = await conn.query(
        "SELECT id, credits, credit_value_rwf FROM referral_rewards WHERE referrer_id = ? AND status = 'earned' ORDER BY earned_at ASC, id ASC FOR UPDATE",
        [referrerId]);
      const balance = (earned as Row[]).reduce((a, r) => a + Number(r.credits), 0);
      if (credits > balance) {
        await conn.rollback();
        res.status(400).json({ error: `Payout of ${credits} credit(s) exceeds the available balance of ${balance}.` }); return;
      }
      let remaining = credits, amount = 0;
      const ids: string[] = [];
      for (const r of earned as Row[]) {
        if (remaining <= 0) break;
        if (Number(r.credits) > remaining) {
          await conn.rollback();
          res.status(400).json({ error: "Payout must cover whole rewards (reward sizes changed). Pay the full balance instead." }); return;
        }
        remaining -= Number(r.credits);
        amount += Number(r.credits) * Number(r.credit_value_rwf);
        ids.push(r.id);
      }
      if (amount <= 0) { await conn.rollback(); res.status(400).json({ error: "Nothing to pay out." }); return; }

      if (provCap.minAmount !== undefined && amount < provCap.minAmount) {
        await conn.rollback();
        res.status(400).json({ error: `Payout amount (${amount.toLocaleString()} RWF) is below ${provCap.displayName}'s minimum of ${provCap.minAmount.toLocaleString()} RWF.` });
        return;
      }
      if (provCap.maxAmount !== undefined && amount > provCap.maxAmount) {
        await conn.rollback();
        res.status(400).json({ error: `Payout amount (${amount.toLocaleString()} RWF) exceeds ${provCap.displayName}'s maximum of ${provCap.maxAmount.toLocaleString()} RWF.` });
        return;
      }
      const rwaWallet = balances.find((b) => b.country === "RWA" && b.currency === "RWF");
      if (rwaWallet && Number.isFinite(Number(rwaWallet.balance)) && Number(rwaWallet.balance) < amount) {
        await conn.rollback();
        res.status(400).json({
          error: `Insufficient PawaPay Rwanda (RWF) wallet balance (${Number(rwaWallet.balance).toLocaleString()} RWF available, ${amount.toLocaleString()} RWF needed). Fund your PawaPay wallet first.`,
        });
        return;
      }

      const payoutId = uid("pay");
      const pawapayId = newPayoutUuid();
      const actor = staffActor(req);
      await conn.query(
        `INSERT INTO referral_payouts
           (id, referrer_id, credits, amount_rwf, method, reference, note, paid_by, status, pawapay_id, provider, phone, provider_status)
         VALUES (?,?,?,?,?,?,?,?, 'processing', ?,?,?, 'SUBMITTING')`,
        [payoutId, referrerId, credits, amount, "pawapay", "", note, actor.label, pawapayId, provider, phoneNumber]);
      await conn.query(
        "UPDATE referral_rewards SET status = 'paid', payout_id = ?, paid_at = CURRENT_TIMESTAMP(3) WHERE id IN (?)",
        [payoutId, ids]);
      await conn.commit();
      conn.release(); conn = null;

      await audit(
        "Referral Payout Initiated", "Admin", actor.email,
        `Sending ${amount} RWF (${credits} credit(s)) to ${referrer.name} (${referrer.qr_code}) at ${phoneNumber} via PawaPay/${provider} [${cfg.env}] — initiated by ${actor.label}.`,
        { customer_id: referrerId },
      );

      // 3. Call PawaPay. Anything uncertain stays 'processing' and is reconciled.
      let outcome: PayoutOutcome = "processing";
      let message = "";
      try {
        const init = await initiatePayout({
          payoutId: pawapayId, amountRwf: amount, phoneNumber, provider, message: cfg.customerMessage,
        });
        if (init.outcome === "REJECTED") {
          const reason = init.failureMessage || init.failureCode || "Rejected by PawaPay.";
          await releaseFailedPayout(payoutId, reason, "REJECTED");
          await audit("Referral Payout Failed", "System", "pawapay", `PawaPay rejected ${amount} RWF to ${phoneNumber}: ${reason} — credits returned to the referrer's balance.`, { customer_id: referrerId });
          res.status(400).json({ error: `PawaPay rejected the payout: ${reason}`, payout_id: payoutId, status: "failed" });
          return;
        }
        if (init.outcome === "UNKNOWN") {
          const [rowRes]: any = await poolQuery("SELECT * FROM referral_payouts WHERE id = ?", [payoutId]);
          outcome = await applyPayoutStatus(rowRes[0], await checkPayoutStatus(pawapayId));
          message = "PawaPay did not confirm the request yet; the payout will be reconciled automatically.";
        } else {
          await poolQuery("UPDATE referral_payouts SET provider_status = 'ACCEPTED' WHERE id = ? AND status = 'processing'", [payoutId]);
          message = "Payout accepted by PawaPay and is being delivered to the mobile-money wallet.";
        }
      } catch (err: any) {
        // Auth/permission failure etc.: nothing was sent, release the reservation.
        if (err instanceof PawapayError) {
          await releaseFailedPayout(payoutId, err.message, "ERROR");
          res.status(err.status === 429 ? 429 : err.failureCode === "PAYOUTS_NOT_ALLOWED" ? 400 : 502).json({
            error: err.message,
            failure_code: err.failureCode,
            payout_id: payoutId,
            status: "failed",
          });
          return;
        }
        throw err;
      }

      // Opportunistic quick status check so most payouts finish within this request.
      if (outcome === "processing") {
        await new Promise((r) => setTimeout(r, 1500));
        const [rowRes]: any = await poolQuery("SELECT * FROM referral_payouts WHERE id = ?", [payoutId]);
        if (rowRes[0]?.status === "processing") outcome = await applyPayoutStatus(rowRes[0], await checkPayoutStatus(pawapayId));
        else outcome = rowRes[0]?.status as PayoutOutcome;
      }
      res.json({
        ok: true,
        payout_id: payoutId,
        status: outcome,
        credits,
        amount_rwf: amount,
        phone: phoneNumber,
        provider,
        env: cfg.env,
        message: outcome === "completed" ? "Payout delivered to the mobile-money wallet." : outcome === "failed" ? "Payout failed; credits were returned to the referrer's balance." : message || "Payout is being processed.",
      });
    } catch (err: any) {
      try { await conn?.rollback(); } catch { /* ignore */ }
      pawapayFail(res, err);
    } finally { conn?.release(); }
  });

  // ---- Admin & Manager: Refresh one payout's status from PawaPay ----
  app.post("/api/db/referrals/payouts/:id/refresh", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      await ensurePayoutSchema();
      const [rows]: any = await poolQuery("SELECT * FROM referral_payouts WHERE id = ? LIMIT 1", [req.params.id]);
      const row = rows[0];
      if (!row) { res.status(404).json({ error: "Payout not found." }); return; }
      if (row.status !== "processing" || !row.pawapay_id) { res.json({ ok: true, status: row.status }); return; }
      const cfg = await loadPawapayConfig();
      if (!hasActivePawapayToken(cfg)) {
        res.status(503).json({ error: "PawaPay is not configured. Add your API token under Payments." });
        return;
      }
      const outcome = await applyPayoutStatus(row, await checkPayoutStatus(String(row.pawapay_id)));
      res.json({ ok: true, status: outcome });
    } catch (err: any) { pawapayFail(res, err); }
  });

  // ---- PawaPay callback (public, handles BOTH Deposits and Payouts).
  //      Never trusts the request body: always re-fetches real status from PawaPay. ----
  app.post("/api/pawapay/callback", async (req, res) => {
    const ipCheck = pawapayIpLimit.check(clientIpOf(req));
    if (!ipCheck.allowed) { res.status(429).json({ error: "Too many requests." }); return; }
    const depositUuid = String(req.body?.depositId || "");
    const payoutUuid = String(req.body?.payoutId || "");
    // Always 200 so PawaPay does not retry forever for ids we do not know.
    if (!UUID_RE.test(depositUuid) && !UUID_RE.test(payoutUuid)) { res.json({ ok: true }); return; }
    try {
      const cfg = await loadPawapayConfig();
      if (!hasActivePawapayToken(cfg)) { res.json({ ok: true }); return; }
      if (UUID_RE.test(depositUuid)) {
        await handleDepositCallback(depositUuid);
      }
      if (UUID_RE.test(payoutUuid)) {
        await ensurePayoutSchema();
        const [rows]: any = await poolQuery("SELECT * FROM referral_payouts WHERE pawapay_id = ? LIMIT 1", [payoutUuid]);
        if (rows[0] && rows[0].status === "processing") {
          await applyPayoutStatus(rows[0], await checkPayoutStatus(payoutUuid));
        }
      }
      res.json({ ok: true });
    } catch (err: any) {
      console.error("PawaPay callback error:", err?.message || err);
      res.status(500).json({ error: "Internal server error." }); // PawaPay will retry
    }
  });

  // ---- Admin & Manager: Void an unpaid reward ----
  app.post("/api/db/referrals/:id/void", async (req, res) => {
    if (!requireStaff(req, res)) return;
    try {
      const [r]: any = await poolQuery(
        "UPDATE referral_rewards SET status = 'void' WHERE id = ? AND status = 'earned'", [req.params.id]);
      if (!r.affectedRows) { res.status(400).json({ error: "Only earned (unpaid) rewards can be voided." }); return; }
      const actor = staffActor(req);
      await audit("Referral Credit Voided", "Admin", actor.email, `Voided reward ${req.params.id} (by ${actor.label}).`);
      res.json({ ok: true });
    } catch (err: any) { fail(res, err); }
  });

  // ---- Admin / Super Admin only: Update global credit rate ----
  app.put("/api/db/referrals/settings", async (req, res) => {
    if (!requireAdminOnly(req, res)) return;
    const value = Number(req.body?.credit_value_rwf);
    const per = Number(req.body?.credits_per_referral);
    if (!Number.isInteger(value) || value <= 0 || !Number.isInteger(per) || per <= 0) {
      res.status(400).json({ error: "Credit value and credits per referral must be positive whole numbers." }); return;
    }
    try {
      await poolQuery(
        "UPDATE customization SET credit_value_rwf = ?, credits_per_referral = ? WHERE id = 'global-config'", [value, per]);
      const actor = staffActor(req);
      await audit(
        "Referral Settings Updated", "Admin", actor.email,
        `1 credit = ${value} RWF; ${per} credit(s) per referral (applies to future rewards, by ${actor.label}).`,
      );
      res.json({ ok: true });
    } catch (err: any) { fail(res, err); }
  });
}
