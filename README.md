# Mutual Fund Distributor Portal

The MVP from the *Mutual Fund Distributor Website — Technical Architecture & Implementation Blueprint*: a public website, two-step investor login, a read-only portfolio dashboard, an AI assistant that can only use allowlisted read tools, and an admin health screen.

> **No provider API access is assumed.** All portfolio data comes from a deterministic **sample provider** (`lib/providers/mock.ts`). The KFintech, CAMS/MF Central, NSE and BSE adapters are placeholders that return `NOT_APPROVED` until each provider grants official API access. Don't scrape distributor portals or automate their logins.

## Run it

```bash
npm install
cp .env.example .env.local   # optional; sensible dev defaults apply
npm run dev                  # http://localhost:3000
```

```bash
npm test          # calculations, account isolation, AI tool guardrails, sync retries/idempotency
npm run typecheck
npm run build
```

### Database (PostgreSQL)

All data (users, sessions, holdings, transactions, SIPs, sync jobs, support cases, enquiries, audit trail, assistant conversations) is stored in PostgreSQL.

- **No setup needed for development.** If `DATABASE_URL` is unset, the app runs an embedded PostgreSQL ([PGlite](https://pglite.dev)) and stores it in `.data/pglite`, which is gitignored. Delete that folder to start fresh.
- **Your own PostgreSQL** (local, or hosted such as Neon, Supabase or RDS): create a database and user, then set `DATABASE_URL` in `.env.local`:

  ```sql
  -- in psql as a superuser
  CREATE USER mfp_app WITH PASSWORD 'choose-a-strong-password';
  CREATE DATABASE mfp OWNER mfp_app;
  ```

  ```bash
  DATABASE_URL=postgresql://mfp_app:<password>@localhost:5432/mfp
  # hosted databases usually need: DATABASE_SSL=true
  ```

- **Migrations** live in `lib/db/migrations.ts` and run automatically on first connection. Applied migrations are recorded in `schema_migrations`. To change the schema, append a new migration; never edit an applied one.
- **Demo data** is seeded only into an empty database, and never in production unless `SEED_DEMO_DATA=true`. Set `SEED_DEMO_DATA=false` to skip it.
- The admin screen shows which database is in use.

### Demo logins (development only)

| Role | Email | Password |
| --- | --- | --- |
| Investor | `priya@example.test` | `Investor@123` |
| Investor | `rahul@example.test` | `Investor@123` |
| Admin | `admin@example.test` | `Admin@123` |

After the password step you need a 6-digit code. In development it's shown on the login screen and printed in the server console. In production it isn't returned. Wire `issueOtp` in `lib/auth/session.ts` to an SMS/email provider.

### Investor sign-up

New investors register at `/signup` with their name, email, mobile and password, and accept the terms and data-use consent.

1. The account is saved as `pending_verification`, with a scrypt-hashed password and consent records.
2. A 6-digit code is issued. The account becomes `active` only after the code is entered, which proves the email is theirs. Until then, password login is refused.
3. A new investor has no linked folios, so the portal shows a "link your investments" screen. That screen opens a pre-filled **Link my mutual fund folios** support request.

Other rules:
- Signing up again with an unverified email updates that pending account instead of creating a duplicate.
- A verified email can't be registered twice, in any letter case.
- Sign-ups are rate-limited to 5 per hour per IP address.

Code: `lib/auth/signup.ts` (validation), `startSignup` in `lib/auth/session.ts`, `app/api/auth/signup`, `app/(public)/signup`, and migration `002_investor_signup`.

### Linking folios (admin)

**Admin → Investors** (`/admin/investors`) lists every investor login, with investors waiting for a link at the top. To link one:

1. Confirm who they are outside the portal: PAN and folio details, by phone or email.
2. Choose the provider and enter the investor's reference.
3. The app checks that reference with the provider. It refuses references the provider doesn't know, references already linked to another login, providers awaiting approval, and investors whose email isn't verified.
4. It then links the record, syncs the portfolio straight away, and closes the investor's open linking requests.

**Unlink** removes portal access but keeps the synced data for audit. Linking the same record to the same investor again restores it. Every attempt, allowed or refused, is written to the audit trail.

The home page's "Awaiting folio link" count links to this screen. In development, the sample provider offers `MOCK-INV-3003` as an unlinked test record.

Code: `lib/services/linking.ts`, `app/api/admin/accounts`, `app/admin/investors`.

### AI assistant

- Set `ANTHROPIC_API_KEY` in `.env.local` to use Claude (`claude-opus-5-5` by default, override with `AI_MODEL`). The server runs the tool-calling loop, with server-side refusal fallback enabled.
- With no key set, a rule-based **offline assistant** answers through the same tools and permission checks.

## What's where

| Blueprint section | Implementation |
| --- | --- |
| Public website (§1) | `app/(public)/*`: home, services, how it works, about, FAQs, contact (enquiry form), disclosures, privacy/consent |
| Auth (§4, §7) | `lib/auth/*`: scrypt passwords, OTP step, HMAC-signed HttpOnly/SameSite cookie, 30-min idle expiry, revocation on logout, rate limits |
| Account ownership (§2, §7) | `lib/services/portfolio.ts`: every query starts from the session user's verified accounts plus consent. No endpoint or tool accepts an account/investor id |
| Data model (§5) | `lib/db/migrations.ts` (PostgreSQL schema), `lib/db/client.ts` (pg pool or embedded PGlite), `lib/db/repo.ts` (all SQL, parameterised), `lib/db/types.ts` |
| Calculation rules (§5) | `lib/services/calculations.ts`: provider value or units × NAV, net invested, gain/loss, XIRR (bisection) |
| Provider adapters (§8) | `lib/providers/*`: `MutualFundProvider` interface, internal error codes, registry |
| Sync worker (§4, §8) | `lib/sync/worker.ts`: bounded exponential backoff with jitter (transient errors only), idempotent upserts keyed on provider refs, folio masking, stale-while-revalidate |
| Freshness (§2) | Every portal screen shows `fresh` / `stale` / `unavailable` with the as-of time and source |
| AI tools (§6) | `lib/ai/tools.ts`: six strict, read-only tools. Support requests are drafts that the investor must confirm in the UI |
| AI orchestration (§6) | `lib/ai/orchestrator.ts`: server-held conversation (the browser can't forge history), tool results validated and minimised, safe failure messages |
| Internal API (§8) | `app/api/*`: `/me`, `/portfolio/summary`, `/portfolio/holdings`, `/transactions`, `/sips`, `/support-cases`, `/sync-status`, `/chat` |
| Admin (§9 MVP) | `/admin`: provider status, per-account sync health, sync jobs, simulated outages, support cases, enquiries, audit trail |
| Audit (§7) | `lib/audit.ts`: action/outcome/request id only; no tokens, PAN or message content |

## Before going live

1. **Database**: point `DATABASE_URL` at a managed PostgreSQL with backups and TLS (`DATABASE_SSL=true`), and set `SEED_DEMO_DATA=false`. Rate limiting is still in memory per process, so move it to Redis or similar before running more than one instance.
2. **Worker**: run `syncAll()` from a separate scheduled process or queue consumer instead of on page reads.
3. **Provider**: implement one approved adapter (start with the consolidated-data path from provider discovery) against official UAT, then reconcile figures against provider statements.
4. **OTP delivery and account linking**: real SMS/email OTP, and a verified folio-to-login linking flow with recorded consent.
5. **Secrets**: set `SESSION_SECRET`, keep provider credentials in a secret manager, and use separate dev/UAT/prod environments.
6. **Content**: replace the placeholder ARN, contact details and legal text, and have disclosures/privacy reviewed by a qualified Indian compliance professional.
7. **AI privacy**: confirm the AI provider's retention and region terms before sending real investor data.
8. Work through the blueprint's launch checklist (§12). Keep transactions disabled until they are separately approved and tested.
