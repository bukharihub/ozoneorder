-- ============================================================================
-- 19_fg_stock_opening_inward_formula.sql
-- OZONE ERP · Product / FG Stock: Opening + Production/Inward − Issued formula
-- ============================================================================
-- Run this file once in the Supabase SQL Editor (safe to re-run).
--
-- What it guarantees
--   • <company_code>_products.production_inward_ctns stores Production / Inward
--     independently from opening_stock_ctns. Editing one never rewrites the other.
--   • current_stock_ctns (the Closing Balance) is recalculated as
--         opening_stock_ctns + production_inward_ctns − issued/dispatched
--     where issued/dispatched is summed from every posted GDN_GATE_PASS line item.
--   • A BEFORE INSERT/UPDATE trigger on each products table keeps Closing and its
--     piece equivalent correct even for SQL-editor edits, imports and demo seeds.
--   • Future companies created through create_company_tables() receive the column
--     and trigger automatically.
--   • Backfill is non-destructive: on first run it derives Production/Inward so
--     every existing Closing Balance stays exactly the same.
--
-- Existing companies are backfilled at the end of the file.
-- ============================================================================

begin;

-- ----------------------------------------------------------------------------
-- Issued / Dispatched cartons for one product, summed from posted GDNs.
-- ----------------------------------------------------------------------------
create or replace function public.fg_issued_ctns(p_products_table text, p_product_id uuid)
returns numeric
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ledger text := regexp_replace(p_products_table, '_products$', '') || '_master_ledger';
  v_total numeric := 0;
begin
  if p_product_id is null or to_regclass('public.' || v_ledger) is null then
    return 0;
  end if;

  execute format($sql$
    select coalesce(sum(coalesce(nullif(item ->> 'delivered_ctns', '')::numeric, 0)), 0)
      from public.%I l
      cross join lateral jsonb_array_elements(
        case when jsonb_typeof(l.line_items) = 'array' then l.line_items else '[]'::jsonb end
      ) as item
     where l.voucher_type = 'GDN_GATE_PASS'
       and item ->> 'product_id' = $1
  $sql$, v_ledger)
  into v_total
  using p_product_id::text;

  return coalesce(v_total, 0);
end;
$$;

-- ----------------------------------------------------------------------------
-- Closing = Opening + Production/Inward − Issued/Dispatched.
-- Fires on every product write, so no code path can leave a stale Closing.
-- ----------------------------------------------------------------------------
create or replace function public.trg_products_fg_formula()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pcs numeric := coalesce(new.pcs_per_carton, 0);
  v_closing numeric;
begin
  if v_pcs = 0 then
    v_pcs := coalesce(new.diapers_per_bag, 0) * coalesce(new.bags_per_carton, 0);
  end if;

  v_closing := round(
    coalesce(new.opening_stock_ctns, 0)
    + coalesce(new.production_inward_ctns, 0)
    - public.fg_issued_ctns(TG_TABLE_NAME, new.id),
    3
  );

  new.current_stock_ctns := v_closing;
  new.current_stock_pcs := round(v_closing * v_pcs, 3);
  return new;
end;
$$;

-- The formula trigger now owns stock initialisation, so the legacy "set closing
-- to opening" AFTER INSERT trigger must become a no-op (otherwise it would
-- overwrite a valid Closing when Opening + Inward − Issued happens to be 0).
create or replace function public.trg_products_stock_init()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  return null;
end;
$$;

-- ----------------------------------------------------------------------------
-- Add the column, backfill Production/Inward and attach the formula trigger
-- for one company. Idempotent: the backfill only runs when the column is new.
-- ----------------------------------------------------------------------------
create or replace function public.ensure_company_fg_formula(p_company_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_products text := lower(btrim(p_company_code)) || '_products';
  v_had_column boolean := false;
begin
  if v_code = '' or to_regclass('public.' || v_products) is null then
    return;
  end if;

  select exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = v_products
       and column_name = 'production_inward_ctns'
  ) into v_had_column;

  if not v_had_column then
    execute format(
      'alter table public.%I add column production_inward_ctns numeric(14,3) not null default 0',
      v_products
    );

    -- Preserve every existing Closing Balance: derive the balancing inward.
    execute format($sql$
      update public.%I p
         set production_inward_ctns = round(greatest(
               coalesce(p.current_stock_ctns, 0)
               + public.fg_issued_ctns(%L, p.id)
               - coalesce(p.opening_stock_ctns, 0), 0), 3)
       where p.id is not null
    $sql$, v_products, v_products);
  end if;

  execute format('drop trigger if exists %I on public.%I', v_products || '_fg_formula', v_products);
  execute format(
    'create trigger %I before insert or update on public.%I for each row execute function public.trg_products_fg_formula()',
    v_products || '_fg_formula', v_products
  );

  -- Bring any drifted Closing Balance back in line with the strict formula.
  execute format($sql$
    update public.%I p
       set current_stock_ctns = current_stock_ctns
     where p.id is not null
       and abs(
             coalesce(p.current_stock_ctns, 0)
             - round(coalesce(p.opening_stock_ctns, 0)
                     + coalesce(p.production_inward_ctns, 0)
                     - public.fg_issued_ctns(%L, p.id), 3)
           ) > 0.0005
  $sql$, v_products, v_products);
end;
$$;

-- ----------------------------------------------------------------------------
-- Keep future companies / demos on the same schema (supersedes 17's wrapper).
-- ----------------------------------------------------------------------------
create or replace function public.create_company_tables(p_company_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := lower(btrim(p_company_code));
  v_customers text;
  v_ledger text;
begin
  perform public.create_company_tables_base(p_company_code);

  if v_code !~ '^[a-z][a-z0-9_]{0,19}$' then
    raise exception 'Company code must be 1-20 lowercase letters, numbers or underscores';
  end if;

  v_customers := v_code || '_customers';
  v_ledger := v_code || '_master_ledger';

  execute format('alter table public.%I add column if not exists bank_account_no text', v_customers);
  execute format('alter table public.%I add column if not exists bank_branch_name text', v_customers);

  execute format('alter table public.%I add column if not exists booked_by_user_id uuid', v_ledger);
  execute format('alter table public.%I add column if not exists booked_by_name text', v_ledger);
  execute format('alter table public.%I add column if not exists bank_account_no text', v_ledger);
  execute format('alter table public.%I add column if not exists bank_branch_name text', v_ledger);
  execute format('create index if not exists %I on public.%I (booked_by_user_id)', v_ledger || '_booker_idx', v_ledger);
  execute format('create index if not exists %I on public.%I (bank_account_no)', v_ledger || '_bank_account_idx', v_ledger);

  perform public.ensure_company_code_isolation(p_company_code);
  perform public.ensure_company_updated_at(p_company_code);
  perform public.ensure_company_fg_formula(p_company_code);
end;
$$;

-- ----------------------------------------------------------------------------
-- New-company CSV import: store Opening + Production/Inward separately and
-- calculate the initial Closing Balance from the formula.
-- ----------------------------------------------------------------------------
create or replace function public.import_company_data(
  p_company_code text,
  p_products jsonb,
  p_customers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := lower(btrim(p_company_code));
  v_products text := v_code || '_products';
  v_customers text := v_code || '_customers';
  v_item jsonb;
  v_count integer := 0;
begin
  if not public.is_super_admin() then
    raise exception 'Super admin access required';
  end if;

  if to_regclass('public.' || v_products) is null then
    raise exception 'Company tables do not exist';
  end if;

  if p_products is not null and jsonb_typeof(p_products) = 'array' then
    for v_item in select value from jsonb_array_elements(p_products) loop
      execute format($sql$
        insert into public.%I (
          size_category, product_type, product_name, hs_code, diapers_per_bag, bags_per_carton,
          opening_stock_ctns, production_inward_ctns, current_stock_ctns, current_stock_pcs,
          per_diaper_rate, per_carton_rate
        )
        select r.size_category, r.product_type, r.product_name, r.hs_code, r.diapers_per_bag, r.bags_per_carton,
               coalesce(r.opening_stock_ctns, 0),
               coalesce(r.production_inward_ctns, 0),
               coalesce(r.opening_stock_ctns, 0) + coalesce(r.production_inward_ctns, 0),
               (coalesce(r.opening_stock_ctns, 0) + coalesce(r.production_inward_ctns, 0))
                 * r.diapers_per_bag * r.bags_per_carton,
               r.per_diaper_rate, r.per_carton_rate
          from jsonb_populate_record(null::public.%I, $1) r
      $sql$, v_products, v_products) using v_item;
      v_count := v_count + 1;
    end loop;
  end if;

  if p_customers is not null and jsonb_typeof(p_customers) = 'array' then
    for v_item in select value from jsonb_array_elements(p_customers) loop
      execute format($sql$
        insert into public.%I (
          cnic_ntn, strn, business_name, delivery_destination, registration_status,
          income_tax_status, tax_rate_236g, opening_balance, bank_account_no, bank_branch_name
        )
        select r.cnic_ntn, r.strn, r.business_name, r.delivery_destination, r.registration_status,
               r.income_tax_status,
               coalesce(r.tax_rate_236g, case when r.income_tax_status = 'Filer' then 0.001 else 0.02 end),
               coalesce(r.opening_balance, 0),
               nullif(btrim(coalesce(r.bank_account_no, '')), ''),
               nullif(btrim(coalesce(r.bank_branch_name, '')), '')
          from jsonb_populate_record(null::public.%I, $1) r
      $sql$, v_customers, v_customers) using v_item;
      v_count := v_count + 1;
    end loop;
  end if;

  return jsonb_build_object('imported', v_count);
end;
$$;

-- ----------------------------------------------------------------------------
-- Backfill every existing company.
-- ----------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in select company_code from public.sys_companies loop
    perform public.ensure_company_fg_formula(r.company_code);
  end loop;
end $$;

grant execute on all functions in schema public to anon, authenticated;

notify pgrst, 'reload schema';

commit;

-- ============================================================================
-- Verification (optional, run after COMMIT):
--
--   select p.product_name,
--          p.opening_stock_ctns,
--          p.production_inward_ctns,
--          public.fg_issued_ctns('<company_code>_products', p.id) as issued_ctns,
--          p.current_stock_ctns
--     from public.<company_code>_products p
--    order by p.product_name;
--
--   select tgname, tgrelid::regclass
--     from pg_trigger
--    where not tgisinternal
--      and tgname ~ '_fg_formula$';
-- ============================================================================
