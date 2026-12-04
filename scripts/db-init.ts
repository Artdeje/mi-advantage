// Apply mysql-schema.sql to the configured MySQL database (Hostinger).
// Usage: npm run db:init   (reads MYSQL_* from .env)
import "dotenv/config";
import fs from "fs";
import path from "path";
import mysql from "mysql2/promise";

async function main() {
  const { MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE } = process.env;
  if (!MYSQL_HOST || !MYSQL_USER || !MYSQL_DATABASE) {
    throw new Error("Set MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE in .env");
  }
  console.log(`MySQL: ${MYSQL_HOST}:${MYSQL_PORT || 3306}/${MYSQL_DATABASE} as ${MYSQL_USER}`);
  const conn = await mysql.createConnection({
    host: MYSQL_HOST,
    port: Number(MYSQL_PORT || 3306),
    user: MYSQL_USER,
    password: MYSQL_PASSWORD || "",
    database: MYSQL_DATABASE,
    charset: "utf8mb4",
    connectTimeout: 15000,
  });
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "mysql-schema.sql"), "utf-8");
    const cleaned = raw.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const statements = cleaned.split(/;\s*(?:\n|$)/).map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) await conn.query(stmt);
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
