# Deployment & Migration Guide (OZONE ERP)

This project is a Next.js frontend + Supabase/Postgres backend. Company data lives in Supabase tables/RPCs (per-company `*_products`, `*_customers`, `*_master_ledger` plus `sys_*`).

## 1) Prepare a new Supabase project
1. Create a Supabase project.
2. In SQL Editor run migrations from `supabase/erp/` in order (or at minimum the full schema set used by this project).
3. Ensure the latest migration is applied: `supabase/erp/21_rates_and_migration_export.sql`.
4. Confirm RPCs exist: `login`, `create_company`, `generate_business_demo`, `export_company_migration_sql`, etc.

## 2) Restore a full migration dump (from Admin "Export Migration Package")
1. Sign in as SUPER_ADMIN.
2. Admin -> **Export Migration Package**.
3. Unzip the package.
4. In the new Supabase project SQL Editor, run `database/full-migration.sql`.
5. Verify tables/data:
   - `sys_companies`, `sys_users`, `sys_sessions`, `sys_counters`
   - `<company>_products`, `<company>_customers`, `<company>_master_ledger`

Notes:
- The dump includes schema objects (tables, constraints/indexes where present, functions, triggers, RLS policies, grants) and row data.
- Password hashes and session rows are included as stored; rotate credentials after migration if needed.

## 3) Configure environment variables
Create `.env.local` (or hosting env vars) from `.env.example`:

- `NEXT_PUBLIC_SUPABASE_URL` = your Supabase project URL
- `NEXT_PUBLIC_SUPABASE_ANON_KEY` = your Supabase anon/public key

Do not commit real `.env.local` values.

## 4) Deploy frontend

### Vercel
1. Import the repo/project.
2. Framework: Next.js.
3. Set env vars (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`).
4. Build command: `npm run build` (default). Install: `npm install`.
5. Deploy.

### Hostinger VPS / Node host
1. Install Node.js 20+.
2. Upload source (or clone repo) and configure `.env.local`.
3. Install and build:
   ```bash
   npm install
   npm run build
   ```
4. Start:
   ```bash
   npm run start
   ```
5. Put behind Nginx/Apache reverse proxy (HTTPS recommended).

### Hostinger shared/static hosting (only if using static export)
This app normally runs as a Next.js server build. Use static export only if your deployment is intentionally static:
1. `npm run build:static` (uses `OZONE_EXPORT=1` / export pipeline)
2. Upload the generated static output per your hosting setup.
3. Ensure Supabase URL/key are baked at build time.

## 5) Post-migration checks
- Login as SUPER_ADMIN and company admin.
- Open FG Stock: carton/piece/bag rates should be populated.
- Create a manual Sales Order from demo stock: rate and line totals auto-calculate.
- Run a demo generation on a test company (optional).
- Confirm Sales Tax Invoices still load (no edits were made to invoice flows).

## 6) Regenerating the in-app source bundle
The Admin "Export Migration Package" button includes `public/migration-source.json`.
After code changes, refresh it:
```bash
npm run build:migration-source
```
Commit the updated `public/migration-source.json` for Vercel/static deployments.
