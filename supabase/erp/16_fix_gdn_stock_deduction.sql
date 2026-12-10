begin;

-- Fix the stock deduction trigger for GDN_GATE_PASS vouchers
-- Currently it ADDS stock on GDN creation, but GDN represents dispatch OUT of warehouse
-- so it should DEDUCT stock (p_sign = -1 on INSERT/UPDATE, +1 on DELETE/UPDATE old)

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
  -- On UPDATE or DELETE of existing GDN: restore stock (add back what was deducted)
  if TG_OP in ('UPDATE', 'DELETE') and old.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, old.line_items, 1);
  end if;

  -- On INSERT or UPDATE of new GDN: deduct stock for dispatched quantities
  if TG_OP in ('UPDATE', 'INSERT') and new.voucher_type = 'GDN_GATE_PASS' then
    perform public.apply_ledger_stock(v_products, new.line_items, -1);
  end if;

  return null;
end;
$$;

-- Re-create triggers for all existing company ledger tables to use the fixed function
do $$
declare
  v_ledger text;
begin
  for v_ledger in
    select tablename from pg_tables
    where schemaname = 'public'
      and tablename like '%_master_ledger'
  loop
    -- Drop existing trigger if exists
    execute format('drop trigger if exists %I on public.%I', v_ledger || '_stock', v_ledger);
    -- Create new trigger with fixed function
    execute format(
      'create trigger %I after insert or update or delete on public.%I for each row execute function public.trg_master_ledger_stock()',
      v_ledger || '_stock', v_ledger
    );
  end loop;
end;
$$;

commit;