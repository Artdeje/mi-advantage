// One-off: convert the old per-member `credit_status` flags into the new
// referral ledger. Idempotent. Usage: npm run db:backfill-referrals [-- --dry-run]
//   referred member paid + credit_status 'paid'            -> reward 'paid' (+ one legacy payout per referrer)
//   referred member paid + credit_status 'approved/pending' -> reward 'earned'
//   referred member NOT paid                                -> nothing (earns on first payment)
import "dotenv/config";
import mysql from "mysql2/promise";
import { getDbConfig } from "../server/db";

const DRY = process.argv.includes("--dry-run");
const id = (p: string) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

async function main() {
  const cfg = getDbConfig();
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user,
    password: cfg.password, database: cfg.database, charset: "utf8mb4", timezone: "Z",
    ...(cfg.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  await conn.query("SET time_zone = '+00:00'");
  const [[s]]: any = await conn.query("SELECT credit_value_rwf v, credits_per_referral p FROM customization WHERE id='global-config'");
  const value = Number(s?.v) || 500, per = Number(s?.p) || 1;
  const [rows]: any = await conn.query(
    `SELECT c.id, c.name, c.qr_code, c.referee_number, c.subscription_status, c.credit_status, r.id AS referrer_id
       FROM customers c LEFT JOIN customers r ON UPPER(r.qr_code) = UPPER(TRIM(c.referee_number))
      WHERE c.referee_number IS NOT NULL AND TRIM(c.referee_number) <> ''
        AND NOT EXISTS (SELECT 1 FROM referral_rewards w WHERE w.referee_id = c.id)`);
  const report: any[] = [];
  const paidByReferrer = new Map<string, string[]>();
  for (const c of rows) {
    let action = "skip: referrer card not found";
    if (c.referrer_id === c.id) action = "skip: self-referral";
    else if (c.referrer_id) {
      if (c.subscription_status !== "paid") action = "waiting (unpaid)";
      else {
        const paid = c.credit_status === "paid";
        action = paid ? "reward PAID (legacy)" : "reward EARNED";
        if (!DRY) {
          const rid = id("rwd");
          await conn.query(
            "INSERT IGNORE INTO referral_rewards (id, referrer_id, referee_id, referee_name, referee_qr_code, credits, credit_value_rwf, status, paid_at) VALUES (?,?,?,?,?,?,?,?,?)",
            [rid, c.referrer_id, c.id, c.name || "", c.qr_code || "", per, value, paid ? "paid" : "earned", paid ? new Date() : null]);
          if (paid) paidByReferrer.set(c.referrer_id, [...(paidByReferrer.get(c.referrer_id) || []), rid]);
        }
      }
    }
    report.push({ referred: `${c.name} (${c.qr_code})`, referrer: c.referee_number, subscription: c.subscription_status, old_credit: c.credit_status, action });
  }
  if (!DRY) {
    for (const [referrer, rids] of paidByReferrer) {
      const pid = id("pay");
      await conn.query(
        "INSERT INTO referral_payouts (id, referrer_id, credits, amount_rwf, method, reference, paid_by) VALUES (?,?,?,?,?,?,?)",
        [pid, referrer, rids.length * per, rids.length * per * value, "legacy", "Migrated from old credit_status=paid", "migration"]);
      await conn.query("UPDATE referral_rewards SET payout_id = ? WHERE id IN (?)", [pid, rids]);
    }
  }
  console.log(DRY ? "DRY RUN — nothing written" : "Backfill done");
  console.table(report);
  await conn.end();
}
main().catch((e) => { console.error("Fatal:", e?.message || e); process.exit(1); });
