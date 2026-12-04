// ============================================================
// MySQL data layer (Hostinger). The API server is the ONLY reader/writer;
// the browser never talks to the database.
//
// Env (server only):
//   MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE
//
// getDb().from(table) exposes a small chainable builder (select / insert /
// update / upsert / delete + eq / in / ilike / order / range ...) that returns
// `{ data, error }`, so server/api-server.ts keeps the same JSON contract.
// ============================================================
import mysql from "mysql2/promise";

const DB_HOST = () => process.env.MYSQL_HOST || "";
const DB_NAME = () => process.env.MYSQL_DATABASE || "";

export function isDbConfigured(): boolean {
  return Boolean(DB_HOST() && DB_NAME() && process.env.MYSQL_USER);
}

let _pool: mysql.Pool | null = null;

export function getPool(): mysql.Pool {
  if (!isDbConfigured()) {
    throw Object.assign(
      new Error(
        "MySQL is not configured. Set MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD and " +
          "MYSQL_DATABASE in .env (local) or the host's environment variables (production).",
      ),
      { code: "DB_NOT_CONFIGURED" },
    );
  }
  if (!_pool) {
    _pool = mysql.createPool({
      host: DB_HOST(),
      port: Number(process.env.MYSQL_PORT || 3306),
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD || "",
      database: DB_NAME(),
      charset: "utf8mb4",
      connectionLimit: 10,
      connectTimeout: 15000,
      enableKeepAlive: true,
      timezone: "Z",
      // Keep the JSON contract of the previous Postgres layer:
      //  - TINYINT(1) -> boolean, DECIMAL -> number, DATE -> "YYYY-MM-DD".
      typeCast(field: any, next: () => any) {
        if (field.type === "TINY" && field.length === 1) {
          const v = field.string();
          return v === null ? null : v === "1";
        }
        if (field.type === "NEWDECIMAL" || field.type === "DECIMAL") {
          const v = field.string();
          return v === null ? null : Number(v);
        }
        if (field.type === "DATE") return field.string();
        return next();
      },
    });
    _pool.on("connection", (conn: any) => {
      conn.query("SET time_zone = '+00:00'");
    });
  }
  return _pool;
}

// ---------- error helpers ----------
export function isDbConnectionError(err: any): boolean {
  if (!isDbConfigured() || err?.code === "DB_NOT_CONFIGURED") return true;
  const code = String(err?.code || "");
  const msg = String(err?.message || "");
  return (
    [
      "ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET",
      "PROTOCOL_CONNECTION_LOST", "ER_ACCESS_DENIED_ERROR", "ER_DBACCESS_DENIED_ERROR",
      "ER_HOST_NOT_PRIVILEGED", "ER_BAD_DB_ERROR",
    ].includes(code) || /ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|getaddrinfo|Access denied/i.test(msg)
  );
}

export function dbErrorMessage(err: any): string {
  if (!isDbConfigured() || err?.code === "DB_NOT_CONFIGURED") {
    return (
      "MySQL is not configured. Set MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD and " +
      "MYSQL_DATABASE in .env (local) or the host's environment variables (production)."
    );
  }
  if (isDbConnectionError(err)) {
    return (
      `Cannot connect to MySQL at ${DB_HOST()} (${err?.code || "error"}). Verify the credentials and ` +
      "that this server's IP is allowed under Hostinger → Databases → Remote MySQL."
    );
  }
  return err?.message || "Database error.";
}

export function sendDbError(res: { status: (c: number) => { json: (b: any) => void } }, err: any) {
  const status = isDbConnectionError(err) ? 503 : 500;
  res.status(status).json({ error: dbErrorMessage(err) });
}

// DECIMAL values are already numbers via typeCast; kept as a safe no-op-ish guard.
const NUMERIC_COLUMNS: Record<string, string[]> = {
  products: ["price"],
  sales: ["amount_before_discount", "discount_applied", "final_amount"],
};

export function coerceNumerics<T>(table: string, rows: T): T {
  const cols = NUMERIC_COLUMNS[table];
  if (!cols || rows === null || rows === undefined) return rows;
  const fix = (r: any) => {
    const c = { ...r };
    for (const k of cols) {
      if (c[k] !== null && c[k] !== undefined) {
        const n = Number(c[k]);
        if (Number.isFinite(n)) c[k] = n;
      }
    }
    return c;
  };
  return (Array.isArray(rows) ? rows.map(fix) : fix(rows)) as T;
}

// Escape LIKE wildcards so ilike() matches literally (e.g. emails with "_").
export function escapeLike(s: string): string {
  return s.replace(/([%_\\])/g, "\\$&");
}

// True when an insert failed only because customers.email is NOT NULL.
export function isEmailNotNullError(error: unknown): boolean {
  const msg =
    typeof error === "string"
      ? error
      : (error as any)?.message || (error as any)?.error || "";
  const text = String(msg).toLowerCase();
  return (
    text.includes("not-null") ||
    text.includes("not null") ||
    text.includes("cannot be null") ||
    (text.includes("email") && text.includes("null value"))
  );
}

export function uid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

// ============================================================
// Query builder
// ============================================================
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function q(id: string): string {
  if (!IDENT.test(id)) throw new Error(`Invalid identifier: ${id}`);
  return "`" + id + "`";
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/;

// JS -> MySQL value. ISO timestamps become UTC 'YYYY-MM-DD HH:MM:SS.mmm'.
export function toSqlValue(v: any): any {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (v instanceof Date) return v.toISOString().replace("T", " ").replace("Z", "");
  if (typeof v === "string" && ISO_RE.test(v)) {
    const d = new Date(/(Z|[+-]\d{2}:?\d{2})$/.test(v) ? v : v + "Z");
    if (!isNaN(d.getTime())) return d.toISOString().replace("T", " ").replace("Z", "");
  }
  if (typeof v === "object" && !Buffer.isBuffer(v)) return JSON.stringify(v);
  return v;
}

type Result = { data: any; error: any; count?: number | null };

class QueryBuilder implements PromiseLike<Result> {
  private op: "select" | "insert" | "update" | "upsert" | "delete" = "select";
  private cols = "*";
  private wheres: string[] = [];
  private params: any[] = [];
  private orders: string[] = [];
  private limitN: number | null = null;
  private offsetN = 0;
  private payload: Record<string, any>[] = [];
  private returning = false;
  private head = false;
  private count = false;
  private mode: "many" | "single" | "maybe" = "many";

  constructor(private table: string) {
    q(table);
  }

  select(cols = "*", opts?: { head?: boolean; count?: string }) {
    if (this.op === "select") {
      this.cols = cols === "*" ? "*" : cols.split(",").map((c) => q(c.trim())).join(", ");
    } else {
      this.returning = true;
    }
    if (opts?.head) this.head = true;
    if (opts?.count) this.count = true;
    return this;
  }
  insert(rows: any) { this.op = "insert"; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
  upsert(rows: any, _opts?: { onConflict?: string }) { this.op = "upsert"; this.payload = Array.isArray(rows) ? rows : [rows]; return this; }
  update(data: Record<string, any>) { this.op = "update"; this.payload = [data]; return this; }
  delete() { this.op = "delete"; return this; }

  private add(sql: string, ...p: any[]) { this.wheres.push(sql); this.params.push(...p); return this; }
  eq(col: string, v: any) { return v === null ? this.add(`${q(col)} IS NULL`) : this.add(`${q(col)} = ?`, toSqlValue(v)); }
  neq(col: string, v: any) { return v === null ? this.add(`${q(col)} IS NOT NULL`) : this.add(`${q(col)} <> ?`, toSqlValue(v)); }
  gt(col: string, v: any) { return this.add(`${q(col)} > ?`, toSqlValue(v)); }
  gte(col: string, v: any) { return this.add(`${q(col)} >= ?`, toSqlValue(v)); }
  lt(col: string, v: any) { return this.add(`${q(col)} < ?`, toSqlValue(v)); }
  lte(col: string, v: any) { return this.add(`${q(col)} <= ?`, toSqlValue(v)); }
  like(col: string, pattern: string) { return this.add(`${q(col)} LIKE ?`, pattern); }
  ilike(col: string, pattern: string) { return this.add(`LOWER(${q(col)}) LIKE LOWER(?)`, pattern); }
  is(col: string, v: any) { return this.eq(col, v); }
  in(col: string, vals: any[]) {
    if (!vals.length) return this.add("1 = 0");
    return this.add(`${q(col)} IN (${vals.map(() => "?").join(",")})`, ...vals.map(toSqlValue));
  }
  match(filters: Record<string, any>) {
    for (const [k, v] of Object.entries(filters)) this.eq(k, v);
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.orders.push(`${q(col)} ${opts?.ascending === false ? "DESC" : "ASC"}`);
    return this;
  }
  limit(n: number) { this.limitN = n; return this; }
  range(from: number, to: number) { this.offsetN = from; this.limitN = to - from + 1; return this; }
  single() { this.mode = "single"; return this; }
  maybeSingle() { this.mode = "maybe"; return this; }

  private whereSql() { return this.wheres.length ? " WHERE " + this.wheres.join(" AND ") : ""; }
  private tail() {
    let s = this.orders.length ? " ORDER BY " + this.orders.join(", ") : "";
    if (this.mode !== "many") s += " LIMIT 1";
    else if (this.limitN !== null) s += ` LIMIT ${Math.max(0, Math.floor(this.limitN))} OFFSET ${Math.max(0, Math.floor(this.offsetN))}`;
    else if (this.offsetN) s += ` LIMIT 18446744073709551615 OFFSET ${Math.floor(this.offsetN)}`;
    return s;
  }

  private shape(rows: any[]): Result {
    if (this.mode === "many") return { data: rows, error: null };
    if (rows.length === 0) {
      return this.mode === "single"
        ? { data: null, error: { message: "No rows found", code: "PGRST116" } }
        : { data: null, error: null };
    }
    return { data: rows[0], error: null };
  }

  private async run(): Promise<Result> {
    const pool = getPool();
    const t = q(this.table);
    switch (this.op) {
      case "select": {
        if (this.head) {
          const [r]: any = await pool.query(`SELECT COUNT(*) AS c FROM ${t}${this.whereSql()}`, this.params);
          return { data: null, error: null, count: Number(r[0].c) };
        }
        const [rows]: any = await pool.query(`SELECT ${this.cols} FROM ${t}${this.whereSql()}${this.tail()}`, this.params);
        return this.shape(rows);
      }
      case "insert":
      case "upsert": {
        if (this.payload.length === 0) return { data: [], error: null };
        const keys = Object.keys(this.payload[0]);
        const cols = keys.map(q).join(", ");
        const values = this.payload.map((r) => keys.map((k) => toSqlValue(r[k])));
        let sql = `INSERT INTO ${t} (${cols}) VALUES ?`;
        if (this.op === "upsert") {
          sql += " ON DUPLICATE KEY UPDATE " + keys.filter((k) => k !== "id").map((k) => `${q(k)} = VALUES(${q(k)})`).join(", ");
          if (keys.length === 1 && keys[0] === "id") sql = sql.replace(/ ON DUPLICATE KEY UPDATE $/, " ON DUPLICATE KEY UPDATE `id` = `id`");
        }
        await pool.query(sql, [values]);
        if (this.returning) {
          const ids = this.payload.map((r) => r.id).filter(Boolean);
          if (ids.length) {
            const [rows]: any = await pool.query(`SELECT * FROM ${t} WHERE \`id\` IN (?)`, [ids]);
            return this.shape(rows);
          }
        }
        return { data: null, error: null };
      }
      case "update": {
        const data = this.payload[0];
        const keys = Object.keys(data);
        if (keys.length === 0) return { data: null, error: null };
        let ids: any[] = [];
        if (this.returning) {
          const [r]: any = await pool.query(`SELECT \`id\` FROM ${t}${this.whereSql()}`, this.params);
          ids = r.map((x: any) => x.id);
        }
        const set = keys.map((k) => `${q(k)} = ?`).join(", ");
        await pool.query(`UPDATE ${t} SET ${set}${this.whereSql()}`, [...keys.map((k) => toSqlValue(data[k])), ...this.params]);
        if (this.returning) {
          if (!ids.length) return this.shape([]);
          const [rows]: any = await pool.query(`SELECT * FROM ${t} WHERE \`id\` IN (?)`, [ids]);
          return this.shape(rows);
        }
        return { data: null, error: null };
      }
      case "delete": {
        if (!this.wheres.length) throw new Error("Refusing DELETE without a filter");
        await pool.query(`DELETE FROM ${t}${this.whereSql()}`, this.params);
        return { data: null, error: null };
      }
    }
  }

  then<R1 = Result, R2 = never>(
    onfulfilled?: ((value: Result) => R1 | PromiseLike<R1>) | null,
    onrejected?: ((reason: any) => R2 | PromiseLike<R2>) | null,
  ): PromiseLike<R1 | R2> {
    const p: Promise<Result> = this.run().catch((err) => {
      // Missing-config / connection failures throw (callers map them to 503);
      // SQL errors come back as { error } like the previous client did.
      if (isDbConnectionError(err)) throw err;
      return { data: null, error: { message: err?.sqlMessage || err?.message || "Database error", code: err?.code } };
    });
    return p.then(onfulfilled, onrejected);
  }
}

export interface Db {
  from(table: string): QueryBuilder;
}

export function getDb(): Db {
  getPool(); // throws DB_NOT_CONFIGURED when env is missing
  return { from: (table: string) => new QueryBuilder(table) };
}
