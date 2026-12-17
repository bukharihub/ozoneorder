# OZONE ERP

Multi-company ERP for sales orders, GDN/gate pass, sales tax invoices, receipts, FG stock, customers, and admin controls.

## Stack
- Frontend: Next.js (App Router), React, TypeScript, Tailwind
- Backend/data: Supabase Postgres (RPC/functions + RLS), Supabase JS client
- Desktop packaging: Electron (optional)

## Local development
1. Install dependencies:
   ```bash
   npm install
   ```
2. Create `.env.local` from `.env.example` and set Supabase values.
3. Run:
   ```bash
   npm run dev
   ```

## Build
- Web build: `npm run build`
- Typecheck/lint: `npm run typecheck`

## Supabase / database
- SQL migrations live in `supabase/erp/` (run in order on a fresh project; rerunnable files are safe where noted).
- The app uses RPCs for business operations and a per-company table model (`<company>_products`, `<company>_customers`, `<company>_master_ledger`).
- For migration/export, Super Admin can download a full package from Admin (SQL dump + source + config templates).

## Migration package (Super Admin)
1. In Supabase SQL Editor run the latest migrations, including `supabase/erp/21_rates_and_migration_export.sql`.
2. Generate the source bundle:
   ```bash
   npm run build:migration-source
   ```
3. Sign in as SUPER_ADMIN and use **Export Migration Package** in Admin.
4. See `DEPLOYMENT_MIGRATION_GUIDE.md` for Hostinger/VPS/Vercel/Supabase restore steps.
