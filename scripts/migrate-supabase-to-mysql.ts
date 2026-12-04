// ============================================================
// One-off migration: copy every row from Supabase (Postgres) into the
// Hostinger MySQL database. Idempotent (upserts on primary key `id`).
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... npm run db:migrate-supabase
//   (MYSQL_* are read from .env). Run `npm run db:init` first.
//
// Uses the Supabase REST API directly (no SDK). Any column that exists in
// Supabase but not yet in MySQL is added automatically as TEXT/LONGTEXT.
// Tables load in FK order. Add --dry-run to only count rows.
// ============================================================
import "dotenv/config";
import mysql from "mysql2/promise";
import { getDbConfig, toSqlValue } from "../server/db";

const TABLES = ["admins", "shops", "customers", "products", "sales", "audit_logs", "customization"];  // verification_codes are short-lived one-time codes, not migrated
const PAGE = 1000;
const DRY = process.argv.includes("--dry-run");

const SB_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";

async function fetchAll(table: string): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const res = await fetch(`${SB_URL}/rest/v1/${table}?select=*&order=id.asc`, {
      headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, Range: `${from}-${from + PAGE - 1}` },
    });
    if (!res.ok) throw new Error(`Supabase ${table}: ${res.status} ${await res.text()}`);
    const batch = (await res.json()) as any[];
    out.push(...batch);
    if (batch.length < PAGE) break;
  }
  return out;
}

async function main() {
  if (!SB_URL || !SB_KEY) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  const cfg = getDbConfig();
  const MYSQL_DATABASE = cfg.database;
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user,
    password: cfg.password, database: cfg.database, charset: "utf8mb4", timezone: "Z",
    ...(cfg.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  await conn.query("SET time_zone = '+00:00'");
  await conn.query("SET FOREIGN_KEY_CHECKS = 0");
  const summary: Record<string, string> = {};
  try {
    for (const table of TABLES) {
      const rows = await fetchAll(table);
      if (DRY) { summary[table] = `${rows.length} in Supabase`; continue; }
      if (rows.length === 0) { summary[table] = "0 rows"; continue; }

      const [colRows]: any = await conn.query(
        "SELECT COLUMN_NAME c FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?",
        [MYSQL_DATABASE, table],
      );
      const known = new Set<string>(colRows.map((r: any) => r.c));
      if (known.size === 0) throw new Error(`Table ${table} missing in MySQL — run npm run db:init first.`);
      const keys = Array.from(new Set(rows.flatMap((r) => Object.keys(r))));
      for (const k of keys) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Unsafe column name ${table}.${k}`);
        if (!known.has(k)) {
          console.log(`  + adding column ${table}.${k} (LONGTEXT)`);
          await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${k}\` LONGTEXT NULL`);
        }
      }
      const upd = keys.filter((k) => k !== "id").map((k) => `\`${k}\` = VALUES(\`${k}\`)`).join(", ");
      const sql = `INSERT INTO \`${table}\` (${keys.map((k) => `\`${k}\``).join(",")}) VALUES ? ON DUPLICATE KEY UPDATE ${upd}`;
      for (let i = 0; i < rows.length; i += 200) {
        const chunk = rows.slice(i, i + 200).map((r) => keys.map((k) => toSqlValue(r[k])));
        await conn.query(sql, [chunk]);
      }
      const [[{ n }]]: any = await conn.query(`SELECT COUNT(*) n FROM \`${table}\``);
      summary[table] = `${rows.length} from Supabase -> ${n} in MySQL`;
    }
  } finally {
    await conn.query("SET FOREIGN_KEY_CHECKS = 1");
    await conn.end();
  }
  console.table(summary);
}

main().catch((e) => {
  console.error("Fatal:", e?.message || e);
  process.exit(1);
});
