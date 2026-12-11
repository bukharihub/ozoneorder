begin;

-- ============================================================================
-- OZONE ERP · Atomic GDN / Gate Pass → FG Stock deduction
-- ============================================================================
-- Run this file once in the Supabase SQL Editor.
--
-- Guarantees:
--   • INSERT  GDN_GATE_PASS  → deduct line_items.delivered_ctns from products
--   • UPDATE  GDN_GATE_PASS  → restore old quantities, deduct new quantities
--   • DELETE  GDN_GATE_PASS  → restore dispatched quantities
--   • Company isolation is preserved because each company owns its own
--     <company_code>_master_ledger and <company_code>_products tables.
--   • Row locks (`for update`) make concurrent posts safe.
--   • The trigger is re-attached to every existing company ledger and future
--     companies get it from create_company_tables() in 03_functions.sql.
-- ============================================================================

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
  -- Undo the previous dispatch before applying an edit/delete.
  if TG_OP in ('UPDATE', 'DELETE') and old.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, old.line_items, 1);
  end if;

  -- Deduct the newly posted dispatched quantities.
  if TG_OP in ('UPDATE', 'INSERT') and new.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, new.line_items, -1);
  end if;

  return null;
end;
$$;

do $$
declare
  v_ledger text;
begin
  for v_ledger in
    select tablename
    from pg_tables
    where schemaname = 'public'
      and tablename ~ '_master_ledger$'
  loop
    execute format('drop trigger if exists %I on public.%I', v_ledger || '_stock', v_ledger);
    execute format(
      'create trigger %I after insert or update or delete on public.%I for each row execute function public.trg_master_ledger_stock()',
      v_ledger || '_stock', v_ledger
    );
  end loop;
end;
$$;

-- Make the new function visible to PostgREST immediately.
notify pgrst, 'reload schema';

commit;

-- ============================================================================
-- Verification (optional, run after COMMIT):
--
--   select p.product_name,
--          p.current_stock_ctns,
--          p.current_stock_pcs
--     from public.<company_code>_products p
--    order by p.product_name;
--
--   select tgname, tgrelid::regclass
--     from pg_trigger
--    where not tgisinternal
--      and tgname ~ '_master_ledger_stock$';
-- ============================================================================
