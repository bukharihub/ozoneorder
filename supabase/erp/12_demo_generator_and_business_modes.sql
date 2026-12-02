alter type public.voucher_status add value if not exists 'PARTIAL_PAID';

begin;

alter table public.sys_companies
  add column if not exists business_mode text not null default 'DIAPER_MANUFACTURING',
  add column if not exists demo_days integer not null default 40;

do $$
begin
  alter table public.sys_companies
    add constraint sys_companies_business_mode_check
    check (business_mode in ('DIAPER_MANUFACTURING', 'WHOLESALE_DISTRIBUTION', 'PVT_LTD_INDUSTRIAL', 'SOLE_PROPRIETOR_TRADING'));
exception when duplicate_object then null;
end $$;

do $$
begin
  alter table public.sys_companies
    add constraint sys_companies_demo_days_check
    check (demo_days between 1 and 3650);
exception when duplicate_object then null;
end $$;

create or replace function public.demo_expired(p_company public.sys_companies)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  select coalesce(p_company.is_demo_mode, false)
     and coalesce(p_company.demo_started_at, p_company.created_at, now())
         + make_interval(days => greatest(coalesce(p_company.demo_days, 40), 1)) <= now();
$$;

create or replace function public.company_lock_reason(p_company public.sys_companies)
returns text
language sql
stable
set search_path = public, pg_temp
as $$
  select case
    when not p_company.is_active then 'Company is inactive. Contact the Owner/Administrator.'
    when public.demo_expired(p_company) then 'Demo Period (' || coalesce(p_company.demo_days, 40)::text || ' Days) Has Expired — System Auto-Locked. Please contact the Owner to activate your full license.'
    when p_company.license_expiry_date < current_date then 'License Expired – Contact Administrator'
    else ''
  end;
$$;

create or replace function public.check_company(p_company_code text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company public.sys_companies%rowtype;
  v_reason text;
begin
  select * into v_company
    from public.sys_companies
   where upper(company_code) = upper(btrim(p_company_code));

  if not found then
    return jsonb_build_object(
      'exists', false,
      'locked', false,
      'company_name', '',
      'message', 'Company code not found',
      'logo_url', '',
      'is_demo_mode', false,
      'demo_started_at', null,
      'demo_days', 40,
      'business_mode', 'DIAPER_MANUFACTURING',
      'owner_contact_info', '',
      'demo_expired', false
    );
  end if;

  v_reason := public.company_lock_reason(v_company);

  return jsonb_build_object(
    'exists', true,
    'locked', v_reason <> '',
    'company_name', v_company.company_name,
    'message', v_reason,
    'logo_url', v_company.logo_url,
    'is_demo_mode', v_company.is_demo_mode,
    'demo_started_at', v_company.demo_started_at,
    'demo_days', v_company.demo_days,
    'business_mode', v_company.business_mode,
    'owner_contact_info', v_company.owner_contact_info,
    'demo_expired', public.demo_expired(v_company)
  );
end;
$$;

create or replace function public.extend_company_demo(p_company_code text, p_days integer default 7)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company public.sys_companies%rowtype;
  v_extra integer := greatest(coalesce(p_days, 7), 1);
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can manage demo licenses';
  end if;

  select * into v_company from public.sys_companies where upper(company_code) = upper(btrim(p_company_code));
  if not found then raise exception 'Company not found'; end if;

  update public.sys_companies
     set is_demo_mode = true,
         demo_started_at = coalesce(v_company.demo_started_at, v_company.created_at, now()),
         demo_days = greatest(coalesce(v_company.demo_days, 40), 1) + v_extra,
         is_active = true
   where id = v_company.id
   returning * into v_company;

  return to_jsonb(v_company);
end;
$$;

create or replace function public.configure_company_demo(
  p_company_code text,
  p_business_mode text default null,
  p_demo_days integer default null,
  p_is_demo_mode boolean default null,
  p_reset_started_at boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_company public.sys_companies%rowtype;
  v_mode text := nullif(upper(btrim(coalesce(p_business_mode, ''))), '');
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can configure demo settings';
  end if;
  if v_mode is not null and v_mode not in ('DIAPER_MANUFACTURING', 'WHOLESALE_DISTRIBUTION', 'PVT_LTD_INDUSTRIAL', 'SOLE_PROPRIETOR_TRADING') then
    raise exception 'Invalid business mode';
  end if;
  if p_demo_days is not null and (p_demo_days < 1 or p_demo_days > 3650) then
    raise exception 'Demo duration must be between 1 and 3650 days';
  end if;

  select * into v_company from public.sys_companies where upper(company_code) = upper(btrim(p_company_code));
  if not found then raise exception 'Company not found'; end if;

  update public.sys_companies
     set business_mode = coalesce(v_mode, business_mode),
         demo_days = coalesce(p_demo_days, demo_days, 40),
         is_demo_mode = coalesce(p_is_demo_mode, is_demo_mode),
         demo_started_at = case
           when coalesce(p_reset_started_at, false) then now()
           else coalesce(demo_started_at, created_at, now())
         end,
         is_active = case when coalesce(p_is_demo_mode, is_demo_mode) then true else is_active end
   where id = v_company.id
   returning * into v_company;

  return to_jsonb(v_company);
end;
$$;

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
end;
$$;

create or replace function public.demo_product_catalog(p_mode text)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select case upper(btrim(coalesce(p_mode, 'DIAPER_MANUFACTURING')))
    when 'WHOLESALE_DISTRIBUTION' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"PREMIUM RICE 5KG","hs_code":"1006.3000","diapers_per_bag":5,"bags_per_carton":10,"opening_stock_ctns":300,"per_diaper_rate":95,"per_carton_rate":0},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"SUNFLOWER OIL 1L","hs_code":"1512.1100","diapers_per_bag":12,"bags_per_carton":6,"opening_stock_ctns":280,"per_diaper_rate":68,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"REFINED SUGAR 1KG","hs_code":"1701.9900","diapers_per_bag":10,"bags_per_carton":8,"opening_stock_ctns":320,"per_diaper_rate":42,"per_carton_rate":0},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"TEA LEAVES 250G","hs_code":"0902.3090","diapers_per_bag":24,"bags_per_carton":8,"opening_stock_ctns":240,"per_diaper_rate":35,"per_carton_rate":0},
      {"size_category":"L","product_type":"REGISTERED","product_name":"FORTIFIED FLOUR 10KG","hs_code":"1101.0000","diapers_per_bag":2,"bags_per_carton":10,"opening_stock_ctns":220,"per_diaper_rate":0,"per_carton_rate":1680},
      {"size_category":"M","product_type":"REGISTERED","product_name":"PACKED BISCUITS 400G","hs_code":"1905.3100","diapers_per_bag":20,"bags_per_carton":6,"opening_stock_ctns":260,"per_diaper_rate":0,"per_carton_rate":1450},
      {"size_category":"L","product_type":"REGISTERED","product_name":"DETERGENT POWDER 1KG","hs_code":"3402.2000","diapers_per_bag":12,"bags_per_carton":6,"opening_stock_ctns":250,"per_diaper_rate":0,"per_carton_rate":1980},
      {"size_category":"XL","product_type":"REGISTERED","product_name":"INSTANT NOODLES 24PK","hs_code":"1902.3000","diapers_per_bag":24,"bags_per_carton":4,"opening_stock_ctns":210,"per_diaper_rate":0,"per_carton_rate":2160}
    ]$json$::jsonb
    when 'PVT_LTD_INDUSTRIAL' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"STEEL BOLT M8 100PK","hs_code":"7318.1500","diapers_per_bag":100,"bags_per_carton":10,"opening_stock_ctns":260,"per_diaper_rate":18.5,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"PVC CABLE 1.5MM 100M","hs_code":"8544.4900","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":180,"per_diaper_rate":1450,"per_carton_rate":0},
      {"size_category":"L","product_type":"UNREGISTERED","product_name":"SAFETY HELMET WHITE","hs_code":"6506.1000","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":200,"per_diaper_rate":390,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"INDUSTRIAL GLOVES 12PK","hs_code":"6116.9300","diapers_per_bag":12,"bags_per_carton":10,"opening_stock_ctns":230,"per_diaper_rate":48,"per_carton_rate":0},
      {"size_category":"M","product_type":"REGISTERED","product_name":"BEARING 6204 ZZ","hs_code":"8482.1000","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":190,"per_diaper_rate":0,"per_carton_rate":2850},
      {"size_category":"L","product_type":"REGISTERED","product_name":"VALVE 2 INCH SS","hs_code":"8481.8000","diapers_per_bag":1,"bags_per_carton":10,"opening_stock_ctns":140,"per_diaper_rate":0,"per_carton_rate":6450},
      {"size_category":"XL","product_type":"REGISTERED","product_name":"MOTOR 1HP THREE PHASE","hs_code":"8501.5200","diapers_per_bag":1,"bags_per_carton":4,"opening_stock_ctns":110,"per_diaper_rate":0,"per_carton_rate":21500},
      {"size_category":"L","product_type":"REGISTERED","product_name":"GEAR OIL 5L","hs_code":"3403.9900","diapers_per_bag":1,"bags_per_carton":6,"opening_stock_ctns":170,"per_diaper_rate":0,"per_carton_rate":4200}
    ]$json$::jsonb
    when 'SOLE_PROPRIETOR_TRADING' then $json$[
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"A4 COPY PAPER 500 SHEETS","hs_code":"4802.5500","diapers_per_bag":1,"bags_per_carton":10,"opening_stock_ctns":240,"per_diaper_rate":420,"per_carton_rate":0},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"BALLPOINT PEN 20PK","hs_code":"9608.1000","diapers_per_bag":20,"bags_per_carton":10,"opening_stock_ctns":260,"per_diaper_rate":32,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"NOTEBOOK A5 100PG","hs_code":"4820.1000","diapers_per_bag":10,"bags_per_carton":12,"opening_stock_ctns":230,"per_diaper_rate":55,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"FILE FOLDER L TYPE","hs_code":"3926.1000","diapers_per_bag":10,"bags_per_carton":10,"opening_stock_ctns":250,"per_diaper_rate":28,"per_carton_rate":0},
      {"size_category":"M","product_type":"REGISTERED","product_name":"LED BULB 9W","hs_code":"8539.5200","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":220,"per_diaper_rate":0,"per_carton_rate":1750},
      {"size_category":"S","product_type":"REGISTERED","product_name":"USB CABLE 1M","hs_code":"8544.4200","diapers_per_bag":1,"bags_per_carton":20,"opening_stock_ctns":260,"per_diaper_rate":0,"per_carton_rate":1180},
      {"size_category":"L","product_type":"REGISTERED","product_name":"WATER BOTTLE 1L","hs_code":"3924.9000","diapers_per_bag":1,"bags_per_carton":12,"opening_stock_ctns":200,"per_diaper_rate":0,"per_carton_rate":960},
      {"size_category":"XXL","product_type":"REGISTERED","product_name":"DESK CHAIR STANDARD","hs_code":"9401.3000","diapers_per_bag":1,"bags_per_carton":4,"opening_stock_ctns":120,"per_diaper_rate":0,"per_carton_rate":12800}
    ]$json$::jsonb
    else $json$[
      {"size_category":"NB","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-NB 50*8","hs_code":"9619.0090","diapers_per_bag":50,"bags_per_carton":8,"opening_stock_ctns":320,"per_diaper_rate":11.65,"per_carton_rate":0},
      {"size_category":"S","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-S 44*8","hs_code":"9619.0090","diapers_per_bag":44,"bags_per_carton":8,"opening_stock_ctns":310,"per_diaper_rate":13.25,"per_carton_rate":0},
      {"size_category":"M","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-M 38*8","hs_code":"9619.0090","diapers_per_bag":38,"bags_per_carton":8,"opening_stock_ctns":300,"per_diaper_rate":15.75,"per_carton_rate":0},
      {"size_category":"L","product_type":"UNREGISTERED","product_name":"OZONE SO FIT-L 34*8","hs_code":"9619.0090","diapers_per_bag":34,"bags_per_carton":8,"opening_stock_ctns":290,"per_diaper_rate":19.587,"per_carton_rate":0},
      {"size_category":"NB","product_type":"REGISTERED","product_name":"OZONE PREMIUM NB 50*8","hs_code":"9619.0090","diapers_per_bag":50,"bags_per_carton":8,"opening_stock_ctns":260,"per_diaper_rate":0,"per_carton_rate":2854},
      {"size_category":"S","product_type":"REGISTERED","product_name":"OZONE PREMIUM S 44*8","hs_code":"9619.0090","diapers_per_bag":44,"bags_per_carton":8,"opening_stock_ctns":250,"per_diaper_rate":0,"per_carton_rate":3210},
      {"size_category":"M","product_type":"REGISTERED","product_name":"OZONE PREMIUM M 38*8","hs_code":"9619.0090","diapers_per_bag":38,"bags_per_carton":8,"opening_stock_ctns":240,"per_diaper_rate":0,"per_carton_rate":3680},
      {"size_category":"L","product_type":"REGISTERED","product_name":"OZONE PREMIUM L 34*8","hs_code":"9619.0090","diapers_per_bag":34,"bags_per_carton":8,"opening_stock_ctns":230,"per_diaper_rate":0,"per_carton_rate":4120}
    ]$json$::jsonb
  end;
$$;

create or replace function public.demo_customer_catalog(p_mode text)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select case upper(btrim(coalesce(p_mode, 'DIAPER_MANUFACTURING')))
    when 'WHOLESALE_DISTRIBUTION' then $json$[
      {"cnic_ntn":"3211000000001","strn":"5478763-4","business_name":"FRESH MART DISTRIBUTORS","delivery_destination":"Karachi, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000001","bank_branch_name":"Karachi Main Branch"},
      {"cnic_ntn":"3211000000002","strn":"5578763-4","business_name":"CITY WHOLESALE HOUSE","delivery_destination":"Lahore, Pakistan","registration_status":"Register","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000002","bank_branch_name":"Lahore Branch"},
      {"cnic_ntn":"3211000000003","strn":"5678763-4","business_name":"GULSHAN RETAIL GROUP","delivery_destination":"Islamabad, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000003","bank_branch_name":"Islamabad Branch"},
      {"cnic_ntn":"3211000000004","strn":"","business_name":"AL NOOR PROVISIONS","delivery_destination":"Karachi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000004","bank_branch_name":"Karachi North Branch"},
      {"cnic_ntn":"3211000000005","strn":"","business_name":"DAILY NEEDS TRADERS","delivery_destination":"Rawalpindi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000005","bank_branch_name":"Rawalpindi Branch"},
      {"cnic_ntn":"3211000000006","strn":"","business_name":"SHAMA STORES","delivery_destination":"Faisalabad, Pakistan","registration_status":"Unregister","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00WHLS0000000006","bank_branch_name":"Faisalabad Branch"}
    ]$json$::jsonb
    when 'PVT_LTD_INDUSTRIAL' then $json$[
      {"cnic_ntn":"3222000000001","strn":"6478763-4","business_name":"PAK INDUSTRIAL SUPPLY (PVT) LTD","delivery_destination":"Karachi, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000001","bank_branch_name":"Karachi Main Branch"},
      {"cnic_ntn":"3222000000002","strn":"6578763-4","business_name":"UNITED ENGINEERING WORKS","delivery_destination":"Lahore, Pakistan","registration_status":"Register","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000002","bank_branch_name":"Lahore Branch"},
      {"cnic_ntn":"3222000000003","strn":"6678763-4","business_name":"STANDARD FACTORY SERVICES","delivery_destination":"Sheikhupura, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000003","bank_branch_name":"Sheikhupura Branch"},
      {"cnic_ntn":"3222000000004","strn":"","business_name":"NEW KARACHI HARDWARE","delivery_destination":"Karachi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000004","bank_branch_name":"Karachi North Branch"},
      {"cnic_ntn":"3222000000005","strn":"","business_name":"AL FATEH MACHINE SHOP","delivery_destination":" Gujranwala, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000005","bank_branch_name":"Gujranwala Branch"},
      {"cnic_ntn":"3222000000006","strn":"","business_name":"RAHAT TOOLS & SPARES","delivery_destination":"Peshawar, Pakistan","registration_status":"Unregister","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00INDL0000000006","bank_branch_name":"Peshawar Branch"}
    ]$json$::jsonb
    when 'SOLE_PROPRIETOR_TRADING' then $json$[
      {"cnic_ntn":"3233000000001","strn":"7478763-4","business_name":"ALHAMRA TRADING CO","delivery_destination":"Karachi, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000001","bank_branch_name":"Karachi Main Branch"},
      {"cnic_ntn":"3233000000002","strn":"7578763-4","business_name":"NEW MARKET SUPPLIERS","delivery_destination":"Lahore, Pakistan","registration_status":"Register","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000002","bank_branch_name":"Lahore Branch"},
      {"cnic_ntn":"3233000000003","strn":"7678763-4","business_name":"BUKHARI COMMERCIAL","delivery_destination":"Multan, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000003","bank_branch_name":"Multan Branch"},
      {"cnic_ntn":"3233000000004","strn":"","business_name":"SANA STATIONERY STORE","delivery_destination":"Karachi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000004","bank_branch_name":"Karachi North Branch"},
      {"cnic_ntn":"3233000000005","strn":"","business_name":"FAISAL GENERAL STORE","delivery_destination":"Hyderabad, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000005","bank_branch_name":"Hyderabad Branch"},
      {"cnic_ntn":"3233000000006","strn":"","business_name":"NOOR OFFICE SUPPLIES","delivery_destination":"Islamabad, Pakistan","registration_status":"Unregister","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00TRAD0000000006","bank_branch_name":"Islamabad Branch"}
    ]$json$::jsonb
    else $json$[
      {"cnic_ntn":"1310203665017","strn":"5478763-4","business_name":"MUJEEB BAHI DISTRIBUTORS (REG)","delivery_destination":"Karachi, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000001","bank_branch_name":"Karachi Main Branch"},
      {"cnic_ntn":"1310203665018","strn":"5578763-4","business_name":"AL NOOR TRADERS (REG)","delivery_destination":"Lahore, Pakistan","registration_status":"Register","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000002","bank_branch_name":"Lahore Branch"},
      {"cnic_ntn":"1310203665019","strn":"5678763-4","business_name":"FRIEND ENTERPRISES (REG)","delivery_destination":"Islamabad, Pakistan","registration_status":"Register","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000003","bank_branch_name":"Islamabad Branch"},
      {"cnic_ntn":"1310203665020","strn":"","business_name":"SHAMA TRADERS (UNREG)","delivery_destination":"Karachi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000004","bank_branch_name":"Karachi North Branch"},
      {"cnic_ntn":"1310203665021","strn":"","business_name":"GULSHAN PROVISIONS (UNREG)","delivery_destination":"Rawalpindi, Pakistan","registration_status":"Unregister","income_tax_status":"Non Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000005","bank_branch_name":"Rawalpindi Branch"},
      {"cnic_ntn":"1310203665022","strn":"","business_name":"DAILY NEEDS STORE (UNREG)","delivery_destination":"Faisalabad, Pakistan","registration_status":"Unregister","income_tax_status":"Filer","opening_balance":0,"bank_account_no":"PK00BANK0000000006","bank_branch_name":"Faisalabad Branch"}
    ]$json$::jsonb
  end;
$$;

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
    select coalesce(jsonb_agg(jsonb_build_object(
      'product_id', p.id::text,
      'product_name', p.product_name,
      'hs_code', p.hs_code,
      'size_category', p.size_category,
      'pcs_per_carton', p.pcs_per_carton,
      'ordered_ctns', x.ctns,
      'delivered_ctns', 0,
      'pending_ctns', x.ctns,
      'pcs', x.ctns * p.pcs_per_carton,
      'rate', case when $3 = 'Register' then p.per_carton_rate else p.per_diaper_rate end,
      'exclusive_per_ctn', case when $3 = 'Register' then p.per_carton_rate else p.pcs_per_carton * p.per_diaper_rate end,
      'exclusive_value', round(x.ctns * case when $3 = 'Register' then p.per_carton_rate else p.pcs_per_carton * p.per_diaper_rate end, 2)
    ) order by x.ord), '[]'::jsonb)
      from unnest($1, $2) with ordinality as x(id, ctns, ord)
      join public.%I p on p.id = x.id
  $sql$, v_table) into v_lines using p_product_ids, p_ctns, p_registration;
  return coalesce(v_lines, '[]'::jsonb);
end;
$$;

create or replace function public.demo_delivery_lines(p_lines jsonb, p_delivered numeric[])
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(
    jsonb_set(
      jsonb_set(
        jsonb_set(
          jsonb_set(
            jsonb_set(l.line, '{ordered_ctns}', to_jsonb(c.delivered)),
            '{delivered_ctns}', to_jsonb(c.delivered)),
          '{pending_ctns}', to_jsonb(0::numeric)),
        '{pcs}', to_jsonb(round(c.delivered * (l.line ->> 'pcs_per_carton')::numeric, 3))),
      '{exclusive_value}', to_jsonb(round(c.delivered * (l.line ->> 'exclusive_per_ctn')::numeric, 2)))
    order by l.ord), '[]'::jsonb)
    from jsonb_array_elements(p_lines) with ordinality as l(line, ord)
    cross join lateral (
      select coalesce(p_delivered[l.ord::int], 0)::numeric as delivered
    ) c;
$$;

create or replace function public.demo_invoice_lines(p_lines jsonb)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(
    jsonb_set(
      jsonb_set(
        jsonb_set(l.line, '{ordered_ctns}', to_jsonb((l.line ->> 'delivered_ctns')::numeric)),
        '{pending_ctns}', to_jsonb(0::numeric)),
      '{exclusive_value}', to_jsonb(round((l.line ->> 'delivered_ctns')::numeric * (l.line ->> 'exclusive_per_ctn')::numeric, 2)))
    order by l.ord), '[]'::jsonb)
    from jsonb_array_elements(p_lines) with ordinality as l(line, ord);
$$;

create or replace function public.demo_voucher_totals(p_registration text, p_tax_rate numeric, p_lines jsonb)
returns jsonb
language sql
immutable
set search_path = public, pg_temp
as $$
  with totals as (
    select
      coalesce(sum((line ->> 'ordered_ctns')::numeric), 0) as cartons,
      coalesce(sum((line ->> 'pcs')::numeric), 0) as pcs,
      coalesce(sum((line ->> 'exclusive_value')::numeric), 0) as exclusive
    from jsonb_array_elements(p_lines) as l(line)
  )
  select jsonb_build_object(
    'total_cartons', cartons,
    'total_pcs', pcs,
    'total_exclusive_value', round(exclusive, 2),
    'sales_tax_18', round(exclusive * 0.18, 2),
    'further_tax_4', case when p_registration = 'Unregister' then round(exclusive * 0.04, 2) else 0 end,
    'amount_before_236g', round(exclusive * 1.18 + case when p_registration = 'Unregister' then exclusive * 0.04 else 0 end, 2),
    'advance_tax_236g', round((exclusive * 1.18 + case when p_registration = 'Unregister' then exclusive * 0.04 else 0 end) * coalesce(p_tax_rate, 0), 2),
    'net_invoice_total', round((exclusive * 1.18 + case when p_registration = 'Unregister' then exclusive * 0.04 else 0 end) * (1 + coalesce(p_tax_rate, 0)), 2)
  )
  from totals;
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
declare
  v_table text := lower(btrim(p_company_code)) || '_master_ledger';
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
end;
$$;

create or replace function public.app_authenticate(
  p_company_code text,
  p_username text,
  p_password text
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_user public.sys_users%rowtype;
  v_company public.sys_companies%rowtype;
  v_token text;
  v_reason text;
  v_ids jsonb;
begin
  select u.*
    into v_user
    from public.sys_users u
   where upper(u.company_code) = upper(btrim(p_company_code))
     and lower(u.username) = lower(btrim(p_username))
     and u.is_active
     and extensions.crypt(p_password, u.password_hash) = u.password_hash;

  if not found then
    raise exception 'Invalid company, username or password';
  end if;

  select * into v_company from public.sys_companies c where c.company_code = v_user.company_code;
  v_reason := public.company_lock_reason(v_company);

  if v_user.role <> 'SUPER_ADMIN' and v_reason <> '' then
    raise exception '%', v_reason;
  end if;

  if v_user.permissions is null or v_user.permissions = '{}'::jsonb then
    update public.sys_users
       set permissions = public.default_user_permissions(v_user.role)
     where id = v_user.id
     returning * into v_user;
  else
    update public.sys_users
       set permissions = public.ensure_customer_order_permissions(v_user.role, v_user.permissions)
     where id = v_user.id
     returning * into v_user;
  end if;

  v_ids := case
    when coalesce(jsonb_array_length(coalesce(v_user.linked_customer_ids, '[]'::jsonb)), 0) > 0 then v_user.linked_customer_ids
    when v_user.linked_customer_id is not null then to_jsonb(array[v_user.linked_customer_id]::uuid[])
    else '[]'::jsonb
  end;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  insert into public.sys_sessions (token, user_id, company_code, expires_at)
  values (v_token, v_user.id, v_user.company_code, now() + interval '12 hours');

  return jsonb_build_object(
    'token', v_token,
    'user', jsonb_build_object(
      'id', v_user.id,
      'company_code', v_user.company_code,
      'username', v_user.username,
      'full_name', v_user.full_name,
      'role', v_user.role,
      'linked_customer_id', v_user.linked_customer_id,
      'linked_customer_ids', v_ids,
      'hide_rates_and_amounts', v_user.hide_rates_and_amounts,
      'permissions', coalesce(v_user.permissions, public.default_user_permissions(v_user.role)),
      'bypass_entry_lock', v_user.bypass_entry_lock
    ),
    'company', jsonb_build_object(
      'id', v_company.id,
      'company_code', v_company.company_code,
      'company_name', v_company.company_name,
      'city_country', v_company.city_country,
      'ntn_strn', v_company.ntn_strn,
      'bank_details', v_company.bank_details,
      'address', v_company.address,
      'logo_url', v_company.logo_url,
      'license_expiry_date', v_company.license_expiry_date,
      'is_active', v_company.is_active,
      'is_demo_mode', v_company.is_demo_mode,
      'demo_started_at', v_company.demo_started_at,
      'demo_days', v_company.demo_days,
      'business_mode', v_company.business_mode,
      'owner_contact_info', v_company.owner_contact_info,
      'max_users', v_company.max_users,
      'entry_lock_date', v_company.entry_lock_date
    )
  );
end;
$$;

grant execute on all functions in schema public to anon, authenticated;

commit;
