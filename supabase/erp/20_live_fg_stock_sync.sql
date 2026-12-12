-- ============================================================================
-- 20_live_fg_stock_sync.sql
-- OZONE ERP · Live GDN → FG Stock → Sales Orders reconciliation
-- ============================================================================
-- Run this file once in the Supabase SQL Editor (safe to re-run).
--
-- Guarantees, for every existing and future company:
--   • A posted / edited / deleted GDN_GATE_PASS immediately updates
--     <company_code>_products.current_stock_ctns.
--   • current_stock_ctns is always recalculated as
--         opening_stock_ctns + production_inward_ctns − issued/dispatched
--     where issued/dispatched is summed from all posted GDN line items.
--   • The same fg_issued_ctns() aggregate used by the Sales Orders screen is
--     SECURITY DEFINER, so Customer / Distributor logins see the company-wide
--     Closing Balance even though ledger RLS only exposes their own vouchers.
--   • Company isolation is preserved because each company owns its own
--     _products / _master_ledger tables.
-- ============================================================================

begin;

-- Re-create the authoritative Issued/Dispatched aggregate (from 19).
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

-- Re-create the Closing formula trigger (from 19).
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

-- Re-create the atomic GDN stock delta helper and ledger trigger (from 18).
create or replace function public.apply_ledger_stock(
  p_products_table text,
  p_items jsonb,
  p_sign numeric
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item jsonb;
  v_product_id uuid;
  v_cartons numeric;
  v_pcs_per_carton numeric;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    return;
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    begin
      v_product_id := nullif(v_item ->> 'product_id', '')::uuid;
    exception when others then
      v_product_id := null;
    end;
    if v_product_id is null then
      continue;
    end if;

    begin
      v_cartons := coalesce((v_item ->> 'delivered_ctns')::numeric, 0);
    exception when others then
      v_cartons := 0;
    end;
    if v_cartons = 0 then
      continue;
    end if;

    v_pcs_per_carton := null;
    execute format('select pcs_per_carton from public.%I where id = $1 for update', p_products_table)
      into v_pcs_per_carton
      using v_product_id;

    if not found then
      continue;
    end if;

    execute format(
      'update public.%I
          set current_stock_ctns = coalesce(current_stock_ctns, 0) + $1,
              current_stock_pcs  = coalesce(current_stock_pcs, 0) + $2
        where id = $3',
      p_products_table
    ) using
      p_sign * v_cartons,
      p_sign * v_cartons * coalesce(v_pcs_per_carton, 0),
      v_product_id;
  end loop;
end;
$$;

create or replace function public.trg_master_ledger_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := regexp_replace(TG_TABLE_NAME, '_master_ledger$', '');
  v_products text := v_code || '_products';
begin
  if TG_OP in ('UPDATE', 'DELETE') and old.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, old.line_items, 1);
  end if;
  if TG_OP in ('UPDATE', 'INSERT') and new.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, new.line_items, -1);
  end if;
  return null;
end;
$$;

-- Re-attach both triggers and reconcile every company.
do $$
declare
  r record;
  v_products text;
  v_ledger text;
begin
  for r in select lower(company_code) as code from public.sys_companies loop
    v_products := r.code || '_products';
    v_ledger := r.code || '_master_ledger';

    if to_regclass('public.' || v_products) is not null then
      -- Ensure Production/Inward exists and the formula trigger is attached.
      perform public.ensure_company_fg_formula(r.code);

      execute format('drop trigger if exists %I on public.%I', v_products || '_fg_formula', v_products);
      execute format(
        'create trigger %I before insert or update on public.%I for each row execute function public.trg_products_fg_formula()',
        v_products || '_fg_formula', v_products
      );

      -- Force one no-op update so the formula trigger reconciles Closing.
      execute format('update public.%I set current_stock_ctns = current_stock_ctns', v_products);
    end if;

    if to_regclass('public.' || v_ledger) is not null then
      execute format('drop trigger if exists %I on public.%I', v_ledger || '_stock', v_ledger);
      execute format(
        'create trigger %I after insert or update or delete on public.%I for each row execute function public.trg_master_ledger_stock()',
        v_ledger || '_stock', v_ledger
      );
    end if;
  end loop;
end $$;

grant execute on function public.fg_issued_ctns(text, uuid) to anon, authenticated;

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
-- ============================================================================
