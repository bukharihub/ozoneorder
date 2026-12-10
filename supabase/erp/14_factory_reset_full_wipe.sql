-- Factory Reset: complete wipe for a clean company onboarding.
--
-- Previous behaviour only deleted vouchers and reset product stock to opening
-- balances, which left demo/deleted-session Products/FG and Customers behind.
-- This migration makes the reset remove:
--   * every voucher / transaction row in {company}_master_ledger
--   * every Product / Finished Goods row in {company}_products
--   * every Customer row in {company}_customers
--   * the generated demo booker and any dangling customer links on users
--   * all document sequence counters (sys_counters)
--
-- Templates, Export and Import are client features and remain available so a
-- new company can import Products/FG and Customers first, then build GDN,
-- Sales Orders, Invoices and Receipts. The voucher wipe temporarily disables
-- the ledger guard triggers so the function is safe to run from the Supabase /
-- InsForge SQL editor (where no app session exists). Run this after
-- 13_fix_demo_safeupdate.sql in the Supabase / InsForge SQL editor.

begin;

drop function if exists public.factory_reset_company(text);
drop function if exists public.factory_reset_company(text, text);

create or replace function public.factory_reset_company(
  p_company_code text,
  p_business_mode text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_mode text := nullif(upper(btrim(coalesce(p_business_mode, ''))), '');
  v_company public.sys_companies%rowtype;
  v_products text := lower(v_code) || '_products';
  v_customers text := lower(v_code) || '_customers';
  v_ledger text := lower(v_code) || '_master_ledger';
  v_prior_sync text := current_setting('ozone.internal_ledger_sync', true);
  v_deleted bigint := 0;
  v_deleted_products bigint := 0;
  v_deleted_customers bigint := 0;
  v_counters bigint := 0;
  v_ledger_triggers_disabled boolean := false;
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can factory reset company data';
  end if;
  if v_mode is not null and v_mode not in ('DIAPER_MANUFACTURING', 'WHOLESALE_DISTRIBUTION', 'PVT_LTD_INDUSTRIAL', 'SOLE_PROPRIETOR_TRADING') then
    raise exception 'Invalid business mode';
  end if;

  select * into v_company
    from public.sys_companies
   where upper(company_code) = v_code;
  if not found then raise exception 'Company not found'; end if;
  if to_regclass('public.' || v_ledger) is null
     or to_regclass('public.' || v_products) is null
     or to_regclass('public.' || v_customers) is null then
    raise exception 'Company tables do not exist';
  end if;

  perform set_config('ozone.internal_ledger_sync', 'on', true);

  -- 1. Wipe every transaction/voucher row (all four voucher types).
  -- Disable user triggers for the wipe: the ledger guards require an app
  -- session and would raise "Session expired" when this runs from the SQL
  -- Editor. This is a full wipe, so stock/sync side effects are unnecessary.
  execute format('alter table public.%I disable trigger user', v_ledger);
  v_ledger_triggers_disabled := true;
  execute format('delete from public.%I where id is not null', v_ledger);
  get diagnostics v_deleted = row_count;
  execute format('alter table public.%I enable trigger user', v_ledger);
  v_ledger_triggers_disabled := false;

  -- 2. Wipe master data so reports start from zero.
  execute format('delete from public.%I where id is not null', v_customers);
  get diagnostics v_deleted_customers = row_count;

  execute format('delete from public.%I where id is not null', v_products);
  get diagnostics v_deleted_products = row_count;

  -- 3. Remove the generated demo booker and clear now-dangling customer links.
  delete from public.sys_users
   where upper(company_code) = v_code
     and lower(username) = 'demo_booker';

  update public.sys_users
     set linked_customer_id = null,
         linked_customer_ids = '[]'::jsonb
   where upper(company_code) = v_code;

  -- 4. Reset document sequences.
  update public.sys_counters
     set last_number = 0
   where upper(company_code) = v_code;
  get diagnostics v_counters = row_count;

  if v_mode is not null then
    update public.sys_companies set business_mode = v_mode where id = v_company.id;
  end if;

  perform set_config('ozone.internal_ledger_sync', coalesce(v_prior_sync, ''), true);

  return jsonb_build_object(
    'company_code', v_code,
    'deleted_ledger_rows', v_deleted,
    'deleted_products', v_deleted_products,
    'deleted_customers', v_deleted_customers,
    'reset_counters', v_counters,
    'business_mode', coalesce(v_mode, v_company.business_mode),
    'status', 'ok'
  );
exception
  when others then
    if v_ledger_triggers_disabled and to_regclass('public.' || v_ledger) is not null then
      execute format('alter table public.%I enable trigger user', v_ledger);
    end if;
    perform set_config('ozone.internal_ledger_sync', coalesce(v_prior_sync, ''), true);
    raise;
end;
$$;

grant execute on all functions in schema public to anon, authenticated;

commit;
