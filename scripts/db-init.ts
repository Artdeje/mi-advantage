// Apply mysql-schema.sql to the configured MySQL database (Hostinger).
// Usage: npm run db:init   (reads MYSQL_* from .env)
import "dotenv/config";
import fs from "fs";
import path from "path";
import mysql from "mysql2/promise";
import { getDbConfig } from "../server/db";

async function main() {
  const cfg = getDbConfig();
  if (!cfg.host || !cfg.user || !cfg.database) {
    throw new Error("Set MYSQL_HOST (or DB_HOST), MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE in .env");
  }
  const MYSQL_DATABASE = cfg.database;
  console.log(`MySQL: ${cfg.host}:${cfg.port}/${cfg.database} as ${cfg.user} (tls: ${cfg.ssl ? "on" : "off"})`);
  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: "utf8mb4",
    connectTimeout: 15000,
    ...(cfg.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "mysql-schema.sql"), "utf-8");
    const cleaned = raw.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const statements = cleaned.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) await conn.query(stmt);
    // Columns added after the first release (CREATE TABLE IF NOT EXISTS won't add them).
    const addColumns: [string, string, string][] = [
      ["customization", "credit_value_rwf", "INT NOT NULL DEFAULT 500"],
      ["customization", "credits_per_referral", "INT NOT NULL DEFAULT 1"],
      ["referral_rewards", "referee_name", "VARCHAR(255) NOT NULL DEFAULT ''"],
      ["referral_rewards", "referee_qr_code", "VARCHAR(50) NOT NULL DEFAULT ''"],
      ["referral_payouts", "status", "VARCHAR(20) NOT NULL DEFAULT 'completed'"],
      ["referral_payouts", "pawapay_id", "VARCHAR(64) NULL"],
      ["referral_payouts", "provider", "VARCHAR(40) NOT NULL DEFAULT ''"],
      ["referral_payouts", "phone", "VARCHAR(30) NOT NULL DEFAULT ''"],
      ["referral_payouts", "provider_txn_id", "VARCHAR(100) NOT NULL DEFAULT ''"],
      ["referral_payouts", "provider_status", "VARCHAR(30) NOT NULL DEFAULT ''"],
      ["referral_payouts", "failure_reason", "VARCHAR(500) NOT NULL DEFAULT ''"],
      ["payment_settings", "deposits_enabled", "TINYINT(1) NOT NULL DEFAULT 1"],
      ["payment_settings", "subscription_fee_rwf", "INT NOT NULL DEFAULT 1000"],
      ["payment_settings", "deposit_message", "VARCHAR(22) NOT NULL DEFAULT 'Mi Advantage Card'"],
      ["subscription_deposits", "payment_method", "VARCHAR(20) NOT NULL DEFAULT 'pawapay'"],
      ["subscription_deposits", "cash_reference", "VARCHAR(120) NOT NULL DEFAULT ''"],
      ["subscription_deposits", "initiated_by", "VARCHAR(255) NOT NULL DEFAULT ''"],
      ["subscription_deposits", "pending_card_json", "TEXT NULL"],
      ["verification_codes", "payload_json", "MEDIUMTEXT NULL"],
    ];
    for (const [table, col, def] of addColumns) {
      const [r]: any = await conn.query(
        "SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?",
        [MYSQL_DATABASE, table, col]);
      if (!r.length) { await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${col}\` ${def}`); console.log(`+ ${table}.${col}`); }
    }
    // Preserve earned/paid referral rewards when a referred customer is deleted (ON DELETE SET NULL).
    const [fkRows]: any = await conn.query(
      `SELECT k.CONSTRAINT_NAME AS name, r.DELETE_RULE AS rule
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
         JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = 'referral_rewards' AND k.COLUMN_NAME = 'referee_id'`,
      [MYSQL_DATABASE]);
    for (const fk of fkRows) {
      if (fk.rule !== "SET NULL") {
        await conn.query(`ALTER TABLE \`referral_rewards\` DROP FOREIGN KEY \`${fk.name}\``);
        await conn.query("ALTER TABLE `referral_rewards` MODIFY COLUMN `referee_id` VARCHAR(100) NULL");
        await conn.query(
          "ALTER TABLE `referral_rewards` ADD CONSTRAINT `fk_referral_rewards_referee` FOREIGN KEY (`referee_id`) REFERENCES `customers`(`id`) ON UPDATE CASCADE ON DELETE SET NULL");
        console.log("~ referral_rewards.referee_id FK -> ON DELETE SET NULL");
      }
    }
    // Allow subscription_deposits.customer_id NULL (for pay-before-save admin registration) and pawapay_id NULL (for CASH).
    const [depFkRows]: any = await conn.query(
      `SELECT k.CONSTRAINT_NAME AS name, r.DELETE_RULE AS rule
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
         JOIN INFORMATION_SCHEMA.REFERENTIAL_CONSTRAINTS r
           ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
        WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = 'subscription_deposits' AND k.COLUMN_NAME = 'customer_id'`,
      [MYSQL_DATABASE]);
    for (const fk of depFkRows) {
      if (fk.rule !== "SET NULL") {
        await conn.query(`ALTER TABLE \`subscription_deposits\` DROP FOREIGN KEY \`${fk.name}\``);
        await conn.query("ALTER TABLE `subscription_deposits` MODIFY COLUMN `customer_id` VARCHAR(100) NULL");
        await conn.query(
          "ALTER TABLE `subscription_deposits` ADD CONSTRAINT `fk_subscription_deposits_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers`(`id`) ON UPDATE CASCADE ON DELETE SET NULL");
        console.log("~ subscription_deposits.customer_id FK -> ON DELETE SET NULL");
      }
    }
    await conn.query("ALTER TABLE `subscription_deposits` MODIFY COLUMN `customer_id` VARCHAR(100) NULL");
    await conn.query("ALTER TABLE `subscription_deposits` MODIFY COLUMN `pawapay_id` VARCHAR(64) NULL");
    await conn.query(
      `UPDATE referral_rewards w JOIN customers c ON c.id = w.referee_id
          SET w.referee_name = c.name, w.referee_qr_code = c.qr_code
        WHERE w.referee_name = '' OR w.referee_qr_code = ''`);
    const [tables]: any = await conn.query("SHOW TABLES");
    console.log(`Applied ${statements.length} statements. Tables:`, tables.map((r: any) => Object.values(r)[0]).join(", "));
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error("Fatal:", e?.message || e);
  process.exit(1);
});
