begin;

-- Adds explicit internship track toggles (PFA vs PFE) and target duration
-- (min/max months) to user_settings, defaulting to PFA (2-3 months).

alter table public.user_settings
  add column if not exists include_pfa boolean not null default true,
  add column if not exists include_pfe boolean not null default false,
  add column if not exists duration_min_months smallint not null default 2,
  add column if not exists duration_max_months smallint not null default 3;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'user_settings_duration_months_check'
       and conrelid = 'public.user_settings'::regclass
  ) then
    alter table public.user_settings
      add constraint user_settings_duration_months_check
      check (
        duration_min_months between 1 and 24
        and duration_max_months between 1 and 24
        and duration_max_months >= duration_min_months
      );
  end if;
end $$;

create or replace function public.automation_read_settings(p_user_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settings public.user_settings%rowtype;
begin
  if p_user_id is null then
    raise exception 'p_user_id is required';
  end if;

  select * into v_settings
    from public.user_settings
   where user_id = p_user_id;

  return jsonb_build_object(
    'user_id', p_user_id,
    'match_threshold', coalesce(v_settings.match_threshold, 70),
    'daily_opportunity_target', coalesce(v_settings.daily_opportunity_target, 30),
    'domain_relevance_enabled', coalesce(v_settings.domain_relevance_enabled, true),
    'target_countries', coalesce(to_jsonb(v_settings.target_countries), to_jsonb(array['United States', 'France', 'Germany', 'Spain', 'United Arab Emirates', 'Saudi Arabia', 'China', 'Japan']::text[])),
    'opportunity_types', coalesce(to_jsonb(v_settings.opportunity_types), to_jsonb(array['internship', 'research']::text[])),
    'include_pfa', coalesce(v_settings.include_pfa, true),
    'include_pfe', coalesce(v_settings.include_pfe, false),
    'duration_min_months', coalesce(v_settings.duration_min_months, 2),
    'duration_max_months', coalesce(v_settings.duration_max_months, 3),
    'approved_profile_sources', coalesce(v_settings.approved_profile_sources, '[]'::jsonb),
    'sender_identity_email', v_settings.sender_identity_email,
    'sender_identity_name', v_settings.sender_identity_name,
    'provider_connection_status', coalesce(v_settings.provider_connection_status, 'not_connected')
  );
end;
$$;

revoke all on function public.automation_read_settings(uuid) from public, anon, authenticated;
grant execute on function public.automation_read_settings(uuid) to service_role;

commit;
