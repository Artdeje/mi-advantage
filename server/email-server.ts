// Standalone local-dev SMTP relay — bound to 127.0.0.1 only and requires an
// authenticated session token (forwarded via Authorization) or EMAIL_INTERNAL_SECRET.
// In production, server/api-server.ts serves /api/send-email directly.
import "dotenv/config";
import express from "express";
import nodemailer from "nodemailer";
import { createRateLimiter, clientIpOf } from "./security";

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = (process.env.SMTP_PASS || "").replace(/\s+/g, "");
const SMTP_FROM = process.env.SMTP_FROM_EMAIL || SMTP_USER;
const API_PORT = Number(process.env.API_SERVER_PORT || 3002);

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_PORT === 465,
  family: 4,
  auth: { user: SMTP_USER, pass: SMTP_PASS },
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 15000,
} as any);

const limiter = createRateLimiter({ windowMs: 60_000, max: 30 });

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, smtp: Boolean(SMTP_USER && SMTP_PASS) });
});

app.post("/api/send-email", async (req, res) => {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) {
    res.status(401).json({ success: false, error: "Authentication required." });
    return;
  }
  // Verify the session against the local API server and require admin role
  try {
    const vRes = await fetch(`http://127.0.0.1:${API_PORT}/api/db/auth/validate`, {
      headers: { Authorization: auth },
    });
    const vBody: any = await vRes.json().catch(() => ({}));
    if (!vRes.ok || vBody?.user?.role !== "admin") {
      res.status(403).json({ success: false, error: "Administrator session required." });
      return;
    }
  } catch {
    res.status(503).json({ success: false, error: "Auth server unavailable." });
    return;
  }

  const { to, subject, html } = req.body || {};
  if (!to || !subject || !html) {
    res.status(400).json({ success: false, error: "Missing to, subject or html." }); return;
  }
  if (typeof to !== "string" || !isValidEmail(to)) {
    res.status(400).json({ success: false, error: "Invalid recipient email address." }); return;
  }
  if (typeof subject !== "string" || subject.length === 0 || subject.length > 200) {
    res.status(400).json({ success: false, error: "Invalid subject (1-200 chars)." }); return;
  }
  if (typeof html !== "string" || html.length === 0 || html.length > 50000) {
    res.status(400).json({ success: false, error: "Invalid email body (1-50000 chars)." }); return;
  }
  const rl = limiter.check(clientIpOf(req));
  if (!rl.allowed) {
    res.status(429).json({ success: false, error: "Too many email requests." }); return;
  }
  if (!SMTP_USER || !SMTP_PASS) {
    res.status(500).json({ success: false, error: "SMTP credentials not configured." }); return;
  }
  try {
    await transporter.sendMail({ from: `"Mi Advantage" <${SMTP_FROM}>`, to, subject, html });
    res.json({ success: true });
  } catch (err: any) {
    console.error("Email send failure:", err?.message || err);
    res.status(500).json({ success: false, error: "Failed to send email." });
  }
});

app.all("/api/*", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

const PORT = Number(process.env.EMAIL_SERVER_PORT || 3001);
const server = app.listen(PORT, "127.0.0.1", () => {
  console.log(`Mi Advantage local email server running on http://127.0.0.1:${PORT}`);
});
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`Port ${PORT} already in use.`);
    process.exit(1);
  }
  throw err;
});
