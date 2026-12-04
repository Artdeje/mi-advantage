# Mi Advantage — QR Card Scan & Shop Discount Management

QR member-card discount system with Admin, Shop, and public Customer scan portals.
Frontend: React 19 + Vite 6 + Tailwind 4. Backend: Express + MySQL + Nodemailer SMTP.

## Quick start

Prerequisites: Node.js 20+, a MySQL / MariaDB database (Hostinger).

1. Install dependencies:
   `npm install`
2. Copy env and configure:
   `cp .env.example .env`
   Set `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`, and `SMTP_*` in `.env`.
   Leave `VITE_API_URL=""` and `VITE_EMAIL_API_URL=""` empty for the Vite dev proxy.
3. Apply the schema (idempotent — safe to re-run):
   `npm run db:init`
4. Run all (API :3002 + email :3001 + Vite :3000):
   `npm run dev`

## Scripts

- `npm run dev` — API + email + Vite concurrently
- `npm run api` — MySQL API server only (`server/api-server.ts`, port `API_SERVER_PORT` / 3002)
- `npm run email` — SMTP email server only (`server/email-server.ts`, port `EMAIL_SERVER_PORT` / 3001)
- `npm run db:init` — apply `mysql-schema.sql` and incremental column/FK updates to the configured MySQL DB
- `npm run db:migrate-supabase` — one-off Supabase → MySQL data migration
- `npm run db:backfill-referrals` — one-off backfill from legacy `customers.credit_status` into `referral_rewards` / `referral_payouts` (supports `-- --dry-run`)
- `npm run lint` — `tsc --noEmit`
- `npm run build` — production build: Vite frontend + bundled API server (`dist/server.js`)
- `npm run build:server` — bundle `server/api-server.ts` → `dist/server.js` only
- `npm start` — run the production single-service bundle (frontend + API + email)
- `npm run preview` — preview production build

## Environment

See `.env.example` for all variables:

- `VITE_API_URL`, `VITE_EMAIL_API_URL` — leave empty in dev (Vite proxy) and on
  single-service production (same-origin `/api/...`).
- `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE` — Hostinger MySQL credentials (server only; never exposed to the browser).
- `API_SERVER_PORT`, `EMAIL_SERVER_PORT`
- `SMTP_HOST/PORT/USER/PASS/FROM_EMAIL` — Gmail app password
- `APP_URL` — public URL of the app
- `PORT` — respected first by the server (Render injects it); falls back to `API_SERVER_PORT`/3002 locally

## Referral credits

- **Rate:** 1 credit = 500 RWF (`customization.credit_value_rwf`, editable by admins; applies to future rewards while earned credits keep their snapshot value).
- **Trigger:** A referrer earns 1 credit (`customization.credits_per_referral`) only after the referred member pays their **first subscription** (via online activation, admin-issued paid card, or admin payment confirmation). Enforced once per referred member via `UNIQUE(referee_id)`.
- **Work metrics & payouts (Admin & Manager):** Both administrators and managers can view referral work metrics (total people referred, paid referrals & conversion rate, waiting count, credits earned, payouts made, and live unpaid balance), filter by date presets or custom date ranges, inspect the Referrals Made and Payouts Log tables (with CSV export), confirm 1st subscription payments, and record cash/MoMo/Airtel/bank payouts in `referral_payouts` (FIFO deduction, tagged with the staff email and role). Global rate edits remain restricted to admins/super admins.
- **Member view:** Returning or newly registered members can check their balance (credits & RWF), referred friends, payout history, and personal referral link on `/join` using their Card ID + 4-digit PIN.

## Deploy on Render (single Web Service)

`render.yaml` pre-fills the build and start commands. One service hosts the React app + API + email:

1. Allow Render's outbound IP(s) under Hostinger hPanel → **Databases → Remote MySQL**.
2. Set `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`, and `SMTP_*` env vars in the Render dashboard.
3. Run `npm run db:init` once against the database to ensure all tables exist.
4. Build Command: `npm install && npm run build` — Start Command: `node dist/server.js`.
5. Health check: `GET /api/health`.

## Security notes

- No hardcoded demo data or default admin passwords exist in the server; all accounts and settings are read from MySQL.
- Passwords are hashed with bcrypt on creation (with legacy plaintext comparison fallback during transition).
- API uses in-memory token sessions (24h TTL, hourly purge).
- Email endpoint is rate-limited (30/min/IP) with recipient/subject/body validation.
- All dynamic table/column identifiers are whitelisted/validated server-side; row limits capped (1000 read, 500 write).
- `.env` is git-ignored — never commit real database or SMTP credentials.

## Guest shopping (no member card)

1. Every shop carries a `SHOP-####` code (auto-issued on creation; "Ensure shop QRs"
   backfills any missing). Admin → Partners → click a shop's QR → Download PNG →
   print for the counter.
2. Customer opens the Scan page → Guest Shopping tab → scans the shop QR (camera or typed code).
3. After scanning, a sliding strip shows the other partner shops (logo + name + discount).
4. Guest adds products (name/price/qty) to the cart, checks out with the shop discount applied,
   and gets a printable receipt. The sale is recorded without any shop-operator scan.

Shop terminals: Shop dashboard → **Scan Card** button opens the scanner popup
(camera + manual code) → a valid scan closes the popup and reveals the discount
form below with customer ID + name filled → enter amount → save. The welcome
tab otherwise shows charts only (top-customers pie, daily/weekly/monthly/annual
sales line).
## Customer self-registration (no login, no email)

1. Existing databases: run `mysql-migration-selfreg.sql` once (nullable customer email,
   `subscription_status`, shop `description`).
2. Admin → Partners → "Self-Registration QR" → Download PNG → print & post at counters.
   It opens the public card-issuing page (`#/join`) with a partner-shop carousel on top
   (tap any card for the business details) and the registration form below.
3. The form asks for name, phone, member type (+ student ID/university for students) and an
   optional referrer Card ID — no email. Submitting issues the next sequential Card ID
   (`CUST-001`, `CUST-002`, …) with a free 14-day online card (downloadable PDF).
4. Discounts stay blocked until the subscription is paid (mobile-money Tx code on the same
   page) — payment activates the card for a full year ahead of the physical card.
5. After registering, the customer gets a personal referring QR: anyone scanning it lands on
   the same issuing form with them prefilled as referrer.

Guest checkout without login: Scan page → Guest Shopping → Step 1 scans the shop QR
(shop autoselected) → Step 2 scans the member card the discount is placed on → cart →
receipt. Unpaid/expired cards are rejected with the reason shown.

## Shop products menu (CRUD)

1. Existing databases: run `mysql-migration-products.sql` once (fresh installs include it).
2. Shop account → Products tab → full menu management: list with search, add, edit,
   hide/show, delete. Each shop only ever sees and edits its own catalog (server-enforced
   `shop_id` scoping on read/create/update/delete).
3. Cards show price (RWF), stock (out-of-stock flagged), and visibility status.

## Admin notes
- Member cards: QR Cards tab shows the issued-cards list with a prominent
  **Register New Card** button (opens the issuing form as a modal; row Edit reopens
  the same modal prefilled, row Delete removes). All members are general —
  the student type was removed from every registration form (admin, self-registration).
- Partners: the registry list (pending applications stay in their own approvals block,
  no duplicates) ships with an **Add New Partner** button opening the same full
  create/edit modal used by row Edit, plus per-row Generate QR, approve/reject,
  edit, and delete actions. Success/error feedback appears on the list.
- Settings groups Branding, Admins, and Audit Logs (legacy Supabase Database
  panel removed). Brand Colors stack 1/2/4 across phone/tablet/desktop with
  non-overflowing inputs.
- Admin sidebar groups Branding, Admins, Database, and Audit Logs under one
  expandable **Settings** menu (desktop icon rail, mobile drawer, and direct
  URLs like `#/logs` all keep working). Analytics keeps KPIs and top-outlet
  charts only.
- Branding (Settings → Branding) edits the platform title and site favicon
  (upload or URL) — both apply live across the portal and browser tab.
- Shop dashboard opens clean (stats + charts); the scanner + discount form appear
  only after clicking **Scan Card**. Dashboard charts: top-5 purchasing-customers
  pie (+Others) and a Daily/Weekly/Monthly/Annual sales-trend line.
- Admin (Branding) and shop (Account) settings, all tables, and all modals are
  responsive from phones to desktops (scrollable tables, collapsing grids,
  viewport-capped dialogs).

## Dark theme

Every screen supports a full dark theme (slate-950/900 surfaces, tinted
emerald/amber/red status boxes, adapted text/borders/inputs/hover states —
accent buttons, scanner viewfinders, QR codes, and charts keep their contrast).
Toggle with the sun/moon button in any nav bar or dashboard header; the choice
persists in the browser (system preference is the default).
