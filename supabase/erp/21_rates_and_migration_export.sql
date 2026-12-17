-- 21_rates_and_migration_export.sql
-- OZONE ERP
-- 1) Add per_bag_rate to company product tables, backfill missing rates, and make demo
--    seed data always produce realistic carton/piece/bag rates.
-- 2) Add a SUPER_ADMIN-only RPC that returns a full SQL schema+data dump for migration.
--
-- Safe to re-run.

begin;

-- ---------------------------------------------------------------------------
-- Product rate schema: add per_bag_rate to all company product tables.
-- ---------------------------------------------------------------------------
create or replace function public.ensure_company_product_rates(p_company_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := lower(btrim(p_company_code));
  v_products text := v_code || '_products';
  v_has_column boolean := false;
begin
  if v_code = '' or to_regclass('public.' || v_products) is null then
    return;
  end if;

  select exists (
    select 1
      from information_schema.columns
     where table_schema = 'public'
       and table_name = v_products
       and column_name = 'per_bag_rate'
  ) into v_has_column;

  execute format(
    'alter table public.%I add column if not exists per_bag_rate numeric(16,4) not null default 0',
    v_products
  );

  -- Backfill missing rates from whichever rate is available. This keeps existing
  -- stock usable and ensures carton/piece/bag pricing is never silently zero.
  execute format($sql$
    update public.%I
       set
         per_diaper_rate = round(case
           when coalesce(per_diaper_rate, 0) > 0 then per_diaper_rate
           when coalesce(per_carton_rate, 0) > 0 and greatest(coalesce(pcs_per_carton, diapers_per_bag * bags_per_carton, 0), 0) > 0
             then per_carton_rate / greatest(coalesce(pcs_per_carton, diapers_per_bag * bags_per_carton, 1), 1)
           when coalesce(per_bag_rate, 0) > 0 and coalesce(diapers_per_bag, 0) > 0
             then per_bag_rate / greatest(diapers_per_bag, 1)
           else coalesce(per_diaper_rate, 0)
         end::numeric, 6),
         per_carton_rate = round(case
           when coalesce(per_carton_rate, 0) > 0 then per_carton_rate
           when coalesce(per_diaper_rate, 0) > 0
             then per_diaper_rate * greatest(coalesce(pcs_per_carton, diapers_per_bag * bags_per_carton, 0), 0)
           when coalesce(per_bag_rate, 0) > 0
             then per_bag_rate * greatest(coalesce(bags_per_carton, 0), 0)
           else coalesce(per_carton_rate, 0)
         end::numeric, 2),
         per_bag_rate = round(case
           when coalesce(per_bag_rate, 0) > 0 then per_bag_rate
           when coalesce(per_diaper_rate, 0) > 0
             then per_diaper_rate * greatest(coalesce(diapers_per_bag, 0), 0)
           when coalesce(per_carton_rate, 0) > 0 and coalesce(bags_per_carton, 0) > 0
             then per_carton_rate / greatest(bags_per_carton, 1)
           else coalesce(per_bag_rate, 0)
         end::numeric, 4)
     where id is not null
       and (
         coalesce(per_diaper_rate, 0) <= 0
         or coalesce(per_carton_rate, 0) <= 0
         or coalesce(per_bag_rate, 0) <= 0
       )
  $sql$, v_products);
end;
$$;

do $$
declare
  v record;
begin
  for v in
    select c.company_code
      from public.sys_companies c
     order by c.created_at, c.company_code
  loop
    perform public.ensure_company_product_rates(v.company_code);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Keep future companies / imports / demos on the same schema.
-- Supersedes 19's create_company_tables wrapper.
-- ---------------------------------------------------------------------------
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
  perform public.ensure_company_product_rates(p_company_code);
end;
$$;

-- New-company CSV import: store all rates and calculate initial Closing Balance.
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
  v_pcs numeric;
  v_piece numeric;
  v_carton numeric;
  v_bag numeric;
begin
  if not public.is_super_admin() then
    raise exception 'Super admin access required';
  end if;

  if to_regclass('public.' || v_products) is null then
    raise exception 'Company tables do not exist';
  end if;

  perform public.ensure_company_product_rates(v_code);

  if p_products is not null and jsonb_typeof(p_products) = 'array' then
    for v_item in select value from jsonb_array_elements(p_products) loop
      v_pcs := greatest(coalesce((v_item ->> 'diapers_per_bag')::numeric, 0) * coalesce((v_item ->> 'bags_per_carton')::numeric, 0), 0);
      v_piece := coalesce((v_item ->> 'per_diaper_rate')::numeric, 0);
      v_carton := coalesce((v_item ->> 'per_carton_rate')::numeric, 0);
      v_bag := coalesce((v_item ->> 'per_bag_rate')::numeric, 0);
      if v_piece <= 0 and v_carton > 0 and v_pcs > 0 then v_piece := v_carton / v_pcs; end if;
      if v_carton <= 0 and v_piece > 0 and v_pcs > 0 then v_carton := v_piece * v_pcs; end if;
      if v_bag <= 0 and v_piece > 0 and coalesce((v_item ->> 'diapers_per_bag')::numeric, 0) > 0 then v_bag := v_piece * coalesce((v_item ->> 'diapers_per_bag')::numeric, 0); end if;
      if v_bag <= 0 and v_carton > 0 and coalesce((v_item ->> 'bags_per_carton')::numeric, 0) > 0 then v_bag := v_carton / greatest(coalesce((v_item ->> 'bags_per_carton')::numeric, 1), 1); end if;

      execute format($sql$
        insert into public.%I (
          size_category, product_type, product_name, hs_code, diapers_per_bag, bags_per_carton,
          opening_stock_ctns, production_inward_ctns, current_stock_ctns, current_stock_pcs,
          per_diaper_rate, per_carton_rate, per_bag_rate
        )
        select r.size_category, r.product_type, r.product_name, r.hs_code, r.diapers_per_bag, r.bags_per_carton,
               coalesce(r.opening_stock_ctns, 0),
               coalesce(r.production_inward_ctns, 0),
               coalesce(r.opening_stock_ctns, 0) + coalesce(r.production_inward_ctns, 0),
               (coalesce(r.opening_stock_ctns, 0) + coalesce(r.production_inward_ctns, 0))
                 * r.diapers_per_bag * r.bags_per_carton,
               $2, $3, $4
          from jsonb_populate_record(null::public.%I, $1) r
      $sql$, v_products, v_products) using v_item, round(v_piece::numeric, 6), round(v_carton::numeric, 2), round(v_bag::numeric, 4);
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
               case when r.income_tax_status = 'Filer' then 0.001 else 0.02 end,
               coalesce(r.opening_balance, 0),
               nullif(btrim(coalesce(r.bank_account_no, '')), ''),
               nullif(btrim(coalesce(r.bank_branch_name, '')), '')
          from jsonb_populate_record(null::public.%I, $1) r
      $sql$, v_customers, v_customers) using v_item;
      v_count := v_count + 1;
    end loop;
  end if;

  return jsonb_build_object('status', 'ok', 'rows', v_count);
end;
$$;

-- ---------------------------------------------------------------------------
-- Demo catalog: include realistic per_bag_rate and make all rates consistent.
-- ---------------------------------------------------------------------------
create or replace function public.demo_product_catalog(p_mode text)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select case upper(btrim(coalesce(p_mode, 'DIAPER_MANUFACTURING')))
    when 'WHOLESALE_DISTRIBUTION' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"PREMIUM RICE 5KG","hs_code":"1006.3000","diapers_per_bag":5,"bags_per_carton":10,"opening_stock_ctns":300,"per_diaper_rate":95,"per_carton_rate":4750,"per_bag_rate":475},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"SUNFLOWER OIL 1L","hs_code":"1512.1100","diapers_per_bag":12,"bags_per_carton":6,"opening_stock_ctns":280,"per_diaper_rate":68,"per_carton_rate":4896,"per_bag_rate":816},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"REFINED SUGAR 1KG","hs_code":"1701.9900","diapers_per_bag":10,"bags_per_carton":8,"opening_stock_ctns":320,"per_diaper_rate":42,"per_carton_rate":3360,"per_bag_rate":420},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"TEA LEAVES 250G","hs_code":"0902.3090","diapers_per_bag":24,"bags_per_carton":8,"opening_stock_ctns":240,"per_diaper_rate":35,"per_carton_rate":6720,"per_bag_rate":840},
      {"size_category":"L","product_type":"REGISTERED","product_name":"FORTIFIED FLOUR 10KG","hs_code":"1101.0000","diapers_per_bag":2,"bags_per_carton":10,"opening_stock_ctns":220,"per_diaper_rate":84,"per_carton_rate":1680,"per_bag_rate":168},
      {"size_category":"M","product_type":"REGISTERED","product_name":"PACKED BISCUITS 400G","hs_code":"1905.3100","diapers_per_bag":20,"bags_per_carton":6,"opening_stock_ctns":260,"per_diaper_rate":12.083333,"per_carton_rate":1450,"per_bag_rate":241.6667},
      {"size_category":"L","product_type":"REGISTERED","product_name":"DETERGENT POWDER 1KG","hs_code":"3402.2000","diapers_per_bag":12,"bags_per_carton":6,"opening_stock_ctns":250,"per_diaper_rate":27.5,"per_carton_rate":1980,"per_bag_rate":330},
      {"size_category":"XL","product_type":"REGISTERED","product_name":"INSTANT NOODLES 24PK","hs_code":"1902.3000","diapers_per_bag":24,"bags_per_carton":4,"opening_stock_ctns":210,"per_diaper_rate":22.5,"per_carton_rate":2160,"per_bag_rate":540}
    ]$json$::jsonb
    when 'PVT_LTD_INDUSTRIAL' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"STEEL BOLT M8 100PK","hs_code":"7318.1500","diapers_per_bag":100,"bags_per_carton":10,"opening_stock_ctns":260,"per_diaper_rate":18.5,"per_carton_rate":18500,"per_bag_rate":1850},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"PVC CABLE 1.5MM 100M","hs_code":"8544.4900","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":180,"per_diaper_rate":1450,"per_carton_rate":29000,"per_bag_rate":1450},
      {"size_category":"L","product_type":"UNREGISTERED","product_name":"SAFETY HELMET WHITE","hs_code":"6506.1000","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":200,"per_diaper_rate":390,"per_carton_rate":7800,"per_bag_rate":390},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"INDUSTRIAL GLOVES 12PK","hs_code":"6116.9300","diapers_per_bag":12,"bags_per_carton":10,"opening_stock_ctns":230,"per_diaper_rate":48,"per_carton_rate":5760,"per_bag_rate":576},
      {"size_category":"M","product_type":"REGISTERED","product_name":"BEARING 6204 ZZ","hs_code":"8482.1000","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":190,"per_diaper_rate":142.5,"per_carton_rate":2850,"per_bag_rate":142.5},
      {"size_category":"L","product_type":"REGISTERED","product_name":"VALVE 2 INCH SS","hs_code":"8481.8000","diapers_per_bag":1,"bags_per_carton":10,"opening_stock_ctns":140,"per_diaper_rate":645,"per_carton_rate":6450,"per_bag_rate":645},
      {"size_category":"XL","product_type":"REGISTERED","product_name":"MOTOR 1HP THREE PHASE","hs_code":"8501.5200","diapers_per_bag":1,"bags_per_carton":4,"opening_stock_ctns":110,"per_diaper_rate":5375,"per_carton_rate":21500,"per_bag_rate":5375},
      {"size_category":"L","product_type":"REGISTERED","product_name":"GEAR OIL 5L","hs_code":"3403.9900","diapers_per_bag":1,"bags_per_carton":6,"opening_stock_ctns":170,"per_diaper_rate":700,"per_carton_rate":4200,"per_bag_rate":700}
    ]$json$::jsonb
    when 'SOLE_PROPRIETOR_TRADING' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"A4 COPY PAPER 500 SHEETS","hs_code":"4802.5500","diapers_per_bag":1,"bags_per_carton":10,"opening_stock_ctns":240,"per_diaper_rate":420,"per_carton_rate":4200,"per_bag_rate":420},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"BALLPOINT PEN 20PK","hs_code":"9608.1000","diapers_per_bag":20,"bags_per_carton":10,"opening_stock_ctns":260,"per_diaper_rate":32,"per_carton_rate":6400,"per_bag_rate":640},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"NOTEBOOK A5 100PG","hs_code":"4820.1000","diapers_per_bag":10,"bags_per_carton":12,"opening_stock_ctns":230,"per_diaper_rate":55,"per_carton_rate":6600,"per_bag_rate":550},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"FILE FOLDER L TYPE","hs_code":"3926.1000","diapers_per_bag":10,"bags_per_carton":10,"opening_stock_ctns":250,"per_diaper_rate":28,"per_carton_rate":2800,"per_bag_rate":280},
      {"size_category":"M","product_type":"REGISTERED","product_name":"LED BULB 9W","hs_code":"8539.5200","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":220,"per_diaper_rate":87.5,"per_carton_rate":1750,"per_bag_rate":87.5},
      {"size_category":"S","product_type":"REGISTERED","product_name":"USB CABLE 1M","hs_code":"8544.4200","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":260,"per_diaper_rate":59,"per_carton_rate":1180,"per_bag_rate":59},
      {"size_category":"L","product_type":"REGISTERED","product_name":"WATER BOTTLE 1L","hs_code":"3924.9000","diapers_per_bag":1,"bags_per_carton":12,"opening_stock_ctns":200,"per_diaper_rate":80,"per_carton_rate":960,"per_bag_rate":80},
      {"size_category":"XXL","product_type":"REGISTERED","product_name":"DESK CHAIR STANDARD","hs_code":"9401.3000","diapers_per_bag":1,"bags_per_carton":4,"opening_stock_ctns":120,"per_diaper_rate":3200,"per_carton_rate":12800,"per_bag_rate":3200}
    ]$json$::jsonb
    else $json$[
      {"size_category":"NB","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-NB 50*8","hs_code":"9619.0090","diapers_per_bag":50,"bags_per_carton":8,"opening_stock_ctns":320,"per_diaper_rate":11.65,"per_carton_rate":4660,"per_bag_rate":582.5},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-S 44*8","hs_code":"9619.0090","diapers_per_bag":44,"bags_per_carton":8,"opening_stock_ctns":310,"per_diaper_rate":13.25,"per_carton_rate":4664,"per_bag_rate":583},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-M 38*8","hs_code":"9619.0090","diapers_per_bag":38,"bags_per_carton":8,"opening_stock_ctns":300,"per_diaper_rate":15.75,"per_carton_rate":4788,"per_bag_rate":598.5},
      {"size_category":"L","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-L 34*8","hs_code":"9619.0090","diapers_per_bag":34,"bags_per_carton":8,"opening_stock_ctns":290,"per_diaper_rate":19.587,"per_carton_rate":5327.664,"per_bag_rate":665.958},
      {"size_category":"NB","product_type":"REGISTERED","product_name":"OZONE PREMIUM NB 50*8","hs_code":"9619.0090","diapers_per_bag":50,"bags_per_carton":8,"opening_stock_ctns":260,"per_diaper_rate":7.135,"per_carton_rate":2854,"per_bag_rate":356.75},
      {"size_category":"S","product_type":"REGISTERED","product_name":"OZONE PREMIUM S 44*8","hs_code":"9619.0090","diapers_per_bag":44,"bags_per_carton":8,"opening_stock_ctns":250,"per_diaper_rate":9.119318,"per_carton_rate":3210,"per_bag_rate":401.25},
      {"size_category":"M","product_type":"REGISTERED","product_name":"OZONE PREMIUM M 38*8","hs_code":"9619.0090","diapers_per_bag":38,"bags_per_carton":8,"opening_stock_ctns":240,"per_diaper_rate":12.105263,"per_carton_rate":3680,"per_bag_rate":460},
      {"size_category":"L","product_type":"REGISTERED","product_name":"OZONE PREMIUM L 34*8","hs_code":"9619.0090","diapers_per_bag":34,"bags_per_carton":8,"opening_stock_ctns":230,"per_diaper_rate":15.147059,"per_carton_rate":4120,"per_bag_rate":515}
    ]$json$::jsonb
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
        opening_stock_ctns, current_stock_ctns, current_stock_pcs, per_diaper_rate, per_carton_rate, per_bag_rate
      )
      select r.size_category, r.product_type, r.product_name, r.hs_code, r.diapers_per_bag, r.bags_per_carton,
             r.opening_stock_ctns, r.opening_stock_ctns,
             r.opening_stock_ctns * r.diapers_per_bag * r.bags_per_carton,
             r.per_diaper_rate, r.per_carton_rate, r.per_bag_rate\n        from jsonb_populate_record(null::public.%I, $1) r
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



-- Ensure demo line builder can derive a valid rate for carton/piece/bag contexts.
create or replace function public.demo_order_lines(
  p_company_code text,
  p_registration text,
  p_product_ids uuid[],
  p_ctns numeric[]
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_table text := lower(btrim(p_company_code)) || '_products';
  v_lines jsonb;
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can build demo data';
  end if;

  execute format($sql$
    with src as (
      select
        p.id,
        p.product_name,
        p.hs_code,
        p.size_category,
        p.pcs_per_carton,
        coalesce(p.diapers_per_bag, 0) as diapers_per_bag,
        coalesce(p.bags_per_carton, 0) as bags_per_carton,
        greatest(coalesce(p.pcs_per_carton, coalesce(p.diapers_per_bag,0) * coalesce(p.bags_per_carton,0), 0), 0) as pcs_total,
        coalesce(p.per_diaper_rate, 0) as per_diaper_rate,
        coalesce(p.per_carton_rate, 0) as per_carton_rate,
        coalesce(p.per_bag_rate, 0) as per_bag_rate,
        x.ctns,
        x.ord
      from unnest($1, $2) with ordinality as x(id, ctns, ord)
      join public.%I p on p.id = x.id
    ), calc as (
      select
        *,
        case
          when per_diaper_rate > 0 then per_diaper_rate
          when per_carton_rate > 0 and pcs_total > 0 then per_carton_rate / pcs_total
          when per_bag_rate > 0 and diapers_per_bag > 0 then per_bag_rate / diapers_per_bag
          else 0
        end as piece_rate,
        case
          when per_carton_rate > 0 then per_carton_rate
          when per_diaper_rate > 0 and pcs_total > 0 then per_diaper_rate * pcs_total
          when per_bag_rate > 0 and bags_per_carton > 0 then per_bag_rate * bags_per_carton
          else 0
        end as carton_rate,
        case
          when per_bag_rate > 0 then per_bag_rate
          when per_diaper_rate > 0 and diapers_per_bag > 0 then per_diaper_rate * diapers_per_bag
          when per_carton_rate > 0 and bags_per_carton > 0 then per_carton_rate / greatest(bags_per_carton, 1)
          else 0
        end as bag_rate
      from src
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'product_id', id::text,
      'product_name', product_name,
      'hs_code', hs_code,
      'size_category', size_category,
      'pcs_per_carton', pcs_per_carton,
      'ordered_ctns', ctns,
      'delivered_ctns', 0,
      'pending_ctns', ctns,
      'pcs', ctns * pcs_per_carton,
      'rate', case when $3 = 'Register' then carton_rate else piece_rate end,
      'exclusive_per_ctn', case when $3 = 'Register' then carton_rate else pcs_total * piece_rate end,
      'exclusive_value', round(ctns * case when $3 = 'Register' then carton_rate else pcs_total * piece_rate end, 2)
    ) order by ord), '[]'::jsonb)
    from calc
  $sql$, v_table) into v_lines using p_product_ids, p_ctns, p_registration;
  return coalesce(v_lines, '[]'::jsonb);
end;
$$;


-- ---------------------------------------------------------------------------
-- Full schema + data export (SUPER_ADMIN only). Returns SQL text for download.
-- ---------------------------------------------------------------------------
create or replace function public.export_company_migration_sql(p_company_code text default null)
returns text
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(nullif(btrim(coalesce(p_company_code, public.current_company_code())), ''));
  v_out text := '';
  v_rec record;
  v_row record;
  v_cols text;
  v_vals text;
  v_tbl text;
  v_tables text[];
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can export migration SQL';
  end if;
  if v_code is null then
    raise exception 'Company code is required';
  end if;

  v_out := v_out || '-- OZONE ERP migration export' || E'\n';
  v_out := v_out || '-- Company: ' || v_code || E'\n';
  v_out := v_out || '-- Exported at: ' || now()::text || E'\n\n';
  v_out := v_out || 'begin;' || E'\n\n';
  v_out := v_out || 'create schema if not exists extensions;' || E'\n';
  v_out := v_out || 'create extension if not exists pgcrypto with schema extensions;' || E'\n\n';

  -- Enums
  for v_rec in
    select t.typname,
           'create type public.' || quote_ident(t.typname) || ' as enum (' ||
           string_agg(quote_literal(e.enumlabel), ', ' order by e.enumsortorder) || ');' as ddl
      from pg_type t
      join pg_enum e on e.enumtypid = t.oid
      join pg_namespace n on n.oid = t.typnamespace
     where n.nspname = 'public'
       and t.typname in ('user_role','product_type','registration_status','income_tax_status','voucher_type','voucher_status')
     group by t.typname
     order by t.typname
  loop
    v_out := v_out || 'do $do$ begin if not exists (select 1 from pg_type where typname = ' || quote_literal(v_rec.typname) || ') then ' || v_rec.ddl || ' end if; end $do$;' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- Tables: all public base tables (full DB backup).
  select array_agg(table_name order by
    case table_name
      when 'sys_companies' then 1
      when 'sys_users' then 2
      when 'sys_sessions' then 3
      when 'sys_counters' then 4
      else 5
    end, table_name)
    into v_tables
    from information_schema.tables
   where table_schema = 'public'
     and table_type = 'BASE TABLE';

  -- Schema for tables.
  for v_rec in select unnest(coalesce(v_tables, array[]::text[])) as table_name loop
    v_tbl := v_rec.table_name;
    v_out := v_out || 'create table if not exists public.' || quote_ident(v_tbl) || ' (' || E'\n';
    v_out := v_out || (
      select string_agg(
        '  ' || quote_ident(a.attname) || ' ' ||
        case
          when t.typtype = 'e' then 'public.' || quote_ident(t.typname)
          else pg_catalog.format_type(a.atttypid, a.atttypmod)
        end ||
        case when a.attnotnull then ' not null' else '' end ||
        case when pg_get_expr(ad.adbin, ad.adrelid) is not null then ' default ' || pg_get_expr(ad.adbin, ad.adrelid) else '' end,
        ',' || E'\n' order by a.attnum)
      from pg_attribute a
      join pg_class rel on rel.oid = a.attrelid
      join pg_namespace n on n.oid = rel.relnamespace
      join pg_type t on t.oid = a.atttypid
      left join pg_attrdef ad on ad.adrelid = a.attrelid and ad.adnum = a.attnum
     where n.nspname='public' and rel.relname=v_tbl and a.attnum > 0 and not a.attisdropped
    );
    v_out := v_out || E'\n);' || E'\n\n';
  end loop;

  -- Constraints
  for v_rec in
    select con.conname, pg_get_constraintdef(con.oid) as def, rel.relname as tbl
      from pg_constraint con
      join pg_class rel on rel.oid=con.conrelid
      join pg_namespace n on n.oid=rel.relnamespace
     where n.nspname='public' and rel.relname = any(coalesce(v_tables, array[]::text[]))
       and con.contype in ('p','u','c','f')
     order by case con.contype when 'p' then 1 when 'u' then 2 when 'f' then 3 else 4 end, rel.relname, con.conname
  loop
    v_out := v_out || 'do $do$ begin if not exists (select 1 from pg_constraint where conname=' || quote_literal(v_rec.conname) || ') then ' ||
      'alter table public.' || quote_ident(v_rec.tbl) || ' add constraint ' || quote_ident(v_rec.conname) || ' ' || v_rec.def || '; end if; end $do$;' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- Indexes (non-constraint)
  for v_rec in
    select idx.indexname, idx.indexdef
      from pg_indexes idx
     where idx.schemaname='public' and idx.tablename = any(coalesce(v_tables, array[]::text[]))
       and idx.indexname not in (
         select con.conname from pg_constraint con
         join pg_class rel on rel.oid=con.conrelid
         join pg_namespace n on n.oid=rel.relnamespace
         where n.nspname='public' and rel.relname = any(coalesce(v_tables, array[]::text[]))
       )
     order by idx.tablename, idx.indexname
  loop
    v_out := v_out || v_rec.indexdef || ';' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- Functions
  for v_rec in
    select pg_get_functiondef(p.oid) as def
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname='public'
     order by p.proname, pg_get_function_identity_arguments(p.oid)
  loop
    v_out := v_out || v_rec.def || ';' || E'\n\n';
  end loop;

  -- Triggers
  for v_rec in
    select pg_get_triggerdef(t.oid, true) as def
      from pg_trigger t
      join pg_class rel on rel.oid=t.tgrelid
      join pg_namespace n on n.oid=rel.relnamespace
     where n.nspname='public' and not t.tgisinternal
       and rel.relname = any(coalesce(v_tables, array[]::text[]))
     order by rel.relname, t.tgname
  loop
    v_out := v_out || v_rec.def || ';' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- RLS + policies
  for v_rec in
    select rel.relname from pg_class rel join pg_namespace n on n.oid=rel.relnamespace
     where n.nspname='public' and rel.relkind='r'
       and rel.relname = any(coalesce(v_tables, array[]::text[]))
       and rel.relrowsecurity
     order by rel.relname
  loop
    v_out := v_out || 'alter table public.' || quote_ident(v_rec.relname) || ' enable row level security;' || E'\n';
  end loop;
  for v_rec in
    select pol.schemaname, pol.tablename, pol.policyname, pol.permissive, pol.roles, pol.cmd, pol.qual, pol.with_check
      from pg_policies pol
     where pol.schemaname='public' and pol.tablename = any(coalesce(v_tables, array[]::text[]))
     order by pol.tablename, pol.policyname
  loop
    v_out := v_out || 'drop policy if exists ' || quote_ident(v_rec.policyname) || ' on public.' || quote_ident(v_rec.tablename) || ';' || E'\n';
    v_out := v_out || 'create policy ' || quote_ident(v_rec.policyname) || ' on public.' || quote_ident(v_rec.tablename) ||
      ' as ' || v_rec.permissive || ' for ' || v_rec.cmd || ' to ' || array_to_string(v_rec.roles, ', ') ||
      case when v_rec.qual is not null then ' using (' || v_rec.qual || ')' else '' end ||
      case when v_rec.with_check is not null then ' with check (' || v_rec.with_check || ')' else '' end || ';' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- Grants
  for v_rec in
    select grantee, privilege_type, table_name
      from information_schema.role_table_grants
     where table_schema='public' and table_name = any(coalesce(v_tables, array[]::text[]))
       and grantee in ('anon','authenticated','service_role')
     order by table_name, grantee, privilege_type
  loop
    v_out := v_out || 'grant ' || v_rec.privilege_type || ' on public.' || quote_ident(v_rec.table_name) || ' to ' || quote_ident(v_rec.grantee) || ';' || E'\n';
  end loop;
  v_out := v_out || E'\n';

  -- Data: every row becomes a literal INSERT, cast back to the original type.
  for v_rec in select unnest(coalesce(v_tables, array[]::text[])) as table_name loop
    v_tbl := v_rec.table_name;
    select string_agg(format('quote_nullable(r.%I::text) || ''::%s''', a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod)), ', ' order by a.attnum),
           string_agg(quote_ident(a.attname), ', ' order by a.attnum)
      into v_vals, v_cols
      from pg_attribute a
      join pg_class rel on rel.oid = a.attrelid
      join pg_namespace n on n.oid = rel.relnamespace
     where n.nspname='public' and rel.relname=v_tbl and a.attnum > 0 and not a.attisdropped;
    if v_cols is null then continue; end if;

    v_out := v_out || '-- data: ' || v_tbl || E'\n';
    for v_row in execute format('select (%s) as row_sql from public.%I r', v_vals, v_tbl) loop
      v_out := v_out || 'insert into public.' || quote_ident(v_tbl) || ' (' || v_cols || ') values (' || v_row.row_sql || ') on conflict do nothing;' || E'\n';
    end loop;
    v_out := v_out || E'\n';
  end loop;

  v_out := v_out || 'commit;' || E'\n';
  return v_out;
end;
$$;

grant execute on function public.export_company_migration_sql(text) to anon, authenticated;

commit;
