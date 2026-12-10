-- =====================================================================================
-- 15_multi_company_code_isolation.sql
-- Dynamic Multi-Company / Company Code management + strict company-wise isolation.
--
-- Run this script in the Supabase SQL Editor AFTER 14_factory_reset_full_wipe.sql.
--
-- What this migration does
--   1. Adds a company_code column (default + index + enforcing trigger) to every
--      existing per-company table: <code>_products, <code>_customers,
--      <code>_master_ledger.
--   2. Keeps future companies isolated by re-defining create_company_tables() so
--      every newly created company gets the column, index and tenant policies.
--   3. Adds rename_company_code() so a Super Admin can change a company code
--      (for example OZONE -> EVERFRESH) without losing users, logs or records.
--   4. Adds reset_company_admin_password() for Super Admin onboarding.
--   5. Adds list_company_directory() used by the Secure Enterprise Access screen.
--
-- Safe to re-run: columns use if not exists, policies are dropped/recreated, and
-- functions use create or replace.
-- =====================================================================================

begin;

-- -------------------------------------------------------------------------------------
-- Enforce company_code on every row of a company table.
-- The value is derived from the table name, so client inserts/updates can never
-- write a row under another company's code.
-- -------------------------------------------------------------------------------------
create or replace function public.enforce_company_code_column()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.company_code := upper(regexp_replace(TG_TABLE_NAME, '_(products|customers|master_ledger)$', ''));
  return new;
end;
$$;

-- -------------------------------------------------------------------------------------
-- Rebuild the tenant RLS policies for one company code. Used after creation and
-- after a company code rename so policy literals always match the live code.
-- -------------------------------------------------------------------------------------
create or replace function public.apply_company_tenant_policies(p_company_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_prefix text := lower(v_code);
  v_products text := v_prefix || '_products';
  v_customers text := v_prefix || '_customers';
  v_ledger text := v_prefix || '_master_ledger';
begin
  if v_code = '' then
    raise exception 'Company code is required';
  end if;

  -- Products / FG stock -----------------------------------------------------------------
  if to_regclass('public.' || v_products) is not null then
    execute format('drop policy if exists tenant_read on public.%I', v_products);
    execute format(
      'create policy tenant_read on public.%I for select to anon, authenticated using (public.allowed_company(%L))',
      v_products, v_code
    );
    execute format('drop policy if exists tenant_write on public.%I', v_products);
    execute format(
      'create policy tenant_write on public.%I for all to anon, authenticated using (public.allowed_company(%L) and not public.is_customer_user()) with check (public.allowed_company(%L) and not public.is_customer_user())',
      v_products, v_code, v_code
    );
  end if;

  -- Customers ---------------------------------------------------------------------------
  if to_regclass('public.' || v_customers) is not null then
    execute format('drop policy if exists tenant_read on public.%I', v_customers);
    execute format(
      'create policy tenant_read on public.%I for select to anon, authenticated using (public.allowed_company(%L) and (not public.is_customer_user() or id = any(public.current_linked_customer_ids())))',
      v_customers, v_code
    );
    execute format('drop policy if exists tenant_write on public.%I', v_customers);
    execute format(
      'create policy tenant_write on public.%I for all to anon, authenticated using (public.allowed_company(%L) and not public.is_customer_user()) with check (public.allowed_company(%L) and not public.is_customer_user())',
      v_customers, v_code, v_code
    );
  end if;

  -- Master ledger / vouchers ------------------------------------------------------------
  if to_regclass('public.' || v_ledger) is not null then
    execute format('drop policy if exists tenant_read on public.%I', v_ledger);
    execute format(
      'create policy tenant_read on public.%I for select to anon, authenticated using (public.allowed_company(%L) and (not public.is_customer_user() or customer_id = any(public.current_linked_customer_ids()) or booked_by_user_id = public.current_user_id()))',
      v_ledger, v_code
    );
    execute format('drop policy if exists tenant_insert on public.%I', v_ledger);
    execute format($policy$
      create policy tenant_insert on public.%I for insert to anon, authenticated
      with check (
        public.allowed_company(%L)
        and public.current_user_role() in ('CUSTOMER', 'STORE_FG', 'ACCOUNTS', 'COMPANY_ADMIN', 'SUPER_ADMIN')
        and (
          (voucher_type = 'SALES_ORDER' and (
            public.current_user_role() in ('COMPANY_ADMIN', 'SUPER_ADMIN')
            or (public.current_user_role() = 'CUSTOMER' and customer_id = any(public.current_linked_customer_ids()))
          ))
          or (voucher_type = 'GDN_GATE_PASS' and public.current_user_role() in ('STORE_FG', 'COMPANY_ADMIN', 'SUPER_ADMIN'))
          or (voucher_type in ('SALES_TAX_INVOICE', 'BANK_RECEIPT') and public.current_user_role() in ('ACCOUNTS', 'COMPANY_ADMIN', 'SUPER_ADMIN'))
        )
      )
    $policy$, v_ledger, v_code);
    execute format('drop policy if exists tenant_write on public.%I', v_ledger);
    execute format('drop policy if exists tenant_update on public.%I', v_ledger);
    execute format(
      'create policy tenant_update on public.%I for update to anon, authenticated using (public.allowed_company(%L) and not public.is_customer_user()) with check (public.allowed_company(%L) and not public.is_customer_user())',
      v_ledger, v_code, v_code
    );
    execute format('drop policy if exists tenant_delete on public.%I', v_ledger);
    execute format(
      'create policy tenant_delete on public.%I for delete to anon, authenticated using (public.allowed_company(%L) and not public.is_customer_user())',
      v_ledger, v_code
    );
  end if;
end;
$$;

-- -------------------------------------------------------------------------------------
-- Ensure one company has the company_code column, index, enforcing trigger and tenant
-- policies. Existing rows are backfilled to that company's code.
-- -------------------------------------------------------------------------------------
create or replace function public.ensure_company_code_isolation(p_company_code text)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_prefix text := lower(v_code);
  v_tables text[] := array[
    v_prefix || '_products',
    v_prefix || '_customers',
    v_prefix || '_master_ledger'
  ];
  v_table text;
begin
  if v_code = '' then
    raise exception 'Company code is required';
  end if;

  foreach v_table in array v_tables loop
    if to_regclass('public.' || v_table) is null then
      continue;
    end if;

    execute format('alter table public.%I add column if not exists company_code varchar(20)', v_table);

    -- Ledger guard triggers (ledger_update_guard / ledger_mutation_guard /
    -- ledger_delete_guard) require an app session and would raise
    -- "Session expired" when this migration backfills from the SQL Editor.
    -- Disable user triggers for the backfill only, then re-enable immediately.
    execute format('alter table public.%I disable trigger user', v_table);
    begin
      execute format('update public.%I set company_code = %L where company_code is null or company_code <> %L', v_table, v_code, v_code);
    exception
      when others then
        execute format('alter table public.%I enable trigger user', v_table);
        raise;
    end;
    execute format('alter table public.%I enable trigger user', v_table);

    execute format('alter table public.%I alter column company_code set default %L', v_table, v_code);
    execute format('alter table public.%I alter column company_code set not null', v_table);

    execute format('create index if not exists %I on public.%I (company_code)', v_table || '_company_code_idx', v_table);

    execute format('drop trigger if exists %I on public.%I', v_table || '_company_code', v_table);
    execute format(
      'create trigger %I before insert or update on public.%I for each row execute function public.enforce_company_code_column()',
      v_table || '_company_code', v_table
    );
  end loop;

  perform public.apply_company_tenant_policies(v_code);
end;
$$;

-- -------------------------------------------------------------------------------------
-- Keep create_company_tables() company-code aware for all future companies/demos.
-- -------------------------------------------------------------------------------------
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
end;
$$;

-- -------------------------------------------------------------------------------------
-- Super Admin: rename a company code safely.
-- Updates sys_users / sys_sessions / sys_counters / sys_companies and renames the
-- isolated data tables. Existing records are preserved.
-- -------------------------------------------------------------------------------------
create or replace function public.rename_company_code(
  p_old_code text,
  p_new_code text,
  p_company_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_old text := upper(btrim(p_old_code));
  v_new text := upper(btrim(p_new_code));
  v_old_prefix text := lower(v_old);
  v_new_prefix text := lower(v_new);
  v_company public.sys_companies%rowtype;
  v_suffix text;
  v_old_table text;
  v_new_table text;
  v_fk record;
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can manage company codes';
  end if;

  if v_old = '' or v_new = '' then
    raise exception 'Company codes are required';
  end if;

  if v_new !~ '^[A-Z][A-Z0-9_]{0,19}$' then
    raise exception 'Company code must be 1-20 uppercase letters, numbers or underscores';
  end if;

  select * into v_company from public.sys_companies where company_code = v_old;
  if not found then
    raise exception 'Company % not found', v_old;
  end if;

  if v_old = v_new then
    if p_company_name is not null and btrim(p_company_name) <> '' then
      update public.sys_companies
         set company_name = btrim(p_company_name)
       where company_code = v_old
       returning * into v_company;
    end if;
    return jsonb_build_object(
      'old_company_code', v_old,
      'company_code', v_new,
      'company_name', v_company.company_name,
      'renamed', false
    );
  end if;

  if exists (select 1 from public.sys_companies where company_code = v_new) then
    raise exception 'Company code % already exists', v_new;
  end if;

  if to_regclass('public.' || v_new_prefix || '_products') is not null
     or to_regclass('public.' || v_new_prefix || '_customers') is not null
     or to_regclass('public.' || v_new_prefix || '_master_ledger') is not null then
    raise exception 'Tables for company code % already exist', v_new;
  end if;

  foreach v_suffix in array array['products', 'customers', 'master_ledger'] loop
    if to_regclass('public.' || v_old_prefix || '_' || v_suffix) is null then
      raise exception 'Company tables are incomplete for %', v_old;
    end if;
  end loop;

  -- Rename the isolated data tables. Triggers and indexes follow automatically.
  foreach v_suffix in array array['products', 'customers', 'master_ledger'] loop
    v_old_table := v_old_prefix || '_' || v_suffix;
    v_new_table := v_new_prefix || '_' || v_suffix;
    execute format('alter table public.%I rename to %I', v_old_table, v_new_table);
  end loop;

  -- sys_users.company_code references sys_companies without ON UPDATE CASCADE.
  for v_fk in
    select conname
      from pg_constraint
     where conrelid = 'public.sys_users'::regclass
       and contype = 'f'
       and confrelid = 'public.sys_companies'::regclass
  loop
    execute format('alter table public.sys_users drop constraint %I', v_fk.conname);
  end loop;

  update public.sys_users set company_code = v_new where upper(company_code) = v_old;
  update public.sys_sessions set company_code = v_new where upper(company_code) = v_old;
  update public.sys_counters set company_code = v_new where upper(company_code) = v_old;

  update public.sys_companies
     set company_code = v_new,
         company_name = coalesce(nullif(btrim(p_company_name), ''), company_name)
   where company_code = v_old
   returning * into v_company;

  execute 'alter table public.sys_users add constraint sys_users_company_code_fkey foreign key (company_code) references public.sys_companies(company_code) on delete cascade';

  perform public.ensure_company_code_isolation(v_new);

  return jsonb_build_object(
    'old_company_code', v_old,
    'company_code', v_new,
    'company_name', v_company.company_name,
    'renamed', true
  );
end;
$$;

-- -------------------------------------------------------------------------------------
-- Super Admin: reset a company admin password (onboarding / hand-over).
-- -------------------------------------------------------------------------------------
create or replace function public.reset_company_admin_password(
  p_company_code text,
  p_username text default 'admin',
  p_new_password text default null
)
returns void
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_code text := upper(btrim(p_company_code));
  v_user text := lower(btrim(coalesce(p_username, 'admin')));
begin
  if not public.is_super_admin() then
    raise exception 'Only SUPER_ADMIN can reset company credentials';
  end if;

  if length(btrim(coalesce(p_new_password, ''))) < 6 then
    raise exception 'New password must be at least 6 characters';
  end if;

  update public.sys_users
     set password_hash = extensions.crypt(p_new_password, extensions.gen_salt('bf'))
   where upper(company_code) = v_code
     and lower(username) = v_user;

  if not found then
    raise exception 'User % not found for company %', v_user, v_code;
  end if;
end;
$$;

-- -------------------------------------------------------------------------------------
-- Public company directory for the login screen (codes and names only).
-- -------------------------------------------------------------------------------------
create or replace function public.list_company_directory()
returns table (company_code varchar(20), company_name text)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.company_code, c.company_name
    from public.sys_companies c
   where c.is_active
   order by c.company_code;
$$;

-- -------------------------------------------------------------------------------------
-- Backfill isolation for every company that already exists.
-- -------------------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in select company_code from public.sys_companies loop
    perform public.ensure_company_code_isolation(r.company_code);
  end loop;
end $$;

grant execute on all functions in schema public to anon, authenticated;

commit;
