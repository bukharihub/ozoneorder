-- Fix: operator does not exist: public.voucher_type = text
-- Run this in the Supabase SQL Editor after 12_demo_generator_and_business_modes.sql.

alter type public.voucher_status add value if not exists 'PARTIAL_PAID';

begin;

drop function if exists public.factory_reset_company(text);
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
  v_ledger text := lower(v_code) || '_master_ledger';
  v_prior_sync text := current_setting('ozone.internal_ledger_sync', true);
  v_voucher_type public.voucher_type;
  v_rows bigint;
  v_deleted bigint := 0;
  v_counters bigint := 0;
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
  if to_regclass('public.' || v_ledger) is null or to_regclass('public.' || v_products) is null then
    raise exception 'Company tables do not exist';
  end if;

  perform set_config('ozone.internal_ledger_sync', 'on', true);

  for v_voucher_type in
    select unnest(array['BANK_RECEIPT', 'SALES_TAX_INVOICE', 'GDN_GATE_PASS', 'SALES_ORDER']::public.voucher_type[])
  loop
    execute format('delete from public.%I where voucher_type = $1', v_ledger) using v_voucher_type;
    get diagnostics v_rows = row_count;
    v_deleted := v_deleted + v_rows;
  end loop;

  execute format(
    'update public.%I
        set current_stock_ctns = opening_stock_ctns,
            current_stock_pcs = opening_stock_ctns * greatest(pcs_per_carton, 1)
      where id is not null',
    v_products
  );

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
    'reset_counters', v_counters,
    'business_mode', coalesce(v_mode, v_company.business_mode),
    'status', 'ok'
  );
exception
  when others then
    perform set_config('ozone.internal_ledger_sync', coalesce(v_prior_sync, ''), true);
    raise;
end;
$$;

create or replace function public.demo_voucher_row(
  p_company_code text,
  p_voucher_type text,
  p_voucher_no text,
  p_voucher_date date,
  p_customer_id uuid,
  p_registration text,
  p_line_items jsonb,
  p_totals jsonb,
  p_linked_so_no text default '',
  p_linked_gdn_no text default '',
  p_status text default 'PENDING',
  p_booked_by_id uuid default null,
  p_booked_by_name text default null,
  p_bank_amount numeric default 0,
  p_bank_reference text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_customers text := lower(btrim(p_company_code)) || '_customers';
  v_name text;
  v_cnic text;
  v_strn text;
  v_address text;
  v_filer text;
  v_bank_account text;
  v_bank_branch text;
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can build demo data';
  end if;

  execute format($sql$
    select business_name, cnic_ntn, strn, delivery_destination, income_tax_status, bank_account_no, bank_branch_name
      from public.%I
     where id = $1
  $sql$, v_customers) into v_name, v_cnic, v_strn, v_address, v_filer, v_bank_account, v_bank_branch using p_customer_id;

  return jsonb_build_object(
    'voucher_type', p_voucher_type::public.voucher_type,
    'voucher_no', p_voucher_no,
    'linked_so_no', coalesce(p_linked_so_no, ''),
    'linked_gdn_no', coalesce(p_linked_gdn_no, ''),
    'voucher_date', p_voucher_date,
    'customer_id', p_customer_id,
    'customer_name', coalesce(v_name, ''),
    'ship_to_name', coalesce(v_name, ''),
    'ship_to_address', coalesce(v_address, ''),
    'cnic_ntn', coalesce(v_cnic, ''),
    'strn', coalesce(v_strn, ''),
    'filer_status', coalesce(v_filer, ''),
    'registration_status', p_registration,
    'line_items', coalesce(p_line_items, '[]'::jsonb),
    'total_cartons', coalesce((p_totals ->> 'total_cartons')::numeric, 0),
    'total_pcs', coalesce((p_totals ->> 'total_pcs')::numeric, 0),
    'total_exclusive_value', coalesce((p_totals ->> 'total_exclusive_value')::numeric, 0),
    'sales_tax_18', coalesce((p_totals ->> 'sales_tax_18')::numeric, 0),
    'further_tax_4', coalesce((p_totals ->> 'further_tax_4')::numeric, 0),
    'amount_before_236g', coalesce((p_totals ->> 'amount_before_236g')::numeric, 0),
    'advance_tax_236g', coalesce((p_totals ->> 'advance_tax_236g')::numeric, 0),
    'net_invoice_total', coalesce((p_totals ->> 'net_invoice_total')::numeric, p_bank_amount, 0),
    'bank_receipt_amount', coalesce(p_bank_amount, 0),
    'bank_reference', coalesce(p_bank_reference, ''),
    'bank_account_no', v_bank_account,
    'bank_branch_name', v_bank_branch,
    'status', p_status,
    'created_by', 'DEMO_GENERATOR',
    'booked_by_user_id', p_booked_by_id,
    'booked_by_name', coalesce(p_booked_by_name, 'MUJEEB BAHI (DEMO)')
  );
end;
$$;

create or replace function public.demo_insert_voucher(p_company_code text, p_voucher jsonb)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can build demo data';
  end if;

  perform public.insert_master_ledger(p_company_code, p_voucher);
end;
$$;

create or replace function public.generate_business_demo(
  p_company_code text,
  p_business_mode text,
  p_demo_days integer default 40
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_prefix text := lower(btrim(p_company_code));
  v_mode text := upper(btrim(p_business_mode));
  v_days integer := greatest(coalesce(p_demo_days, 40), 1);
  v_company public.sys_companies%rowtype;
  v_products text := v_prefix || '_products';
  v_customers text := v_prefix || '_customers';
  v_ledger text := v_prefix || '_master_ledger';
  v_item jsonb;
  v_reg_ids uuid[];
  v_unreg_ids uuid[];
  v_group_ids uuid[];
  v_c_filer uuid;
  v_c_nonfiler uuid;
  v_c_unreg uuid;
  v_c_unreg2 uuid;
  v_booker_id uuid;
  v_max_users integer;
  v_user_count integer;
  v_prior_sync text := current_setting('ozone.internal_ledger_sync', true);
  v_voucher_type public.voucher_type;
  v_rows bigint;
  v_deleted bigint := 0;
  v_count_vouchers integer;
  v_product_count integer;
  v_customer_count integer;
  v_so1 text;
  v_so2 text;
  v_so3 text;
  v_so4 text;
  v_so5 text;
  v_gdn2 text;
  v_gdn3 text;
  v_gdn4 text;
  v_gdn5 text;
  v_inv2 text;
  v_inv3 text;
  v_inv5 text;
  v_br3 text;
  v_br5 text;
  v_lines jsonb;
  v_delivery jsonb;
  v_invoice_lines jsonb;
  v_totals jsonb;
  v_generated_so jsonb := '[]'::jsonb;
  v_booker_name text := 'MUJEEB BAHI (DEMO)';
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can generate demo data';
  end if;
  if v_mode not in ('DIAPER_MANUFACTURING', 'WHOLESALE_DISTRIBUTION', 'PVT_LTD_INDUSTRIAL', 'SOLE_PROPRIETOR_TRADING') then
    raise exception 'Invalid business mode';
  end if;
  if v_days < 1 or v_days > 3650 then
    raise exception 'Demo duration must be between 1 and 3650 days';
  end if;

  select * into v_company from public.sys_companies where upper(company_code) = v_code;
  if not found then raise exception 'Company not found'; end if;

  if to_regclass('public.' || v_products) is null or to_regclass('public.' || v_customers) is null or to_regclass('public.' || v_ledger) is null then
    perform public.create_company_tables(v_code);
  end if;

  perform set_config('ozone.internal_ledger_sync', 'on', true);

  for v_voucher_type in
    select unnest(array['BANK_RECEIPT', 'SALES_TAX_INVOICE', 'GDN_GATE_PASS', 'SALES_ORDER']::public.voucher_type[])
  loop
    execute format('delete from public.%I where voucher_type = $1', v_ledger) using v_voucher_type;
    get diagnostics v_rows = row_count;
    v_deleted := v_deleted + v_rows;
  end loop;

  execute format('delete from public.%I where id is not null', v_customers);
  execute format('delete from public.%I where id is not null', v_products);
  delete from public.sys_users where upper(company_code) = v_code and lower(username) = 'demo_booker';

  for v_item in select value from jsonb_array_elements(public.demo_product_catalog(v_mode)) loop
    execute format($sql$
      insert into public.%I (
        size_category, product_type, product_name, hs_code, diapers_per_bag, bags_per_carton,
        opening_stock_ctns, current_stock_ctns, current_stock_pcs, per_diaper_rate, per_carton_rate
      )
      select r.size_category, r.product_type, r.product_name, r.hs_code, r.diapers_per_bag, r.bags_per_carton,
             r.opening_stock_ctns, r.opening_stock_ctns,
             r.opening_stock_ctns * r.diapers_per_bag * r.bags_per_carton,
             r.per_diaper_rate, r.per_carton_rate
        from jsonb_populate_record(null::public.%I, $1) r
    $sql$, v_products, v_products) using v_item;
  end loop;

  for v_item in select value from jsonb_array_elements(public.demo_customer_catalog(v_mode)) loop
    execute format($sql$
      insert into public.%I (
        cnic_ntn, strn, business_name, delivery_destination, registration_status,
        income_tax_status, tax_rate_236g, opening_balance, bank_account_no, bank_branch_name
      )
      select r.cnic_ntn, r.strn, r.business_name, r.delivery_destination, r.registration_status,
             r.income_tax_status, case when r.income_tax_status = 'Filer' then 0.001 else 0.02 end,
             coalesce(r.opening_balance, 0),
             nullif(btrim(coalesce(r.bank_account_no, '')), ''),
             nullif(btrim(coalesce(r.bank_branch_name, '')), '')
        from jsonb_populate_record(null::public.%I, $1) r
    $sql$, v_customers, v_customers) using v_item;
  end loop;

  execute format($sql$ select coalesce(array_agg(id order by product_name), '{}'::uuid[]) from public.%I where product_type = 'REGISTERED' $sql$, v_products) into v_reg_ids;
  execute format($sql$ select coalesce(array_agg(id order by product_name), '{}'::uuid[]) from public.%I where product_type = 'UNREGISTERED' $sql$, v_products) into v_unreg_ids;
  if coalesce(array_length(v_reg_ids, 1), 0) < 4 or coalesce(array_length(v_unreg_ids, 1), 0) < 4 then
    raise exception 'Demo product catalog could not be prepared';
  end if;

  execute format($sql$ select id from public.%I where registration_status = 'Register' and income_tax_status = 'Filer' order by business_name limit 1 $sql$, v_customers) into v_c_filer;
  execute format($sql$ select id from public.%I where registration_status = 'Register' and income_tax_status = 'Non Filer' order by business_name limit 1 $sql$, v_customers) into v_c_nonfiler;
  execute format($sql$ select id from public.%I where registration_status = 'Unregister' order by business_name limit 1 $sql$, v_customers) into v_c_unreg;
  execute format($sql$ select id from public.%I where registration_status = 'Unregister' order by business_name limit 1 offset 1 $sql$, v_customers) into v_c_unreg2;
  if v_c_filer is null or v_c_nonfiler is null or v_c_unreg is null or v_c_unreg2 is null then
    raise exception 'Demo customer catalog could not be prepared';
  end if;

  execute format($sql$
    select coalesce(array_agg(id order by business_name), '{}'::uuid[])
      from (select id, business_name from public.%I where bank_account_no is not null order by business_name limit 3) c
  $sql$, v_customers) into v_group_ids;

  select max_users into v_max_users from public.sys_companies where id = v_company.id;
  select count(*) into v_user_count from public.sys_users where upper(company_code) = v_code and is_active;
  if v_max_users is null or v_user_count < v_max_users then
    v_booker_id := public.create_company_user(
      v_code, 'demo_booker', 'Demo@123', v_booker_name, 'CUSTOMER',
      v_group_ids[1], true, null, false, to_jsonb(v_group_ids)
    );
  else
    v_booker_id := null;
  end if;

  update public.sys_companies
     set business_mode = v_mode,
         demo_days = v_days,
         is_demo_mode = true,
         demo_started_at = now(),
         is_active = true
   where id = v_company.id;

  v_so1 := public.next_voucher_no(v_code, 'SO-{YYYY}-{SEQ}', 2);
  v_lines := public.demo_order_lines(v_code, 'Register', array[v_reg_ids[1], v_reg_ids[2], v_reg_ids[3]]::uuid[], array[3, 4, 2]::numeric[]);
  v_totals := public.demo_voucher_totals('Register', 0.001, v_lines);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_ORDER', v_so1, (current_date - interval '1 day')::date, v_c_filer, 'Register', v_lines, v_totals, '', '', 'PENDING', v_booker_id, v_booker_name));
  v_generated_so := v_generated_so || jsonb_build_array(v_so1);

  v_so2 := public.next_voucher_no(v_code, 'SO-{YYYY}-{SEQ}', 2);
  v_lines := public.demo_order_lines(v_code, 'Register', array[v_reg_ids[1], v_reg_ids[2], v_reg_ids[3], v_reg_ids[4]]::uuid[], array[6, 5, 4, 3]::numeric[]);
  v_totals := public.demo_voucher_totals('Register', 0.02, v_lines);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_ORDER', v_so2, (current_date - interval '25 days')::date, v_c_nonfiler, 'Register', v_lines, v_totals, '', '', 'PENDING', v_booker_id, v_booker_name));
  v_delivery := public.demo_delivery_lines(v_lines, array[3, 2, 0, 0]::numeric[]);
  v_gdn2 := public.next_voucher_no(v_code, 'GDN-{YYYY}-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'GDN_GATE_PASS', v_gdn2, (current_date - interval '22 days')::date, v_c_nonfiler, 'Register', v_delivery, public.demo_voucher_totals('Register', 0.02, v_delivery), v_so2, '', 'DELIVERED', v_booker_id, v_booker_name));
  v_invoice_lines := public.demo_invoice_lines(v_delivery);
  v_totals := public.demo_voucher_totals('Register', 0.02, v_invoice_lines);
  v_inv2 := public.next_voucher_no(v_code, 'GST MLT-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_TAX_INVOICE', v_inv2, (current_date - interval '20 days')::date, v_c_nonfiler, 'Register', v_invoice_lines, v_totals, v_so2, v_gdn2, 'INVOICED', v_booker_id, v_booker_name));
  execute format('update public.%I set status = $2::public.voucher_status where voucher_no = $1', v_ledger) using v_gdn2, 'INVOICED';
  v_generated_so := v_generated_so || jsonb_build_array(v_so2);

  v_so3 := public.next_voucher_no(v_code, 'SO-{YYYY}-{SEQ}', 2);
  v_lines := public.demo_order_lines(v_code, 'Register', array[v_reg_ids[1], v_reg_ids[2]]::uuid[], array[5, 5]::numeric[]);
  v_totals := public.demo_voucher_totals('Register', 0.001, v_lines);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_ORDER', v_so3, (current_date - interval '50 days')::date, v_c_filer, 'Register', v_lines, v_totals, '', '', 'PENDING', v_booker_id, v_booker_name));
  v_delivery := public.demo_delivery_lines(v_lines, array[5, 5]::numeric[]);
  v_gdn3 := public.next_voucher_no(v_code, 'GDN-{YYYY}-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'GDN_GATE_PASS', v_gdn3, (current_date - interval '48 days')::date, v_c_filer, 'Register', v_delivery, public.demo_voucher_totals('Register', 0.001, v_delivery), v_so3, '', 'DELIVERED', v_booker_id, v_booker_name));
  v_invoice_lines := public.demo_invoice_lines(v_delivery);
  v_totals := public.demo_voucher_totals('Register', 0.001, v_invoice_lines);
  v_inv3 := public.next_voucher_no(v_code, 'GST MLT-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_TAX_INVOICE', v_inv3, (current_date - interval '45 days')::date, v_c_filer, 'Register', v_invoice_lines, v_totals, v_so3, v_gdn3, 'PAID', v_booker_id, v_booker_name));
  execute format('update public.%I set status = $2::public.voucher_status where voucher_no = $1', v_ledger) using v_gdn3, 'INVOICED';
  v_br3 := public.next_voucher_no(v_code, 'BR-{YYYY}-{SEQ}', 4);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'BANK_RECEIPT', v_br3, (current_date - interval '40 days')::date, v_c_filer, 'Register', '[]'::jsonb, jsonb_build_object('net_invoice_total', (v_totals ->> 'net_invoice_total')::numeric), v_so3, v_inv3, 'PAID', v_booker_id, v_booker_name, (v_totals ->> 'net_invoice_total')::numeric, 'DEMO FULL PAYMENT'));
  v_generated_so := v_generated_so || jsonb_build_array(v_so3);

  v_so4 := public.next_voucher_no(v_code, 'SO-{YYYY}-{SEQ}', 2);
  v_lines := public.demo_order_lines(v_code, 'Unregister', array[v_unreg_ids[1], v_unreg_ids[2], v_unreg_ids[3]]::uuid[], array[10, 8, 6]::numeric[]);
  v_totals := public.demo_voucher_totals('Unregister', 0.02, v_lines);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_ORDER', v_so4, (current_date - interval '12 days')::date, v_c_unreg, 'Unregister', v_lines, v_totals, '', '', 'PENDING', v_booker_id, v_booker_name));
  v_delivery := public.demo_delivery_lines(v_lines, array[10, 8, 6]::numeric[]);
  v_gdn4 := public.next_voucher_no(v_code, 'GDN-{YYYY}-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'GDN_GATE_PASS', v_gdn4, (current_date - interval '10 days')::date, v_c_unreg, 'Unregister', v_delivery, public.demo_voucher_totals('Unregister', 0.02, v_delivery), v_so4, '', 'DELIVERED', v_booker_id, v_booker_name));
  v_generated_so := v_generated_so || jsonb_build_array(v_so4);

  v_so5 := public.next_voucher_no(v_code, 'SO-{YYYY}-{SEQ}', 2);
  v_lines := public.demo_order_lines(v_code, 'Unregister', array[v_unreg_ids[1], v_unreg_ids[2], v_unreg_ids[3], v_unreg_ids[4]]::uuid[], array[12, 10, 8, 6]::numeric[]);
  v_totals := public.demo_voucher_totals('Unregister', 0.02, v_lines);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_ORDER', v_so5, (current_date - interval '40 days')::date, v_c_unreg2, 'Unregister', v_lines, v_totals, '', '', 'PENDING', v_booker_id, v_booker_name));
  v_delivery := public.demo_delivery_lines(v_lines, array[6, 5, 4, 3]::numeric[]);
  v_gdn5 := public.next_voucher_no(v_code, 'GDN-{YYYY}-{SEQ}', 2);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'GDN_GATE_PASS', v_gdn5, (current_date - interval '38 days')::date, v_c_unreg2, 'Unregister', v_delivery, public.demo_voucher_totals('Unregister', 0.02, v_delivery), v_so5, '', 'DELIVERED', v_booker_id, v_booker_name));
  v_invoice_lines := public.demo_invoice_lines(v_delivery);
  v_totals := public.demo_voucher_totals('Unregister', 0.02, v_invoice_lines);
  v_inv5 := public.next_voucher_no(v_code, 'ST-{YYYY}-{SEQ}', 4);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'SALES_TAX_INVOICE', v_inv5, (current_date - interval '35 days')::date, v_c_unreg2, 'Unregister', v_invoice_lines, v_totals, v_so5, v_gdn5, 'PARTIAL_PAID', v_booker_id, v_booker_name));
  execute format('update public.%I set status = $2::public.voucher_status where voucher_no = $1', v_ledger) using v_gdn5, 'INVOICED';
  v_br5 := public.next_voucher_no(v_code, 'BR-{YYYY}-{SEQ}', 4);
  perform public.demo_insert_voucher(v_code, public.demo_voucher_row(v_code, 'BANK_RECEIPT', v_br5, (current_date - interval '30 days')::date, v_c_unreg2, 'Unregister', '[]'::jsonb, jsonb_build_object('net_invoice_total', round((v_totals ->> 'net_invoice_total')::numeric * 0.6, 2)), v_so5, v_inv5, 'PARTIAL_PAID', v_booker_id, v_booker_name, round((v_totals ->> 'net_invoice_total')::numeric * 0.6, 2), 'DEMO PARTIAL PAYMENT'));
  v_generated_so := v_generated_so || jsonb_build_array(v_so5);

  execute format('select count(*) from public.%I', v_ledger) into v_count_vouchers;
  execute format('select count(*) from public.%I', v_products) into v_product_count;
  execute format('select count(*) from public.%I', v_customers) into v_customer_count;
  perform set_config('ozone.internal_ledger_sync', coalesce(v_prior_sync, ''), true);

  return jsonb_build_object(
    'company_code', v_code,
    'business_mode', v_mode,
    'demo_days', v_days,
    'demo_expires_at', now() + make_interval(days => v_days),
    'products', v_product_count,
    'customers', v_customer_count,
    'vouchers', v_count_vouchers,
    'deleted_vouchers', v_deleted,
    'booker_username', case when v_booker_id is null then null else 'demo_booker' end,
    'generated_so_numbers', v_generated_so,
    'status', 'ok'
  );
exception
  when others then
    perform set_config('ozone.internal_ledger_sync', coalesce(v_prior_sync, ''), true);
    raise;
end;
$$;

create or replace function public.seed_business_demo(
  p_company_code text,
  p_business_mode text default 'DIAPER_MANUFACTURING',
  p_demo_days integer default 40
)
returns jsonb
language sql
security definer
set search_path = public, extensions, pg_temp
as $$
  select public.generate_business_demo(p_company_code, p_business_mode, p_demo_days);
$$;

create or replace function public.enforce_ledger_guard(
  p_ledger text,
  p_company_code text,
  p_operation text,
  p_voucher_type public.voucher_type,
  p_voucher_no text,
  p_voucher_date date,
  p_created_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user public.sys_users%rowtype;
  v_permissions jsonb;
  v_company public.sys_companies%rowtype;
  v_module text;
  v_action text;
  v_age_locked boolean;
  v_cutoff_locked boolean;
  v_linked_gdn_count integer;
  v_invoice_count integer;
  v_receipt_count integer;
begin
  if public.is_super_admin()
     or coalesce(current_setting('ozone.internal_ledger_sync', true), '') = 'on' then
    return;
  end if;

  select * into v_user from public.session_user();
  if v_user.id is null then raise exception 'Session expired'; end if;

  v_permissions := public.ensure_customer_order_permissions(v_user.role, v_user.permissions);

  select * into v_company from public.sys_companies where upper(company_code) = upper(p_company_code);
  if v_user.role <> 'SUPER_ADMIN' and v_company.id is not null then
    if not v_company.is_active or public.demo_expired(v_company) or v_company.license_expiry_date < current_date then
      raise exception 'Company is locked';
    end if;
  end if;

  v_module := case p_voucher_type
    when 'SALES_ORDER' then 'sales_order'
    when 'GDN_GATE_PASS' then 'gdn_gate_pass'
    when 'SALES_TAX_INVOICE' then 'sales_tax_invoice'
    when 'BANK_RECEIPT' then 'bank_receipt'
    else null
  end;
  v_action := case when p_operation = 'DELETE' then 'delete' else 'edit' end;
  if v_user.role <> 'SUPER_ADMIN' and v_module is not null then
    if not coalesce((v_permissions -> v_module ->> v_action)::boolean, false) then
      raise exception 'Permission denied: % %', v_action, v_module;
    end if;
  end if;

  v_age_locked := (current_date - p_voucher_date > 3) or (now() - p_created_at > interval '3 days');
  v_cutoff_locked := v_company.entry_lock_date is not null and p_voucher_date <= v_company.entry_lock_date;
  if (v_age_locked or v_cutoff_locked) and not (v_user.role in ('SUPER_ADMIN', 'COMPANY_ADMIN') or coalesce(v_user.bypass_entry_lock, false)) then
    if v_cutoff_locked then raise exception 'Locked: Entry cutoff date has passed'; end if;
    raise exception 'Auto-Locked (>3 Days): only SUPER_ADMIN/COMPANY_ADMIN or bypass user can modify this record';
  end if;

  if p_voucher_type = 'SALES_ORDER'::public.voucher_type then
    execute format('select count(*) from public.%I where voucher_type = ''GDN_GATE_PASS''::public.voucher_type and linked_so_no = $1', p_ledger) into v_linked_gdn_count using p_voucher_no;
    if coalesce(v_linked_gdn_count, 0) > 0 then raise exception 'Locked: Delivery/GDN already processed'; end if;
  elsif p_voucher_type = 'GDN_GATE_PASS'::public.voucher_type then
    execute format('select count(*) from public.%I where voucher_type = ''SALES_TAX_INVOICE''::public.voucher_type and linked_gdn_no = $1', p_ledger) into v_invoice_count using p_voucher_no;
    if coalesce(v_invoice_count, 0) > 0 then raise exception 'Locked: Sales Tax Invoice already generated'; end if;
  elsif p_voucher_type = 'SALES_TAX_INVOICE'::public.voucher_type then
    execute format('select count(*) from public.%I where voucher_type = ''BANK_RECEIPT''::public.voucher_type and linked_gdn_no = $1', p_ledger) into v_receipt_count using p_voucher_no;
    if coalesce(v_receipt_count, 0) > 0 then raise exception 'Locked: Bank Receipt already posted'; end if;
  end if;
end;
$$;

create or replace function public.ledger_mutation_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := upper(regexp_replace(TG_TABLE_NAME, '_master_ledger$', ''));
begin
  if TG_OP = 'DELETE' then
    perform public.enforce_ledger_guard(TG_TABLE_NAME, v_code, TG_OP, old.voucher_type, old.voucher_no, old.voucher_date, old.created_at);
    return old;
  end if;
  perform public.enforce_ledger_guard(TG_TABLE_NAME, v_code, TG_OP, old.voucher_type, old.voucher_no, old.voucher_date, old.created_at);
  return new;
end;
$$;

create or replace function public.ledger_update_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := upper(regexp_replace(TG_TABLE_NAME, '_master_ledger$', ''));
begin
  perform public.enforce_ledger_guard(TG_TABLE_NAME, v_code, TG_OP, old.voucher_type, old.voucher_no, old.voucher_date, old.created_at);
  return new;
end;
$$;

create or replace function public.ledger_delete_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_code text := upper(regexp_replace(TG_TABLE_NAME, '_master_ledger$', ''));
begin
  perform public.enforce_ledger_guard(TG_TABLE_NAME, v_code, TG_OP, old.voucher_type, old.voucher_no, old.voucher_date, old.created_at);
  return old;
end;
$$;

create or replace function public.ledger_insert_guard()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user public.sys_users%rowtype;
  v_permissions jsonb;
  v_module text;
  v_linked uuid[];
  v_booker_id uuid;
  v_booker_name text;
begin
  if public.is_super_admin()
     or coalesce(current_setting('ozone.internal_ledger_sync', true), '') = 'on' then
    return new;
  end if;

  select * into v_user from public.session_user();
  if v_user.id is null then raise exception 'Session expired'; end if;

  v_permissions := public.ensure_customer_order_permissions(v_user.role, v_user.permissions);

  if new.customer_id is not null then
    if v_user.role = 'CUSTOMER' then
      new.booked_by_user_id := v_user.id;
      new.booked_by_name := coalesce(nullif(btrim(v_user.full_name), ''), v_user.username);
    else
      select b.id, b.full_name
        into v_booker_id, v_booker_name
        from public.booker_for_customer(new.customer_id) b
       limit 1;
      if v_booker_id is not null then
        new.booked_by_user_id := v_booker_id;
        new.booked_by_name := coalesce(nullif(btrim(v_booker_name), ''), new.booked_by_name);
      end if;
    end if;
  end if;

  if new.booked_by_user_id is null then
    new.booked_by_user_id := v_user.id;
  end if;
  if nullif(btrim(coalesce(new.booked_by_name, '')), '') is null then
    new.booked_by_name := coalesce(nullif(btrim(v_user.full_name), ''), v_user.username);
  end if;

  v_module := case new.voucher_type
    when 'SALES_ORDER' then 'sales_order'
    when 'GDN_GATE_PASS' then 'gdn_gate_pass'
    when 'SALES_TAX_INVOICE' then 'sales_tax_invoice'
    when 'BANK_RECEIPT' then 'bank_receipt'
    else null
  end;

  if v_user.role = 'CUSTOMER' then
    if new.voucher_type <> 'SALES_ORDER'::public.voucher_type then
      raise exception 'CUSTOMER accounts can only submit sales orders';
    end if;
    v_linked := public.current_linked_customer_ids();
    if new.customer_id is null or not (new.customer_id = any(coalesce(v_linked, '{}'::uuid[]))) then
      raise exception 'Your login is not linked to this customer';
    end if;
  end if;

  if v_user.role <> 'SUPER_ADMIN' and v_module is not null then
    if not coalesce((v_permissions -> v_module ->> 'create')::boolean, false) then
      raise exception 'Permission denied: create %', v_module;
    end if;
    if v_user.role = 'CUSTOMER' and v_module = 'sales_order'
       and not coalesce((v_permissions -> 'sales_order' ->> 'view')::boolean, false) then
      raise exception 'Permission denied: view sales_order';
    end if;
  end if;
  return new;
end;
$$;

do $$
declare
  r record;
  v_ledger text;
begin
  for r in select lower(company_code) as code from public.sys_companies loop
    v_ledger := r.code || '_master_ledger';
    if to_regclass('public.' || v_ledger) is not null then
      execute format('drop trigger if exists %I on public.%I', v_ledger || '_mutation_guard', v_ledger);
      execute format('drop trigger if exists %I on public.%I', v_ledger || '_update_guard', v_ledger);
      execute format('drop trigger if exists %I on public.%I', v_ledger || '_delete_guard', v_ledger);
      execute format('drop trigger if exists %I on public.%I', v_ledger || '_insert_guard', v_ledger);
      execute format('create trigger %I before update on public.%I for each row execute function public.ledger_update_guard()', v_ledger || '_update_guard', v_ledger);
      execute format('create trigger %I before delete on public.%I for each row execute function public.ledger_delete_guard()', v_ledger || '_delete_guard', v_ledger);
      execute format('create trigger %I before insert on public.%I for each row execute function public.ledger_insert_guard()', v_ledger || '_insert_guard', v_ledger);
    end if;
  end loop;
end $$;

grant execute on all functions in schema public to anon, authenticated;

commit;
