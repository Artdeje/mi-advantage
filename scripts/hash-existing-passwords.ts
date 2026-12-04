// ============================================================
// One-off idempotent migration: bcrypt-hash every plaintext password in
// `admins` and `shops` on the configured Hostinger MySQL database.
// Safe to re-run — rows already hashed with bcrypt ($2a$/$2b$/$2y$) are skipped.
// Usage: npm run db:hash-passwords [-- --dry-run]
// ============================================================
import "dotenv/config";
import mysql from "mysql2/promise";
import { getDbConfig } from "../server/db";
import { hashPassword, isBcryptHash } from "../server/security";

const DRY = process.argv.includes("--dry-run");

async function main() {
  const cfg = getDbConfig();
  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: "utf8mb4",
    ...(cfg.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  });

  try {
    for (const table of ["admins", "shops"] as const) {
      const [rows]: any = await conn.query(`SELECT id, email, password FROM \`${table}\``);
      let hashedCount = 0;
      let skippedCount = 0;
      for (const r of rows) {
        if (!r.password || isBcryptHash(r.password)) {
          skippedCount++;
          continue;
        }
        if (!DRY) {
          const hashed = await hashPassword(String(r.password));
          await conn.query(`UPDATE \`${table}\` SET password = ? WHERE id = ?`, [hashed, r.id]);
        }
        hashedCount++;
      }
      console.log(`${table}: ${DRY ? "would hash" : "hashed"} ${hashedCount}, already hashed/empty ${skippedCount}`);
    }
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error("Fatal:", e?.message || e);
  process.exit(1);
});
