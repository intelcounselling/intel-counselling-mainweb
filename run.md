# How to Run the Project (Monorepo Workspace)

This project has been reorganized into a monorepo containing a React + Vite frontend (`frontend/` workspace) and an Express backend API server (`backend/` workspace).

## Prerequisites
Ensure you have [Node.js](https://nodejs.org/) installed.

---

## 1. Setup Environment Variables
Create a file named `.env.local` in the **root** directory and define the following variables:

```env
# Gemini API Key (Required for the AI features in the frontend)
GEMINI_API_KEY=your_gemini_api_key_here

# Razorpay (Required for payment processing) - Dashboard > Account & Settings > API Keys
RAZORPAY_KEY_ID=rzp_live_or_test_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret
# Dashboard > Webhooks: URL https://<backend>/api/razorpay-webhook, events payment.authorized,
# payment.captured and order.paid, and this same secret
RAZORPAY_WEBHOOK_SECRET=your_webhook_secret

# Brevo API Key (Required for email communications)
BREVO_API_KEY=your_brevo_api_key_here

# Encryption Key (Required for encrypting assessment answers in the database)
# Generate a strong random key: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
ENCRYPTION_KEY=your_64_char_hex_encryption_key_here

# Google Calendar Integration (Optional/Required for Google Meet integrations)
GOOGLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
GOOGLE_CLIENT_EMAIL=your-service-account@project.iam.gserviceaccount.com
GOOGLE_CALENDAR_ID=your-google-calendar-id
```

---

## 2. Install Dependencies
Run the following command in the **root** directory. Since npm workspaces are configured, this will automatically install all dependencies for the root, frontend, and backend packages:
```bash
npm install
```

---

## 3. Run the Applications

You can run both the frontend and backend servers together concurrently, or run them in separate terminal tabs.

### Option A: Run Frontend & Backend Concurrently (Recommended)
To start both the frontend Vite development server and the backend Express API server at the same time, run:
```bash
npm run dev
```

- **Frontend Server:** Runs on [http://localhost:3000/](http://localhost:3000/)
- **Backend API Server:** Runs on [http://localhost:3001/](http://localhost:3001/)

### Option B: Run Frontend & Backend Separately
If you want to run or debug them in separate terminal tabs:

**Start the Frontend only:**
```bash
npm run dev:frontend
```

**Start the Backend only:**
```bash
npm run dev:backend
```

---

## 4. Verification

- **Frontend:** Open [http://localhost:3000/](http://localhost:3000/) in your browser. You should see the application load correctly.
- **Backend:** The backend console should output:
  `Unified Backend API Server running on port 3001`
  `Connected to SQLite database at .../backend/database.sqlite`

---

## 5. Render Deployment (Backend)

The backend is deployed as a Render Web Service at `https://intel-counselling.onrender.com`
(the Vercel frontend proxies `/api/*` to it via `frontend/vercel.json`).

### Service settings (Root Directory = `backend`)

| Setting | Value |
| --- | --- |
| Root Directory | `backend` |
| Build Command | `npm install && npm run build` (runs `prisma generate`) |
| Start Command | `npm start` (runs `node server.js`) |
| Health Check Path | `/api/health` |

> **Note:** Dependency installs resolve through the **root workspace
> lockfile** (`package-lock.json` at the repo root), which covers the
> `frontend` and `backend` workspaces. When you add/update backend
> dependencies, run `npm install` at the repo root and commit the updated
> root lockfile. The old standalone `backend/package-lock.json` was removed
> because it drifted out of sync and would break `npm ci`. Build command:
> `npm install && npm run build` (runs `prisma generate`).
> `engines.node` is pinned to `>=20` in `backend/package.json` so Render uses an
> LTS version the dependency set (Prisma 5) supports.

### Required environment variables (Render → Environment)

```env
DATABASE_URL=postgres://...          # Postgres for the Mindbridge portal (Prisma)
DIRECT_URL=postgres://...            # Usually same as DATABASE_URL
ENCRYPTION_KEY=<64-char-hex>         # Main-site assessment encryption (hard-fails endpoints if missing in prod)
AUTH_TOKEN_SECRET=<random>           # Main-site session signing
JWT_ACCESS_SECRET=<random>           # Mindbridge portal access tokens
JWT_REFRESH_SECRET=<random>          # Mindbridge portal refresh tokens
FIREBASE_SERVICE_ACCOUNT={"type":"service_account",...}   # Optional — falls back to local JWT
RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET / RAZORPAY_WEBHOOK_SECRET / BREVO_API_KEY   # Payments + email
ALLOWED_ORIGINS=https://<vercel-frontend-domain>            # CORS in production
DEMO_MODE=true|false                        # Optional — every price becomes ₹0.1 when true (see below)
GOOGLE_CLIENT_ID=<id>.apps.googleusercontent.com   # "Sign in with Google" (must match the frontend's)
GOOGLE_CLIENT_EMAIL / GOOGLE_PRIVATE_KEY / GOOGLE_CALENDAR_ID   # Meet links for online bookings
```

### Frontend (Vercel → Environment)

```env
VITE_GOOGLE_CLIENT_ID=<id>.apps.googleusercontent.com   # Same OAuth client ID; button is hidden when unset
```

Create the client in Google Cloud Console → APIs & Services → Credentials →
OAuth client ID (type **Web application**) and add the site's origins
(e.g. `https://<your-domain>` and `http://localhost:3000`) under
**Authorized JavaScript origins**. No client secret is needed.

### Demo mode (₹1 prices)

Set `DEMO_MODE=true` on the backend (Render → Environment, or root `.env.local`
locally) and **restart/redeploy** — every service price becomes ₹1:

- `create-payment-order` charges ₹1 for every service (the amount is
  derived server-side in `backend/src/pricing.js`; the client never sends one).
- `GET /api/config` returns `{ demoMode: true, prices: { ...all 1 } }` and the
  frontend (`CareerPaymentGate`, `BookingModal`, `CareerGuidancePage`) displays
  ₹1 with a small "Demo" badge.
- Set `DEMO_MODE=false` (or remove it) and restart — normal prices return.
  No code changes are required to toggle it in either direction.

### Diagnosing a failed deploy

1. Render Dashboard → service → **Events** tab shows the failed build/deploy reason.
2. **Logs** tab shows runtime output.
3. A very common silent failure: the deploy "succeeds" but the service keeps
   running the previous build (Render restarts the old instance if the new
   one fails its health check). Verify what commit is live: the latest
   commit adds `GET /api/db-status` —
   if `https://intel-counselling.onrender.com/api/db-status` returns 404, the
   running instance is **stale** and the newest deploy did not go live.
4. Remember: free-tier instances spin down after 15 min idle; the first request
   after idle can take ~30–60 s (this is a cold start, not a failure).
5. **Build fails at `prisma db push` with `FATAL: (ENOTFOUND) tenant/user
   postgres.<ref> not found`** — this is a Supabase (Supavisor) pooler
   rejection meaning the project ref `<ref>` in `DATABASE_URL`/`DIRECT_URL`
   has no active project behind it. The host resolving and accepting TCP is
   normal; the pooler itself rejects the unknown tenant. Causes, in order of
   likelihood:
   - The Supabase project is **paused** (free tier auto-pauses after ~1 week
     of inactivity) → restore it in the Supabase dashboard and redeploy.
   - The project was **deleted** or the ref in the connection string is
     stale/typo'd → copy a fresh connection string from Supabase → Project
     Settings → Database → Connection pooling.
   - Wrong pooler region prefix in the hostname (`aws-0` vs `aws-1`, region)
     → use the exact hostname Supabase shows for this project.
   Also: `DIRECT_URL` (used for migrations/db push) should ideally be the
   **direct** connection (`db.<ref>.supabase.co:5432`), not the pooled one.

### Storage: main site now uses Supabase Postgres

The main-site tables (`users`, `assessment_results`, `orders` — career-test
accounts, saved answers, payment orders) live in **Supabase Postgres** via
`DATABASE_URL`. `backend/src/db.js` is dual-driver:

- `DATABASE_URL` set (Render) → PostgreSQL, persistent across redeploys.
- No `DATABASE_URL` (local dev / CI) → file-based SQLite (`SQLITE_PATH`
  override), so `npm run dev` and `npm test --workspace=backend` work offline.

The `prisma db push && npm run db:seed:tests` steps in the Render build only
manage the **Mindbridge portal** tables; the test seed is idempotent
(update-or-create per category) and never deletes user data.

Note: `backend/scripts/orders-report.js` still reads the legacy local SQLite
file — for production orders use the Supabase SQL editor instead.

### Known limitation (historical): SQLite on Render

Before this migration the main site stored everything in `backend/database.sqlite`
on Render's **ephemeral disk** — all user/assessment/order data was wiped on
every redeploy and restart. That was the root cause of "forgot password OTP
doesn't send" (accounts no longer existed, so the anti-enumeration generic
success returned without emailing) and of the "database is reseeded" reports.
`/api/db-status` → `userCount` remains useful as a health check.

---

## Intell Student Assessments (main website)

Sold next to Career Guidance on the tests page (`/intell-assessment`). One payment, linked to the
signed-in account, unlocks **Module A** (5 Intell assessments) and **Module B** (those + PHQ-9 and
GAD-7, combined into an integrated profile). Results, the profile and the PDF are on that page and on
My Results. When the client books a session and ticks "share my Intell report", the full PDF is
attached to the booking email. A result that on its own needs clinical review (PHQ-9 or GAD-7 of 15+,
or the PHQ-9 self-harm item) emails `ADMIN_EMAIL`.

```env
INTELL_PRICE_A=250   # INR, Module A (the five Intel tests)
INTELL_PRICE_B=300   # INR, Module B (all seven + integrated profile; Module A owners pay the difference)
FAMILY_PRICE=500     # INR, Mindbridge parent + student package (parent pays in the portal; unlocks
                     #      Parent Perspective + Comparison Report for the whole family)
# Remove any old INTELL_PRICE variable, it is no longer read.
DEMO_MODE=true      # optional: every payment becomes INR 1 (all products)
```

Database: `orders.user_id` is added automatically on startup (db.js). The Prisma schema also declares
`users.profile`, `users.profile_iv` and the `bookings` table, so `prisma db push` no longer tries to
drop them.

---

## Admin site (admin.intelcounselling.in)

Screens live in the separate private repository `intel-counselling-admin`; the API is here
(`/api/admin/*`, super admin only). To launch:

1. Deploy this backend first. On start it adds the new columns and the `settings` table; the
   Render build's `prisma db push` does the same.
2. Deploy the public frontend (the booking form now reads open slots from the server).
3. Create a Vercel project from `intel-counselling-admin` (framework: Vite) and add the `admin`
   DNS record it asks for.
4. Sign-in is Google only, for `intelcounselling@gmail.com` (override: `ADMIN_LOGIN_EMAIL`). Set
   `GOOGLE_CLIENT_ID` on Render and the same value as `VITE_GOOGLE_CLIENT_ID` on the admin Vercel
   project, and add `https://admin.intelcounselling.in` to that client's authorised JavaScript origins.
   Keep 2-Step Verification on for that Google account. School portal sign-ins do not open the admin API.

Booked sessions keep their intake (encrypted) for 12 months, then it is deleted automatically.

---

## Separate database for client data

With `CLIENT_DATABASE_URL` set, client accounts, assessment results, orders, consents, availability and
bookings live there; the school portal stays on `DATABASE_URL`. Unset, everything is shared as before.
School family-package payments are recorded with the client orders.

Switching over (quiet hour; the site is down meanwhile):

1. Deploy this code. Create an empty Postgres database, using the same kind of connection address as
   `DATABASE_URL`. On Supabase, turn off the new project's Data API (this app does not use it).
2. Suspend the Render service, so nothing is written mid-copy. Razorpay retries its webhooks.
3. From `backend/`, with `DATABASE_URL` (current) and `CLIENT_DATABASE_URL` (new) set in your shell:
   `node scripts/copy-client-data.js`. It copies all or nothing and prints row counts.
4. In Render add `CLIENT_DATABASE_URL`, resume the service, and check bookings in the admin site.
5. Once confirmed, delete the old client tables from the school database (back it up first). Until then
   client data is still in both. `prisma db push` recreates them empty; that is harmless.

---

## Privacy & DPDP Act compliance

What the code now does: parent/guardian consent for under-18s (website: emailed code;
school portal: the school records it), a consent log, download-my-data and delete-my-account,
a Grievance Officer page, a daily retention job, a one-year access log in the school portal,
two-step sign-in (password + emailed code) for the super admin, who can also sign in with a Google-verified account, and encryption of school-portal answers and session notes.

Before deploying:

1. `npm run db:push --workspace backend` — adds `AuditLog`, `User.guardianConsentAt/guardianConsentBy`,
   `users.inactivity_warned_at` and the `consents` table. Additive only; nothing is dropped.
2. **Record parent consent for existing school students** (school page → "Parent / guardian consent"),
   otherwise they cannot save tests. Only do this where the school really holds signed forms.
3. Set the environment variables below.

```env
ADMIN_EMAIL=intelcounselling@gmail.com   # clinic inbox for alerts, deletion requests
ADMIN_MFA=on                             # super admin signs in with password + emailed code (off only for local dev)
ENCRYPTION_KEY=...                       # already required; now also encrypts school-portal answers/notes
RETENTION_ENABLED=false                  # the daily retention job only logs until this is "true"
# RETENTION_ANON_DAYS=30  RETENTION_INACTIVE_DAYS=1095  RETENTION_WARNING_DAYS=30  RETENTION_SESSION_DAYS=1095
```

Not code (do these with a lawyer): data-processing agreements with Brevo, Razorpay, Google, Firebase
and the hosts; a written breach-response plan; counsellor training on confidentiality limits and
POCSO reporting; final review of the Privacy Policy and the DRAFT Refund policy.
