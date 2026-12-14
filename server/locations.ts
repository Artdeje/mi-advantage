import type express from "express";
import { getDb, poolQuery, uid } from "./db";

let schemaPromise: Promise<void> | null = null;

export async function ensureLocationsSchema(): Promise<void> {
  if (schemaPromise) return schemaPromise;
  schemaPromise = (async () => {
    await poolQuery(`
      CREATE TABLE IF NOT EXISTS locations (
        id VARCHAR(100) PRIMARY KEY,
        name VARCHAR(120) NOT NULL,
        province VARCHAR(80) NOT NULL DEFAULT '',
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        UNIQUE KEY uq_locations_name (name)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const [cols]: any = await poolQuery(
      `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE()
          AND TABLE_NAME = 'shops'
          AND COLUMN_NAME = 'location'`,
    );
    if (!Array.isArray(cols) || cols.length === 0) {
      await poolQuery(
        "ALTER TABLE `shops` ADD COLUMN `location` VARCHAR(120) NOT NULL DEFAULT ''",
      );
    }
  })().catch((err) => {
    schemaPromise = null;
    throw err;
  });
  return schemaPromise;
}

function sendErr(res: express.Response, err: any, label: string) {
  console.error(`${label}:`, err?.message || err);
  res.status(500).json({ error: err?.message || "Server error." });
}

export function registerLocationRoutes(app: express.Application) {
  app.get("/api/db/locations", async (req, res) => {
    try {
      await ensureLocationsSchema();
      const showAll =
        req.query.all === "true" && (req as any).session?.role === "admin";
      const [rows]: any = await poolQuery(
        showAll
          ? "SELECT id, name, province, is_active, created_at FROM locations ORDER BY name ASC"
          : "SELECT id, name, province, is_active, created_at FROM locations WHERE is_active = 1 ORDER BY name ASC",
      );
      res.json(Array.isArray(rows) ? rows : []);
    } catch (err: any) {
      sendErr(res, err, "GET /api/db/locations");
    }
  });

  app.post("/api/db/locations", async (req, res) => {
    const session = (req as any).session;
    if (!session || session.role !== "admin") {
      res.status(403).json({ error: "Administrator session required." });
      return;
    }
    try {
      await ensureLocationsSchema();
      const name = String(req.body?.name || "").trim().slice(0, 120);
      const province = String(req.body?.province || "").trim().slice(0, 80);
      const isActive = req.body?.is_active === false ? 0 : 1;

      if (!name) {
        res.status(400).json({ error: "City name is required." });
        return;
      }

      const [existing]: any = await poolQuery(
        "SELECT id FROM locations WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1",
        [name],
      );
      if (Array.isArray(existing) && existing.length > 0) {
        res.status(409).json({ error: `"${name}" is already added.` });
        return;
      }

      const id = uid("loc");
      await poolQuery(
        "INSERT INTO locations (id, name, province, is_active) VALUES (?, ?, ?, ?)",
        [id, name, province, isActive],
      );

      try {
        await getDb().from("audit_logs").insert({
          id: uid("log"),
          action: "Location Added",
          user_role: "Admin",
          user_email: session.email || "admin",
          details: `Added city "${name}"${province ? ` (${province})` : ""}.`,
        });
      } catch {
        /* best-effort */
      }

      const [created]: any = await poolQuery(
        "SELECT id, name, province, is_active, created_at FROM locations WHERE id = ? LIMIT 1",
        [id],
      );
      res.status(201).json(created?.[0] || { id, name, province, is_active: Boolean(isActive) });
    } catch (err: any) {
      sendErr(res, err, "POST /api/db/locations");
    }
  });

  app.put("/api/db/locations/:id", async (req, res) => {
    const session = (req as any).session;
    if (!session || session.role !== "admin") {
      res.status(403).json({ error: "Administrator session required." });
      return;
    }
    try {
      await ensureLocationsSchema();
      const id = String(req.params.id || "").trim();
      const [rows]: any = await poolQuery(
        "SELECT id, name, province, is_active FROM locations WHERE id = ? LIMIT 1",
        [id],
      );
      const current = Array.isArray(rows) ? rows[0] : null;
      if (!current) {
        res.status(404).json({ error: "Location not found." });
        return;
      }

      const nextName =
        req.body?.name !== undefined
          ? String(req.body.name || "").trim().slice(0, 120)
          : String(current.name);
      const nextProvince =
        req.body?.province !== undefined
          ? String(req.body.province || "").trim().slice(0, 80)
          : String(current.province || "");
      const nextActive =
        req.body?.is_active !== undefined ? (req.body.is_active ? 1 : 0) : (current.is_active ? 1 : 0);

      if (!nextName) {
        res.status(400).json({ error: "City name is required." });
        return;
      }

      const [dup]: any = await poolQuery(
        "SELECT id FROM locations WHERE LOWER(TRIM(name)) = LOWER(?) AND id <> ? LIMIT 1",
        [nextName, id],
      );
      if (Array.isArray(dup) && dup.length > 0) {
        res.status(409).json({ error: `"${nextName}" already exists.` });
        return;
      }

      await poolQuery(
        "UPDATE locations SET name = ?, province = ?, is_active = ? WHERE id = ?",
        [nextName, nextProvince, nextActive, id],
      );

      if (current.name && current.name.toLowerCase() !== nextName.toLowerCase()) {
        await poolQuery(
          "UPDATE shops SET location = ? WHERE LOWER(TRIM(location)) = LOWER(TRIM(?))",
          [nextName, current.name],
        ).catch(() => {});
      }

      try {
        await getDb().from("audit_logs").insert({
          id: uid("log"),
          action: "Location Updated",
          user_role: "Admin",
          user_email: session.email || "admin",
          details: `Updated city "${nextName}"${nextProvince ? ` (${nextProvince})` : ""}.`,
        });
      } catch {
        /* best-effort */
      }

      const [updated]: any = await poolQuery(
        "SELECT id, name, province, is_active, created_at FROM locations WHERE id = ? LIMIT 1",
        [id],
      );
      res.json(updated?.[0] || { id, name: nextName, province: nextProvince, is_active: Boolean(nextActive) });
    } catch (err: any) {
      sendErr(res, err, "PUT /api/db/locations/:id");
    }
  });

  app.delete("/api/db/locations/:id", async (req, res) => {
    const session = (req as any).session;
    if (!session || session.role !== "admin") {
      res.status(403).json({ error: "Administrator session required." });
      return;
    }
    try {
      await ensureLocationsSchema();
      const id = String(req.params.id || "").trim();
      const [rows]: any = await poolQuery(
        "SELECT id, name FROM locations WHERE id = ? LIMIT 1",
        [id],
      );
      const current = Array.isArray(rows) ? rows[0] : null;
      if (!current) {
        res.status(404).json({ error: "Location not found." });
        return;
      }

      await poolQuery("DELETE FROM locations WHERE id = ?", [id]);

      try {
        await getDb().from("audit_logs").insert({
          id: uid("log"),
          action: "Location Deleted",
          user_role: "Admin",
          user_email: session.email || "admin",
          details: `Deleted city "${current.name}".`,
        });
      } catch {
        /* best-effort */
      }

      res.json({ deleted: true });
    } catch (err: any) {
      sendErr(res, err, "DELETE /api/db/locations/:id");
    }
  });
}
