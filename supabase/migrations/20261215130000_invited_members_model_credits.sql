begin;

-- Invited members and AI model credits.
--
-- Only accounts the admin invited can use the dashboard's private data, the
-- backend workers, and any AI model features. Membership is keyed by the
-- Supabase user ID (the invite flow creates the account first). Model use is
-- metered per member per calendar month; workers must reserve credits through
-- automation_reserve_model_credits before calling a model.

create table if not exists private.app_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null check (char_length(email) <= 254),
  role text not null default 'member' check (role in ('admin', 'member')),
  model_access boolean not null default true,
  monthly_model_credits integer not null default 200 check (monthly_model_credits between 0 and 100000),
  invited_by uuid references auth.users(id) on delete set null,
  invited_at timestamptz not null default now(),
  revoked_at timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists private.model_credit_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  period_start date not null,
  credits_used integer not null default 0 check (credits_used >= 0),
  updated_at timestamptz not null default now(),
  primary key (user_id, period_start)
);

alter table private.app_members enable row level security;
alter table private.model_credit_usage enable row level security;
revoke all on private.app_members, private.model_credit_usage from public, anon, authenticated;
grant select, insert, update on private.app_members, private.model_credit_usage to service_role;

-- The existing dashboard owner becomes the first admin.
insert into private.app_members(user_id, email, role)
select u.id, coalesce(u.email, ''), 'admin'
from auth.users u
where u.id = '3a419f7d-36e0-43d5-aa39-156b3177b84a'
on conflict (user_id) do update set role = 'admin', revoked_at = null;

-- Every owner-scoped RLS policy already calls this helper; it now also
-- requires an active invitation.
create or replace function public.is_dashboard_owner()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from private.app_members m
    where m.user_id = (select auth.uid()) and m.revoked_at is null
  );
$$;
revoke all on function public.is_dashboard_owner() from public, anon;
grant execute on function public.is_dashboard_owner() to authenticated;

create or replace function private.member_access(p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select jsonb_build_object(
      'member', true,
      'role', m.role,
      'model_access', m.model_access,
      'monthly_model_credits', m.monthly_model_credits,
      'credits_used', coalesce((select u.credits_used from private.model_credit_usage u
        where u.user_id = m.user_id and u.period_start = date_trunc('month', now() at time zone 'UTC')::date), 0))
    from private.app_members m
    where m.user_id = p_user_id and m.revoked_at is null
  ), jsonb_build_object('member', false));
$$;
revoke all on function private.member_access(uuid) from public, anon, authenticated;

create or replace function public.current_member_access()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$ select private.member_access((select auth.uid())); $$;
revoke all on function public.current_member_access() from public, anon;
grant execute on function public.current_member_access() to authenticated;

create or replace function public.automation_member_access(p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$ select private.member_access(p_user_id); $$;
revoke all on function public.automation_member_access(uuid) from public, anon, authenticated;
grant execute on function public.automation_member_access(uuid) to service_role;

-- Atomically reserve model credits for one member. Refused when the account
-- is not invited, model access is off, or the monthly limit would be passed.
create or replace function public.automation_reserve_model_credits(p_user_id uuid, p_units integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_member private.app_members%rowtype;
  v_period date := date_trunc('month', now() at time zone 'UTC')::date;
  v_used integer;
begin
  if p_user_id is null or p_units is null or p_units < 1 or p_units > 10000 then
    raise exception 'model_credit_arguments_invalid';
  end if;
  select * into v_member from private.app_members where user_id = p_user_id and revoked_at is null;
  if not found then
    return jsonb_build_object('allowed', false, 'reason', 'not_invited');
  end if;
  if not v_member.model_access then
    return jsonb_build_object('allowed', false, 'reason', 'model_access_disabled');
  end if;
  insert into private.model_credit_usage(user_id, period_start) values (p_user_id, v_period)
  on conflict (user_id, period_start) do nothing;
  select credits_used into v_used from private.model_credit_usage
   where user_id = p_user_id and period_start = v_period for update;
  if v_used + p_units > v_member.monthly_model_credits then
    return jsonb_build_object('allowed', false, 'reason', 'monthly_credits_exhausted',
      'credits_used', v_used, 'monthly_model_credits', v_member.monthly_model_credits);
  end if;
  update private.model_credit_usage set credits_used = credits_used + p_units, updated_at = now()
   where user_id = p_user_id and period_start = v_period;
  return jsonb_build_object('allowed', true, 'credits_used', v_used + p_units,
    'monthly_model_credits', v_member.monthly_model_credits);
end;
$$;
revoke all on function public.automation_reserve_model_credits(uuid, integer) from public, anon, authenticated;
grant execute on function public.automation_reserve_model_credits(uuid, integer) to service_role;

-- Called by the admin-members Edge Function after it created/invited the
-- Auth account. The function verifies the inviter is an active admin.
create or replace function public.automation_register_member(
  p_inviter uuid, p_user_id uuid, p_email text, p_role text,
  p_model_access boolean, p_monthly_model_credits integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from private.app_members where user_id = p_inviter and role = 'admin' and revoked_at is null) then
    raise exception 'admin_required';
  end if;
  if p_role not in ('admin', 'member') or p_monthly_model_credits is null
     or p_monthly_model_credits < 0 or p_monthly_model_credits > 100000 then
    raise exception 'member_arguments_invalid';
  end if;
  insert into private.app_members(user_id, email, role, model_access, monthly_model_credits, invited_by)
  values (p_user_id, lower(p_email), p_role, coalesce(p_model_access, true), p_monthly_model_credits, p_inviter)
  on conflict (user_id) do update set
    email = excluded.email, role = excluded.role, model_access = excluded.model_access,
    monthly_model_credits = excluded.monthly_model_credits, invited_by = excluded.invited_by,
    invited_at = now(), revoked_at = null, updated_at = now();
  insert into public.user_settings(user_id) values (p_user_id) on conflict (user_id) do nothing;
  return private.member_access(p_user_id);
end;
$$;
revoke all on function public.automation_register_member(uuid, uuid, text, text, boolean, integer) from public, anon, authenticated;
grant execute on function public.automation_register_member(uuid, uuid, text, text, boolean, integer) to service_role;

create or replace function public.admin_list_members()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from private.app_members where user_id = (select auth.uid()) and role = 'admin' and revoked_at is null) then
    raise exception 'admin_required';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'user_id', m.user_id, 'email', m.email, 'role', m.role, 'model_access', m.model_access,
      'monthly_model_credits', m.monthly_model_credits, 'invited_at', m.invited_at, 'revoked_at', m.revoked_at,
      'credits_used', coalesce(u.credits_used, 0)) order by m.revoked_at nulls first, m.invited_at)
    from private.app_members m
    left join private.model_credit_usage u
      on u.user_id = m.user_id and u.period_start = date_trunc('month', now() at time zone 'UTC')::date
  ), '[]'::jsonb);
end;
$$;
revoke all on function public.admin_list_members() from public, anon;
grant execute on function public.admin_list_members() to authenticated;

create or replace function public.admin_update_member(
  p_user_id uuid, p_role text, p_model_access boolean, p_monthly_model_credits integer, p_revoked boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := (select auth.uid());
begin
  if not exists (select 1 from private.app_members where user_id = v_admin and role = 'admin' and revoked_at is null) then
    raise exception 'admin_required';
  end if;
  if p_role not in ('admin', 'member') or p_monthly_model_credits is null
     or p_monthly_model_credits < 0 or p_monthly_model_credits > 100000 then
    raise exception 'member_arguments_invalid';
  end if;
  if p_user_id = v_admin and (p_role <> 'admin' or p_revoked) then
    raise exception 'cannot_remove_own_admin_access';
  end if;
  update private.app_members set
    role = p_role, model_access = coalesce(p_model_access, model_access),
    monthly_model_credits = p_monthly_model_credits,
    revoked_at = case when p_revoked then coalesce(revoked_at, now()) else null end,
    updated_at = now()
  where user_id = p_user_id;
  if not found then raise exception 'member_not_found'; end if;
  return private.member_access(p_user_id);
end;
$$;
revoke all on function public.admin_update_member(uuid, text, boolean, integer, boolean) from public, anon;
grant execute on function public.admin_update_member(uuid, text, boolean, integer, boolean) to authenticated;

-- Some owner-scoped policies check only auth.uid(). Add a restrictive policy
-- to every public table with a user_id so that an account that was not
-- invited (or was removed) cannot read or write any private rows.
do $restrict$
declare r record;
begin
  for r in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'user_id' and not a.attisdropped
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
  loop
    execute format('drop policy if exists "Invited members only" on public.%I', r.relname);
    execute format('create policy "Invited members only" on public.%I as restrictive for all to authenticated using ((select public.is_dashboard_owner())) with check ((select public.is_dashboard_owner()))', r.relname);
  end loop;
end
$restrict$;

commit;
