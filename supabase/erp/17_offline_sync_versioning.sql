-- Offline sync versioning / conflict detection support.
--
-- Adds updated_at to all per-company tenant tables (products, customers,
-- master_ledger) and keeps it current on every update. This timestamp is used
-- by the app's offline FIFO sync queue as the base version for conflict checks:
-- if a queued offline edit's base_updated_at is older than the server row's
-- current updated_at, the edit is rejected as a conflict (server wins).
--
-- Safe to re-run. Run in Supabase SQL Editor after 15_multi_company_code_isolation.sql.

begin;

create or replace function public.set_updated_at_column()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create or replace function public.ensure_company_updated_at(p_company_code text)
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

    execute format('alter table public.%I add column if not exists updated_at timestamptz not null default now()', v_table);
    execute format('update public.%I set updated_at = coalesce(updated_at, created_at, now()) where updated_at is null', v_table);

    execute format('drop trigger if exists %I on public.%I', v_table || '_set_updated_at', v_table);
    execute format(
      'create trigger %I before update on public.%I for each row execute function public.set_updated_at_column()',
      v_table || '_set_updated_at', v_table
    );
  end loop;
end;
$$;

-- Keep future companies versioned.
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
end;
$$;

-- Backfill all existing companies.
do $$
declare
  r record;
begin
  for r in select company_code from public.sys_companies loop
    perform public.ensure_company_updated_at(r.company_code);
  end loop;
end $$;

grant execute on all functions in schema public to anon, authenticated;

commit;
