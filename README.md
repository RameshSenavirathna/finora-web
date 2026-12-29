# FINORA — Personal Financial Management Ecosystem for Sri Lanka

FINORA is a local-first, production-structured personal finance web application designed for Sri Lankan users (**LKR / Rs.** default, multi-currency ready).

This build delivers a **complete, working foundation (Phases 1 & 2 + Phase 3 SMS paste starter)** with **zero npm dependencies** using Node.js built-in modules (`node:http`, `node:sqlite`, `node:crypto`, `node:test`).

## Why This Stack?
- **Fast, portable, zero-dependency**: Runs immediately on Node.js 22.5+ (tested on Node 26.15) with `node server.js` — no blocked PowerShell npm scripts or `node_modules` overhead.
- **Modular upgrade path**: Domain logic (`src/money.js`, `src/finance.js`, `src/smsParser.js`) is cleanly separated from HTTP/UI so migrating to PostgreSQL/Supabase, React/Next.js, or React Native later is straightforward.
- **Strict integer-cent accounting**: Every monetary value is stored and summed as integer cents (`amount_cents`), and currency rates use integer `rate_micros` with `BigInt` rounding — never floating point.

## Project Structure
```text
finora/
├── package.json         # start & test scripts (0 external packages)
├── server.js            # HTTP entry point
├── src/
│   ├── config.js        # Currencies, Sri Lankan banks, default categories & merchant keywords
│   ├── money.js         # Strict integer-cents parsing, BigInt FX conversion, LKR formatting
│   ├── db.js            # SQLite schema (WAL, foreign keys, indexes, user seeding, audit logs)
│   ├── auth.js          # scrypt password hashing, SHA-256 opaque sessions, HttpOnly cookies, rate limiter
│   ├── finance.js       # Balances, net worth, cash flow, budgets, goals, data-driven insights
│   ├── smsParser.js     # Configurable Sri Lankan bank SMS parser, OTP blocker, duplicate check
│   └── server.js        # REST API, security headers, static file server, CSV/JSON exports
├── public/
│   ├── index.html       # Single-page responsive app (desktop sidebar + mobile bottom nav)
│   ├── styles.css       # Dark-by-default navy/soft-white/lavender theme + readable light mode
│   └── app.js           # Client SPA (edit transactions, splits, charts, SMS modal, privacy mode)
└── tests/
    └── finora.test.js   # Automated unit + end-to-end API tests (node:test)
```

## Database Schema (SQLite — `data/finora.db`)
- `schema_migrations`: tracks applied schema version.
- `users`: email, `scrypt` password hash, display name, currency (`LKR`), timezone (`Asia/Colombo`), monthly income (`*_cents`), salary day, theme (`dark`/`light`), privacy mode, onboarding state.
- `sessions`: SHA-256 hashed opaque session tokens with expiry.
- `accounts`: bank/cash/fixed deposit/FX/digital wallet/credit card/loan accounts with masked ID and opening balance (`*_cents`).
- `categories`: income & expense categories (seeded per user with Sri Lankan defaults).
- `merchant_rules`: learned merchant → category mappings (updated when you opt to remember a category).
- `transactions`: income, expense, transfer, refund (strict `CHECK` constraints enforce `to_account_id` rules and positive integer cents).
- `transaction_splits`: split expense lines validated to sum exactly to parent `amount_cents`.
- `budgets`: weekly/monthly/annual total or category budgets.
- `financial_goals`: manual or account-linked goals (linked goals never double-count in net worth).
- `exchange_rates`: user-entered/indicative FX rates stored as integer `rate_micros`.
- `sms_ingestion_events`: sanitized SMS alerts (OTPs blocked) with confidence score and review queue status.
- `audit_logs`: security and mutation trail per user.

## Financial Calculation Rules
- **Asset balance**: `opening + income + refund + transfer_in - expense - transfer_out`
- **Liability balance (credit card / loan)**: `opening_owed + expense + transfer_out - refund - income - transfer_in`
- **Net Worth**: `Total Assets - Total Liabilities`
- **Consolidated Income**: `income` transactions only (transfers excluded)
- **Consolidated Expenses**: `max(0, expense - refund)` (transfers excluded; credit card repayments via transfer are never double-counted)
- **Net Cash Flow**: `Income - Expenses`
- **Savings Rate**: `(Net Cash Flow / Income) * 100`
- **Insights**: computed solely from actual user records — zero fabricated figures.

## Key API Endpoints
- Auth: `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET/PATCH/DELETE /api/me`
- Dashboard: `GET /api/dashboard?period=this_month|today|yesterday|last7|last30|last_month|last3m|last6m|this_year|last_year|custom&start=...&end=...`
- Accounts: `GET /api/accounts`, `POST /api/accounts`, `PUT/PATCH/DELETE /api/accounts/:id` (archives if transactions exist)
- Categories: `GET /api/categories`, `POST /api/categories`
- Transactions: `GET /api/transactions`, `POST /api/transactions`, `GET/PUT/PATCH/DELETE /api/transactions/:id`, `POST /api/transactions/:id/duplicate`, `GET /api/transactions/export.csv`
- Budgets & Goals: `GET/POST /api/budgets`, `PUT/PATCH/DELETE /api/budgets/:id`, `GET/POST /api/goals`, `PUT/PATCH/DELETE /api/goals/:id`
- FX Rates: `GET/POST /api/exchange-rates`
- SMS Review Queue: `GET /api/sms`, `POST /api/sms/parse`, `POST /api/sms/:id/import`, `POST /api/sms/:id/ignore`
- Security & Backup: `GET /api/audit-logs`, `GET /api/export.json`

## Security & Privacy Notes (Sri Lanka PDPA-Aware)
- Every query is strictly scoped to the authenticated `user_id`; cross-user IDs return `404`.
- `scrypt` password hashing with random 16-byte salt and `timingSafeEqual`.
- Opaque session tokens stored only as SHA-256 hashes in SQLite; `HttpOnly; SameSite=Lax` cookies (`Secure` when `NODE_ENV=production`).
- Security headers: CSP, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy`.
- CSV formula-injection protection on exports.
- OTP / verification-code SMS alerts are rejected locally and never stored.
- For public internet deployment, terminate TLS (HTTPS) via a reverse proxy, add encrypted backups, and obtain legal review for Sri Lanka's Personal Data Protection Act (PDPA).

## Features Requiring External Services / Later Phases
Not faked or stubbed with fake buttons in this build:
1. **Google Sign-In / Email verification / Password reset**: requires OAuth credentials & SMTP/email provider.
2. **Automatic mobile SMS reading**: requires Android SMS permissions (Play policy review) or iOS Shortcuts ingestion.
3. **CSV bank statement import & OCR receipt scanning**: planned for Phase 3 (requires OCR/vision API).
4. **Investments (FDs, Gold, CSE stocks, Unit Trusts)**: planned for Phase 4 (CSE/gold/live FX prices require authorized market data APIs).
5. **Subscriptions, Debt amortization & AI Financial Assistant**: planned for Phase 5 (AI assistant requires an LLM API key).

## Quick Start & Tests
```powershell
cd "c:\Users\Ramesh Senavirathna\Desktop\Projects\finora"
node --test tests/finora.test.js
node server.js
```
Then open `http://127.0.0.1:3000` in your browser.
- **Test Edit Transactions**: Create a transaction, click **Edit** on its row, modify values (or try invalid values like `0` or `-10`), click **Save changes**, or click **Cancel** to keep it unchanged.
- **Test Theme Toggle**: App starts in **Dark** mode (navy background, soft white text, lavender accent). Click the sun/moon icon in the top bar and reload the page — your choice is remembered.
- **Test Mobile Layout**: In browser DevTools, switch to a phone viewport (e.g. 390×844) to verify bottom navigation, readable inputs, and responsive cards.
