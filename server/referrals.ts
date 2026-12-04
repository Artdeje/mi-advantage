// ============================================================
// Referral credits.
//   - 1 credit = `credit_value_rwf` RWF (customization row, default 500).
//   - A referrer earns `credits_per_referral` (default 1) when the referred
//     member's FIRST subscription is paid (customers.subscription_status='paid').
//   - One reward per referred member (UNIQUE referee_id) => retries can't double-pay.
//   - Deleting a referred member after earning keeps the reward (referee_id -> NULL)
//     so audit & payout balances never drift.
//   - Admin records cash payouts which consume earned rewards FIFO.
// Balances are always computed from the ledger tables, never stored.
// ============================================================
import type { Express, Request, Response } from "express";
import { getPool, uid, dbErrorMessage, isDbConnectionError } from "./db";

type Row = Record<string, any>;

async function getSettings(): Promise<{ credit_value_rwf: number; credits_per_referral: number }> {
  const [rows]: any = await getPool().query(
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
    await getPool().query(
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
  const pool = getPool();
  const [custRows]: any = await pool.query(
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

  const [rwRows]: any = await pool.query(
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
  const pool = getPool();
  const [due]: any = await pool.query(
    `SELECT c.id, c.name, c.qr_code, c.referee_number FROM customers c
      WHERE c.subscription_status = 'paid' AND c.referee_number IS NOT NULL AND TRIM(c.referee_number) <> ''
        AND NOT EXISTS (SELECT 1 FROM referral_rewards r WHERE r.referee_id = c.id)`,
  );
  if (!due.length) return 0;
  const settings = await getSettings();
  let created = 0;
  for (const c of due as Row[]) {
    const code = String(c.referee_number).trim().toUpperCase();
    const [refs]: any = await pool.query("SELECT id, name FROM customers WHERE UPPER(qr_code) = ? LIMIT 1", [code]);
    const referrer = refs[0];
    if (!referrer || referrer.id === c.id) continue; // unknown referrer / self-referral
    const [res]: any = await pool.query(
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

type Ledger = {
  referrer_id: string | null;
  code: string;
  name: string | null;
  phone: string | null;
  referred: Row[];
  waiting: number;
  earned_credits: number;
  paid_credits: number;
  balance_credits: number;
  balance_rwf: number;
  paid_rwf: number;
  payouts: Row[];
};

async function buildLedgers(only?: { code?: string }) {
  const pool = getPool();
  const settings = await getSettings();
  const [customers]: any = await pool.query(
    "SELECT id, name, phone, qr_code, referee_number, subscription_status, created_at FROM customers",
  );
  const byCode = new Map<string, Row>();
  const byId = new Map<string, Row>();
  for (const c of customers as Row[]) { byCode.set(String(c.qr_code).toUpperCase(), c); byId.set(c.id, c); }
  const [rewards]: any = await pool.query("SELECT * FROM referral_rewards ORDER BY earned_at ASC, id ASC");
  const rewardByReferee = new Map<string, Row>();
  for (const r of rewards as Row[]) {
    if (r.referee_id) rewardByReferee.set(r.referee_id, r);
  }
  const [payouts]: any = await pool.query("SELECT * FROM referral_payouts ORDER BY created_at DESC");

  const ledgers = new Map<string, Ledger>();
  const get = (code: string): Ledger => {
    let l = ledgers.get(code);
    if (!l) {
      const ref = byCode.get(code);
      l = {
        referrer_id: ref?.id || null, code, name: ref?.name || null, phone: ref?.phone || null,
        referred: [], waiting: 0, earned_credits: 0, paid_credits: 0, balance_credits: 0,
        balance_rwf: 0, paid_rwf: 0, payouts: [],
      };
      ledgers.set(code, l);
    }
    return l;
  };

  const seenRewardIds = new Set<string>();

  // 1. Live customers linked via referee_number (covers waiting + live rewarded members).
  for (const c of customers as Row[]) {
    const code = String(c.referee_number || "").trim().toUpperCase();
    if (!code || (only?.code && only.code !== code)) continue;
    const l = get(code);
    const rw = rewardByReferee.get(c.id);
    if (rw && rw.referrer_id === l.referrer_id) {
      seenRewardIds.add(rw.id);
    }
    const matchingRw = rw && rw.referrer_id === l.referrer_id ? rw : null;
    const status: "waiting" | "earned" | "paid" | "void" = matchingRw ? matchingRw.status : "waiting";
    if (status === "waiting") l.waiting++;
    l.referred.push({
      id: c.id,
      name: c.name,
      qr_code: c.qr_code,
      subscription_status: c.subscription_status || "unpaid",
      status,
      reward_id: matchingRw?.id || null,
      credits: matchingRw ? Number(matchingRw.credits) : 0,
      credit_value_rwf: matchingRw ? Number(matchingRw.credit_value_rwf) : settings.credit_value_rwf,
      earned_at: matchingRw?.earned_at || null,
      paid_at: matchingRw?.paid_at || null,
      registered_at: c.created_at,
      deleted: false,
    });
  }

  // 2. Tally rewards + include any reward whose referred member was deleted or detached.
  for (const r of rewards as Row[]) {
    const referrer = byId.get(r.referrer_id);
    if (!referrer) continue;
    const code = String(referrer.qr_code).toUpperCase();
    if (only?.code && only.code !== code) continue;
    const l = get(code);
    if (!seenRewardIds.has(r.id)) {
      const liveRef = r.referee_id ? byId.get(r.referee_id) : null;
      l.referred.push({
        id: r.referee_id || r.id,
        name: liveRef?.name || r.referee_name || "Deleted member",
        qr_code: liveRef?.qr_code || r.referee_qr_code || "—",
        subscription_status: "paid",
        status: r.status,
        reward_id: r.id,
        credits: Number(r.credits),
        credit_value_rwf: Number(r.credit_value_rwf),
        earned_at: r.earned_at || null,
        paid_at: r.paid_at || null,
        registered_at: r.earned_at || null,
        deleted: !liveRef,
      });
    }
    if (r.status === "void") continue;
    l.earned_credits += Number(r.credits);
    if (r.status === "paid") l.paid_credits += Number(r.credits);
    else l.balance_rwf += Number(r.credits) * Number(r.credit_value_rwf);
  }

  // 3. Attach payout history.
  for (const p of payouts as Row[]) {
    const referrer = byId.get(p.referrer_id);
    if (!referrer) continue;
    const code = String(referrer.qr_code).toUpperCase();
    if (only?.code && only.code !== code) continue;
    const l = get(code);
    l.payouts.push({ ...p, credits: Number(p.credits), amount_rwf: Number(p.amount_rwf) });
    l.paid_rwf += Number(p.amount_rwf);
  }

  for (const l of ledgers.values()) {
    l.balance_credits = l.earned_credits - l.paid_credits;
  }
  return { settings, ledgers: Array.from(ledgers.values()) };
}

function requireAdmin(req: Request, res: Response): boolean {
  const s = (req as any).session;
  if (!s || s.role !== "admin") {
    res.status(403).json({ error: "Administrator session required." });
    return false;
  }
  return true;
}

function fail(res: Response, err: any) {
  res.status(isDbConnectionError(err) ? 503 : 500).json({ error: dbErrorMessage(err) });
}

export function registerReferralRoutes(app: Express) {
  // ---- Member (public: card code + activation PIN) ----
  app.post("/api/db/auth/referrals", async (req, res) => {
    try {
      const code = String(req.body?.qr_code || "").trim().toUpperCase();
      const pin = String(req.body?.pin || "").trim();
      if (!code || !pin) { res.status(400).json({ error: "Card ID and PIN are required." }); return; }
      const [rows]: any = await getPool().query(
        "SELECT id, name, qr_code, activation_pin FROM customers WHERE UPPER(qr_code) = ? LIMIT 1", [code]);
      const me = rows[0];
      if (!me || !me.activation_pin || String(me.activation_pin) !== pin) {
        res.status(403).json({ error: "Card ID or PIN is incorrect." }); return;
      }
      await safeSettle();
      const { settings, ledgers } = await buildLedgers({ code });
      const l = ledgers.find((x) => x.code === code);
      res.json({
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
        payouts: (l?.payouts || []).map((p) => ({
          id: p.id,
          credits: p.credits,
          amount_rwf: p.amount_rwf,
          method: p.method,
          reference: p.reference || "",
          created_at: p.created_at,
        })),
      });
    } catch (err: any) { fail(res, err); }
  });

  // ---- Admin ----
  app.get("/api/db/referrals/summary", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      await safeSettle();
      const { settings, ledgers } = await buildLedgers();
      ledgers.sort((a, b) => b.balance_rwf - a.balance_rwf || b.referred.length - a.referred.length);
      const sum = (f: (l: Ledger) => number) => ledgers.reduce((a, l) => a + f(l), 0);
      res.json({
        settings,
        totals: {
          referrers: ledgers.length,
          referred: sum((l) => l.referred.length),
          waiting: sum((l) => l.waiting),
          earned_credits: sum((l) => l.earned_credits),
          paid_credits: sum((l) => l.paid_credits),
          balance_credits: sum((l) => l.balance_credits),
          balance_rwf: sum((l) => l.balance_rwf),
          paid_rwf: sum((l) => l.paid_rwf),
        },
        referrers: ledgers,
      });
    } catch (err: any) { fail(res, err); }
  });

  // Confirm a waiting member's first subscription payment (e.g. cash paid to admin)
  // and immediately settle the referrer's reward credit.
  app.post("/api/db/referrals/confirm-subscription/:customerId", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const customerId = req.params.customerId;
      const pool = getPool();
      const [rows]: any = await pool.query(
        "SELECT id, name, qr_code, card_status, subscription_status, valid_until FROM customers WHERE id = ? LIMIT 1",
        [customerId],
      );
      const cust = rows[0];
      if (!cust) { res.status(404).json({ error: "Member not found." }); return; }
      if (cust.subscription_status !== "paid") {
        const oneYear = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split("T")[0];
        const nextValidUntil = cust.card_status === "active" && cust.valid_until ? cust.valid_until : oneYear;
        await pool.query(
          "UPDATE customers SET subscription_status = 'paid', card_status = 'active', valid_until = ? WHERE id = ?",
          [nextValidUntil, customerId],
        );
        const admin = (req as any).session?.email || "admin";
        await audit(
          "Subscription Paid (Admin)", "Admin", admin,
          `Confirmed 1st subscription payment for ${cust.name} (${cust.qr_code}). Card active until ${nextValidUntil}.`,
          { customer_id: customerId },
        );
      }
      const created = await settleAllPendingReferrals();
      res.json({ ok: true, rewards_created: created });
    } catch (err: any) { fail(res, err); }
  });

  app.post("/api/db/referrals/payouts", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const referrerId = String(req.body?.referrer_id || "");
    const credits = Number(req.body?.credits);
    const method = String(req.body?.method || "cash").slice(0, 30);
    const reference = String(req.body?.reference || "").slice(0, 255);
    const note = String(req.body?.note || "").slice(0, 500);
    if (!referrerId || !Number.isInteger(credits) || credits <= 0) {
      res.status(400).json({ error: "referrer_id and a positive whole number of credits are required." }); return;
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
      const admin = (req as any).session?.email || "admin";
      await conn.query(
        "INSERT INTO referral_payouts (id, referrer_id, credits, amount_rwf, method, reference, note, paid_by) VALUES (?,?,?,?,?,?,?,?)",
        [payoutId, referrerId, credits, amount, method, reference, note, admin]);
      await conn.query(
        "UPDATE referral_rewards SET status = 'paid', payout_id = ?, paid_at = CURRENT_TIMESTAMP(3) WHERE id IN (?)",
        [payoutId, ids]);
      await conn.commit();
      await audit("Referral Payout Recorded", "Admin", admin, `Paid ${credits} credit(s) = ${amount} RWF to referrer ${referrerId} via ${method}${reference ? ` (${reference})` : ""}.`, { customer_id: referrerId });
      res.json({ ok: true, payout_id: payoutId, credits, amount_rwf: amount });
    } catch (err: any) {
      try { await conn?.rollback(); } catch { /* ignore */ }
      fail(res, err);
    } finally { conn?.release(); }
  });

  app.post("/api/db/referrals/:id/void", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const [r]: any = await getPool().query(
        "UPDATE referral_rewards SET status = 'void' WHERE id = ? AND status = 'earned'", [req.params.id]);
      if (!r.affectedRows) { res.status(400).json({ error: "Only earned (unpaid) rewards can be voided." }); return; }
      await audit("Referral Credit Voided", "Admin", (req as any).session?.email || "admin", `Voided reward ${req.params.id}.`);
      res.json({ ok: true });
    } catch (err: any) { fail(res, err); }
  });

  app.put("/api/db/referrals/settings", async (req, res) => {
    if (!requireAdmin(req, res)) return;
    const value = Number(req.body?.credit_value_rwf);
    const per = Number(req.body?.credits_per_referral);
    if (!Number.isInteger(value) || value <= 0 || !Number.isInteger(per) || per <= 0) {
      res.status(400).json({ error: "Credit value and credits per referral must be positive whole numbers." }); return;
    }
    try {
      await getPool().query(
        "UPDATE customization SET credit_value_rwf = ?, credits_per_referral = ? WHERE id = 'global-config'", [value, per]);
      await audit("Referral Settings Updated", "Admin", (req as any).session?.email || "admin", `1 credit = ${value} RWF; ${per} credit(s) per referral (applies to future rewards).`);
      res.json({ ok: true });
    } catch (err: any) { fail(res, err); }
  });
}
